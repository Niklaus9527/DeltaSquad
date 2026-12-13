import * as p from '@clack/prompts';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { getAdapter, listAdapters, validateRoleConfig, type ModelOption } from './adapters/index.js';
import { configDir, loadPresets, resolveAssetsDir, roleIds, ROLE_DEFS, stateRoot, writeGlobalConfig, type AuthStatus, type GlobalConfig, type RoleId } from './config.js';
import { catalogReader, diagnostics } from './doctor.js';
import { execSafe, resolveExecutable } from './hc.js';

export type InterfaceMode = 'plain' | 'tui' | 'gui';
interface Artifact {
  kind: 'binary' | 'zip' | 'tar';
  source: string;
  integrity: string;
  member?: string;
  executable?: string;
  alias?: boolean;
}
interface Recipe {
  binary: string;
  version: string;
  minimumVersion: string;
  documentation: string;
  login: string;
  platforms: Record<string, Artifact>;
}
export interface Dependency {
  id: string;
  available: boolean;
  installable: boolean;
  installKind: 'core' | 'npm' | 'manual';
  authentication: AuthStatus;
  hint: string;
  login: string;
  documentation?: string;
  path?: string;
  detectedVersion?: string;
  package?: string;
  minimumNode?: number;
  recipe?: Recipe;
  artifact?: Artifact;
}

export function prependManagedBinPath(env = process.env): void {
  const root = stateRoot(env);
  const managed = [path.join(root, 'bin'), path.join(root, 'npm', ...(process.platform === 'win32' ? [] : ['bin']))];
  const key = Object.keys(env).find(name => name.toUpperCase() === 'PATH') || 'PATH';
  env[key] = [...new Set([...managed.filter(directory => existsSync(directory)), ...(env[key] || '').split(path.delimiter).filter(Boolean)])].join(path.delimiter);
}
export const applyToolPaths = prependManagedBinPath;

function coreRecipes(): Record<string, Recipe> {
  return JSON.parse(readFileSync(path.join(resolveAssetsDir(), 'install/core.json'), 'utf8'));
}
function compareVersions(left: string, right: string): number {
  const lhs = left.split('.').map(Number);
  const rhs = right.split('.').map(Number);
  return lhs[0] - rhs[0] || lhs[1] - rhs[1] || lhs[2] - rhs[2];
}
async function versionOf(executable: string | undefined, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  if (!executable) return undefined;
  const result = await execSafe(executable, ['--version'], { env });
  return result.ok ? /\b(\d+\.\d+\.\d+)\b/.exec(result.stdout + result.stderr)?.[1] : undefined;
}
export async function dependencyPlan(config: GlobalConfig, ui: InterfaceMode, env = process.env, platform = process.platform, arch = process.arch): Promise<Dependency[]> {
  if (!['plain', 'tui', 'gui'].includes(ui)) throw new Error(`Unsupported interface: ${ui}`);
  const recipes = coreRecipes();
  const plan: Dependency[] = [];
  for (const id of ui === 'tui' ? ['hc', 'herdr'] : ['hc']) {
    const recipe = recipes[id];
    const artifact = recipe.platforms[`${platform}-${arch}`];
    const executable = resolveExecutable(recipe.binary, env);
    const detectedVersion = await versionOf(executable, env);
    plan.push({
      id, recipe, artifact, installKind: 'core', installable: Boolean(artifact),
      available: Boolean(detectedVersion && compareVersions(detectedVersion, recipe.minimumVersion) >= 0),
      path: executable, detectedVersion, authentication: 'unknown',
      documentation: recipe.documentation, login: recipe.login,
      hint: artifact ? `Install ${recipe.version} from ${artifact.source}` : `No managed installer for ${platform}-${arch}; see ${recipe.documentation}`,
    });
  }
  if (ui === 'gui') {
    const desktop = '/Applications/Herdr.app/Contents/MacOS/Herdr';
    const found = resolveExecutable('herdr-app', env) || (platform === 'darwin' && existsSync(desktop) ? desktop : undefined);
    plan.push({
      id: 'herdr-app', installKind: 'manual', installable: false, available: Boolean(found), path: found,
      authentication: 'unknown', documentation: 'https://herdr.dev/download/',
      login: 'Open Herdr desktop app to grant host permissions',
      hint: `Install the official Herdr desktop app for ${platform}-${arch}: https://herdr.dev/download/`,
    });
  }
  const ids = [...new Set(roleIds.map(role => config.roles[role].cli))];
  for (const id of ids) {
    const adapter = getAdapter(id, env);
    const models = [...new Set(roleIds.filter(role => config.roles[role].cli === id).map(role => config.roles[role].model))];
    const checks = await Promise.all(models.map(model => adapter.checkBinary(model, env)));
    const available = checks.every(check => check.ok);
    const { install } = adapter;
    plan.push({
      id, available, installKind: install.kind, installable: install.kind === 'npm',
      path: checks.find(check => check.path)?.path,
      authentication: available ? await adapter.checkAuth(env) : 'unknown',
      package: install.package, minimumNode: install.minimumNode, hint: install.hint,
      login: install.login, documentation: install.docs,
    });
  }
  return plan;
}

function validateArtifact(artifact: Artifact): { algorithm: string; digest: Buffer } {
  if (!artifact || !['binary', 'zip', 'tar'].includes(artifact.kind) || new URL(artifact.source).protocol !== 'https:') throw new Error('Unverified installation source; HTTPS is required');
  const match = /^(sha256|sha512)-([a-zA-Z0-9+/]+={0,2})$/.exec(artifact.integrity);
  if (!match || Buffer.from(match[2], 'base64').length !== (match[1] === 'sha256' ? 32 : 64)) throw new Error('Unverified installer integrity');
  if (artifact.alias !== undefined && typeof artifact.alias !== 'boolean') throw new Error('Invalid installer alias');
  for (const relative of [artifact.member, artifact.executable].filter(value => value !== undefined)) {
    if (typeof relative !== 'string' || !relative || path.isAbsolute(relative) || path.win32.isAbsolute(relative)
      || relative.split(/[/\\]/).includes('..') || /[\0\r\n]/.test(relative)) throw new Error('Invalid installer file path');
  }
  return { algorithm: match[1], digest: Buffer.from(match[2], 'base64') };
}
async function download(source: string): Promise<Buffer> {
  let url = new URL(source);
  for (let redirects = 0; redirects <= 5; redirects++) {
    if (url.protocol !== 'https:') throw new Error('Installer source must use HTTPS');
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(60000) });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      if (!location) throw new Error('Installer redirect has no destination');
      url = new URL(location, url);
      continue;
    }
    if (!response.ok) throw new Error(`Installer download failed (${response.status})`);
    return Buffer.from(await response.arrayBuffer());
  }
  throw new Error('Too many installer redirects');
}
async function installCore(item: Dependency, env: NodeJS.ProcessEnv): Promise<void> {
  const { recipe, artifact } = item;
  if (!recipe || !artifact || !/^[a-z][a-z0-9.-]*$/i.test(recipe.binary)
    || !/^\d+\.\d+\.\d+$/.test(recipe.minimumVersion)) throw new Error(`Invalid installation recipe for ${item.id}`);
  const expected = validateArtifact(artifact);
  const data = await download(artifact.source);
  if (!createHash(expected.algorithm).update(data).digest().equals(expected.digest)) throw new Error(`Installer checksum mismatch for ${item.id}`);
  const root = path.join(stateRoot(env), 'bin');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const staging = path.join(root, `.tmp-${randomUUID()}`);
  mkdirSync(staging, { mode: 0o700 });
  try {
    const extracted = path.join(staging, 'extracted');
    mkdirSync(extracted);
    const binary = recipe.binary + (process.platform === 'win32' ? '.exe' : '');
    const payload = path.join(staging, artifact.kind === 'zip' ? 'payload.zip' : 'payload.tar.gz');
    if (artifact.kind === 'binary') writeFileSync(path.join(extracted, binary), data, { flag: 'wx', mode: 0o755 });
    else {
      writeFileSync(payload, data, { flag: 'wx', mode: 0o600 });
      const result = artifact.kind === 'zip'
        ? await execSafe('powershell.exe', ['-NoProfile', '-File', path.join(resolveAssetsDir(), 'install/expand.ps1'), '-Archive', payload, '-Destination', extracted], { env, timeout: 300000 })
        : await execSafe('tar', ['-xzf', payload, '-C', extracted, ...(artifact.member ? [artifact.member] : [])], { env, timeout: 300000 });
      if (!result.ok) throw new Error(`Installation failed for ${item.id}; see ${recipe.documentation}: ${result.stderr}`);
    }
    const installed = path.join(extracted, artifact.kind === 'binary' ? binary : artifact.executable || binary);
    if (!lstatSync(installed).isFile()) throw new Error(`Installer did not provide a regular executable for ${item.id}`);
    chmodSync(installed, 0o755);
    const version = await versionOf(installed, env);
    if (!version || compareVersions(version, recipe.minimumVersion) < 0) throw new Error(`${item.id} compatible version could not be verified; see ${recipe.documentation}`);
    if (process.platform === 'win32') {
      for (const entry of readdirSync(path.dirname(installed), { withFileTypes: true })) {
        if (entry.isFile() && /\.dll$/i.test(entry.name)) renameSync(path.join(path.dirname(installed), entry.name), path.join(root, entry.name));
      }
    }
    const target = path.join(root, binary);
    renameSync(installed, target);
    item.path = target;
    item.detectedVersion = version;
    item.available = true;
    prependManagedBinPath(env);
  } finally {
    // A concurrent successful install may already own the target. Only this staging directory is ours.
    rmSync(staging, { recursive: true, force: true });
  }
}
export async function installDependencies(plan: Dependency[], authorized: boolean, env = process.env): Promise<void> {
  if (authorized !== true) throw new Error('Dependency installation requires explicit authorization');
  for (const item of plan.filter(item => !item.available && item.installable)) {
    if (item.installKind === 'core') await installCore(item, env);
    else if (item.installKind === 'npm') {
      const minimum = item.minimumNode ?? 20;
      if (Number(process.versions.node.split('.')[0]) < minimum) throw new Error(`${item.id} requires Node.js ${minimum}+; upgrade Node.js before installing it`);
      if (!item.package || !/^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/.test(item.package)) throw new Error(`Invalid npm package for ${item.id}`);
      const npm = resolveExecutable('npm', env);
      if (!npm) throw new Error('npm is required; rerun the bootstrap to prepare Node.js and npm');
      const result = await execSafe(npm, ['install', '--global', '--prefix', path.join(stateRoot(env), 'npm'), '--no-audit', '--no-fund', item.package], { env, timeout: 300000 });
      if (!result.ok) throw new Error(`Installation failed for ${item.id}: ${result.stderr}; ${item.hint}`);
      prependManagedBinPath(env);
      const adapter = getAdapter(item.id, env);
      const check = await adapter.checkBinary('', env);
      if (!check.ok) throw new Error(`${item.id} installation could not be verified; ${item.hint}`);
      item.path = check.path;
      item.available = true;
      item.authentication = await adapter.checkAuth(env);
    }
  }
}

function answer<T>(value: T | symbol): T {
  if (p.isCancel(value)) {
    p.cancel('Setup cancelled.');
    throw new Error('Setup cancelled');
  }
  return value as T;
}
async function pickModel(id: string, role: RoleId, env: NodeJS.ProcessEnv, read: ReturnType<typeof catalogReader>): Promise<string> {
  const adapter = getAdapter(id, env);
  const spinner = p.spinner();
  spinner.start(`Discovering models for ${adapter.displayName}`);
  let models: ModelOption[] = [];
  try { models = await adapter.listModels(role, env, await read(adapter)); }
  catch { /* Model discovery is optional; allow a model ID or CLI default. */ }
  finally { spinner.stop('Model discovery complete'); }
  if (models.length) {
    const choice = answer(await p.select<number>({
      message: `${ROLE_DEFS[role].label} model`, maxItems: 8,
      options: [
        ...models.map((model, index) => ({ ...model, value: index })),
        { value: -1, label: 'Enter custom model ID...' },
        { value: -2, label: 'Use CLI default (empty)' },
      ],
    }));
    if (choice === -2) return '';
    if (choice >= 0) return models[choice].value;
  }
  return answer(await p.text({ message: `${ROLE_DEFS[role].label}: model ID or command (empty for CLI default)`, defaultValue: '' }));
}
export async function setup(options: { preset?: string; yes?: boolean; ui?: InterfaceMode; installDeps?: boolean } = {}, env = process.env): Promise<void> {
  if (options.ui !== undefined && !['plain', 'tui', 'gui'].includes(options.ui)) throw new Error(`Unsupported interface: ${options.ui}`);
  prependManagedBinPath(env);
  const presets = loadPresets();
  let readCatalog = catalogReader(env);
  let ui: InterfaceMode = options.ui ?? 'tui';
  let config: GlobalConfig;
  if (!options.yes) {
    p.intro('Δ DeltaSquad Setup');
    if (!options.ui) {
      const interfaces: { value: InterfaceMode; label: string; hint?: string }[] = [{ value: 'plain', label: 'Terminal' }];
      if (coreRecipes().herdr.platforms[`${process.platform}-${process.arch}`]) interfaces.unshift({ value: 'tui', label: 'Herdr TUI' });
      if (['darwin', 'linux', 'win32'].includes(process.platform)) interfaces.push({ value: 'gui', label: 'Herdr GUI', hint: 'Install the official desktop app: https://herdr.dev/download/' });
      ui = answer(await p.select<InterfaceMode>({ message: 'Interface', initialValue: interfaces[0].value, options: interfaces }));
    }
    if (ui === 'gui') p.note('Install the official Herdr desktop app and grant host permissions: https://herdr.dev/download/', 'Herdr GUI');
    const mode = answer(await p.select({
      message: 'Choose setup mode',
      options: [
        { value: 'preset', label: 'Use recommended preset (quick start)' },
        { value: 'custom', label: 'Custom per-role (α Lead → β Builder → γ Auditor)' },
      ],
    }));
    if (mode === 'preset') {
      const name = answer(await p.select({ message: 'Preset', initialValue: options.preset || presets[0].name, options: presets.map(item => ({ value: item.name, label: item.title, hint: item.description })) }));
      config = { version: 1, roles: structuredClone(presets.find(item => item.name === name)!.roles) };
    } else {
      config = { version: 1, roles: {} as GlobalConfig['roles'] };
      for (const role of roleIds) {
        const cli = answer(await p.select({
          message: `${ROLE_DEFS[role].label} adapter`,
          options: listAdapters(env).map(adapter => ({ value: adapter.id, label: adapter.displayName, hint: adapter.isolation })),
        }));
        const model = await pickModel(cli, role, env, readCatalog);
        config.roles[role] = { cli, model };
        validateRoleConfig(config.roles[role], env);
      }
    }
  } else {
    const preset = options.preset ? presets.find(item => item.name === options.preset) : presets[0];
    if (!preset) throw new Error(`Unknown preset: ${options.preset}`);
    config = { version: 1, roles: structuredClone(preset.roles) };
  }
  for (const role of roleIds) validateRoleConfig(config.roles[role], env);
  const plan = await dependencyPlan(config, ui, env);
  console.log(plan.map(item => `${item.id}: ${item.available ? `available${item.path ? ` at ${item.path}` : ''}` : 'missing'}; authentication ${item.authentication}\n  ${item.hint}\n  ${item.login}${item.documentation ? `\n  ${item.documentation}` : ''}`).join('\n'));
  const missingInstallable = plan.filter(item => !item.available && item.installable);
  let installError: Error | undefined;
  if (missingInstallable.length) {
    const approved = options.yes ? Boolean(options.installDeps) : answer(await p.confirm({ message: 'Install the missing tools listed above?' }));
    if (approved) {
      // Installation may change PATH before the final diagnostics run.
      readCatalog = catalogReader(env);
      try { await installDependencies(plan, true, env); }
      catch (error) {
        installError = new Error(`Installation incomplete: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
        if (!options.yes) console.error(installError.message);
      }
    }
  }
  writeGlobalConfig(config, env);
  const summary = (await diagnostics(config, env, readCatalog)).join('\n');
  if (options.yes) {
    console.log(`Δ DeltaSquad Setup\n${summary}\nSaved: ${configDir(env)}`);
    if (installError) throw installError;
  } else {
    p.note(summary, 'α Lead · β Builder · γ Auditor → Δ DeltaSquad');
    p.outro(`Saved: ${configDir(env)}`);
  }
}
