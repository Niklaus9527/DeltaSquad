# Advisor field guide

Follow the approved scope. Use the writable view actions in your role
contract when available. CLI examples describe the equivalent operations.

## Explicit dispatch and recovery

For a **new** task, use the unused `nextAssignmentId` from the plan decision,
isolated check or review result when available. It saves a UUID lookup and
grants no permission. Keep the original UUID for recovery. Never reuse an ID
for different work.

Write one handoff with separate header lines for `assignment_id: <UUID>`,
`role: builder` or `role: reviewer`, and `slot: <n>`. DSQ supplies the approved
documents and review evidence. For routine work, use one sentence after
the headers. Adapt the closest example below. Add detail only for decisions
the worker cannot find in the approved inputs.

- In `handoffs/b<slot>.md`, use `files: ["path"]` with a nonempty subset of the
  approved paths. Assign implementation and regression tests together unless
  the plan requires stages. Keep shared constraints with one owner.
  Give independent Builders disjoint files and use separate worktrees
  for parallel writing sessions.
  Example: “Implement the design and tests, preserving sort order, and
  stop if the API must change.”
- In `handoffs/r<slot>.md`, give the round, slot, review lens, and exact report path.
  Use `round: <N>`, `lens: <short focus>` and `report: reports/round-<N>-r<slot>.md`.
  Use a fresh path per review. The Reviewer may start in `reports/`.
  Example: “Review the full contract now, including empty input and
  regressions, and submit the final report.” Route gaps through approved checks.

Collect all outstanding reviews of this worktree before sending another
Builder. A visible report or chat message still needs its original receipt.
For a repair or re-review add the prior finding IDs, sealed report path,
trigger and expected result. Omit copied requirements, test matrices,
absolute path lists, hashes, logs and receipt instructions.

Send the `dispatch` action with the Gate 2 approval ID, role and slot.
Only without a channel run `dsq dispatch --session <id> --role <role> --slot <n>`.
DSQ records intent,
binds the snapshots, sends once and waits for the original receipt. Never
send a task directly to Core. Prewarming only starts a waiting Worker. Without
overrides, dispatch follows the approved CLI, model and worktree.
For a conflicting live Worker, preserve it. If the task has not been
sent, use a free slot with its own matching handoff and report path.
Explicit overrides inherit omitted fields from session defaults.
When starting a custom command or a manifest adapter, pass changed
`--model`, `--cli` and `--cwd` settings explicitly. A CLI change also needs `--model`.

Use the default wait. After a timeout, lost response or nonblocking send,
use `collect` with the original ID. Only without a channel run
`dsq dispatch --session <id> --status <uuid> --timeout 60`. On a blocked
reply, investigate the stated obstacle first. Avoid tight polling.
This also works after a plan change. Inspect unresolved states and worker
output. Keep the slot reserved until resolved. Never retry by inventing a
new UUID. A matching `DSQ_RESULT` receipt records a reply. Idle status,
a report file or a completed reply alone cannot establish delivery.

If `cliError: true` appears, pause polling. Inspect the original worker for
the cause, such as exhausted quota or a connection error. Report the role,
slot and UUID. After recovery collect that UUID. Never assume failure, switch
models, or resend based on CLI activity alone.

The current wait continues through CLI prompts. Core notifications can be
stale. Check the assignment before acting. If a wait expires with
`cliBlocked: true`, check the role and slot. The cause may be unknown.
Use existing evidence and authorized alternatives first. For a genuine
account or security decision, identify the worker tab once. Continue
collecting the original UUID with a timed status call. Do not require a
separate chat confirmation, relay keystrokes to permission prompts or
ask the user to reconstruct a receipt.

For `gone` or `reused_address`, recovery returns immediately. Preserve all
reservations, investigate the original work and obtain explicit user consent
before interrupting it. Never read or stop another terminal. On an ownership
mismatch, pause for investigation. On a communication failure, retry against
the original Core. An explicit stop collects late receipts first. If a stop
fails, resolve the cause and retry the same stop before dispatching.

## Verify the current candidate

After all Builders finish, send `candidate` once. If the plan includes managed
checks, send `verify` with the returned candidate ID. For reported checks
use `log` and `record` as described below. Never request a shell grant.

Only without a channel choose one CLI path.

- If the only check is isolated `node-test`, run **`dsq candidate --session <id> --verify`**
  once. Use its `candidateId`, `changed` and `verification` directly. A failed
  check may exit nonzero. Read the evidence and repair the defect. Do not
  issue a second verification for a recorded result.
- Otherwise run `dsq candidate --session <id>` before testing. Inspect scope
  and Git changes. Only for managed checks run
  `dsq verify --session <id> --candidate <hash>` once. Respect the plan's local execution decision.

Check actual changes against approved and dispatched paths. Pause on unexplained
changes to files, HEAD, branch or index and discuss recovery. Report coverage
limits for ignored files, submodules, external inputs and non-Git projects.

The writable view handles permission and records the results. On success,
continue immediately. `undelivered` and `expired` mean no prompt opened.
Check the writable view and reconnect if needed, then repeat the original
command. Never tell the user to approve a request that was not claimed.
If execution already started, inspect its result before requesting another
run. The first failure stops a local batch. Use `--retry` only to request
permission to repeat a check or batch on unchanged code after resolving
an execution problem. A failing test needs diagnosis before any rerun.
Respect refusal. Never take over a Worker permission prompt. Complete other
authorized checks and explain any missing permission and impact once.

For reported checks, use the approved source without a separate confirmation.
Never run commands from metadata or give project scripts managed state.
Send raw output via `log` and use the returned path. Submit `candidateId`
(the candidate's `id`) and a `checks` array via `record`. Only without a
channel save the output in fresh session-relative files and prepare
`checks.json` with those fields.

- Include approved `id`, actual `command`, absolute `cwd`, truthful `source`
  (`self`, `independent`, `ci`, `human`), `exitCode` and relative `output` path.
  For `self` and `independent` use the approved worktree or a directory inside it.
- Record `passed`, `failed` and `skipped` together when counted. Only optional
  checks may have skips, with a `reason`. Set `exitCode` to null when skipped
  entirely. Report missing evidence and failures explicitly.
- Only without a channel run
  `dsq record-checks --session <id> --file checks.json`. This records
  reported results and log digests. It performs no tests or independent
  review. Check the exact tested revision yourself and include external
  evidence limitations in Gate 3. Never fabricate evidence or relabel its source.

After all required checks pass, dispatch the Reviewer unless the user
explicitly waived review at standard Gate 2. Include any required behavior
evidence in the checks. If mandatory evidence changes on unchanged code,
request a focused follow-up on the same lens with a fresh round and path.
Preserve previous findings and disclose untested behavior. Each review
needs a matching `DSQ_REVIEW` record in the assigned report and a separate
terminal receipt. Record disagreements in `03-review.md`. Have the Builder
verify each trigger against source and the Reviewer explicitly recheck
findings. Never close or downgrade serious findings yourself.
