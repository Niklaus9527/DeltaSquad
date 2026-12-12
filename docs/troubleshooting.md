# Troubleshooting

[DeltaSquad](../README.md) · [Installation](getting-started.md) · [CLI reference](cli.md)

Keep the original workspace path, session name and assignment UUID during
recovery. Run the examples from your project and replace `feature-search` with
your session name.

## An assignment timed out

**Check the existing UUID before sending anything else.** Find it in the
original dispatch output, the handoff or the assignments shown by
`dsq status feature-search`. Substitute that UUID in the following command.

```text
dsq dispatch --session feature-search --status <uuid>
```

This collects a result even if the approval or handoff changed after dispatch.
After `--no-wait`, check promptly. Recovery reads up to 1,000 lines of Worker
output when it needs a reply. A receipt saved by DeltaSquad survives scrollback
loss. An uncaptured reply can scroll out of reach.

| Assignment state | What to do |
| --- | --- |
| `preparing` | Check whether startup is still in progress. A later check can mark an abandoned preparation as failed if its owner exited before recording a send intent. |
| `intent` or `dispatch_unknown` | Delivery or the result is unresolved. Query the same UUID, inspect the Worker's output and check for a missing Auditor report. Keep the slot reserved. |
| `blocked` | Resolve the reported obstacle and check the same UUID for a later reply. |
| `completed` | Inspect the diff, actual test output and any report. Confirm that they still cover the code under review. |
| `failed` or `interrupted` | Inspect partial changes and confirm the Worker has stopped working on this task before preparing a replacement with a fresh UUID. |

If the outcome remains unclear, inspect the terminal address in `dsq status`
and read that Worker with `hc read <address>` when `hc` is on your PATH. An idle
terminal alone cannot establish success. Preserve the evidence and ask the
user before stopping an unresolved Worker.

## A Worker is waiting or a slot is busy

Use `dsq worker list --session feature-search` to locate the role and slot.
Prewarming loads a role contract and waits for Lead to dispatch work. Check
the [handoff requirements](workflow.md) before starting more Workers.

- **Stale approval.** If requirements changed, ask the user to review requirements
  and then design again. If only design changed, renew Gate 2. A lightweight
  decision covers one assignment UUID.
- **Assignment ID content conflict.** Query the original UUID first. Give a
  different assignment its own UUID and confirm that the relevant approvals
  still apply.
- **Slot or scope busy.** Check earlier assignments for unresolved results.
  Builders in one session need disjoint file paths. Separate sessions can
  still collide on disk, so keep one active writing session per worktree.
- **Message too long.** Keep the serialized dispatch below 900 UTF-8 bytes.
  Shorten the review `lens` and put details in the handoff body.

## The Auditor finished but the result is unresolved

Inspect the assigned report under the session directory printed by `dsq status`.
For round 1 and slot 1, look for `reports/r1-a1.md`. The report must contain the
assignment UUID. Check that the Auditor could write this file and emitted a
matching `DSQ_RESULT` line. Have the Auditor supply missing evidence, then
query the original UUID. Keep the report and the reply for human review.

If the diff looks wrong, compare the Builder and Auditor working directories
with the session workspace. In v0.3.0, `--cwd` can move execution away from
the root used for file checks. Pause edits, locate the actual changes and
arrange a review of that exact worktree. For future tasks, use the worktree
as the session's `--dir` throughout.

## A session is missing or the view is read-only

1. Run `dsq sessions --all` to find the saved workspace path. Use that path
   with `--dir`. Also check which user account and [state directory](configuration.md)
   you are using. If Core is unreachable, live roles may appear stopped.
2. Use `dsq attach feature-search` for a running Lead or
   `dsq resume feature-search` to restore the saved task.
3. Only one view can send input to Lead. To move control, run
   `dsq attach feature-search --write`. If the transfer times out, detach
   the previous input view and retry.

### Legacy sessions

When a session lacks `runtime.json`, first locate the old foreground Lead
and confirm it has exited. Only then use
`dsq resume feature-search --confirm-legacy-lead-stopped`.
The same flag is available on `start`. It lets restoration proceed and
cannot stop an old process.

### Core identity or lock errors

For a Core identity mismatch, check the original user, Core session and socket.
Reconnect to the original Core before operating on managed roles. A restart
under the same Core ID triggers revalidation. A different Core ID blocks
automatic reuse.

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
