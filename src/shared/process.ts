import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

export interface ProcessOptions {
  cwd?: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; timeout?: number; signal?: AbortSignal; fallback?: { file: string; project: string };
}
export interface ExecResult { ok: boolean; code: number; stdout: string; stderr: string; spawnCode?: string }
function outsideProject(file: string, project: string) {
  return [file, realpathSync(file)].every(candidate => {
    const relative = path.relative(project, candidate);
    return relative.startsWith('..' + path.sep) || path.isAbsolute(relative);
  });
}
function locate(bin: string, env = process.env, platform = process.platform, fallback?: ProcessOptions['fallback']): { file: string; project?: string } | undefined {
  if (!bin || /[\0\r\n]/.test(bin)) return undefined;
  const win = platform === 'win32';
  const key = env.PATH !== undefined ? 'PATH' : Object.keys(env).find(k => k.toUpperCase() === 'PATH');
  const directories = /[/\\]/.test(bin) ? [''] : (env[key ?? 'PATH'] ?? '').split(win ? ';' : path.delimiter).filter(Boolean);
  const extensions = win && !path.extname(bin) ? (env.PATHEXT ?? '.exe;.cmd;.bat;.com').split(';').filter(Boolean).map(v => v.toLowerCase()) : [''];
  for (const directory of directories) for (const extension of extensions) {
    const candidate = directory ? path.resolve(directory, bin + extension) : path.resolve(bin + extension);
    try {
      if (statSync(candidate).isFile()) {
        accessSync(candidate, win ? constants.F_OK : constants.X_OK);
        return { file: candidate };
      }
    } catch { /* next PATH candidate */ }
  }
  if (!fallback) return;
  // An explicit fallback must resolve outside the project, including its shim target.
  const { file, project } = fallback;
  if (!path.isAbsolute(file) || !path.isAbsolute(project)
    || !extensions.some(ext => path.basename(file) === bin + ext)) return;
  try {
    const workspace = realpathSync(project);
    if (outsideProject(file, workspace) && locate(file, env, platform)) return { file, project: workspace };
  } catch { /* Missing or inaccessible fallback. */ }
}
export function resolveExecutable(bin: string, env = process.env, platform = process.platform) {
  return locate(bin, env, platform)?.file;
}
export async function binaryCheck(bin: string, env = process.env) {
  const path = resolveExecutable(bin, env);
  return { ok: Boolean(path), path, bin };
}
export function resolveCommand(bin: string, args: string[], opts: ProcessOptions = {}): { bin: string; args: string[] } {
  const platform = opts.platform ?? process.platform;
  const requested = opts.cwd && /[/\\]/.test(bin) && !path.isAbsolute(bin) ? path.resolve(opts.cwd, bin) : bin;
  const location = locate(requested, opts.env, platform, opts.fallback);
  if (!location) throw new Error(`Executable not found: ${bin}`);
  const { file: found, project } = location;
  if (platform !== 'win32' || !/\.(cmd|bat)$/i.test(found)) return { bin: found, args };
  const shim = readFileSync(found, 'utf8');
  const matches = [...shim.matchAll(/"((?:%dp0%|%~dp0)[^"\r\n]*\.(?:[cm]?js|exe))"\s+%\*\s*$/gim)];
  const targets = [...new Set(matches.map(m => m[1].replace(/^%dp0%|^%~dp0/i, '').replace(/^[/\\]+/, '')))];
  if (targets.length !== 1 || /[%\0\r\n]/.test(targets[0])) {
    throw new Error(`Unsafe or unsupported batch shim: ${found}`);
  }
  const target = path.resolve(path.dirname(found), ...targets[0].split(/[/\\]/));
  if (!statSync(target).isFile()) throw new Error(`Missing shim target: ${target}`);
  if (project && !outsideProject(target, project)) throw new Error('Refusing a project-local fallback shim target');
  const runtime = project ? process.execPath : resolveExecutable('node', opts.env, platform) || process.execPath;
  if (/\.(?:cmd|bat)$/i.test(runtime)) throw new Error(`Unsupported Node runtime wrapper: ${runtime}`);
  return /\.[cm]?js$/i.test(target) ? { bin: runtime, args: [target, ...args] } : { bin: target, args };
}
// Distinguish an OS launch error from a command's exit code or diagnostic text.
function spawnCode(error: unknown) {
  const e = error as NodeJS.ErrnoException | null;
  if (typeof e?.code === 'string' && /^spawn(?: |$)/.test(e.syscall ?? '')) return e.code;
}
export async function execSafe(bin: string, args: string[], opts: ProcessOptions = {}): Promise<ExecResult> {
  let command;
  try { command = resolveCommand(bin, args, opts); }
  catch (error) { return { ok: false, code: 1, stdout: '', stderr: String(error) }; }
  try {
    return await new Promise(resolve => {
      execFile(command.bin, command.args, {
        cwd: opts.cwd, env: opts.env, shell: false, signal: opts.signal,
        timeout: opts.timeout ?? 20000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8'
      }, (error, stdout, stderr) => {
        // Node builds error.message from the entire command, including argv.
        // Only the actual streams and a process error code are diagnostics.
        resolve({ ok: !error, code: error ? typeof error.code === 'number' ? error.code : 1 : 0,
          stdout, stderr: stderr || (typeof error?.code === 'string' ? error.code : ''), spawnCode: spawnCode(error) });
      });
    });
  } catch (error) {
    return { ok: false, code: 1, stdout: '', stderr: 'Failed to start process', spawnCode: spawnCode(error) };
  }
}
// An abort emits "error" before the process has released the TTY. Never let
// another reader take over until the actual child has closed its descriptors.
function closed(child: ChildProcess, signal?: AbortSignal): Promise<number> {
  return new Promise((resolve, reject) => {
    let failure: Error | undefined;
    child.once('error', error => { if (!signal?.aborted || error.name !== 'AbortError') failure = error; });
    child.once('close', code => {
      if (failure) return reject(failure);
      // SIGTERM without a graceful exit is fine on lease loss, but cannot
      // prove restoration of the terminal for a same-window approval.
      resolve(code ?? (signal?.aborted && signal.reason !== 'handoff' ? 0 : 1));
    });
  });
}
export async function spawnInteractive(bin: string, args: string[], opts: ProcessOptions = {}): Promise<number> {
  if (opts.signal?.aborted) return 0;
  const command = resolveCommand(bin, args, opts);
  return closed(spawn(command.bin, command.args, { cwd: opts.cwd, env: opts.env, shell: false, stdio: 'inherit', signal: opts.signal }), opts.signal);
}

export async function versionOf(executable: string | undefined, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  if (!executable) return undefined;
  const result = await execSafe(executable, ['--version'], { env });
  return result.ok ? /\b(\d+\.\d+\.\d+)\b/.exec(result.stdout + result.stderr)?.[1] : undefined;
}
