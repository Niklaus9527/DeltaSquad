import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolveEntry, verifyArtifact } from './package-smoke.mjs';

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
    const metadata = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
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

test('CI uses immutable actions, exact checkout identities and strict stable summaries', () => {
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const actionRefs = [...workflow.matchAll(/uses: (actions\/[\w-]+)@(\S+)/g)];
  assert.equal(actionRefs.length, 11);
  for (const [, , sha] of actionRefs) assert.match(sha, /^[a-f0-9]{40}$/);
  assert.equal((workflow.match(/git rev-parse HEAD/g) || []).length, 4);
  assert.match(workflow, /node: \['20', '24'\]/);
  assert.match(workflow, /permissions:\n  contents: read/);
  assert.match(workflow, /verify:\n    if: \$\{\{ always\(\) \}\}\n    needs: \[verify-matrix\]/);
  assert.match(workflow, /install-smoke:\n    if: \$\{\{ always\(\) \}\}\n    needs: \[package, install-matrix\]/);
  assert.match(workflow, /run: test "\$MATRIX_RESULT" = success/);
  assert.match(workflow, /run: test "\$PACKAGE_RESULT" = success && test "\$MATRIX_RESULT" = success/);
  assert.match(workflow, /herdr-e2e:\n    if: \$\{\{ always\(\) \}\}\n    needs: \[herdr-runtime\]/);
  assert.match(workflow, /run: test "\$RUNTIME_RESULT" = success/);
});
