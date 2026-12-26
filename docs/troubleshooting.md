# Troubleshooting

[DeltaSquad](../README.md) · [Installation](getting-started.md) · [CLI reference](cli.md)

Use the original [installation](getting-started.md). It selects the
saved build for an active session.
Keep the original workspace path, session name and assignment UUID during
recovery. From the project, replace `feature-search` with your session name.
Use `dsq status feature-search --local` for a readable summary or
`dsq status feature-search --json` for structured details. Both work without
connecting to Core. Omit both flags to also inspect live processes.

## An update did not complete

**Update deferred (exit 2)** leaves the installation and active sessions
in place. Run `dsq ls --all` and inspect the reported task from its original
project with `dsq status feature-search --details`.

- If the session changed during the check, retry `dsq update`.
- For an unknown connection, reconnect to the [original Core](#core-identity-or-lock-errors).
- For an unpinned session or incompatible release, let the task finish
  in its original installation, collect outstanding replies and settle
  pending decisions. [Stop its roles](cli.md#stop-a-task) when done, then retry.
  Starting with the v0.15.3 updater, an old role record alone no longer
  blocks installation if the original Core confirms the session is idle.
  When updating from an older version, check `dsq status feature-search --details`.
  If the task has ended and only a stale Advisor remains, run
  `dsq stop feature-search --include-advisor` in that project, then retry
  `dsq update`. This keeps the task history.
- If a saved build is missing or damaged, preserve the session and any
  running windows. Restore the exact verified build from a trusted backup
  under the original npm prefix. Another version cannot take over a live task.

During npm replacement the global launcher may be briefly unavailable.
Retry a new command after installation finishes. Existing roles keep
using their saved launcher. Each saved build remains on disk so an update
cannot remove one still used by another session.

Check `dsq --version` and `deltasquad --version` in the original terminal.
If either is missing or the versions differ, locate both launchers and
check your Node environment. With multiple Node installations, each may
have its own global npm prefix.

A failed version check, unexpected release, rejected launcher or incorrect
checksum stops the update before installation. Keep the working version
and retry after resolving the cause. For a source checkout, rebuild from
the chosen revision.

If npm started and the installation broke, check the recovery message for
the release and npm prefix. Use a saved CLI path in that message only for
the sessions bound to it. [Verify the archive](getting-started.md#verify-the-download)
and reinstall it in that prefix. There is no automatic rollback. Keep the
existing configuration and sessions.

## A CLI rejects the selected model

An account can be signed in and still lack access to a particular model.
Check which account and sign-in method the selected CLI uses. Inspect its
own model list, for example `codex debug models` if supported. A listed or
cached model can still fail when the CLI sends a request.

`dsq doctor` inspects global defaults. `resume` keeps the saved session
selection. To correct an ID, first recover any outstanding assignments.
Then reopen the **same session** with the flag for the affected role,
replacing `<id>` with the exact model ID you have verified.

```text
dsq start feature-search --builder-model <id>
```

Use `--advisor-model` or `--reviewer-model` for the other roles. If changing CLI,
supply its role-specific CLI and model flags together. The choice is yours.
DeltaSquad never falls back to a different model on a rejection. If your
chosen model is unavailable, pause the task and resolve access in the
provider's CLI. Update the plan and renew approval after a role change.

## An approval is missing or stale

A writable Advisor view can receive decisions even when the model tool cannot
save a draft or request outside the checkout. Check the denied path and
operation. Use a narrowly scoped native permission if available. Check
`dsq status <session> --local` before retrying. A separate terminal can decide
only a saved request. If none exists, resolve access before requesting again.
Avoid moving session state or granting access to every project.

Keep the writable Advisor view connected for draft changes, preflight,
gates, dispatch and signed repairs. If the Advisor uses a coordination
channel, submit changes through it. The view saves drafts at the session
root. Native project trust and operations outside the approved scope
can still require separate permissions.

**Decision paused** means the terminal may still be receiving a paste.
Esc can also look like the start of a paste when control changes hands.
Once the paste ends, make a fresh selection. If the message stays on
screen, press Ctrl+C, run `dsq attach feature-search --write` with your
session name and press Enter on **Continue to Advisor**. Ask the Advisor
to reopen the pending request or retry the interrupted check batch.

After a timeout, select **Reopen pending decision** in the writable
reconnect panel when available. Review the decision in the next prompt.
After a disconnection, check `dsq status feature-search --json`
for an existing decision and assignments. The Advisor can [resume an
ordinary decision by ID](cli.md#record-decisions-and-dispatch-work) using
`approvals.pending.id`. If a `--start` request expired before work began,
ask the Advisor to continue. It uses that ID to request a new decision.
The old approval window stays closed until you return. Recover any
existing assignment under its original ID.

If a serial Builder reports a conflict with the plan, inspect its changes
with the Advisor. A revised plan can name that blocked Builder in the
approval prompt. Accepting ends only that Builder and starts its replacement
in the same session. Returning to discussion leaves the old task in place.
Resolve manual control, uncertain sends and other pending work separately.

Only the view with Advisor input can show a decision. On Windows or when a safe
terminal handoff is unavailable, use the [matching command](cli.md#review-a-pending-decision)
shown by the Advisor or `dsq status feature-search` after the wait ends.
Returning to discussion withdraws the request. Ask for a fresh proposal
after resolving the open questions.

If the CLI reports a default draft, ask the Advisor to replace the named
placeholder with the agreed requirements or design and request approval
again. A request left pending with a default draft before v0.7.0 cannot
be confirmed. Look for `staleRequest` in `dsq status feature-search --json`.

If an earlier Gate 1 approved the default draft, edit `01-requirements.md`
and obtain fresh Gate 1 approval before requesting Gate 2 again. Existing
decisions remain readable. Even whitespace edits can invalidate them.

Ask the Advisor to request a new decision. Under the standard workflow,
changed requirements need fresh Gates 1 and 2. A revised design,
`plan.json` or saved role choice needs a new Gate 2. After a lightweight
approval, request another lightweight decision or restart at Gate 1.

## An assignment timed out

For a serial plan, leave the original writable Advisor view open. As long
as the same run and worker are verified, DSQ continues collecting a late
reply. A long wait alone needs no new Gate 2. If ownership changed, use
status to inspect the original task. Reopening a pending Gate cannot
restart a running plan or transfer its authorization.

**The Advisor checks the original assignment before sending another.**
If the Advisor exited while a worker was still running, use
`dsq resume feature-search`. The Advisor can check the
[original UUID](cli.md#record-decisions-and-dispatch-work), even if the
approval or handoff changed. Find it in `dsq status feature-search --local --details`.
Recovery reads up to 1,000 lines of worker
output when it needs a reply. A receipt saved by DeltaSquad survives scrollback
loss. An uncaptured reply can scroll out of reach.

**“Remains blocked”** means the same worker kept reporting a block for
at least ten seconds. DSQ shows one notice for that continuous block and
keeps waiting. Inspect the actual prompt. On a managed POSIX worker view,
use Ctrl+\ for input options when offered. Idle or unknown activity cannot
establish that permission is needed. If a view disappeared or input
changed hands, check the original UUID and writer before resuming. A
provider may fold its own prompt or end its wait independently of DSQ.

| Assignment state | What to do |
| --- | --- |
| `preparing` | Check whether startup is still in progress. A later check can mark an abandoned preparation as failed if its owner exited before recording a send intent. |
| `intent` or `dispatch_unknown` | Delivery or the result is unresolved. Query the same UUID, inspect the worker's output and check for a missing Reviewer report. Keep the slot reserved. |
| `blocked` | Resolve the reported obstacle and check the same UUID for a later reply. |
| `completed` | Inspect the diff, actual test output and any report. Confirm that they still cover the code under review. |
| `failed` or `interrupted` | Inspect partial changes and confirm the worker has stopped working on this task before preparing a replacement with a fresh UUID. |

Read the assignment's `error` and `next` in `status --json`.
A missing Reviewer report requires the exact assigned report and UUID.
Check **Live (Core)** in `status --details` before reading any terminal output.
An idle terminal alone cannot establish success.

| Diagnostic | Safe recovery |
| --- | --- |
| `cliError: true` | Check the original worker tab for quota, connectivity or another CLI error. Pause retries. Once the worker can continue, collect the same UUID with `dsq dispatch --session feature-search --status <uuid>`. A live error alone cannot release the slot or prove failure. |
| `cliBlocked: true` in a dispatch response | Check the role and slot. Core saw a blocked CLI, possibly for a reason unrelated to permissions. Use existing evidence or allowed tools first. Keep the original UUID. Offline status cannot see live prompts. |
| Completed review with changed inputs | Check `delivery.reports[].integrity`. A receipt can arrive after the dispatch, approval snapshot, documents or evidence changed. Recover trusted inputs, repeat affected checks and use a new review round and path. Never overwrite a sealed file. |
| `gone` or `reused_address` | Recovery returns immediately. Verify what happened to the original work. Never read or kill a replacement terminal. |
| Ownership or identity mismatch | Stop and investigate the instance, labels and worktree. Missing labels alone do not prove a replacement, especially for v0.8.0 records without creation proof. |
| Core unavailable | Restore connectivity to the original Core and retry the same UUID. A different Core ID blocks automatic reuse. |
| Incomplete stop | Inspect the failure, restore access or resolve the identity issue, then retry the same explicit stop. Leave the stop guard intact. |

Until a definitive receipt or confirmed interruption, the slot and Builder
file and worktree reservations remain occupied. Preserve the evidence and
ask the user before stopping an unresolved worker. Stop checks disk first,
then collects any late reply from the verified original terminal. Only
still-pending work becomes `interrupted`.

When the task itself changed, inspect `continuity.changes` in
`dsq status feature-search --json` before replacing a stale request. Check
`requiredGates`, `outsideDraft`, stale checks and reviews, and outstanding
findings. [Renew approval](workflow.md#change-an-existing-task) before new
work. The read-only recovery panel also shows the last confirmed context
on reattachment, even if the current drafts have invalidated it.

## A worker is waiting or a slot is busy

On macOS and Linux, a read-only worker pane with a different size from the
worker terminal shows refreshed plain text. It wraps long lines to the pane,
keeps the latest rows visible and leaves the worker's dimensions unchanged.
Colors and scrollback are unavailable in this mode. To inspect history, use
`hc read --lines 80 <address>` on the same Core. During an assignment,
`Ctrl+\` still opens the input menu.

Use `dsq worker list --session feature-search` to locate the role and slot.
Prewarming loads a role contract and waits for the Advisor to dispatch work. Check
the [handoff requirements](workflow.md) before starting more workers.

- **A prompt ignores my keys.** Builder and Reviewer tabs open read-only.
  On macOS and Linux, while waiting for a receipt, press `Ctrl+\` in the
  worker tab. Select **Take temporary control** and press Enter. Check
  the prompt yourself. Press `Ctrl+\` again to resume observing. Esc in
  the input menu detaches the view. The Advisor keeps its own input.
- **The GUI says idle.** If the tab says **Activity unknown**, Core has no
  activity signal for that worker. Inspect the terminal before deciding
  whether it needs input. **Blocked** alone cannot identify a permission
  request. New [Codex workers](adapters.md#what-protects-the-review-workspace)
  cannot request sandbox escalation. An older live worker keeps its launch policy.
- **The Advisor asks to run a dispatch after plan approval.** The CLI
  evaluates the command separately. For example, Antigravity may ask when
  the repository has no commits and edits could be hard to undo. Inspect
  the command and workspace in the Advisor tab. If you allow it, let the
  original dispatch finish before considering another attempt.
- **Assignment ID content conflict.** Query the original UUID first. Give a
  different assignment its own UUID and confirm that the relevant approvals
  still apply.
- **Builder inputs rejected.** The coordinator saved the receipt but could
  not verify the dispatched inputs. Compare the actual work with the original
  approval and handoff. Restoring a file cannot clear this block. After
  inspecting the changes, explicitly stop that slot before assigning new work.
- **Advisor permissions changed.** Attach to the existing process to recover
  work. To use the new rules, finish or recover outstanding assignments
  before explicitly stopping and restarting the session.
- **Cannot archive Reviewer draft.** Check the submission file named at
  startup and the assigned round path. Keep both in place. A stale or invalid
  submission cannot complete a new review. The original Reviewer can correct
  its submission and the Advisor can collect the same UUID. If the destination
  already contains a different report, stop the unresolved task explicitly
  before assigning a fresh round.
- **Slot or scope busy.** Check earlier assignments for unresolved results.
  Builders in one session need disjoint, exact file paths within the approved
  worktree. Avoid directory names, globs and link aliases.
- **Workspace busy.** Another session sharing the state root has an unresolved
  Builder in this worktree. Recover the original assignment before trying
  again. For parallel sessions, use separate worktrees.
- **Prewarmed slot differs.** Check the CLI, model, worktree and slot against
  `plan.json`. Keep an existing worker intact and use the suggested free
  slot for an unsent assignment. Match its handoff filename, slot and
  report path. Changing the plan requires a new decision.
- **Message too long.** Keep the serialized dispatch below 900 UTF-8 bytes.
  Shorten the review `lens` and put details in the handoff body.

## An automatic check cannot run

Keep the writable Advisor view attached. Before Gate 2, have the Advisor run
`dsq verify --session feature-search --preflight`. If a tool is missing,
check the `PATH` of the process that started DeltaSquad. Local tools must
resolve outside the target worktree.

- **Dependencies or sockets missing.** [Isolated Node tests](workflow.md#automatic-node-tests)
  cannot use them. For trusted projects, consider a [local batch](workflow.md#trusted-local-checks)
  with explicit dependency preparation. A new execution method needs a new
  plan decision. Reported results cannot replace a managed check.
- **Declined.** Respect the decision. Do not route the same command through
  a worker. Agree on another verification method if the check is required.
- **No prompt appeared.** `undelivered` means there was no writable view.
  `expired` means no view claimed the request in time. Neither started
  a batch. Reconnect the Advisor, then repeat the original verification
  request. Keep `--retry` only if the expired request was itself a retry.
  A live agent alone cannot display a decision.
- **Timeout or disconnect during execution.** Repeat `dsq verify --session feature-search --candidate <id>`
  to inspect the original request. If its outcome is unknown, establish
  whether the process is still active before requesting another run.
- **Failed.** Inspect the first failing log and counts. For a code defect,
  the Advisor can [coordinate a repair](workflow.md#resolve-findings) and
  verify the new candidate. If the execution environment changed but the
  code did not, `--retry` requests confirmation to run again. A local batch
  restarts from the first step in a fresh copy.

## The Reviewer finished but the result is unresolved

Find the session directory with `dsq status feature-search --local`.
For round 1 and slot 1, the published report is `reports/round-1-r1.md`.
If the Reviewer was given a [submission file](adapters.md#when-can-a-reviewer-submit-without-a-prompt),
check that file first. DeltaSquad publishes it after receiving a matching
`DSQ_RESULT` and validating the report. Have the Reviewer correct missing
evidence in its assigned file, then query the original UUID.

A reply or a prose report alone cannot satisfy a required review. Check the
single `DSQ_REVIEW` line against the assignment ID, candidate ID, round, slot,
lens and findings in the [Reviewer contract](../assets/roles/reviewer.md).
For a replacement review use a fresh round, assignment ID and report path.
The [Reviewer's launch directory](adapters.md#what-protects-the-review-workspace)
can be the report directory while the reviewed worktree remains the same.

## Gate 3 is blocked

Inspect `delivery.issues` in `dsq status feature-search --json`. Collect
outstanding replies and investigate changes outside the approved files,
including any Git HEAD or index changes. Preserve the user's existing work.

1. Once Builders finish, the Advisor runs `dsq candidate --session feature-search`
   **before** the checks. If the candidate changed, repeat verification.
2. Complete the [approved checks](workflow.md#record-checks-for-the-current-candidate)
   using `verify` for managed checks and `record-checks` for reported results.
   Only optional checks may be skipped with a reason.
3. When mandatory checks pass, obtain the required review and resolve
   outstanding Blocker or Major findings. If a report shows `evidence changed`,
   ask for a follow-up on the current results. Inspect the diff and original
   outputs before accepting Gate 3.
4. If `delivery.ready` is true but the Advisor finds an exception to an
   agreed behavior, investigate it first, even for a Minor. Keep the draft
   unmarked until the conclusion is supported. Preserve the sealed report.
5. For a draft error, save `03-review.md` as a regular UTF-8 file in the
   session directory. Replace the placeholder with the actual outcome and
   exceptions. Remove old markers and copy `delivery.deliveryMarker` from
   current status onto the last nonblank line exactly once. Updated reports
   can change it even when the code stays the same. Request Gate 3 again.
   A note-only correction needs no new dispatch. A pending request becomes
   stale after any edit. A later edit leaves an accepted snapshot intact.

If this keeps happening after an upgrade, compare [custom role
overrides](configuration.md) with the [current Advisor contract](../assets/roles/advisor.md).
Local overrides continue to take precedence.

If the squad [pauses repairs](workflow.md#resolve-findings), read
`retrospective.md` before [authorizing further work](cli.md#review-a-pending-decision).
Outstanding findings still require resolution.

## A session is missing or the view is read-only

1. Run `dsq ls --all` to find the saved workspace path. Use that path
   with `--dir`. Also check which user account and [state directory](configuration.md)
   you are using. If activity is `unknown`, check the original Core and
   `dsq status feature-search --details` before restarting anything.
2. Use `dsq resume feature-search` to continue the saved task. To connect
   only if the role already exists, use `dsq attach feature-search`.
3. Only one view can send input to the Advisor. To move control or
   recover from `Advisor input: disconnected`, run
   `dsq attach feature-search --write`. If the transfer times out, detach
   the previous input view and retry.

A running role can outlive its window. Check `dsq status feature-search`
for the Advisor input state and connected terminal IDs. An unchanged GUI
tab that returns to a shell can be labeled `Detached`. A connected view
stays listed even when the agent publishes no activity. Its idle indicator
describes the view in that case. Stopping a worker leaves Advisor input
connected.

Restoring a task
preserves its saved documents, decisions and evidence. A new provider
process may lack the prior CLI conversation or unsaved state.

In the Herdr GUI, open the project in the intended space and run
`dsq resume feature-search`. DSQ can move a view after confirming that the
original space has gone, the roles still belong to this Core and no other
view holds input. If the original space still exists, return there.

### Recover a session without runtime metadata

If `runtime.json` is missing, confirm that the foreground Advisor has exited
before running `dsq resume feature-search --confirm-legacy-advisor-stopped`.
The same flag is available on `start`. It allows recovery to proceed and
cannot stop a running process.

### Core identity or lock errors

For a Core identity mismatch, check the original user, Core session and socket.
Reconnect to the original Core before operating on managed roles. A restart
under the same Core ID triggers revalidation. A different Core ID blocks
automatic reuse.

The state directory and the npm prefix used for updates must support hard
links within a directory. If an error mentions `link` or unsupported file
operations, verify permissions and use a local filesystem that supports
hard links. Keep the original records when moving state.

For a busy lock, wait for the named process to finish. DeltaSquad can recover
a lock after verifying its owner has exited. If it reports a malformed or
unknown lock, preserve the session files and inspect the owner and filesystem
before taking further action. Avoid deleting locks or editing runtime records
while a session may still be active.

## The wrong CLI runs or setup reports a missing tool

Check `dsq --version` in the terminal where you will start the session.

| Check | macOS or Linux | PowerShell |
| --- | --- | --- |
| Which launcher runs first? | `command -v dsq` | `Get-Command dsq -All` |
| Which Node runtime is active? | `node --version` | `node --version` |
| Where does npm install global packages? | `npm prefix -g` | `npm prefix -g` |
| Which version is installed there? | `npm ls -g --depth=0 deltasquad` | `npm ls -g --depth=0 deltasquad` |

Switch to the intended Node environment and check PATH for older launchers.
If needed, reinstall the verified archive using the [installation guide](getting-started.md).
On Windows, an unsupported batch shim requires a supported launcher or an
executable target.

Run `dsq doctor` after setup. Missing `hc` prevents plain terminal use too.
Review the dependency plan with `dsq setup`. Complete any manual installation
or sign-in steps through the selected CLI. An `unknown` authentication result
requires checking that CLI directly. For a plugin warning, inspect the named
[adapter manifest](adapters.md) and its command arguments.
