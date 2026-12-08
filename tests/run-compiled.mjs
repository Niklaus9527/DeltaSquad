import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

// Node 24 treats a directory argument as a module. Node 20 needs the shell
// to expand globs, which cmd.exe does not do.
const dir = '.test-dist/tests';
const files = readdirSync(dir, { recursive: true })
  .filter(name => name.endsWith('.test.js'))
  .sort()
  .map(name => join(dir, name));
if (!files.length) throw new Error(`No compiled tests found in ${dir}`);

const result = spawnSync(process.execPath, ['--test', ...files], { shell: false, stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
