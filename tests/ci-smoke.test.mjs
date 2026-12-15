import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolveEntry, resolveNpmCli, verifyArtifact } from './package-smoke.mjs';

const metadata = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('Windows npm entries resolve only to the verified installed CLI', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsq-shim-proof-'));
  try {
    const cli = path.join(root, 'node_modules/deltasquad/dist/cli.js');
    mkdirSync(path.dirname(cli), { recursive: true });
    writeFileSync(cli, 'process.exit(0);');
    for (const alias of ['dsq', 'deltasquad']) {
      const wrapper = path.join(root, `${alias}.cmd`);
      writeFileSync(wrapper, '@echo off\r\n"%_prog%" "%dp0%\\node_modules\\deltasquad\\dist\\cli.js" %*\r\n');
      assert.deepEqual(resolveEntry(wrapper, cli, 'win32'), { binary: process.execPath, args: [cli] });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Windows wrapper ambiguity, unsupported syntax and changed target fail closed', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsq-shim-deny-'));
  try {
    const cli = path.join(root, 'cli.js');
    const other = path.join(root, 'other.js');
    const wrapper = path.join(root, 'dsq.cmd');
    writeFileSync(cli, 'process.exit(0);');
    writeFileSync(other, 'process.exit(1);');
    for (const content of [
      'echo arbitrary batch',
      '"%dp0%cli.js" %*\r\n"%dp0%other.js" %*',
      '"%dp0%other.js" %*',
      '"%dp0%%UNSAFE%cli.js" %*',
    ]) {
      writeFileSync(wrapper, content);
      assert.throws(() => resolveEntry(wrapper, cli, 'win32'));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('candidate checksum rejects changed package contents and duplicate evidence', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsq-digest-proof-'));
  try {
    const name = `${metadata.name}-${metadata.version}.tgz`;
    const tarball = path.join(root, name);
    writeFileSync(tarball, 'candidate');
    const digest = createHash('sha256').update('candidate').digest('hex');
    const line = `${digest}  ${name}\n`;
    writeFileSync(path.join(root, 'SHA256SUMS'), line);
    assert.equal(verifyArtifact(tarball), digest);
    writeFileSync(tarball, 'changed');
    assert.throws(() => verifyArtifact(tarball), /checksum/);
    writeFileSync(tarball, 'candidate');
    writeFileSync(path.join(root, 'SHA256SUMS'), line + line);
    assert.throws(() => verifyArtifact(tarball), /checksum/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('release QA resolves the versioned package and rejects either installer before installing', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsq-qa-release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = [`${metadata.name}-${metadata.version}.tgz`, 'install.sh', 'install.ps1'];
  const digest = createHash('sha256').update('fixture').digest('hex');
  writeFileSync(path.join(root, 'SHA256SUMS'), files.map(name => `${digest}  ${name}\n`).join(''));
  for (const name of files) writeFileSync(path.join(root, name), 'fixture');
  for (const name of files.slice(1)) {
    writeFileSync(path.join(root, name), 'changed');
    const result = spawnSync(process.execPath, ['tests/qa.mjs', 'release'], {
      env: { ...process.env, DSQ_QA_ARTIFACT_DIR: root, npm_config_offline: 'true' }, encoding: 'utf8', shell: false,
    });
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(`${name} checksum`), result.stderr);
    writeFileSync(path.join(root, name), 'fixture');
  }
});

for (const failure of ['', 'pack', 'install']) {
  test(`roundtrip cleans only its own directories after ${failure ? failure + ' failure' : 'success'}`, t => {
    const root = mkdtempSync(path.join(tmpdir(), 'dsq-roundtrip-test-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const scratch = path.join(root, 'tmp');
    mkdirSync(scratch);
    writeFileSync(path.join(scratch, 'keep'), 'untouched');
    // Exercise real npm offline with a dependency-free package that runs the built CLI.
    const { name, version, bin } = metadata;
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name, version, bin, files: ['assets', 'dist'] }));
    cpSync(new URL('../assets', import.meta.url), path.join(root, 'assets'), { recursive: true });
    cpSync(new URL('package-smoke.mjs', import.meta.url), path.join(root, 'tests/package-smoke.mjs'));
    mkdirSync(path.join(root, 'dist'));
    const cli = path.resolve('dist/cli.js');
    writeFileSync(path.join(root, 'dist/cli.js'), `#!/usr/bin/env node
      const result = require('node:child_process').spawnSync(process.execPath,
        [${JSON.stringify(cli)}, ...process.argv.slice(2)], { stdio: 'inherit', shell: false });
      process.exitCode = result.status ?? 1;
    `);
    const npm = path.join(root, 'npm-cli.js');
    writeFileSync(npm, `
      if (process.argv[2] === ${JSON.stringify(failure)}) throw new Error('simulated ${failure} failure');
      require(${JSON.stringify(resolveNpmCli())});
    `);
    const result = spawnSync(process.execPath, ['tests/package-smoke.mjs', '--roundtrip'], {
      cwd: root, encoding: 'utf8', shell: false, timeout: 60000,
      env: { ...process.env, TMPDIR: scratch, TMP: scratch, TEMP: scratch, NODE_DISABLE_COMPILE_CACHE: '1',
        npm_execpath: npm, npm_config_offline: 'true' },
    });
    assert.deepEqual(readdirSync(scratch), ['keep']);
    assert.equal(result.status, failure ? 1 : 0, result.stderr);
    if (failure) {
      assert.ok(result.stderr.includes(`simulated ${failure} failure`), result.stderr);
      assert.equal(result.stdout, '');
    } else {
      const summary = JSON.parse(result.stdout);
      assert.deepEqual([summary.version, summary.passed, summary.failed, summary.skipped], [version, 6, 0, 0]);
    }
  });
}

function workflow(name) {
  return readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
}
const pr = workflow('pr');
const release = workflow('ci');

function requireOrder(text, steps) {
  let start = 0;
  for (const step of steps) {
    const index = text.indexOf(step, start);
    assert.ok(index >= 0, 'Missing or misplaced CI step ' + step);
    start = index + step.length;
  }
}

test('CI runs only on PRs or manual dispatch with pinned actions and a verified checkout', () => {
  assert.match(pr, /^on:\n  pull_request:\n    branches: \[main\]\n\n/m);
  assert.match(release, /^on:\n  workflow_dispatch:\n\n/m);
  assert.ok(pr.includes('group: pr-${{ github.event.pull_request.number }}'));
  assert.ok(pr.includes('cancel-in-progress: true'));
  assert.doesNotMatch(release, /^concurrency:/m);
  for (const text of [pr, release]) {
    assert.match(text, /^permissions:\n  contents: read\n\n/m);
    assert.doesNotMatch(text, /^ +(permissions|continue-on-error):|macos-|self-hosted/m);
    for (const [, action] of text.matchAll(/uses: (\S+)/g)) assert.match(action, /^actions\/[\w-]+@[a-f0-9]{40}$/);
    requireOrder(text, ['actions/checkout@', 'persist-credentials: false', 'test "$(git rev-parse HEAD)" = "$GITHUB_SHA"',
      'actions/setup-node@', "node-version: '24'"]);
  }
});

test('PRs run the compiled suite once per OS and require real Core and TUI on Linux', () => {
  assert.ok(pr.includes('os: [ubuntu-latest, windows-latest]'));
  assert.ok(pr.includes('runs-on: ${{ matrix.os }}'));
  assert.ok(pr.includes('fail-fast: false'));
  assert.doesNotMatch(pr, /--pack |candidate-package|npm run qa -- release|run: npm test/);
  requireOrder(pr, ['npm ci', 'npm run typecheck', 'npm run build', 'tsc.js -p tsconfig.test.json',
    "if: runner.os == 'Linux'", 'node tests/prepare-core.mjs',
    "DELTASQUAD_REQUIRE_REAL_HC: ${{ runner.os == 'Linux' && '1' || '0' }}", 'node tests/run-compiled.mjs',
    'node --test tests/ci-smoke.test.mjs', "if: runner.os == 'Linux'", 'node tests/upgrade-continuity.mjs', "if: runner.os == 'Linux'", 'npm run qa -- tui', 'name: herdr-e2e-evidence']);
});

test('manual checks pack once, reserve candidates for main and verify the same archive on Windows', () => {
  assert.ok(release.includes("github.ref == 'refs/heads/main' && 'candidate-package' || 'preview-package'"));
  assert.equal(release.match(/--pack /g)?.length, 1);
  assert.doesNotMatch(release, /skip-decompress: true|digest-mismatch: (warn|ignore)|run-compiled|run: npm test/);
  requireOrder(release, ['runs-on: ubuntu-latest', 'npm ci', 'npm run build', '--pack "$RUNNER_TEMP/dsq-package"',
    '&verify', 'DSQ_QA_ARTIFACT_DIR: ${{ runner.temp }}/dsq-package', 'npm run qa -- release',
    'actions/upload-artifact@', 'name: ${{ env.PACKAGE_ARTIFACT }}', 'if-no-files-found: error',
    'needs: package', 'runs-on: windows-latest', '*checkout', '*identity', '*node', 'actions/download-artifact@',
    'name: ${{ env.PACKAGE_ARTIFACT }}', 'path: ${{ runner.temp }}/dsq-package', '*verify']);
});
