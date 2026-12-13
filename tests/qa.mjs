import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { smokeCandidate, verifyArtifact } from './package-smoke.mjs';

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
  }
}
function artifact() {
  assert.ok(process.env.DSQ_QA_TARBALL && path.isAbsolute(process.env.DSQ_QA_TARBALL), 'Set DSQ_QA_TARBALL to the absolute candidate tarball path');
  return process.env.DSQ_QA_TARBALL;
}
function bootstrap() {
  const directory = process.env.DSQ_QA_ARTIFACT_DIR || (process.env.DSQ_QA_TARBALL && path.dirname(process.env.DSQ_QA_TARBALL));
  if (directory) {
    const metadata = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
    process.env.DSQ_QA_TARBALL = path.join(directory, `${metadata.name}-${metadata.version}.tgz`);
    verifyArtifact(process.env.DSQ_QA_TARBALL);
    process.env.DSQ_QA_INSTALL_SH = path.join(directory, 'install.sh');
    process.env.DSQ_QA_INSTALL_PS1 = path.join(directory, 'install.ps1');
  }
  run(['--test', '--test-reporter=tap', process.platform === 'win32' ? 'tests/bootstrap-windows.test.mjs' : 'tests/bootstrap.test.mjs'], true);
}

if (name === 'package') {
  smokeCandidate(artifact());
} else if (name === 'bootstrap') {
  bootstrap();
} else if (['tui', 'gui', 'names', 'views'].includes(name)) {
  run(['tests/herdr-e2e.mjs', ...(name === 'tui' ? [] : ['--gui'])]);
} else if (name === 'release') {
  const tarball = artifact();
  verifyArtifact(tarball);
  const directory = path.dirname(tarball);
  const lines = readFileSync(path.join(directory, 'SHA256SUMS'), 'utf8').trim().split(/\r?\n/);
  for (const file of ['install.sh', 'install.ps1']) {
    const contents = readFileSync(path.join(directory, file));
    const digest = createHash('sha256').update(contents).digest('hex');
    assert.equal(lines.filter(line => line === `${digest}  ${file}`).length, 1, `Invalid ${file} checksum`);
    assert.doesNotMatch(contents.toString(), /@[A-Z0-9_]+@/, `Unexpanded ${file} token`);
  }
  smokeCandidate(tarball);
  bootstrap();
  console.log('Candidate attachment checks passed. Platform acceptance and signing evidence remain subject to Gate 3 review.');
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
