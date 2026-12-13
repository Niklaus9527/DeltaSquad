import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

// Expand paths without relying on a platform-specific shell.
const dir = '.test-dist/tests';
const files = readdirSync(dir, { recursive: true })
  .filter(name => name.endsWith('.test.js'))
  .sort()
  .map(name => join(dir, name));
if (!files.length) throw new Error(`No compiled tests found in ${dir}`);

// The trusted local runner never reads environment assignments from a plan.
const env = process.argv.includes('--real-core')
  ? { ...process.env, DELTASQUAD_REQUIRE_REAL_HC: '1', DELTASQUAD_REQUIRE_REAL_CODEX_SANDBOX: '1' }
  : process.env;
const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...files], { env, shell: false, stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
