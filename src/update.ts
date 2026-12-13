import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { withStateLock } from './config.js';
import { execSafe, resolveCommand } from './hc.js';
import { sha256 } from './shared/hash.js';
import { compareVersions, escapeTerminalText } from './shared/validation.js';

const repo = 'Niklaus9527/DeltaSquad';
const releases = `https://github.com/${repo}/releases`;

async function download(url: string, limit: number): Promise<Buffer> {
  const signal = AbortSignal.timeout(30000);
  const request = (target: string) => fetch(target, { redirect: 'manual', signal, headers: { 'User-Agent': 'DeltaSquad' } });
  let response = await request(url);
  // Release assets use a short-lived signed URL. Never use a download URL from release metadata.
  if (response.status === 302 && url.startsWith(releases + '/download/')) {
    await response.body?.cancel();
    const location = new URL(response.headers.get('location') ?? '');
    if (location.origin !== 'https://release-assets.githubusercontent.com' && location.origin !== 'https://objects.githubusercontent.com') {
      throw new Error('Unexpected release download host');
    }
    response = await request(location.href);
  }
  if (!response.ok || !response.body) throw new Error(`Release download failed (HTTP ${response.status}): ${url}`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    if ((size += chunk.length) > limit) throw new Error('Release response is too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function latestVersion(): Promise<string> {
  const metadata = await download(`https://api.github.com/repos/${repo}/releases/latest`, 1024 * 1024);
  const release = JSON.parse(metadata.toString('utf8'));
  const tag = release?.tag_name;
  if (release?.draft !== false || release.prerelease !== false || typeof tag !== 'string'
    || !/^v(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/.test(tag)) {
    throw new Error('Expected a stable DeltaSquad release tag (vX.Y.Z)');
  }
  return tag.slice(1);
}

async function verifiedArchive(version: string) {
  const base = `${releases}/download/v${version}`;
  const name = `deltasquad-${version}.tgz`;
  const sums = (await download(base + '/SHA256SUMS', 64 * 1024)).toString('utf8').split(/\r?\n/);
  const rows = sums.map(line => line.trim().split(/\s+/)).filter(fields => fields[1] === name);
  if (rows.length !== 1 || rows[0].length !== 2 || !/^[\da-f]{64}$/.test(rows[0][0])) {
    throw new Error(`Missing, ambiguous or malformed SHA256SUMS entry for ${name}`);
  }
  const bytes = await download(base + '/' + name, 32 * 1024 * 1024);
  if (sha256(bytes) !== rows[0][0]) throw new Error('DeltaSquad checksum mismatch. Installation cancelled.');
  return bytes;
}

// Locate the package that is actually executing, independent of PATH and the current npm default.
function installedPrefix(entry: string, version: string): string {
  const windows = process.platform === 'win32';
  const root = path.dirname(path.dirname(entry));
  const prefix = path.resolve(root, windows ? '../..' : '../../..');
  const expected = path.join(prefix, windows ? '' : 'lib', 'node_modules', 'deltasquad');
  if (entry !== path.join(expected, 'dist', 'cli.js') || realpathSync(entry) !== entry) {
    throw new Error('Update requires a regular global npm installation. For source builds, use your checkout.');
  }
  const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  if (manifest.name !== 'deltasquad' || manifest.version !== version) throw new Error('Installed package identity changed. Check dsq --version before retrying.');
  for (const alias of ['dsq', 'deltasquad']) {
    const target = windows ? resolveCommand(path.join(prefix, alias + '.cmd'), []).args[0] : path.join(prefix, 'bin', alias);
    if (!target || realpathSync(target) !== entry) throw new Error(`Unexpected ${alias} launcher. Check your npm installation.`);
  }
  return prefix;
}

async function install(entry: string, prefix: string, current: string, version: string, archive: Buffer) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'dsq-update-'));
  try {
    const file = path.join(cwd, `deltasquad-${version}.tgz`);
    writeFileSync(file, archive, { flag: 'wx', mode: 0o600 });
    const npmCli = path.resolve(path.dirname(process.execPath), process.platform === 'win32' ? '' : '../lib', 'node_modules/npm/bin/npm-cli.js');
    const bundled = existsSync(npmCli);
    const npm = (args: string[]) => execSafe(bundled ? process.execPath : 'npm', bundled ? [npmCli, ...args] : args, { cwd, timeout: 180000 });
    // A release can contain a correctly hashed archive under the wrong filename.
    const info = await npm(['pack', '--dry-run', '--json', '--offline', '--ignore-scripts', file]);
    const packages = info.ok && JSON.parse(info.stdout);
    if (!Array.isArray(packages) || packages.length !== 1 || packages[0]?.name !== 'deltasquad'
      || packages[0].version !== version || !packages[0].files?.some((f: { path: string }) => f.path === 'dist/cli.js')) {
      throw new Error('Invalid DeltaSquad archive or unexpected package version. Installation cancelled.');
    }
    await withStateLock(path.join(prefix, '.deltasquad-update.lock'), async () => {
      installedPrefix(entry, current);
      try {
        const result = await npm(['install', '--global', '--prefix', prefix, '--ignore-scripts', '--engine-strict', '--no-audit', '--no-fund', file]);
        if (!result.ok) throw new Error(`npm install failed (exit ${result.code})`);
        installedPrefix(entry, version);
        const probe = await execSafe(process.execPath, [entry, '--version'], { cwd });
        if (!probe.ok || probe.stdout.trim() !== version) throw new Error('Installed CLI version mismatch');
      } catch (error) {
        throw new Error(`${error}. To recover, reinstall the verified v${current} archive from ${releases}/tag/v${current} in the same npm prefix ${escapeTerminalText(JSON.stringify(prefix))}.`);
      }
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

export async function update(current: string, options: { check?: boolean }) {
  if (!options.check && (process.env.DELTASQUAD_ROLE || process.env.DELTASQUAD_SESSION_DIR || process.env.DELTASQUAD_ROLE_CONTRACT
    || !process.stdin.isTTY || !process.stdout.isTTY)) {
    throw new Error('Run dsq update in a separate interactive terminal. Use dsq update --check to only check versions.');
  }
  const version = await latestVersion();
  const available = compareVersions(version, current) > 0;
  console.log(`DeltaSquad ${current} · latest stable ${version} · ${available ? 'update available' : 'no update needed'}`);
  if (!available || options.check) return;
  const entry = fileURLToPath(import.meta.url);
  const prefix = installedPrefix(entry, current);
  console.log(`${releases}/tag/v${version}\nFinish assignments and stop active roles before updating. Settings and sessions stay in place.`);
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await prompt.question(`Type UPDATE to install v${version} in ${escapeTerminalText(JSON.stringify(prefix))}: `);
    if (answer.trim() !== 'UPDATE') return console.log('Update cancelled.');
  } finally { prompt.close(); }
  await install(entry, prefix, current, version, await verifiedArchive(version));
  console.log(`Updated DeltaSquad to ${version}. Run dsq --version and dsq doctor in your usual terminal.`);
}
