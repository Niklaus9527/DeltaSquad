# Troubleshooting

[DeltaSquad](../README.md) · [Installation](getting-started.md) · [CLI reference](cli.md)

Use the [build that created the session](getting-started.md).
Keep the original workspace path, session name and assignment UUID during
recovery. From the project, replace `feature-search` with your session name.
Use `dsq status feature-search --local` for a readable summary or
`dsq status feature-search --json` for structured details. Both work without
connecting to Core. Omit both flags to also inspect live processes.

## An update did not complete

Check `dsq --version` and `deltasquad --version` in the original terminal.
If either is missing or the versions differ, locate both launchers and
check your Node environment. With multiple Node installations, each may
have its own global npm prefix.

A failed version check, unexpected release, rejected launcher or incorrect
checksum stops the update before installation. Keep the working version
and retry after resolving the cause. For a source checkout, rebuild from
the chosen revision.

If npm started and the installation broke, check the recovery message for
the release and npm prefix. [Verify the archive](getting-started.md#verify-the-download)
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

Check `approvals.pending.id` in `dsq status feature-search --json`. A failed
draft check leaves that ID in place. Run the matching approval command in
your own interactive terminal, inspect the summary and type `APPROVE` only
if you agree. Leave snapshots and prior decisions intact.

## An assignment timed out

**Check the existing UUID before sending anything else.** Find it in the
original dispatch output, the handoff or the assignments shown by
`dsq status feature-search --local --details`. Substitute that UUID in the following command.

```text
dsq dispatch --session feature-search --status <uuid>
```

This collects a result even if the approval or handoff changed after dispatch.
After `--no-wait`, check promptly. Recovery reads up to 1,000 lines of worker
output when it needs a reply. A receipt saved by DeltaSquad survives scrollback
loss. An uncaptured reply can scroll out of reach.

| Assignment state | What to do |
| --- | --- |
| `preparing` | Check whether startup is still in progress. A later check can mark an abandoned preparation as failed if its owner exited before recording a send intent. |
| `intent` or `dispatch_unknown` | Delivery or the result is unresolved. Query the same UUID, inspect the worker's output and check for a missing Reviewer report. Keep the slot reserved. |
| `blocked` | Resolve the reported obstacle and check the same UUID for a later reply. |
| `completed` | Inspect the diff, actual test output and any report. Confirm that they still cover the code under review. |
| `failed` or `interrupted` | Inspect partial changes and confirm the worker has stopped working on this task before preparing a replacement with a fresh UUID. |

If the outcome remains unclear, find the worker's terminal address in
`dsq status feature-search --details`. Read its output with
`hc read <address>` when `hc` is on your PATH. An idle
terminal alone cannot establish success. Preserve the evidence and ask the
user before stopping an unresolved worker.

## A worker is waiting or a slot is busy

Use `dsq worker list --session feature-search` to locate the role and slot.
Prewarming loads a role contract and waits for the Advisor to dispatch work. Check
the [handoff requirements](workflow.md) before starting more workers.

- **Assignment ID content conflict.** Query the original UUID first. Give a
  different assignment its own UUID and confirm that the relevant approvals
  still apply.
- **Slot or scope busy.** Check earlier assignments for unresolved results.
  Builders in one session need disjoint, exact file paths within the approved
  worktree. Avoid directory names, globs and link aliases.
- **Workspace busy.** Another session sharing the state root has an unresolved
  Builder in this worktree. Recover the original assignment before trying
  again. For parallel sessions, use separate worktrees.
- **Prewarmed slot differs.** Check the CLI, model, worktree and slot against
  `plan.json`. Stop an idle mismatched worker or update the plan and seek
  approval. Verify any `--cwd` against the approved worktree.
- **Message too long.** Keep the serialized dispatch below 900 UTF-8 bytes.
  Shorten the review `lens` and put details in the handoff body.

## The Reviewer finished but the result is unresolved

Find the session directory with `dsq status feature-search --local`.
For round 1 and slot 1, look for `reports/round-1-r1.md`. The report must contain the
assignment UUID. Check that the Reviewer could write this file and emitted a
matching `DSQ_RESULT` line. Have the Reviewer supply missing evidence, then
query the original UUID. Keep the report and the reply for human review.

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
2. Run the approved checks separately. Save raw logs and a manifest with the
   current candidate ID under the session directory, then run
   `dsq record-checks --session feature-search --file checks.json`. The file
   and log paths are session-relative. The command records results and
   hashes logs without running tests. Only optional checks may be skipped
   with a reason.
3. Obtain the required review of the same candidate and resolve outstanding
   Blocker or Major findings. The Advisor can then request Gate 3. Inspect
   the diff and original outputs before approving.

If a defect class recurs a second time, pause for an invariant audit. After
three repair rounds with serious findings still open, conduct a Design &
Root-Cause Retrospective. Review the analysis in the session's
`retrospective.md`. To authorize further repairs, run
`dsq acknowledge-retrospective --session feature-search` in your own
interactive terminal. Outstanding findings still require resolution.

## A session is missing or the view is read-only

1. Run `dsq sessions --all` to find the saved workspace path. Use that path
   with `--dir`. Also check which user account and [state directory](configuration.md)
   you are using. If Core is unreachable, live roles may appear stopped.
2. Use `dsq attach feature-search` for a live Advisor or
   `dsq resume feature-search` to restore the saved task.
3. Only one view can send input to the Advisor. To move control, run
   `dsq attach feature-search --write`. If the transfer times out, detach
   the previous input view and retry.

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
