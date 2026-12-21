import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { atomicWriteJson } from '../shared/files.js';
import { redactDiagnosticsText } from '../adapters/host/index.js';
import { advisorInput, readRuntime, writerIdentity } from '../session/binding.js';
import type { Session } from '../session/types.js';
import { advisorFiles } from '../shared/assignment-paths.js';
import { isUuid } from '../shared/validation.js';
import { localPath } from './candidate.js';

const limit = 4 * 1024 * 1024;
type Action = Record<string, unknown>;
type Reply = { token?: string; received?: string; client?: string; result?: unknown; error?: string };

function channel(s: Session) {
  const runtime = readRuntime(s);
  const advisor = runtime?.providers['advisor/1'];
  if (!runtime || !advisor?.advisorRequests || advisor.phase !== 'running' || advisorInput(runtime.writer) !== 'writable'
    || realpathSync(s.dir) !== s.dir) throw new Error('No writable Advisor view. Check the original session.');
  const files = advisorFiles(advisor.instance);
  return { ...files, writer: writerIdentity(runtime) };
}

// The request is untrusted, including when a file tool rewrites it in place.
// Never follow an alias or wait on a FIFO. Bound the bytes even on concurrent growth.
function read(s: Session, relative: string, max: number) {
  const file = localPath(s.dir, relative);
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (!entry) return;
  if (!entry.isFile() || entry.nlink !== 1 || entry.size > max) throw new Error('Invalid Advisor channel file');
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    // Both ends use atomic replacement. A concurrent rename is a missed
    // observation, never permission to read a different object.
    if (before.ino !== entry.ino || before.dev !== entry.dev || before.nlink === 0) return;
    if (!before.isFile() || before.nlink !== 1 || before.size > max) throw new Error('Advisor channel file changed');
    const bytes = Buffer.alloc(before.size);
    if (readSync(fd, bytes) !== bytes.length || fstatSync(fd).ctimeMs !== before.ctimeMs) return;
    try { return JSON.parse(bytes.toString('utf8')); } catch { return; }
  } finally { closeSync(fd); }
}

// One request at a time. A new view publishes a new challenge and cannot
// replay a previous view's request. Never hold the UI loop while an action
// waits for a human decision, managed check or worker receipt.
export function advisorChannel(s: Session, owns: () => boolean, run: (input: Action) => Promise<unknown>) {
  const files = channel(s);
  let token: string | undefined = randomUUID();
  function publish(value: Reply) {
    if (!owns() || channel(s).writer !== files.writer) return;
    atomicWriteJson(localPath(s.dir, files.response), value);
  }
  publish({ token });
  let active: Promise<void> | undefined;
  let last: string | undefined;
  let pending: Reply | undefined;
  function flush() {
    if (!pending) return;
    publish(pending);
    token = pending.token;
    pending = undefined;
  }
  function poll() {
    if (!owns()) return;
    // Retry writing a result after an I/O failure, never the action.
    if (pending) return flush();
    if (!token) return;
    const entry = lstatSync(localPath(s.dir, files.request), { bigint: true, throwIfNoEntry: false });
    if (!entry) return;
    const changed = entry.ino + '/' + entry.ctimeNs;
    if (changed === last) return;
    const input = read(s, files.request, limit);
    if (!input) return;
    if (input.token !== token) { last = changed; return; }
    if (channel(s).writer !== files.writer) return;
    const received = token;
    const client = isUuid(input.client) ? input.client : undefined;
    publish({ received, client });
    last = changed;
    token = undefined;
    delete input.token;
    delete input.client;
    active = Promise.resolve().then(() => run(input))
      .then(result => ({ result }), error => ({ error: redactDiagnosticsText(String(error)) }))
      .then(reply => {
        pending = { received, client, token: randomUUID(), ...reply };
        try { flush(); } catch { /* The view reports persistent failures on its next poll. */ }
      });
  }
  return { poll, settled: () => active };
}

export async function sendAdvisorAction(s: Session, input: Action) {
  const files = channel(s);
  const response = () => read(s, files.response, 32 * 1024 * 1024) as Reply | undefined;
  const token = response()?.token;
  if (!isUuid(token)) throw new Error('Advisor view busy or not ready. Inspect the outstanding request first.');
  const message = { ...input, token, client: randomUUID() };
  if (Buffer.byteLength(JSON.stringify(message, null, 2)) >= limit) throw new Error('Advisor request exceeds 4 MiB');
  atomicWriteJson(localPath(s.dir, files.request), message);
  const start = Date.now();
  for (;;) {
    await delay(250);
    if (channel(s).writer !== files.writer) throw new Error('Advisor view changed. Recover original work by ID.');
    const reply = response();
    if (reply?.received === token && reply.client !== message.client) throw new Error('A different request claimed this turn. Inspect status.');
    if (reply?.received === token && reply.token) {
      if (reply.error) throw new Error(reply.error);
      return reply.result;
    }
    if ((reply && reply.token !== token && reply.received !== token) || Date.now() - start > 1_800_000) {
      throw new Error('Advisor result unknown. Inspect status and recover by ID. Do not resend.');
    }
  }
}
