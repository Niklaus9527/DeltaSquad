import {
  cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { withStateLock } from './shared/files.js';
import { roleIds } from './core/ports/agent.js';
import { resolveCommand } from './shared/process.js';
import { sha256 } from './shared/hash.js';
import { compareVersions, isInstallableNpmName } from './shared/validation.js';

export interface ExecutionBuild {
  installation: string;
  digest: string;
  version: string;
}
export interface Installation {
  prefix: string;
  entry: string;
  version: string;
  pinned?: ExecutionBuild;
}

const windows = process.platform === 'win32';
const storeName = '.deltasquad-runtimes';
const cli = path.join('dist', 'cli.js');
export const sessionProtocol = 'assets/session-protocol-v1.json';
export const isStableVersion = (v: unknown): v is string =>
  typeof v === 'string' && /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/.test(v);
export const isDigest = (v: unknown): v is string => typeof v === 'string' && /^[\da-f]{64}$/.test(v);
export function isExecutionBuild(value: unknown): value is ExecutionBuild {
  const build = value as ExecutionBuild | undefined;
  return !!build && isDigest(build.installation) && isDigest(build.digest) && isStableVersion(build.version);
}

function packageVersion(root: string): string {
  const file = path.join(root, 'package.json');
  if (!lstatSync(file).isFile()) throw new Error('Expected a regular package manifest');
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  if (manifest.name !== 'deltasquad' || !isStableVersion(manifest.version)) throw new Error('Invalid DeltaSquad package');
  return manifest.version;
}

// Use only the executing package, never the user's current directory, PATH or default npm prefix.
export function currentInstallation({ prefix }: Pick<Installation, 'prefix'>): Installation {
  const root = path.join(prefix, windows ? '' : 'lib', 'node_modules', 'deltasquad');
  const entry = path.join(root, cli);
  if (realpathSync(entry) !== entry) throw new Error('Unexpected global npm entry');
  for (const alias of ['dsq', 'deltasquad']) {
    const target = windows ? resolveCommand(path.join(prefix, alias + '.cmd'), []).args[0] : path.join(prefix, 'bin', alias);
    if (!target || realpathSync(target) !== entry) throw new Error(`Unexpected ${alias} launcher. Check your npm installation.`);
  }
  return { prefix, entry, version: packageVersion(root) };
}

export function getInstallation(entry: string, version: string): Installation | undefined {
  const root = path.dirname(path.dirname(entry));
  const parent = path.dirname(root);
  if (path.basename(parent) === storeName) {
    // The global entry may be absent while npm is replacing it.
    const prefix = path.dirname(parent);
    const pinned = { installation: sha256(prefix), version, digest: path.basename(root) };
    const installation = { prefix, version, entry, pinned };
    if (resolveBuild(installation, pinned) !== entry) throw new Error('Unexpected pinned entry');
    return installation;
  }
  if (path.basename(root) !== 'deltasquad' || path.basename(parent) !== 'node_modules') return;
  const installation = currentInstallation({ prefix: path.resolve(root, windows ? '../..' : '../../..') });
  if (installation.entry !== entry || installation.version !== version) {
    throw new Error('Installed package identity changed. Check dsq --version before retrying.');
  }
  return installation;
}

export function withInstallationLock<T>(installation: Installation, action: () => Promise<T>): Promise<T> {
  return withStateLock(path.join(installation.prefix, '.deltasquad-update.lock'), async () => {
    const active = getInstallation(installation.entry, installation.version);
    if (!active || active.pinned || active.prefix !== installation.prefix) throw new Error('Expected a global npm installation');
    return action();
  });
}

// Hash the complete tree, including filenames. Do not follow links or accept special files.
function digestTree(root: string): string {
  const rows: string[][] = [];
  function visit(dir: string) {
    for (const item of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1)) {
      const file = path.join(dir, item.name);
      if (item.isDirectory()) visit(file);
      else if (item.isFile()) rows.push([path.relative(root, file), sha256(readFileSync(file))]);
      else throw new Error('Expected only regular files and directories in the DeltaSquad package');
    }
  }
  visit(root);
  return sha256(JSON.stringify(rows));
}

// A copy must not fall back to dependencies outside the package when an update removes the original.
function checkContents(root: string, version: string) {
  const required = [cli, sessionProtocol, ...roleIds.map(role => `assets/roles/${role}.md`)];
  // Earlier builds kept dispatch instructions in the Advisor contract.
  if (compareVersions(version, '0.14.0') >= 0) required.push('assets/guides/dispatch.md');
  if (packageVersion(root) !== version || !required.every(file => lstatSync(path.join(root, file), { throwIfNoEntry: false })?.isFile())) {
    throw new Error('Incomplete DeltaSquad package');
  }
  const packages = new Set([path.join(root, 'package.json')]);
  for (const file of packages) {
    const manifest = JSON.parse(readFileSync(file, 'utf8'));
    const require = createRequire(file);
    for (const dep of Object.keys(manifest.dependencies ?? {})) {
      if (!isInstallableNpmName(dep)) throw new Error('Invalid runtime dependency');
      const dir = require.resolve.paths(dep)?.find(base => base.startsWith(root + path.sep)
        && lstatSync(path.join(base, dep, 'package.json'), { throwIfNoEntry: false })?.isFile());
      if (!dir || !require.resolve(dep).startsWith(root + path.sep)) throw new Error(`Missing runtime dependency: ${dep}`);
      packages.add(path.join(dir, dep, 'package.json'));
    }
  }
}

// State supplies an identity, never an executable path.
export function resolveBuild({ prefix }: Installation, build: ExecutionBuild): string {
  if (!isExecutionBuild(build) || build.installation !== sha256(prefix)) throw new Error('Invalid build or different DeltaSquad installation');
  const root = path.join(prefix, storeName, build.digest);
  try {
    if (realpathSync(root) !== root || digestTree(root) !== build.digest) throw new Error('Package integrity mismatch');
    checkContents(root, build.version);
    return path.join(root, cli);
  } catch (error) {
    throw new Error(`Cannot use pinned DeltaSquad ${build.version} in ${root}: ${error}`);
  }
}

// The caller holds the installation lock until the session binding has been published.
export function pinBuild(installation: Installation): ExecutionBuild {
  const { prefix, version, entry } = installation;
  const source = path.dirname(path.dirname(entry));
  const store = path.join(prefix, storeName);
  mkdirSync(store, { recursive: true, mode: 0o700 });
  if (realpathSync(store) !== store) throw new Error('Redirected DeltaSquad runtime directory');
  const build = { installation: sha256(prefix), version, digest: digestTree(source) };
  const destination = path.join(store, build.digest);
  if (lstatSync(destination, { throwIfNoEntry: false })) {
    resolveBuild(installation, build);
  } else {
    const staging = mkdtempSync(path.join(store, '.prepare-'));
    try {
      cpSync(source, staging, { recursive: true, verbatimSymlinks: true });
      if (digestTree(staging) !== build.digest) throw new Error('DeltaSquad package changed while preparing a runtime');
      checkContents(staging, version);
      renameSync(staging, destination);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }
  return build;
}
