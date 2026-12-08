import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

test('M11 all six compiled commands, override inheritance, fail-closed behavior and isolation', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsq-cli-'));
  try {
    const bin = path.join(root, 'bin'), workspace = path.join(root, 'project');
    mkdirSync(bin); mkdirSync(workspace);
    const env = { ...process.env, HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: path.join(root, 'config'),
      XDG_STATE_HOME: path.join(root, 'state'), APPDATA: path.join(root, 'config'), LOCALAPPDATA: path.join(root, 'state'),
      PATH: `${bin}${path.delimiter}${process.env.PATH}`, DSQ_TEST_STATE: path.join(root, 'workers.json'), DSQ_TEST_LEAD: path.join(root, 'lead.json') };
    function stub(name: string, body: string) {
      const script = path.join(bin, `${name}.cjs`);
      writeFileSync(script, `#!/usr/bin/env node\n${body}`, { mode: 0o755 });
      if (process.platform === 'win32') writeFileSync(path.join(bin, `${name}.cmd`), `@echo off\r\n"${process.execPath}" "%~dp0${name}.cjs" %*\r\n`);
      else writeFileSync(path.join(bin, name), `#!/usr/bin/env node\n${body}`, { mode: 0o755 });
    }
    stub('hc', `const fs=require('node:fs');const a=process.argv.slice(2),f=process.env.DSQ_TEST_STATE;let ts=fs.existsSync(f)?JSON.parse(fs.readFileSync(f)):[];const save=()=>fs.writeFileSync(f,JSON.stringify(ts));const v=k=>a[a.indexOf(k)+1];const labels={};for(let i=0;i<a.length;i++)if(a[i]==='--label'){let s=a[++i],n=s.indexOf('=');labels[s.slice(0,n)]=s.slice(n+1)};let result={};switch(a[0]){case '--version':console.log('hc test');process.exit(0);case 'ls':result=ts.filter(t=>Object.entries(labels).every(([k,v])=>t.labels[k]===v));break;case 'get':result=ts.find(t=>t.address===a.at(-1));break;case 'run':result={address:'t'+(Date.now()),cwd:v('--cwd'),labels,state:'running',pid:1,exit_code:null};ts.push(result);save();break;case 'kill':break;case 'rm':ts=ts.filter(t=>t.address!==a[1]);save();break;default:process.exit(2)}console.log(JSON.stringify(result));`);
    for (const name of ['agy', 'codex', 'claude', 'copilot']) stub(name, `require('node:fs').writeFileSync(process.env.DSQ_TEST_LEAD,JSON.stringify({argv:process.argv.slice(2),env:process.env}));`);
    const cli = path.resolve('dist/cli.js');
    function run(...args: string[]) {
      const result = spawnSync(process.execPath, [cli, ...args], { env, cwd: workspace, encoding: 'utf8', shell: false, timeout: 20000 });
      assert.equal(result.error, undefined); return result;
    }
    const setup = run('setup', '--preset', 'agy-codex', '--yes'); assert.equal(setup.status, 0, setup.stderr);
    assert.match(setup.stdout, /α Lead/);
    const doctor = run('doctor'); assert.equal(doctor.status, 0, doctor.stderr);
    assert.match(doctor.stdout, /os-sandbox/); assert.match(doctor.stdout, /share a model family/); assert.match(doctor.stdout, /Lead:/);
    assert.notEqual(run('doctor', 'unexpected-dir').status, 0);
    const start = run('start', 'task', '--with', 'builder=1,auditor=1', '--builder-model', 'persisted model');
    assert.equal(start.status, 0, start.stderr);
    const lead = JSON.parse(readFileSync(env.DSQ_TEST_LEAD, 'utf8'));
    assert.ok(lead.env.DELTASQUAD_DSQ_BIN.includes(cli));
    assert.match(lead.argv.join(' '), /worker/);
    const metadataPath = path.join(lead.env.DELTASQUAD_SESSION_DIR, 'session.json');
    assert.equal(JSON.parse(readFileSync(metadataPath, 'utf8')).roles.builder.model, 'persisted model');
    const before = readFileSync(metadataPath, 'utf8');
    assert.notEqual(run('start', 'task', '--builder-cli', 'claude').status, 0);
    assert.equal(readFileSync(metadataPath, 'utf8'), before);
    assert.notEqual(run('start', 'invalid-with', '--with', 'builder=0').status, 0);
    assert.notEqual(run('start', '../escape').status, 0);
    const worker = run('worker', 'start', '--session', 'task', '--role', 'builder'); assert.equal(worker.status, 0, worker.stderr);
    assert.equal(JSON.parse(readFileSync(env.DSQ_TEST_STATE, 'utf8')).length, 2);
    const listed = run('worker', 'list', '--session', 'task');
    assert.equal(listed.status, 0, listed.stderr);
    const live = JSON.parse(readFileSync(env.DSQ_TEST_STATE, 'utf8'));
    assert.equal(JSON.parse(listed.stdout).length, 2);
    for (const terminal of live) {
      const row = JSON.parse(listed.stdout).find((item: { address: string }) => item.address === terminal.address);
      assert.ok(row, `worker list missing ${terminal.address}`);
      assert.equal(row.state, 'running'); assert.equal(row.labels.ds_role, terminal.labels.ds_role);
    }
    assert.equal(run('worker', 'start', '--session', 'task', '--role', 'builder', '--cli', 'claude', '--model', '').status, 0);
    const status = run('status', 'task'); assert.equal(status.status, 0, status.stderr);
    assert.match(status.stdout, /Session dir:/); assert.match(status.stdout, /worker_start/);
    const active = JSON.parse(readFileSync(env.DSQ_TEST_STATE, 'utf8'));
    const statusRows = JSON.parse(status.stdout.slice(status.stdout.indexOf('[\n'), status.stdout.indexOf('\n]\n') + 2));
    assert.equal(statusRows.length, 2);
    for (const terminal of active) {
      const row = statusRows.find((item: { address: string }) => item.address === terminal.address);
      assert.ok(row, `status missing live worker ${terminal.address}`);
      assert.equal(row.state, 'running'); assert.deepEqual(row.labels, terminal.labels);
    }
    assert.equal(run('status', '--all').status, 0);
    assert.equal(run('worker', 'stop', '--session', 'task', '--role', 'builder').status, 0);
    assert.equal(JSON.parse(readFileSync(env.DSQ_TEST_STATE, 'utf8')).length, 1);
    assert.equal(run('stop', 'task').status, 0);
    assert.equal(JSON.parse(readFileSync(env.DSQ_TEST_STATE, 'utf8')).length, 0);
    assert.equal(run('start', '--last').status, 0);
    assert.equal(existsSync(path.join(workspace, '.workflow')), false);
    for (const dir of ['.claude', '.codex', '.gemini', '.copilot']) assert.equal(existsSync(path.join(root, dir)), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
