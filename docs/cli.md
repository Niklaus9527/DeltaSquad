# CLI reference

[DeltaSquad](../README.md) · [First task](getting-started.md) · [Troubleshooting](troubleshooting.md)

Start with `dsq` in the project directory. Use `dsq --help` for the five
session commands and three environment commands. The full name `deltasquad`
works too. For a [source build](getting-started.md#try-the-source-build),
substitute `node /absolute/path/to/dist/cli.js` for `dsq`.

## Choose a workspace and session

Run task commands from the project directory. To work elsewhere, pass
`--dir <path>` on **each** command for that project. A session name belongs to
one workspace. It uses 1–64 ASCII letters, digits, dots, underscores or hyphens
and starts with a letter or digit.

In an interactive terminal, `dsq` shows the project and offers **New session**
alongside saved tasks. **Continue** opens an existing Advisor, **Resume**
restores one and **Inspect** checks uncertain activity. Cancel to leave the
session unchanged. Without a terminal, bare `dsq` prints help and exits 1.

| Goal | Command | Effect |
| --- | --- | --- |
| Start a new task | `dsq start` | Creates a timestamped session and attaches to the Advisor. |
| Name a task | `dsq start feature-search` | Creates the session or reopens it with its saved documents and role choices. |
| Return to the most recently updated session | `dsq start --last` | Requires an existing session. Omit the session name. |
| Find a task | `dsq ls` (alias `sessions`) | Lists saved sessions with live roles, update times and CLI choices. |
| Continue a specific task | `dsq resume feature-search` | Uses saved role choices. If this session does not exist, the command fails without creating a task. |
| Inspect a task | `dsq status feature-search` | Summarizes gates, outstanding work, blockers, next action and live roles. |
| Investigate a task | `dsq status feature-search --details` | Shows running and installed versions, scope, assignments, evidence, terminals and up to eight recent events. Add `--local` for the saved details only. |
| Check offline | `dsq status feature-search --local` | Shows the session directory and a local summary without contacting Core. |
| Inspect structured evidence | `dsq status feature-search --json` | Returns local status as JSON, including the current candidate and blockers when available. |

Inside a managed Advisor, plain `status` for its own session shows the saved
summary without opening a Core connection. When the Advisor uses a coordination
channel, `--details` also stays offline. For live diagnostics run
`dsq status feature-search --details` in a regular terminal.

Without a name, `dsq resume` offers a picker. In scripts it requires a name.
To end a task, [choose which roles to stop](#stop-a-task).
If a session lacks `runtime.json`, see [Recover a session without runtime
metadata](troubleshooting.md#recover-a-session-without-runtime-metadata)
before starting or resuming it.

**Scope of `--all`** varies by command. `dsq ls --all --json` returns
structured summaries across workspaces. `dsq status --all` and `dsq stop --all`
cover sessions in the selected workspace only. For those two commands, choose
either a name or `--all`. Without either, they select the latest session there.

In `ls --json`, use `activity` to distinguish `live`, `stopped` and `unknown`.
The legacy `live` flag is false for both stopped and unknown sessions.
When the Advisor is live, `advisorInput` describes its input lease.
Use `dsq status <session>` to check the actual connected view.
A custom command appears as a `sha256-` fingerprint in the role's `model`
field. Ordinary model IDs remain visible.

Listings and batch stops cover sessions using the current role schema.
If the latest session uses an earlier schema, specify a current session
by name. Use the original version to open the older session.

### Read the recovery brief

Reopening a task shows existing progress before opening the Advisor
terminal. On interactive POSIX terminals, press Enter to continue.
Esc also continues, but can pause the next [decision](troubleshooting.md#an-approval-is-missing-or-stale)
if the terminal input is ambiguous. Choose **View details** with ↑ or ↓ and Enter.
Use ← and → for pages. After an ordinary wait expires, the writable view
can offer **Reopen pending decision**. This opens the original request for
review in a separate prompt. The panel cannot approve it or run a check.
Windows and non-TTY callers receive a text brief. Empty sessions skip it.

`status` separates **Persisted (offline)** from **Live (Core)**. The latter
reports live, finished or unavailable roles, identity mismatches or an
unreachable Core. Both `--local` and `--json` omit the live probe.
The JSON `continuity` object contains the following fields.

| Field | What to inspect |
| --- | --- |
| `confirmed` | Last decisions with timestamps and active flags, requirements excerpt and previous scope |
| `timeline` | Approval IDs, times, outcomes and active flags, including requests returned for changes |
| `workspaces` | Per-worktree acceptance, incremental and cumulative counts, and available base branch observations |
| `completed` | Assignment counts, last candidate, checks and reviews |
| `changes` | Changed inputs, plan differences, required gates, workspace and Git drift, stale evidence, findings, incomplete stops and recent Core restarts |
| `next` | Immediate action and who should take it |

History remains visible when authorization expires. Use current `approvals`
and `delivery` for dispatch and acceptance. Restart detection uses a bounded
tail of the session event log, so older restarts can drop out of the brief.

`continuity.changes.persistentFindings` lists serious IDs still open across
three distinct reviewed revisions. The field is absent when empty. This
[review hint](workflow.md#resolve-findings) adds no approval or repair round.

Both local status modes can read the worktree, Git metadata, logs and reports.
In JSON, check `dir` for the session directory, `approvals.pending.id` for a
pending request, `assignments` for existing UUIDs and `next` for a suggested
action. When `delivery` is available, inspect `delivery.issues` before requesting
Gate 3. If it is null, check `approvals.reason` and `problem`. With `--all`,
`status --json` returns an array.

Use `--details` to inspect other worktrees. The short status labels historical
acceptance as last recorded until those worktrees are checked. For the active
plan, `delivery.baseBranch` distinguishes a local observation from a verified
remote. In a follow-up iteration, `delivery.changes` is relative to
`delivery.acceptedCandidate` and `delivery.cumulative` covers the whole task.

An automatic execution message means the original writer still appears
to own the work. It does not establish that the model is responding.
If status asks for an ownership check, inspect the original role and
assignment before taking action. A missing tab alone cannot establish
that a worker stopped. Reading status never sends or collects a task.

## Review a pending decision

The writable Advisor view normally offers the decision in place. On Windows
or when that view cannot take your input, use the command DSQ prints for
the current request. You can also run `dsq status feature-search` after the
in-view wait ends. Copy the **whole command** into a separate interactive
terminal, review the request ID and summary, then type `APPROVE` only if
you agree. The command uses the matching executable and project path.

Use `DETAILS` for the comparison and decision history or `REVISE` to return
the request to discussion. Explain the needed changes to the Advisor. To
inspect a previous approval, use the same command with an approved request
ID from the timeline. It shows the frozen inputs and records no new decision.

At Gate 3, `approve --request <id>` shows the same summary as the writable
view. The first lines quote the Advisor's conclusion and exceptions. Check
the separate DSQ figures for check sources and execution permissions, test
counts, skips, review coverage and open findings. Missing test counts show
as `unknown`. Type `DETAILS` to read the frozen note and evidence before
typing `APPROVE`. Acceptance grants no new command or publishing rights.

A pending Gate uses `approve`. A [repair pause](workflow.md#resolve-findings)
uses `acknowledge-retrospective` once the Advisor has written the analysis.
Acknowledging it permits another repair attempt. Findings stay open.

DSQ rejects managed roles and non-interactive input. It rechecks the inputs before
recording a decision. Repeating an approved ID shows the prior decision.
These checks cannot authenticate processes sharing your OS account.

## Stop a task

An explicit stop first collects any available receipt from disk or a verified
terminal. It checks identity again before cleanup. Only unresolved assignments
are interrupted. A failed stop leaves the stop guard active. Correct the
problem and retry the same stop.

Check `dsq status feature-search` first. Stopping a worker can interrupt
unfinished work. Closing a viewer leaves the underlying role running.

| Intended scope | Command |
| --- | --- |
| Workers in one session, keeping the Advisor | `dsq stop feature-search` |
| All roles in one named session | `dsq stop feature-search --include-advisor` |
| Workers across this workspace, keeping each Advisor | `dsq stop --all` |

`--include-advisor` requires one explicit session name. Session files remain
available for recovery and the shared Herdr Core keeps running.

## Check or install an update

| Command | Effect |
| --- | --- |
| `dsq update --check` | Compare the installed version with the latest stable GitHub release. A successful check exits 0 even if an update is available. |
| `dsq update` | Install that release in the same global npm prefix from a separate interactive terminal. The command authorizes installation. |

No background checks run. The updater verifies both launchers, the
archive against `SHA256SUMS`, and the package name, version and entry point.
npm may fetch dependencies from its configured registry.

From v0.11.0, sessions started in a writable global npm installation
share one verified copy per build under `<prefix>/.deltasquad-runtimes`. If
the new release supports the same session protocol, active sessions keep
working on the original build, including new workers and approval views.
New sessions use the update. After all roles and writers have exited and
outstanding work and decisions are settled, the next resume uses the
installed build. Compare both versions with `dsq status feature-search --details`.

If DSQ cannot verify compatibility, ownership or the saved build, it
defers the update (exit 2). It never stops the squad to install a release.
[Resolve the cause](troubleshooting.md#an-update-did-not-complete) and run
`dsq update` again. Nothing is scheduled for later.

**Upgrading from v0.10.0?** The older updater still asks for `UPDATE`.
Finish existing assignments and [stop the active roles](#stop-a-task) first.
Its sessions did not save a build.

Use one npm prefix, OS user and [state root](configuration.md#locate-settings-and-state).
Keep the same Node runtime, Core, custom contracts and third-party CLIs.
Source builds and manual package replacements fall outside these guarantees.
For source builds, update your checkout and rebuild after work ends.

## Configure tools and roles

`dsq setup` and `dsq doctor` use the global configuration. Neither takes `--dir`.
See [configuration](configuration.md) for presets, paths and login requirements.

| Command or option | Behavior |
| --- | --- |
| `dsq setup` | Choose an interface, configure roles, inspect dependencies and save settings. |
| `dsq setup --ui <mode>` | Choose `plain`, `tui` or `gui` for dependency planning. |
| `dsq setup --preset <name>` | Preselect a preset in the wizard or select it directly with `--yes`. |
| `dsq setup --yes` | Save the named or default preset without prompts. The default UI plan is `tui`. |
| `dsq setup --yes --install-deps` | Also install missing tools eligible for automatic installation. |
| `dsq doctor` | Inspect tools, sign-in probes, model visibility, adapter warnings and declared isolation. |

On `start`, command flags take precedence over saved session roles, then global
defaults. The session saves the resulting choices. Use `--advisor-cli` and
`--advisor-model`, `--builder-cli` and `--builder-model`, or `--reviewer-cli` and
`--reviewer-model`. Changing a CLI requires an explicit model. Pass an empty
string for the CLI default where supported. See [adapters](adapters.md) for
custom command syntax.

An available CLI can still reject a model for the current account.
Startup and resume check the session models. New worker launches check the
effective model against the CLI catalog when available. Dispatch to a
verified live worker and receipt recovery skip the catalog lookup.
Diagnostics never run inference or switch models.
After changing an approved role, have the Advisor check the
[plan](workflow.md#approve-the-design-and-plan) and request fresh approval.

## Advanced recovery

`live` means Core still has a role process. `dsq ls` also shows the
Advisor's input state. `dsq status feature-search` checks the corresponding
views and lists terminal IDs. With disconnected input, attach to the
existing session before asking for a local verification.

`dsq attach feature-search` connects to an existing session. It observes
when another view owns Advisor input. To transfer input, use
`dsq attach feature-search --write` and wait for the original writer to
release it. Without a name, `attach` offers a picker in an interactive
terminal. In scripts, it selects the most recently updated live session or
fails if none is live.

### Manage workers

The Advisor normally starts workers on first dispatch. These commands
address individual Builder or Reviewer slots. Specify
`--session` to avoid selecting the latest session by accident.

Worker tabs normally observe. On macOS and Linux, press `Ctrl+\` in a
worker tab for [temporary input](troubleshooting.md#a-worker-is-waiting-or-a-slot-is-busy)
while awaiting its receipt. Only one DSQ view can control that worker.
Changing Advisor input with `--write` is separate.

| Command | Behavior |
| --- | --- |
| `dsq worker list --session feature-search` | List workers as JSON. Filter by `--role`, `--slot` or both. |
| `dsq worker start --session feature-search --role reviewer --slot 1` | Prepare a waiting worker. Defaults are `builder` and slot `1`. |
| `dsq worker stop --session feature-search --role reviewer --slot 1` | Stop the specified worker. Omitting both filters targets every worker in the session. |

`worker list` and `worker stop` return the same JSON fields as the terminal
list in `status --details`. Each entry includes the address, state, working
directory, DSQ labels and status when available. Process arguments and
environment variables stay private.

Slots range from 1 to 99 per role. To prepare several workers at startup, use
`dsq start feature-search --with builder=1,reviewer=1`. Each count allocates
consecutive slots starting at 1. Workers wait for an explicit assignment.

### Worker overrides

Both `worker start` and `dispatch` accept `--cli <id>`, `--model <model>` and
`--cwd <path>`. An override affects the worker instance and leaves the saved
session roles unchanged. Dispatch reuses a matching live worker. A conflict
leaves it untouched and suggests a free slot for the unsent task. Only
`worker start` can deliberately replace an idle worker.

- Omit **all three** overrides on dispatch to use the approved CLI, model
  and worktree. When starting a custom command or a manifest adapter,
  explicitly pass each changed setting. The model can name a program,
  and the worktree can change where a relative script resolves.
- Supply **any one** and DeltaSquad resolves the remaining settings from the
  session. For example, passing only `--model` can return a worker to the
  session workspace. Changing `--cli` requires `--model`.

Each assignment must match `plan.json`. `--dir` locates the session even
when the approved worktree is elsewhere. Builder file paths resolve from
that worktree. Depending on the
[adapter](adapters.md#what-protects-the-review-workspace), the Reviewer
process may start in the session's report directory.

## Advisor and script reference

The remaining commands support the Advisor and existing automation.
They stay out of `dsq --help`. Each has its own help, for example
`dsq dispatch --help`. Use [status](#read-the-recovery-brief) and the
[decision prompt](#review-a-pending-decision) for day-to-day work.

### Record decisions and dispatch work

On macOS and Linux a managed Advisor can send one JSON action on stdin to
`dsq coordinate --session feature-search` using its injected launcher.
The [Advisor contract](../assets/roles/advisor.md) lists the actions and
the native file alternative. The writable view handles each request once.
Check status after a disconnect and recover the original ID. This channel
has no command to approve a gate or accept a retrospective.

The Advisor prepares the [documents and handoffs](workflow.md), requests
decisions and collects replies. Replace angle brackets and their contents
with the indicated value.

| Operation | Syntax |
| --- | --- |
| Request approval of requirements | `dsq request-approval --session feature-search --gate 1 --wait` |
| Request approval of the design and plan after Gate 1 | `dsq request-approval --session feature-search --gate 2 --wait` |
| Combine the first two decisions for one small, reversible Builder task | `dsq request-approval --session feature-search --lightweight --wait` |
| Resume an ordinary decision without automatic execution | `dsq request-approval --session feature-search --request <request-id> --wait` |
| Send a prepared Builder handoff | `dsq dispatch --session feature-search --role builder --slot 1` |
| Collect an existing result | `dsq dispatch --session feature-search --status <assignment-uuid>` |

For [continuous execution](workflow.md#continuous-execution), the Advisor
sets `"execution":"serial"` on the plan. On a **new** Gate 2 or lightweight
request both JSON routes use `"start":true`. The direct CLI uses
`--wait --json --start`. `status` describes the decision.
`execution.status` describes the run. A `ready` result provides the current
`deliveryMarker` for the [delivery note](workflow.md#accept-delivery).
For `diagnose`, submit a short diagnosis with the `repair` action. Native
file tools use the returned `repairId` and the current channel token.
The coordinate client uses `repairToken`. The direct CLI accepts
`dsq dispatch --session feature-search --repair <repairToken> --note <diagnosis>`
once for that evidence in the same view. Keep the single-use token private. A paused or uncertain result calls
for status inspection. Resuming a request or approving from a separate
terminal records a decision only. Omit the plan field for explicit dispatch.
Repeating a live wait joins the original decision. When the plan was
approved without starting, a fresh `--start` can request a new plan
decision only if no run or assignment started for that approval.

Choose either `--gate` or `--lightweight` for a new request. With `--wait`,
the writable Advisor view on an interactive POSIX terminal can display
the decision. The default wait is 300 seconds, or 900 with `--start`.
Use `--timeout <seconds>` to change it. After timeout or dismissal, the
Advisor checks status once and waits for you. Repeating the original
gate action cannot reopen an unchanged expired request. When you return,
the Advisor resumes an ordinary wait by ID. For an expired serial start,
the Advisor first checks for work already in progress, then names the
expired ID in `{"action":"gate","request":"<uuid>","start":true}` or
`--request <uuid> --wait --json --start`. DSQ rechecks the original inputs
and asks for a new decision. With `--wait --json`, inspect `status`.

| Status | Meaning |
| --- | --- |
| `approved` | The exact decision is still valid. The waiting call succeeds. |
| `revise` | The user returned to discussion. This ID can no longer be approved. |
| `unavailable` | The view could not prepare the planned tools. The Advisor runs preflight, resolves the blocker and requests a fresh decision. No approval was granted. |
| `timeout` or `fallback` | No approval. Wait for the user before reopening a decision. |
| `stale` | Check the current inputs and decisions before requesting another approval. |

Without `--wait`, the command prints the executable and project path for
independent approval. Add `--json` for the request snapshot summary and ID.
Only a successfully created request supersedes a pending one.

Replace the default `01-requirements.md` before Gate 1 and `02-design.md`
before Gate 2. Use `--lightweight` only after editing both. Rejection for
a default draft writes no request snapshot and leaves any pending request
intact. [Edit the named drafts and request again](troubleshooting.md#an-approval-is-missing-or-stale).
[Lightweight approval](workflow.md#lightweight-alternative) covers one
initial assignment and in-scope repairs. Checks, independent review and
Gate 3 still apply.

Collect every pending review of the worktree before dispatching another
Builder. DSQ decides whether the next write is a repair from the collected
evidence. A serial view rechecks ownership and the original assignment
every 600 seconds and keeps waiting while they remain valid.

Explicit dispatch requires `builder` or `reviewer` and defaults to slot 1. The default
wait is 600 seconds. Set `DELTASQUAD_DISPATCH_TIMEOUT_MS` in milliseconds or
use `--timeout <seconds>` with a positive integer for a single call.
`--no-wait` sends once and returns. Use `--status` with the original UUID
to collect immediately, or add `--timeout <seconds>` to wait for the reply.
Recovery needs no role and never sends another assignment. It checks saved
receipts first. A missing or reused terminal ends the wait immediately,
even with `--timeout`. The assignment stays reserved without a final receipt.
Inspect the returned JSON `state` before acting on the result. Two consecutive
live `error` observations end a timed wait early with `cliError: true`.
An immediate or final read can show this hint after one observation.
It does not identify the cause or release the assignment. A timed
wait continues through a CLI prompt. An immediate status check or expired
wait can return `cliBlocked: true`. If sending failed while the CLI was
blocked, check `--status` with the original UUID before deciding how to
recover. A worker's own `state: "blocked"` carries a separate reply.
Consecutive blocked observations of the same task and process spanning
at least ten seconds trigger one notice during the wait. It goes to the
writable Advisor view or the direct command's stderr. The original deadline
and stdout JSON stay unchanged. Check the worker CLI for the actual cause.
An earlier UUID remains recoverable when documents or approvals change.
See [timeout recovery](troubleshooting.md#an-assignment-timed-out).

### Verify and accept a candidate

| Operation | Command |
| --- | --- |
| Check execution conditions before Gate 2 | `dsq verify --session feature-search --preflight` |
| Capture a candidate after all Builders finish, before checks | `dsq candidate --session feature-search` |
| Capture and check in one call when isolated `node-test` is the only check | `dsq candidate --session feature-search --verify` |
| Run the [local batch](workflow.md#trusted-local-checks) or [isolated Node tests](workflow.md#automatic-node-tests) | `dsq verify --session feature-search --candidate <id>` |
| Import [reported results and logs](workflow.md#reported-checks) | `dsq record-checks --session feature-search --file checks.json` |
| Send a prepared review handoff | `dsq dispatch --session feature-search --role reviewer --slot 1` |
| Inspect current evidence and outstanding findings | `dsq status feature-search --json` |
| Request acceptance after checking the evidence and completing the delivery note | `dsq request-approval --session feature-search --gate 3 --wait` |

When `delivery.ready` is true, both `status --json` and the Advisor's
`status` action provide `delivery.deliveryMarker`. Save the outcome and
exceptions in `03-review.md` with this exact comment on the last nonblank
line. Both waiting and non-waiting requests check the note. An edit while
waiting requires a new request. Older frozen requests without the note
retain their original inputs.

The combined call returns `candidateId`, `changed` and `verification`.
Inspect the status even on a nonzero exit. A recorded failure needs diagnosis.
For other plans, use the `id` from `candidate` with `verify`. Keep the writable Advisor view
open. An approved [local batch](workflow.md#trusted-local-checks) runs
with your account's permissions outside the Builder sandbox. Reissue the
same command to check the original run. Add `--retry` only to request
confirmation for a new attempt, including all local preparation steps.

For checks without an action, use that same ID as `candidateId` in the
manifest. Supply manifest and log paths relative to the **session directory**.
`record-checks` validates reported results and hashes the logs. It cannot
run commands or replace a managed result.

All mandatory checks must pass before Reviewer dispatch. Replacing required
evidence requires a new review, even on unchanged code. Git and release
operations require separate permission.
