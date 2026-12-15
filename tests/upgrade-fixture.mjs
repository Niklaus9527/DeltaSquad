import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveNpmCli } from './package-smoke.mjs';

const repo = path.resolve(import.meta.dirname, '..');
const read = file => readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const windows = process.platform === 'win32';
const metadata = json(path.join(repo, 'package.json'));
export const A = metadata.version;
export const B = '999.0.0';

export function stage(root, run) {
  const source = path.join(root, 'source');
  const prefix = path.join(root, 'npm prefix');
  const npm = resolveNpmCli();
  const src = path.join(source, 'dist/cli.js');
  // Bundle the locked production dependencies so the real npm invocations
  // require neither a registry nor the account's package cache.
  for (const [dir, dep] of Object.entries(json(path.join(repo, 'package-lock.json')).packages)) {
    if (dir && !dep.dev) cpSync(path.join(repo, dir), path.join(source, dir), { recursive: true });
  }
  const entry = read(path.join(repo, 'dist/cli.js'));
  function pack(version, mode) {
    for (const dir of ['assets', 'dist']) cpSync(path.join(repo, dir), path.join(source, dir), { recursive: true });
    if (mode === 'missing') rmSync(path.join(source, 'assets/session-protocol-v1.json'));
    if (mode === 'conflict') writeFileSync(path.join(source, 'assets/session-protocol-v2.json'), '{}');
    writeFileSync(path.join(source, 'package.json'), JSON.stringify({ ...metadata, bundleDependencies: true, version }));
    writeFileSync(src, entry.replace(`.version("${A}")`, `.version("${version}")`));
    for (const role of ['advisor', 'builder', 'reviewer']) {
      appendFileSync(path.join(source, 'assets/roles', role + '.md'), '\nfixture-' + version + '\n');
    }
    assert.equal(run([src, '--version']), version, 'Run npm run build before the upgrade test');
    const out = path.join(root, mode);
    mkdirSync(out);
    const [result] = JSON.parse(run([npm, 'pack', '--json', '--ignore-scripts', '--pack-destination', out], source));
    return path.join(out, result.filename);
  }
  const archive = pack(A, 'original');
  run([npm, 'install', '--global', '--prefix', prefix, '--ignore-scripts', '--no-audit', '--no-fund', archive]);
  const cli = path.join(prefix, windows ? '' : 'lib', 'node_modules/deltasquad/dist/cli.js');
  function release(mode) {
    const next = pack(B, mode);
    const hook = path.join(root, mode, 'local-release.mjs');
    writeFileSync(hook, `import { readFileSync } from 'node:fs';
    const name = ${JSON.stringify(path.basename(next))};
    const archive = readFileSync(${JSON.stringify(next)});
    globalThis.fetch = async url => {
      if (url.endsWith('/releases/latest')) return Response.json({tag_name:'v${B}',draft:false,prerelease:false});
      if (url.endsWith('/SHA256SUMS')) return new Response('${sha(readFileSync(next))}  ' + name);
      if (url.endsWith('/' + name)) return new Response(archive);
      throw Error('Unexpected release URL');
    };`);
    return pathToFileURL(hook).href;
  }
  return { cli, release };
}
