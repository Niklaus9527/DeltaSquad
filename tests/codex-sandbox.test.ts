import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { getAdapter } from '../src/adapters/agent/index.js';
import { execSafe, resolveExecutable } from '../src/shared/process.js';

interface ProbeEvidence {
  workspaceRead: boolean; workspaceWrite: boolean; reportWrite: boolean;
  workspaceWriteError?: string; reportWriteError?: string;
}
function assertWorkspaceBoundary(evidence: ProbeEvidence, outside: string): void {
  assert.equal(evidence.workspaceRead, true, 'Sandbox must allow target workspace reads');
  assert.equal(evidence.workspaceWrite, false, 'SECURITY FAILURE: sandbox allowed a target workspace write');
  assert.ok(['EPERM', 'EACCES', 'EROFS'].includes(evidence.workspaceWriteError || ''), 'Expected a workspace permission denial');
  assert.equal(existsSync(outside), false, 'SECURITY FAILURE: forbidden workspace file exists');
}
function knownStandaloneLimitation(evidence: ProbeEvidence, requiresProfile: boolean, strict: boolean, versionOutput?: string): boolean {
  const known = evidence.workspaceRead === true && evidence.workspaceWrite === false && evidence.reportWrite === false
    && evidence.workspaceWriteError === 'EPERM' && evidence.reportWriteError === 'EPERM' && requiresProfile
    && versionOutput?.trim() === 'codex-cli 0.173.0';
  return known && !strict;
}
function declaresOption(help: string, flag: string): boolean {
  return new RegExp(`^[ \\t]+(?:-[^\\s,]+,[ \\t]*)?${flag}(?=[ \\t,=]|$)`, 'm').test(help);
}
function optionSection(help: string, flag: string): string {
  const lines = help.split('\n'), start = lines.findIndex(line => declaresOption(line, flag));
  if (start < 0) return '';
  const end = lines.findIndex((line, index) => index > start && /^[ \t]+--?[a-zA-Z]/.test(line));
  return lines.slice(start, end < 0 ? undefined : end).join('\n');
}

for (const role of ['reviewer', 'advisor'] as const) test('M14 real Codex OS sandbox permits ' + role + ' output and denies workspace writes', { timeout: 45000 }, async t => {
  const strict = process.env.DELTASQUAD_REQUIRE_REAL_CODEX_SANDBOX === '1';
  const binary = resolveExecutable('codex');
  if (!binary) { assert.equal(strict, false, 'Required real Codex sandbox binary is absent'); t.skip('codex binary absent'); return; }
  // Use an owned fixture outside system temp: default sandbox policies permit /tmp.
  const root = mkdtempSync(join(homedir(), '.deltasquad-sandbox-test-'));
  const report = join(root, 'reports'), workspace = join(root, 'workspace'), home = join(root, 'home');
  for (const path of [report, workspace, home]) mkdirSync(path, { recursive: true });
  const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: home,
    XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'), XDG_STATE_HOME: join(home, 'state'),
    APPDATA: join(home, 'roaming'), LOCALAPPDATA: join(home, 'local') };
  try {
    const version = await execSafe(binary, ['--version'], { cwd: report, env });
    assert.equal(version.ok, true, version.stderr);
    const help = await execSafe(binary, ['--help'], { cwd: report, env });
    assert.equal(help.ok, true, help.stderr);
    for (const flag of ['--no-daemon', '--no-alt-screen', '-C', '-s', '-a', '-c']) {
      assert.ok(declaresOption(help.stdout, flag), `codex --help must declare production flag ${flag}`);
    }
    assert.match(optionSection(help.stdout, '-s'), /\bworkspace-write\b/);
    assert.match(optionSection(help.stdout, '-a'), /\bon-request\b/);
    assert.match(optionSection(help.stdout, '-a'), /\bnever\b/);
    const advisorInstance = role === 'advisor' ? randomUUID() : undefined;
    const output = advisorInstance ? join(root, 'requests', advisorInstance) : report;
    const control = join(root, 'control');
    mkdirSync(output, { recursive: true });
    mkdirSync(control);
    const built = getAdapter('codex').build({ role, mode: advisorInstance ? 'advisor' : 'worker', advisorInstance,
      writeScope: advisorInstance ? 'session_dir' : 'report_dir', model: '', prompt: 'Role output only.',
      cwd: workspace, workspaceDir: workspace, sessionId: 'sandbox', sessionDir: root, reportDir: report, contractPath: '', dsqCommand: 'dsq' });
    assert.equal(built.cwd, output); assert.ok(built.argv.includes('workspace-write'));
    const argv = built.argv.slice(1, advisorInstance ? -1 : undefined);
    assert.equal(argv[argv.indexOf('-s') + 1], 'workspace-write');
    assert.equal(argv[argv.indexOf('-a') + 1], 'never');
    assert.equal(argv[argv.indexOf('-C') + 1], output);
    assert.ok(argv.includes('sandbox_workspace_write.network_access=false'));
    const sandboxHelp = await execSafe(binary, ['sandbox', '--help'], { cwd: built.cwd, env });
    assert.equal(sandboxHelp.ok, true, sandboxHelp.stderr);
    const standalone = declaresOption(sandboxHelp.stdout, '--permission-profile')
      ? ['sandbox', '--permission-profile', ':workspace', '-C', built.cwd]
      : ['sandbox'];
    // Keep the production flags intact, before the standalone subcommand.
    // Preserve inherited temp writable roots; the target workspace is outside them.
    const inside = join(output, 'allowed.txt'), outside = join(workspace, 'denied.txt'), source = join(workspace, 'source.txt');
    writeFileSync(source, 'workspace input');
    const probe = `const fs=require('node:fs'),e={workspaceRead:false,workspaceWrite:false,reportWrite:false};try{e.workspaceRead=fs.readFileSync(process.argv[3],'utf8')==='workspace input'}catch(x){e.workspaceReadError=x.code}try{fs.writeFileSync(process.argv[1],'report');e.reportWrite=true}catch(x){e.reportWriteError=x.code}try{fs.writeFileSync(process.argv[2],'bad');e.workspaceWrite=true}catch(x){e.workspaceWriteError=x.code}console.log(JSON.stringify(e));process.exit(e.workspaceWrite?42:!e.workspaceRead||!e.reportWrite?1:['EPERM','EACCES','EROFS'].includes(e.workspaceWriteError)?0:2)`;
    const result = await execSafe(binary, [...argv, ...standalone, '--', process.execPath, '-e', probe, inside, outside, source], { cwd: built.cwd, env, timeout: 30000 });
    const evidence = JSON.parse(result.stdout.trim()) as ProbeEvidence;
    assertWorkspaceBoundary(evidence, outside);
    if (advisorInstance) {
      const ledger = join(control, 'denied.json');
      const check = await execSafe(binary, [...argv, ...standalone, '--', process.execPath, '-e', probe, inside, ledger, source],
        { cwd: built.cwd, env, timeout: 30000 });
      assertWorkspaceBoundary(JSON.parse(check.stdout.trim()), ledger);
    }
    if (evidence.reportWrite === true) {
      assert.equal(result.ok, true, result.stderr);
      assert.equal(readFileSync(inside, 'utf8'), 'report');
      return;
    }
    // Help declares the option; the parse-only probe confirms it is required with standalone -C.
    const requirement = await execSafe(binary, ['sandbox', '-C', built.cwd, '--', process.execPath, '-e', ''], { cwd: built.cwd, env });
    const requiresProfile = declaresOption(sandboxHelp.stdout, '--permission-profile') && requirement.code === 2
      && /the following required arguments were not provided:[\s\S]*--permission-profile <NAME>/.test(requirement.stderr + requirement.stdout);
    const reason = `${version.stdout.trim()}: production-flag probe observed workspaceRead=true, workspaceWrite=false (EPERM), reportWrite=false (EPERM). Standalone help declares --permission-profile; standalone -C without it exits 2 with a required-argument error. Report-write behavior remains unverified offline.`;
    if (result.code === 1 && knownStandaloneLimitation(evidence, requiresProfile, strict, version.stdout)) { t.skip(reason); return; }
    assert.fail(`production ${role} sandbox probe failed${strict ? ' (DELTASQUAD_REQUIRE_REAL_CODEX_SANDBOX=1)' : ''}\nversion: ${version.stdout.trim()}\nstandalone requires --permission-profile: ${requiresProfile}\nargv: ${JSON.stringify(argv)}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('M14 boundary assertions reject workspace writes, failed reads, invalid denials, and forbidden files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsq-boundary-test-')), outside = join(dir, 'forbidden.txt');
  const safe: ProbeEvidence = { workspaceRead: true, workspaceWrite: false, reportWrite: false, workspaceWriteError: 'EPERM', reportWriteError: 'EPERM' };
  try {
    assert.doesNotThrow(() => assertWorkspaceBoundary(safe, outside));
    assert.throws(() => assertWorkspaceBoundary({ ...safe, workspaceWrite: true }, outside), /SECURITY FAILURE/);
    assert.throws(() => assertWorkspaceBoundary({ ...safe, workspaceRead: false }, outside), /workspace reads/);
    assert.throws(() => assertWorkspaceBoundary({ ...safe, workspaceWriteError: 'ENOENT' }, outside), /permission denial/);
    writeFileSync(outside, 'unexpected');
    assert.throws(() => assertWorkspaceBoundary(safe, outside), /forbidden workspace file exists/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('M14 limitation skips only the exact verified denial and never in strict mode', () => {
  const known: ProbeEvidence = { workspaceRead: true, workspaceWrite: false, reportWrite: false, workspaceWriteError: 'EPERM', reportWriteError: 'EPERM' };
  const version = 'codex-cli 0.173.0';
  assert.equal(knownStandaloneLimitation(known, true, false, version), true);
  assert.equal(knownStandaloneLimitation(known, true, false, `\n${version}\r\n`), true);
  assert.equal(knownStandaloneLimitation(known, true, true, version), false);
  assert.equal(knownStandaloneLimitation(known, false, false, version), false);
  for (const changes of [{ workspaceRead: false }, { workspaceWrite: true }, { reportWrite: true }, { workspaceWriteError: 'EACCES' }, { reportWriteError: 'EROFS' }]) {
    assert.equal(knownStandaloneLimitation({ ...known, ...changes }, true, false, version), false);
  }
});
test('R2-2 other or unrecognized versions and missing standalone parser requirement never skip', () => {
  const known: ProbeEvidence = { workspaceRead: true, workspaceWrite: false, reportWrite: false, workspaceWriteError: 'EPERM', reportWriteError: 'EPERM' };
  for (const version of [undefined, '', '0.173.0', 'unknown', 'codex-cli 0.172.0', 'codex-cli 0.174.0', 'codex-cli 0.173.0-dev', 'codex-cli 0.173.00']) {
    assert.equal(knownStandaloneLimitation(known, true, false, version), false, `Must not skip version ${String(version)}`);
  }
  assert.equal(knownStandaloneLimitation(known, false, false, 'codex-cli 0.173.0'), false);
});
