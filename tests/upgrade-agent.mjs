// A long-lived external CLI stand-in. Keep the first Builder assignment in
// flight until the test releases it, without clicking any permission prompts.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const { DELTASQUAD_ROLE: role, DELTASQUAD_ROLE_CONTRACT: contract, DELTASQUAD_SESSION_DIR: dir,
  DELTASQUAD_DSQ_BIN: command } = process.env;
const marker = () => readFileSync(contract, 'utf8').trim().split('\n').at(-1);
writeFileSync(join(dir, role + '-startup.json'), JSON.stringify({ command, contract, marker: marker(), pid: process.pid }));
console.log('READY ' + role);
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.startsWith('{')) continue;
  const { assignment_id, slot } = JSON.parse(line);
  if (!assignment_id) continue;
  appendFileSync(join(dir, 'received'), assignment_id + '\n');
  while (!existsSync(join(dir, 'release'))) await delay(50);
  console.log('FINISH ' + marker());
  console.log('DSQ_RESULT ' + JSON.stringify({ assignment_id, role, slot, status: 'completed' }));
}
