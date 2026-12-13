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
    const cli = new URL('../dist/cli.js', import.meta.url).href;
    writeFileSync(path.join(root, 'dist/cli.js'), `#!/usr/bin/env node\nimport(${JSON.stringify(cli)});\n`);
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

const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const jobs = Object.fromEntries(workflow.split('\njobs:\n')[1].split(/^  (?=[\w-]+:\n)/m).slice(1).map(block => {
  const end = block.indexOf(':');
  return [block.slice(0, end), block.slice(end + 1)];
}));

test('CI isolates main and manual runs, cancels only superseded PRs and checks each checkout SHA', () => {
  assert.match(workflow, /^permissions:\n  contents: read\n\n/m);
  assert.doesNotMatch(workflow, /^ +(permissions|continue-on-error):/m);
  assert.ok(workflow.includes('group: ci-${{ github.event_name }}-${{ github.event.pull_request.number || github.run_id }}'));
  assert.ok(workflow.includes("cancel-in-progress: ${{ github.event_name == 'pull_request' }}"));
  for (const job of Object.values(jobs)) {
    assert.match(job, /timeout-minutes: [1-9]\d*/);
    for (const [, action] of job.matchAll(/uses: (\S+)/g)) assert.match(action, /^actions\/[\w-]+@[a-f0-9]{40}$/);
  }
  const checkout = jobs.package;
  assert.match(checkout, /&checkout[\s\S]*uses: actions\/checkout@[\s\S]*persist-credentials: false/);
  assert.ok(checkout.includes('&identity') && checkout.includes('EXPECTED_SHA: ${{ github.sha }}'));
  assert.ok(checkout.includes('run: test "$(git rev-parse HEAD)" = "$EXPECTED_SHA"'));
  assert.ok(checkout.includes('&node') && checkout.includes("node-version: '24'"));
  for (const job of [jobs.platform, jobs.herdr]) {
    assert.ok(job.includes('steps:\n      - *checkout\n      - *identity\n      - *node\n'));
  }
});

test('CI checks one clean archive on every platform and runs the real Core and TUI separately', () => {
  const { platform, herdr, package: pack } = jobs;
  assert.doesNotMatch(pack + herdr, /needs:/);
  assert.ok(platform.includes('needs: [package]') && platform.includes('fail-fast: false'));
  assert.ok(platform.includes('os: [ubuntu-latest, macos-latest, windows-latest]'));
  assert.ok(platform.includes('runs-on: ${{ matrix.os }}'));
  assert.doesNotMatch(platform, /if:|skip-decompress: true|digest-mismatch: (warn|ignore)/);
  for (const job of [pack, herdr]) assert.ok(job.includes('upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9'));
  assert.ok(pack.includes('--pack ') && pack.includes('name: candidate-package'));
  assert.ok(platform.includes('download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333'));
  assert.ok(platform.includes('name: candidate-package') && platform.includes('DSQ_QA_ARTIFACT_DIR: ${{ runner.temp }}/dsq-package'));

  const requireOrder = (job, steps) => {
    let start = 0;
    for (const step of steps) {
      const index = job.indexOf(step, start);
      assert.ok(index >= 0, 'Missing or misplaced CI step ' + step);
      start = index + step.length;
    }
  };
  requireOrder(platform, ['download-artifact@', 'run: npm run qa -- release', 'run: npm ci', 'run: npm run typecheck',
    'run: npm run build', 'run: npm test', 'run: node --test tests/ci-smoke.test.mjs']);
  requireOrder(herdr, ['npm ci', 'npm run build', 'tsc.js -p tsconfig.test.json', 'node tests/prepare-core.mjs',
    "DELTASQUAD_REQUIRE_REAL_HC: '1'", 'run: npm test', 'run: npm run qa -- tui', 'if: always()', 'name: herdr-e2e-evidence']);
});

test('CI verify rejects a failed, skipped or cancelled dependency', () => {
  const job = jobs.verify;
  const dependencies = ['package', 'platform', 'herdr'];
  assert.ok(job.includes('if: ${{ always() }}'));
  assert.ok(job.includes('needs: [' + dependencies.join(', ') + ']'));
  for (const key of dependencies) assert.ok(job.includes(key.toUpperCase() + ': ${{ needs.' + key + '.result }}'));
  const tests = dependencies.map(key => 'test "$' + key.toUpperCase() + '" = success');
  assert.equal(job.match(/run: (.*)/)[1], tests.join(' && '));
});
