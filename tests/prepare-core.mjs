import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { dependencyPlan, installDependencies } from '../.test-dist/src/setup.js';

const root = mkdtempSync(path.join(process.env.RUNNER_TEMP || tmpdir(), 'dsq-ci-tools-'));
const env = { ...process.env, HOME: root, USERPROFILE: root,
  XDG_CONFIG_HOME: path.join(root, 'config'), XDG_STATE_HOME: path.join(root, 'state'),
  XDG_DATA_HOME: path.join(root, 'data'), XDG_RUNTIME_DIR: path.join(root, 'runtime'),
  APPDATA: path.join(root, 'roaming'), LOCALAPPDATA: path.join(root, 'local'),
};
const command = { cli: 'custom', model: JSON.stringify(process.execPath) };
const plan = await dependencyPlan({ version: 1, roles: { advisor: command, builder: command, reviewer: command } }, 'tui', env);
await installDependencies(plan, true, env);
assert.ok(process.env.GITHUB_PATH, 'Runner PATH file is required');
for (const item of plan.filter(item => item.installKind === 'core')) {
  assert.ok(item.available && item.path, `${item.id} did not install`);
  appendFileSync(process.env.GITHUB_PATH, `${path.dirname(item.path)}\n`);
  console.log(`${item.id} ${item.recipe?.version} ${item.path}`);
}
