import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import ts from 'typescript';

const root = process.cwd();
function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(item => item.isDirectory() ? files(path.join(dir, item.name)) : [path.join(dir, item.name)]);
}
function assertVendorBoundary(dir: string): void {
  for (const file of files(dir).filter(file => file.endsWith('.ts'))) {
    if (!path.relative(dir, file).startsWith(`adapters${path.sep}`)) {
      assert.doesNotMatch(readFileSync(file, 'utf8'), /agy|codex|claude|copilot|herdr/i, file);
    }
  }
}
test('M12 production modules respect vendor boundaries and process safety', () => {
  const source = files('src').filter(file => file.endsWith('.ts'));
  assert.ok(source.includes(path.join('src', 'cli.ts')), 'Missing CLI entrypoint');
  assertVendorBoundary('src');
  for (const file of source) {
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /shell\s*:\s*true|(?<![.\w])(?:execSync|exec)\s*\(/, file);
    assert.doesNotMatch(text, /symlinkSync|agy-.*settings\.json/);
  }
});
test('M12 npm package contract and clean replacement', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), ['@clack/prompts', 'commander']);
  assert.deepEqual(Object.keys(pkg.devDependencies).sort(), ['@types/node', 'tsup', 'typescript']);
  assert.equal(pkg.type, 'module'); assert.equal(pkg.engines.node, '>=24');
  assert.ok(readFileSync('assets/install/install.sh', 'utf8').includes('>= 24 ?'));
  assert.ok(readFileSync('assets/install/install.ps1', 'utf8').includes('-ge 24'));
  assert.deepEqual(pkg.bin, { dsq: 'dist/cli.js', deltasquad: 'dist/cli.js' });
  assert.deepEqual(pkg.files, ['dist', 'assets']);
  for (const file of ['LICENSE', 'assets/roles/advisor.md', 'assets/roles/builder.md', 'assets/roles/reviewer.md']) assert.ok(existsSync(file), file);
  assert.ok(existsSync('assets/install/core.json'));
  assert.equal(existsSync('assets/install/components.json'), false);
  assert.doesNotMatch(readFileSync('assets/install/core.json', 'utf8'), /agy|codex|claude|copilot/i);
  assert.deepEqual(readdirSync(root).filter(file => /^deltasquad-.*\.tgz$/.test(file)), [], 'Release tarballs belong outside the workspace root');
  if (process.env.DELTASQUAD_RUN_DIR) {
    const run = path.resolve(process.env.DELTASQUAD_RUN_DIR), relative = path.relative(root, run);
    if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`)) assert.ok(existsSync(run), 'Active run preserved');
  }
  for (const dir of ['bin', 'lib', 'scripts', 'adapters', 'presets', 'roles', 'templates', 'examples']) assert.ok(!existsSync(dir), dir);
  assert.match(readFileSync('.gitignore', 'utf8'), /^\.workflow\/$/m);
  assert.match(readFileSync('dist/cli.js', 'utf8'), /^#!\/usr\/bin\/env node\n/);
});
test('M12 nested core vendor guard rejects identifiers and permits adapter identifiers', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsq-vendor-guard-'));
  try {
    mkdirSync(path.join(dir, 'core'), { recursive: true });
    mkdirSync(path.join(dir, 'adapters', 'nested'), { recursive: true });
    const nested = path.join(dir, 'core', 'example.ts');
    writeFileSync(nested, 'export const selectedCodexAdapter = true;');
    assert.throws(() => assertVendorBoundary(dir), {
      name: 'AssertionError', message: nested, actual: 'export const selectedCodexAdapter = true;',
    });
    writeFileSync(nested, 'export const selectedAdapter = true;');
    writeFileSync(path.join(dir, 'adapters', 'nested', 'example.ts'), 'export const codex = true;');
    assert.doesNotThrow(() => assertVendorBoundary(dir));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
const registry = 'adapters/agent/index.ts';
const isUtility = (id: string) => id === 'config.ts' || id.startsWith('shared/');
const isCore = (id: string) => id.startsWith('core/');

function allowedDependency(from: string, to: string): boolean {
  if (from.startsWith('control/') && to.startsWith('cli/')) return false;
  if (isCore(from)) return isCore(to);
  if (isCore(to) || isUtility(to)) return true;
  if (isUtility(from)) return false;
  if (from.startsWith('session/') && to === 'dispatch.ts') return false;
  if (!from.startsWith('adapters/')) return !to.startsWith('adapters/') || to === registry || to === 'adapters/host/index.ts';
  const [, family, name] = from.split('/');
  const root = 'adapters/' + family + '/';
  if (!to.startsWith(root) || to === root + 'index.ts') return false;
  return from === root + 'index.ts' || to.startsWith(root + 'shared/') || to.startsWith(root + name.replace(/\.ts$/, '') + '/');
}

function assertModuleGraph(dir: string): void {
  const graph = new Map<string, string[]>();
  for (const file of files(dir).filter(file => file.endsWith('.ts'))) {
    const id = path.relative(dir, file).split(path.sep).join('/');
    const imports = ts.preProcessFile(readFileSync(file, 'utf8')).importedFiles;
    const dependencies: string[] = [];
    for (const { fileName: spec } of imports) {
      if (spec.startsWith('node:')) { assert.ok(!isCore(id), id + ' imports ' + spec); continue; }
      if (!spec.startsWith('.')) {
        assert.ok(!isUtility(id) && !isCore(id) && !id.startsWith('adapters/'), `${id} imports ${spec}`);
        continue;
      }
      const target = path.posix.join(path.posix.dirname(id), spec.replace(/\.js$/, '.ts'));
      assert.ok(allowedDependency(id, target), `${id} imports ${target}`);
      dependencies.push(target);
    }
    graph.set(id, dependencies);
  }
  const done = new Set<string>();
  function visit(file: string, stack: string[]): void {
    assert.ok(!stack.includes(file), `ESM import cycle: ${[...stack, file].join(' -> ')}`);
    if (done.has(file)) return;
    for (const target of graph.get(file) || []) visit(target, [...stack, file]);
    done.add(file);
  }
  for (const file of graph.keys()) visit(file, []);
}
test('M12 source imports form an acyclic graph and adapters depend only on utilities and shared helpers', () => {
  assertModuleGraph('src');
});
test('the core and adapters cannot reach concrete implementations or orchestration', () => {
  for (const target of ['session.ts', 'config.ts', 'cli.ts', registry, 'adapters/host/index.ts']) {
    assert.equal(allowedDependency('core/progress.ts', target), false);
  }
  assert.equal(allowedDependency('control/status.ts', 'cli/status.ts'), false);
  assert.equal(allowedDependency('session.ts', 'adapters/host/herdr/client.ts'), false);
  assert.equal(allowedDependency('adapters/agent/custom.ts', 'adapters/host/index.ts'), false);
  assert.equal(allowedDependency('adapters/host/herdr/client.ts', registry), false);
  assert.equal(allowedDependency('session.ts', 'adapters/host/index.ts'), true);
});
test('M12 nested adapter helpers can be shared without importing orchestration or the registry', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsq-modules-'));
  try {
    const shared = path.join(dir, 'adapters', 'agent', 'shared');
    mkdirSync(shared, { recursive: true });
    const entry = path.join(dir, registry);
    const helper = path.join(shared, 'index.ts');
    writeFileSync(path.join(dir, 'config.ts'), 'export const value = 1;');
    writeFileSync(entry, "import '../../session.js';");
    assert.throws(() => assertModuleGraph(dir), /imports session\.ts/);
    writeFileSync(entry, "export * from './example.js';");
    mkdirSync(path.join(dir, 'adapters', 'agent', 'example'));
    writeFileSync(path.join(dir, 'adapters', 'agent', 'example.ts'), "export * from './example/options.js';");
    writeFileSync(path.join(dir, 'adapters', 'agent', 'example', 'options.ts'), "export { value } from '../shared/index.js';");
    writeFileSync(helper, "export { value } from '../../../config.js';");
    assert.doesNotThrow(() => assertModuleGraph(dir));
    writeFileSync(helper, "import '../../../session.js';");
    assert.throws(() => assertModuleGraph(dir), /imports session\.ts/);
    writeFileSync(helper, "import('../index.js');");
    assert.throws(() => assertModuleGraph(dir), /imports adapters\/agent\/index\.ts/);
    writeFileSync(helper, "import './other.js';");
    writeFileSync(path.join(shared, 'other.ts'), "import './index.js';");
    assert.throws(() => assertModuleGraph(dir), /ESM import cycle/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('M12 fresh ESM graphs support registry-first and each adapter-first import', () => {
  const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/adapters');
  const modules = files(dir).filter(file => file.endsWith('.js')).map(file => pathToFileURL(file).href);
  for (const family of ['agent', 'host']) assert.ok(modules.includes(pathToFileURL(path.join(dir, family, 'index.js')).href));
  for (const first of modules) {
    const urls = [first, ...modules.filter(url => url !== first)];
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `for(const url of ${JSON.stringify(urls)}) await import(url);`], { cwd: root, encoding: 'utf8', shell: false });
    assert.equal(result.status, 0, `${first} first: ${result.stderr || result.stdout}`);
  }
});
test('M12 documentation links resolve and source and guides have no private paths or credentials', () => {
  const guides = ['README.md', 'README.zh-CN.md', 'ARCHITECTURE.md', 'CONTRIBUTING.md', 'AGENTS.md',
    ...files('docs').filter(file => file.endsWith('.md'))];
  for (const file of [...files('src'), ...files('assets'), ...guides]) {
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /\/Users\/|\/home\/[a-z][\w-]+\/|(?:sk|ghp|github_pat)-[a-z0-9]{20,}/i, file);
    if (!file.endsWith('.md')) continue;
    for (const match of text.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
      const target = match[1].split('#')[0];
      if (!target || /^[a-z]+:/i.test(target)) continue;
      assert.ok(existsSync(path.resolve(root, path.dirname(file), target)), `${file}: ${target}`);
    }
  }
});
