import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { candidatePath, smokeCandidate, verifyArtifact } from './package-smoke.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const name = process.argv[2];
const cases = ['package', 'bootstrap', 'setup', 'lazy-start', 'dispatch', 'tui', 'gui', 'names', 'views', 'retries', 'ownership', 'compatibility', 'release'];
assert.ok(cases.includes(name), `Choose a QA case: ${cases.join(', ')}`);

function run(args, requireTests = false) {
  const result = spawnSync(process.execPath, args, { cwd: root, env: process.env, encoding: 'utf8', shell: false, timeout: 300000, maxBuffer: 16 * 1024 * 1024 });
  process.stdout.write(result.stdout || '');
  process.stderr.write(result.stderr || '');
  assert.ifError(result.error);
  assert.equal(result.status, 0, `QA ${name} failed`);
  if (requireTests) {
    const passed = [...result.stdout.matchAll(/# pass (\d+)/g)].at(-1);
    assert.ok(passed && Number(passed[1]) > 0, `QA ${name} did not execute a passing test`);
    if (name === 'release') assert.match(result.stdout, /^# skipped 0$/m, 'Release bootstrap tests cannot skip cases');
  }
}
function bootstrap(tarball) {
  if (tarball) {
    const directory = path.dirname(tarball);
    process.env.DSQ_QA_TARBALL = tarball;
    process.env.DSQ_QA_INSTALL_SH = path.join(directory, 'install.sh');
    process.env.DSQ_QA_INSTALL_PS1 = path.join(directory, 'install.ps1');
  }
  run(['--test', '--test-reporter=tap', process.platform === 'win32' ? 'tests/bootstrap-windows.test.mjs' : 'tests/bootstrap.test.mjs'], true);
}

if (['package', 'release', 'bootstrap'].includes(name)) {
  const input = process.env.DSQ_QA_ARTIFACT_DIR || process.env.DSQ_QA_TARBALL;
  if (input || name !== 'bootstrap') assert.ok(input && path.isAbsolute(input), 'Set DSQ_QA_ARTIFACT_DIR or DSQ_QA_TARBALL to an absolute path');
  if (name === 'bootstrap') {
    const tarball = input && candidatePath(input);
    if (tarball) verifyArtifact(tarball, { release: true });
    bootstrap(tarball);
  } else {
    const result = smokeCandidate(input, { release: name === 'release' });
    if (name === 'release') bootstrap(result.tarball);
    console.log(JSON.stringify(result));
  }
} else if (['tui', 'gui', 'names', 'views'].includes(name)) {
  run(['tests/herdr-e2e.mjs', ...(name === 'tui' ? [] : ['--gui'])]);
} else {
  const output = mkdtempSync(path.join(tmpdir(), 'dsq-qa-'));
  try {
    run(['node_modules/typescript/lib/tsc.js', '-p', 'tsconfig.test.json', '--outDir', output]);
    writeFileSync(path.join(output, 'package.json'), '{"type":"module"}\n');
    cpSync(path.join(root, 'assets'), path.join(output, 'assets'), { recursive: true });
    for (const dependency of ['@clack', 'picocolors', 'sisteransi', 'commander']) {
      const installed = path.join(root, 'node_modules', dependency);
      if (existsSync(installed)) cpSync(installed, path.join(output, 'node_modules', dependency), { recursive: true });
    }
    const patterns = {
      'lazy-start': 'managed Advisor|persistent|startup|prewarm|session discovery',
      dispatch: 'dispatch|handoff|Reviewer|assignment',
      retries: 'concurrent|retry|unknown|late|partial|startup intent|response|restart|recreated|recovery',
      ownership: 'ownership|scoped stop|mismatch|legacy|collisions|writer|transfer',
    };
    const files = name === 'setup' ? ['install.test.js'] : name === 'compatibility'
      ? ['session.test.js', 'adapters.test.js', 'hc-e2e.test.js'] : ['session.test.js'];
    run(['--test', '--test-reporter=tap', ...(patterns[name] ? ['--test-name-pattern', patterns[name]] : []),
      ...files.map(file => path.join(output, 'tests', file))], true);
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
}
