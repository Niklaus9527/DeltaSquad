import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSafe } from './shared/process.js';
import { getInstallation, isDigest, isStableVersion, sessionProtocol, withInstallationLock, type Installation } from './installation.js';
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
    || !tag.startsWith('v') || !isStableVersion(tag.slice(1))) {
    throw new Error('Expected a stable DeltaSquad release tag (vX.Y.Z)');
  }
  return tag.slice(1);
}

async function verifiedArchive(version: string) {
  const base = `${releases}/download/v${version}`;
  const name = `deltasquad-${version}.tgz`;
  const sums = (await download(base + '/SHA256SUMS', 64 * 1024)).toString('utf8').split(/\r?\n/);
  const rows = sums.map(line => line.trim().split(/\s+/)).filter(fields => fields[1] === name);
  if (rows.length !== 1 || rows[0].length !== 2 || !isDigest(rows[0][0])) {
    throw new Error(`Missing, ambiguous or malformed SHA256SUMS entry for ${name}`);
  }
  const bytes = await download(base + '/' + name, 32 * 1024 * 1024);
  if (sha256(bytes) !== rows[0][0]) throw new Error('DeltaSquad checksum mismatch. Installation cancelled.');
  return bytes;
}

// Probe external processes before taking the installation lock. Only re-check local facts under it.
type Preflight = (installation: Installation, compatible: boolean) => Promise<() => { active: number; entry?: string }>;

function defer(error: unknown) {
  console.error('dsq: Update deferred. ' + escapeTerminalText(error instanceof Error ? error.message : String(error)));
  process.exitCode = 2;
}

async function install(installation: Installation, version: string, archive: Buffer, preflight: Preflight) {
  const { entry, prefix, version: current } = installation;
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
    // The marker is part of the verified tarball. Do not execute a candidate to ask about compatibility.
    const markers = packages[0].files.filter((f: { path: string }) => f.path.startsWith('assets/session-protocol-'));
    const compatible = markers.length === 1 && markers[0].path === sessionProtocol;
    let recheck;
    try { recheck = await preflight(installation, compatible); }
    catch (error) { return defer(error); }
    return await withInstallationLock(installation, async () => {
      let sessions;
      try { sessions = recheck(); }
      catch (error) { return defer(error); }
      try {
        const result = await npm(['install', '--global', '--prefix', prefix, '--ignore-scripts', '--engine-strict', '--no-audit', '--no-fund', file]);
        if (!result.ok) throw new Error(`npm install failed (exit ${result.code})`);
        getInstallation(entry, version);
        const probe = await execSafe(process.execPath, [entry, '--version'], { cwd });
        if (!probe.ok || probe.stdout.trim() !== version) throw new Error('Installed CLI version mismatch');
        return sessions.active;
      } catch (error) {
        const fallback = sessions.entry
          ? ` For sessions bound to this build only, the preserved CLI is ${escapeTerminalText(JSON.stringify(sessions.entry))}.`
          : '';
        throw new Error(`${error}.${fallback} To recover, reinstall the verified v${current} archive from ${releases}/tag/v${current} in the same npm prefix ${escapeTerminalText(JSON.stringify(prefix))}.`);
      }
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

export async function update(current: string, options: { check?: boolean }, preflight: Preflight) {
  if (!options.check && (process.env.DELTASQUAD_ROLE || process.env.DELTASQUAD_SESSION_DIR || process.env.DELTASQUAD_ROLE_CONTRACT
    || !process.stdin.isTTY || !process.stdout.isTTY)) {
    throw new Error('Run dsq update in a separate interactive terminal. Use dsq update --check to only check versions.');
  }
  const version = await latestVersion();
  const available = compareVersions(version, current) > 0;
  console.log(`DeltaSquad ${current} · latest stable ${version} · ${available ? 'update available' : 'no update needed'}`);
  if (!available || options.check) return;
  const installation = getInstallation(fileURLToPath(import.meta.url), current);
  if (!installation || installation.pinned) throw new Error('Update requires a regular global npm installation. For source builds, use your checkout.');
  console.log(`${releases}/tag/v${version}`);
  const active = await install(installation, version, await verifiedArchive(version), preflight);
  if (typeof active === 'number') {
    console.log(`Updated DeltaSquad to ${version}. New sessions will use ${version}.`);
    if (active) console.log(`Active sessions continuing on their original builds: ${active}.`);
  }
}
