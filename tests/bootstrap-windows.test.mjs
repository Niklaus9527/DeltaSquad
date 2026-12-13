import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

function fixture(mode = 'success') {
  const root = mkdtempSync(path.join(tmpdir(), 'dsq-windows-bootstrap-'));
  const packagePath = path.join(root, 'candidate.tgz');
  if (process.env.DSQ_QA_TARBALL) copyFileSync(process.env.DSQ_QA_TARBALL, packagePath);
  else writeFileSync(packagePath, 'candidate package fixture');
  const digest = createHash('sha256').update(readFileSync(packagePath)).digest('hex');
  const events = path.join(root, 'events.jsonl');
  copyFileSync(process.execPath, path.join(root, 'node.exe'));
  writeFileSync(path.join(root, 'npm.cmd'), '@echo off\r\n');
  const npmCli = path.join(root, 'node_modules/npm/bin/npm-cli.js');
  mkdirSync(path.dirname(npmCli), { recursive: true });
  const cliProgram = `
const fs = require('node:fs');
const args = process.argv.slice(2);
const event = {tool: args[0] === '--version' ? 'dsq-version' : 'dsq', args};
fs.appendFileSync(process.env.DSQ_TEST_EVENTS, JSON.stringify(event) + '\\n');
if (args[0] === '--version') console.log('${version}');
`;
  const suffix = '" "%dp0%\\node_modules\\deltasquad\\dist\\cli.js" %*\r\n';
  writeFileSync(npmCli, `
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const prefix = args[args.indexOf('--prefix') + 1];
fs.appendFileSync(process.env.DSQ_TEST_EVENTS, JSON.stringify({tool:'npm', args}) + '\\n');
const cli = path.join(prefix, 'node_modules/deltasquad/dist/cli.js');
fs.mkdirSync(path.dirname(cli), {recursive:true});
fs.writeFileSync(cli, ${JSON.stringify(cliProgram)});
for (const alias of ['dsq', 'deltasquad']) {
  const wrapper = '@echo off\\r\\n"' + process.execPath + ${JSON.stringify(suffix)};
  fs.writeFileSync(path.join(prefix, alias + '.cmd'), wrapper);
}
`);
  const runtime = JSON.parse(readFileSync(new URL('../assets/install/node.json', import.meta.url), 'utf8'));
  const values = { DSQ_VERSION: version, DSQ_SHA256: digest, NODE_VERSION: runtime.version };
  for (const [platform, target] of Object.entries(runtime.targets)) values[`NODE_${platform.replaceAll('-', '_').toUpperCase()}_SHA`] = target.sha256;
  const template = readFileSync(new URL('../assets/install/install.ps1', import.meta.url), 'utf8');
  const installer = process.env.DSQ_QA_INSTALL_PS1 ? readFileSync(process.env.DSQ_QA_INSTALL_PS1, 'utf8') : template.replace(/@([A-Z0-9_]+)@/g, (_, key) => values[key]);
  const script = path.join(root, 'install.ps1');
  writeFileSync(script, installer);
  const harness = path.join(root, 'harness.ps1');
  writeFileSync(harness, `
$ErrorActionPreference = 'Stop'
$PSNativeCommandArgumentPassing = 'Legacy'
function global:Invoke-WebRequest {
    [CmdletBinding()]
    param([uri]$Uri, [string]$OutFile, [switch]$UseBasicParsing)
    if ($env:DSQ_TEST_MODE -eq 'download-failure') { throw 'Simulated download failure' }
    if ($env:DSQ_TEST_MODE -eq 'bad-checksum') { [IO.File]::WriteAllText($OutFile, 'tampered'); return }
    Copy-Item -LiteralPath $env:DSQ_TEST_PACKAGE_FILE -Destination $OutFile
}
& $env:DSQ_TEST_INSTALLER -Yes -ReleaseBase 'https://candidate.invalid/v${version}'
if ($LASTEXITCODE) { exit $LASTEXITCODE }
`);
  const env = { ...process.env, HOME: root, USERPROFILE: root, LOCALAPPDATA: path.join(root, 'local'), APPDATA: path.join(root, 'roaming'),
    PATH: `${root}${path.delimiter}${process.env.PATH}`, DSQ_TEST_PACKAGE_FILE: packagePath, DSQ_TEST_EVENTS: events,
    DSQ_TEST_INSTALLER: script, DSQ_TEST_MODE: mode };
  return { root, events, installer: script, run: () => spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'RemoteSigned', '-File', harness], { env, encoding: 'utf8', shell: false, timeout: 45000 }) };
}

test('native PowerShell bootstrap executes both verified aliases and setup', { skip: process.platform !== 'win32' }, () => {
  const f = fixture();
  try {
    const result = f.run();
    assert.equal(result.status, 0, result.stderr);
    const events = readFileSync(f.events, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(events.filter(item => item.tool === 'npm').length, 1);
    assert.equal(events.filter(item => item.tool === 'dsq').length, 1);
    assert.equal(events.filter(item => item.tool === 'dsq-version').length, 2);
    if (process.env.DSQ_QA_INSTALL_PS1) assert.equal(readFileSync(f.installer, 'utf8'), readFileSync(process.env.DSQ_QA_INSTALL_PS1, 'utf8'));
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

for (const mode of ['bad-checksum', 'download-failure']) {
  test(`native PowerShell bootstrap rejects ${mode} before npm executes`, { skip: process.platform !== 'win32' }, () => {
    const f = fixture(mode);
    try {
      const result = f.run();
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, mode === 'bad-checksum' ? /DeltaSquad\s+checksum\s+mismatch/ : /Simulated\s+download\s+failure/);
      assert.equal(existsSync(f.events), false);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });
}
