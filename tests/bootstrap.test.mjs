import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const packageBody = 'candidate package fixture';
const nodeBody = 'official Node archive fixture';
const digest = value => createHash('sha256').update(value).digest('hex');

function fixture(extra = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'dsq-bootstrap-proof-'));
  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  const events = path.join(root, 'events.jsonl');
  const writeProgram = (name, text) => {
    const file = path.join(bin, name);
    writeFileSync(file, `#!${process.execPath}\n${text}`, { mode: 0o755 });
    return file;
  };
  const npm = writeProgram('npm', `
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const prefix = args[args.indexOf('--prefix') + 1];
fs.appendFileSync(process.env.DSQ_TEST_EVENTS, JSON.stringify({tool:'npm',args}) + '\\n');
fs.mkdirSync(path.join(prefix, 'bin'), {recursive:true});
for (const alias of ['dsq', 'deltasquad']) {
  const body = '#!${process.execPath}\\n' +
    'const args=process.argv.slice(2);if(args[0] === "--version") console.log("${version}");' +
    'else require("node:fs").appendFileSync(process.env.DSQ_TEST_EVENTS,JSON.stringify({tool:"dsq",args})+"\\\\n");';
  fs.writeFileSync(path.join(prefix, 'bin', alias), body, {mode:0o755});
}
`);
  const oldRuntime = path.join(root, 'old-node.cjs');
  writeFileSync(oldRuntime, "Object.defineProperty(process.versions, 'node', { value: '23.0.0' });");
  writeProgram('node', `
const args=process.argv.slice(2);
if(process.env.DSQ_TEST_OLD_NODE==='1' && args[0]==='-e') args.unshift('--require',${JSON.stringify(oldRuntime)});
const result=require('node:child_process').spawnSync(${JSON.stringify(process.execPath)},args,{stdio:'inherit',shell:false});
process.exit(result.status ?? 1);
`);
  writeProgram('curl', `
const args=process.argv.slice(2);
const url=args.find(arg=>arg.startsWith('https://'));
const output=args[args.indexOf('--output')+1];
require('node:fs').appendFileSync(process.env.DSQ_TEST_EVENTS,JSON.stringify({tool:'curl',url})+'\\n');
if(process.env.DSQ_TEST_DOWNLOAD_FAIL==='1') process.exit(22);
const body=url.includes('nodejs.org')?${JSON.stringify(nodeBody)}:process.env.DSQ_TEST_PACKAGE_FILE?require('node:fs').readFileSync(process.env.DSQ_TEST_PACKAGE_FILE):${JSON.stringify(packageBody)};
require('node:fs').writeFileSync(output,process.env.DSQ_TEST_BAD_DIGEST==='1'?'tampered':body);
`);
  writeProgram('tar', `
const fs=require('node:fs');const path=require('node:path');const args=process.argv.slice(2);
const destination=args[args.indexOf('-C')+1];const bin=path.join(destination,'bin');
fs.mkdirSync(bin,{recursive:true});
fs.writeFileSync(path.join(bin,'node'),'#!/bin/sh\\nexec '+${JSON.stringify(JSON.stringify(process.execPath))}+' "$@"\\n',{mode:0o755});
fs.copyFileSync(process.env.DSQ_TEST_NPM,path.join(bin,'npm'));
fs.chmodSync(path.join(bin,'npm'),0o755);
`);
  const template = readFileSync(new URL('../assets/install/install.sh', import.meta.url), 'utf8');
  const script = path.join(root, 'install.sh');
  const contents = extra.DSQ_BOOTSTRAP_SCRIPT ? readFileSync(extra.DSQ_BOOTSTRAP_SCRIPT, 'utf8') : template.replace(/@([A-Z0-9_]+)@/g, (_, key) => {
    if (key === 'DSQ_VERSION') return version;
    if (key === 'DSQ_SHA256') return digest(packageBody);
    if (key === 'NODE_VERSION') return 'v24.23.0';
    if (key.startsWith('NODE_') && key.endsWith('_SHA')) return digest(nodeBody);
    throw new Error(`Unexpected template token ${key}`);
  });
  writeFileSync(script, contents);
  const env = { ...process.env, HOME: root, USERPROFILE: root, SHELL: '/bin/zsh', PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    DSQ_TEST_EVENTS: events, DSQ_TEST_NPM: npm, DSQ_INSTALL_YES: '1', DSQ_RELEASE_BASE_URL: 'https://candidate.invalid/v' + version, ...extra };
  return { root, script, env, events, run: () => spawnSync('/bin/sh', [script], { env, encoding: 'utf8', shell: false, timeout: 20000 }) };
}
const posix = process.platform !== 'win32';

test('POSIX bootstrap verifies package and invokes both aliases before setup', { skip: !posix }, () => {
  const f = fixture();
  try {
    const result = f.run();
    assert.equal(result.status, 0, result.stderr);
    const events = readFileSync(f.events, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(events.filter(item => item.tool === 'npm').length, 1);
    assert.equal(events.some(item => item.url?.includes('nodejs.org')), false);
    assert.deepEqual(events.find(item => item.tool === 'dsq').args, ['setup', '--preset', 'agy-codex', '--ui', 'tui', '--install-deps', '--yes']);
    assert.equal(existsSync(path.join(f.root, '.zprofile')), false);
    assert.ok(result.stdout.includes('Installed DeltaSquad ' + version));
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('POSIX bootstrap provisions a managed Node 24 when only Node 23 is available', { skip: !posix }, () => {
  const f = fixture({ DSQ_TEST_OLD_NODE: '1' });
  try {
    const result = f.run();
    assert.equal(result.status, 0, result.stderr);
    const events = readFileSync(f.events, 'utf8');
    assert.ok(events.includes('nodejs.org/dist/v24.23.0/'));
    assert.ok(existsSync(path.join(f.root, '.local/share/deltasquad/node')));
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('POSIX bootstrap checksum and download failures execute no package installer', { skip: !posix }, () => {
  for (const extra of [{ DSQ_TEST_BAD_DIGEST: '1' }, { DSQ_TEST_DOWNLOAD_FAIL: '1' }]) {
    const f = fixture(extra);
    try {
      assert.notEqual(f.run().status, 0);
      assert.ok(!readFileSync(f.events, 'utf8').includes('"tool":"npm"'));
      assert.equal(existsSync(path.join(f.root, '.zprofile')), false);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }
});

test('POSIX bootstrap persists PATH only with explicit authorization', { skip: !posix }, () => {
  const f = fixture({ DSQ_UPDATE_PATH: '1' });
  try {
    assert.equal(f.run().status, 0);
    assert.match(readFileSync(path.join(f.root, '.zprofile'), 'utf8'), /export PATH="\$HOME\/\.local\/share\/deltasquad\/npm\/bin:\$PATH"/);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('new non-login Bash and Zsh terminals find the installed command and preserve profile content', { skip: !posix }, () => {
  for (const shell of ['/bin/bash', '/bin/zsh'].filter(file => existsSync(file))) {
    const f = fixture({ DSQ_UPDATE_PATH: '1', SHELL: shell });
    const rc = path.join(f.root, shell.endsWith('zsh') ? '.zshrc' : '.bashrc');
    const original = '# existing user startup content\n';
    writeFileSync(rc, original);
    try {
      assert.equal(f.run().status, 0);
      assert.equal(f.run().status, 0);
      const contents = readFileSync(rc, 'utf8');
      assert.ok(contents.startsWith(original));
      assert.equal(contents.split('\n').filter(line => line === 'export PATH="$HOME/.local/share/deltasquad/npm/bin:$PATH"').length, 1);
      const args = shell.endsWith('zsh') ? ['-i', '-c', 'command -v dsq && dsq --version'] : ['--noprofile', '-i', '-c', 'command -v dsq && dsq --version'];
      const fresh = spawnSync(shell, args, { env: { ...f.env, PATH: '/usr/bin:/bin', ZDOTDIR: f.root, BASH_ENV: '', ENV: '' }, shell: false, encoding: 'utf8', timeout: 20000 });
      assert.equal(fresh.status, 0, fresh.stderr);
      assert.ok(fresh.stdout.includes(path.join(f.root, '.local/share/deltasquad/npm/bin/dsq')));
      assert.ok(fresh.stdout.includes(version));
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }
});

test('the generated POSIX candidate installer consumes its exact checksummed package', { skip: !posix || !process.env.DSQ_QA_TARBALL || !process.env.DSQ_QA_INSTALL_SH ? 'Set DSQ_QA_TARBALL and DSQ_QA_INSTALL_SH for candidate attachment verification' : false }, () => {
  const f = fixture({ DSQ_TEST_PACKAGE_FILE: process.env.DSQ_QA_TARBALL, DSQ_BOOTSTRAP_SCRIPT: process.env.DSQ_QA_INSTALL_SH });
  try {
    assert.equal(readFileSync(f.script, 'utf8'), readFileSync(process.env.DSQ_QA_INSTALL_SH, 'utf8'));
    const result = f.run();
    assert.equal(result.status, 0, result.stderr);
    assert.ok(readFileSync(f.events, 'utf8').includes('"tool":"npm"'));
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});
