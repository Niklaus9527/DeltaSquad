import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const root = process.cwd();
function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(item => item.isDirectory() ? files(path.join(dir, item.name)) : [path.join(dir, item.name)]);
}
function assertVendorBoundary(dir: string): void {
  for (const file of files(dir).filter(file => file.endsWith('.ts'))) {
    if (!path.relative(dir, file).startsWith(`adapters${path.sep}`)) {
      assert.doesNotMatch(readFileSync(file, 'utf8'), /agy|codex|claude|copilot/i, file);
    }
  }
}
test('M12 production count, line budget, vendor boundary, dependency direction and process safety', () => {
  const source = files('src').filter(file => file.endsWith('.ts'));
  assert.equal(source.length, 12);
  assertVendorBoundary('src');
  let lines = 0;
  for (const file of source) {
    const text = readFileSync(file, 'utf8');
    lines += text.trimEnd().split('\n').length;
    if (['config.ts', 'hc.ts'].includes(path.basename(file))) assert.doesNotMatch(text, /from ['"]\.\/(?:adapters|session|cli|setup|doctor)/, file);
    if (file.includes(`adapters${path.sep}`)) assert.doesNotMatch(text, /from ['"]\.\.\/(?:session|setup|doctor|cli)/, file);
    assert.doesNotMatch(text, /shell\s*:\s*true|(?<![.\w])(?:execSync|exec)\s*\(/, file);
    assert.doesNotMatch(text, /symlinkSync|agy-.*settings\.json/);
  }
  assert.ok(lines >= 950 && lines <= 1150, `Production lines: ${lines}`);
});
test('M12 npm package contract and clean replacement', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), ['@clack/prompts', 'commander']);
  assert.deepEqual(Object.keys(pkg.devDependencies).sort(), ['@types/node', 'tsup', 'typescript']);
  assert.equal(pkg.type, 'module'); assert.equal(pkg.engines.node, '>=20');
  assert.deepEqual(pkg.bin, { dsq: 'dist/cli.js', deltasquad: 'dist/cli.js' });
  assert.deepEqual(pkg.files, ['dist', 'assets']);
  for (const file of ['LICENSE', 'assets/roles/lead.md', 'assets/roles/builder.md', 'assets/roles/auditor.md']) assert.ok(existsSync(file), file);
  if (process.env.DELTASQUAD_RUN_DIR) {
    const run = path.resolve(process.env.DELTASQUAD_RUN_DIR), relative = path.relative(root, run);
    if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`)) assert.ok(existsSync(run), 'Active run preserved');
  }
  for (const dir of ['bin', 'lib', 'scripts', 'adapters', 'presets', 'roles', 'templates', 'docs', 'examples']) assert.ok(!existsSync(dir), dir);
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
test('M12 source imports form an acyclic graph and concrete adapters use only leaves', () => {
  const graph = new Map<string, string[]>();
  for (const file of files('src').filter(file => file.endsWith('.ts'))) {
    const imports = [...readFileSync(file, 'utf8').matchAll(/(?:from\s*|import\s*\()\s*['"]([^'"]+)['"]/g)].map(match => match[1]);
    if (file.startsWith(`src${path.sep}adapters${path.sep}`) && path.basename(file) !== 'index.ts') {
      assert.ok(imports.every(spec => spec.startsWith('node:') || ['../config.js', '../hc.js'].includes(spec)), `${file}: ${imports}`);
    }
    graph.set(path.resolve(file), imports.filter(spec => spec.startsWith('.')).map(spec => path.resolve(path.dirname(file), spec.replace(/\.js$/, '.ts'))));
  }
  const done = new Set<string>();
  function visit(file: string, stack: string[]): void {
    assert.ok(!stack.includes(file), `ESM import cycle: ${[...stack, file].join(' -> ')}`);
    if (done.has(file)) return;
    for (const target of graph.get(file) || []) visit(target, [...stack, file]);
    done.add(file);
  }
  for (const file of graph.keys()) visit(file, []);
});
test('M12 fresh ESM graphs support registry-first and each adapter-first import', () => {
  const names = ['index', 'agy', 'codex', 'claude', 'copilot', 'custom'];
  const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/adapters');
  for (const first of names) {
    const urls = [first, ...names.filter(name => name !== first)].map(name => pathToFileURL(path.join(dir, `${name}.js`)).href);
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `for(const url of ${JSON.stringify(urls)}) await import(url);`], { cwd: root, encoding: 'utf8', shell: false });
    assert.equal(result.status, 0, `${first} first: ${result.stderr || result.stdout}`);
  }
});
test('M12 shipped Markdown links resolve and source has no private paths or credentials', () => {
  const shipped = [...files('src'), ...files('assets'), ...['README.md', 'README.zh-CN.md', 'ARCHITECTURE.md', 'AGENTS.md']];
  for (const file of shipped) {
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
