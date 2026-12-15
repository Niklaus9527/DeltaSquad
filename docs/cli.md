# CLI reference

[DeltaSquad](../README.md) · [First task](getting-started.md) · [Troubleshooting](troubleshooting.md)

This reference covers the [current source](getting-started.md#try-the-source-build).
For a local build, substitute `node /absolute/path/to/dist/cli.js` for `dsq`.
Installed packages also expose `deltasquad`. Check `dsq start --help` and
`dsq dispatch --help` in the terminal you use.

## Choose a workspace and session

Run task commands from the project directory. To work elsewhere, pass
`--dir <path>` on **each** command for that project. A session name belongs to
one workspace. It uses 1–64 ASCII letters, digits, dots, underscores or hyphens
and starts with a letter or digit.

Choose the command that matches your situation. These are independent examples.

| Goal | Command | Effect |
| --- | --- | --- |
| Start a new task | `dsq start` | Creates a timestamped session and attaches to the Advisor. |
| Name a task | `dsq start feature-search` | Creates the session or reopens it with its saved documents and role choices. |
| Return to the most recently updated session | `dsq start --last` | Requires an existing session. Omit the session name. |
| Find a task | `dsq sessions` or `dsq ls` | Lists saved sessions with live roles, update times and CLI choices. |
| Continue a specific task | `dsq resume feature-search` | Reuses or starts the managed Advisor using the saved role choices. |
| Connect from another terminal | `dsq attach feature-search` | Connects to existing roles. If another view owns Advisor input, this one observes. |
| Move Advisor input here | `dsq attach feature-search --write` | Requests input transfer and waits for the previous writer to release it. |
| Inspect a task | `dsq status feature-search` | Summarizes gates, outstanding work, blockers, next action and live roles. |
| Investigate a task | `dsq status feature-search --details` | Adds approved scope, assignment IDs, full evidence summary, runtime, terminals and up to eight recent events. Add `--local` for the saved details only. |
| Check offline | `dsq status feature-search --local` | Shows the session directory and a local summary without contacting Core. |
| Inspect structured evidence | `dsq status feature-search --json` | Returns local status as JSON, including the current candidate and blockers when available. |

Both `resume` and `attach` offer a picker in an interactive terminal when you
omit the name. In scripts, `resume` requires a name. Bare `attach` selects the
most recently updated live session or fails when none is live.
If a session lacks `runtime.json`, see [Recover a session without runtime
metadata](troubleshooting.md#recover-a-session-without-runtime-metadata)
before starting or resuming it.

**Scope of `--all`** varies by command. `dsq sessions --all --json` returns
structured summaries across workspaces. `dsq status --all` and `dsq stop --all`
cover sessions in the selected workspace only. For those two commands, choose
either a name or `--all`. Without either, they select the latest session there.

In `sessions --json`, a custom command appears as a `sha256-` fingerprint in
the role's `model` field. Ordinary model IDs remain visible.

Listings and batch stops cover sessions using the current role schema.
If the latest session uses an earlier schema, specify a current session
by name. Use the original version to open the older session.

### Read the recovery brief

`attach` (including observation and `--write`), `resume`,
`start <existing>` and `start --last` show existing progress before opening
the Advisor terminal. On interactive POSIX terminals, press Enter to continue.
Esc also continues, but can pause the next [decision](troubleshooting.md#an-approval-is-missing-or-stale)
if the terminal input is ambiguous. Choose **View details** with ↑ or ↓ and Enter.
Use ← and → for pages. The panel cannot approve a request or run a check.
Windows and non-TTY callers receive a text brief. Empty sessions skip it.

`status` separates **Persisted (offline)** from **Live (Core)**. The latter
reports live, finished or unavailable roles, identity mismatches or an
unreachable Core. Both `--local` and `--json` omit the live probe.
The JSON `continuity` object adds the following to v0.8.0 status.

| Field | What to inspect |
| --- | --- |
| `confirmed` | Last decisions with timestamps and active flags, requirements excerpt and previous scope |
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

## Check or install an update

`dsq update --check` reads the latest stable release metadata from GitHub.
It exits successfully whether or not an update is available. Session
commands never check for updates in the background.

Installation requires a regular global npm installation with both launchers
pointing to the running package. For source builds, update your checkout
and rebuild. For npm, collect outstanding results and stop active roles
in each session. Run `dsq update` in a separate interactive terminal.
If a newer version is available, review the release link and the global
npm installation path. Type `UPDATE` to proceed. Any other answer cancels.

DeltaSquad verifies the archive against `SHA256SUMS` and checks its package
name, version and CLI entry. npm may fetch dependencies from its configured
registry. The updater leaves your settings and saved sessions in place.
When switching from v0.5.0 to v0.6.0, follow the
[role setup instructions](getting-started.md) before running diagnostics.

Run `dsq --version` and `dsq doctor` to verify the result. If installation
fails, follow the [recovery steps](troubleshooting.md#an-update-did-not-complete).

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
Startup and resume check the session models. Worker startup and new
dispatches check the effective selection, including overrides. An unlisted
model triggers a warning when the CLI provides a live catalog. Recovery by
UUID skips this check. Diagnostics never run inference or switch models.
After changing an approved role, have the Advisor check the
[plan](workflow.md#approve-the-design-and-plan) and request fresh approval.

## Manage workers

The Advisor normally starts workers on first dispatch. These commands
address individual Builder or Reviewer slots. Specify
`--session` to avoid selecting the latest session by accident.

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
session roles unchanged. A matching live instance can be reused. A change
can replace an idle worker, while an unresolved assignment can block replacement.

- Omit **all three** overrides on dispatch to retain a verified live worker's
  settings, including a separate working directory.
- Supply **any one** and DeltaSquad resolves the remaining settings from the
  session. For example, passing only `--model` can return a worker to the
  session workspace. Changing `--cli` requires `--model`.

For a new assignment, the effective CLI, model and worktree must match
`plan.json`, including any settings inherited from a waiting worker.
`--dir` always locates the session. If you approve a separate worktree,
pass its absolute path as `--cwd` on both Builder and Reviewer dispatches.
Builder file paths resolve from that worktree. Depending on the
[adapter](adapters.md#what-protects-the-review-workspace), the Reviewer
process may start in the session's report directory.

## Record decisions and dispatch work

The Advisor prepares the [documents and handoffs](workflow.md), requests
decisions and collects replies. Replace angle brackets and their contents
with the indicated value.

| Operation | Syntax |
| --- | --- |
| Request approval of requirements | `dsq request-approval --session feature-search --gate 1 --wait` |
| Request approval of the design and plan after Gate 1 | `dsq request-approval --session feature-search --gate 2 --wait` |
| Combine the first two decisions for one small, reversible Builder task | `dsq request-approval --session feature-search --lightweight --wait` |
| Resume waiting for the same request | `dsq request-approval --session feature-search --request <request-id> --wait` |
| Confirm in a separate terminal | `dsq approve --session feature-search --request <request-id>` |
| Send a prepared Builder handoff | `dsq dispatch --session feature-search --role builder --slot 1` |
| Collect an existing result | `dsq dispatch --session feature-search --status <assignment-uuid>` |

Choose either `--gate` or `--lightweight` for a new request. With `--wait`,
the writable Advisor view on an interactive POSIX terminal can display
the decision. The wait lasts 300 seconds by default. Use `--timeout <seconds>`
to change it. With `--wait --json`, inspect `status`.

| Status | Meaning |
| --- | --- |
| `approved` | The exact decision is still valid. The waiting call succeeds. |
| `revise` | The user returned to discussion. This ID can no longer be approved. |
| `timeout` or `fallback` | No approval. Resume by ID or use the supplied approval command. |
| `stale` | Check the current inputs and decisions before requesting another approval. |

Without `--wait`, the command prints the executable and project path for
independent approval. Add `--json` for the request snapshot summary and ID.
Only a successfully created request supersedes a pending one.

Replace the default `01-requirements.md` before Gate 1 and `02-design.md`
before Gate 2. Use `--lightweight` only after editing both. Rejection for
a default draft writes no request snapshot and leaves any pending request
intact. [Edit the named drafts and request again](troubleshooting.md#an-approval-is-missing-or-stale).
Lightweight still requires a plan, checks, independent review and Gate 3.

On Windows or when the view cannot take input safely, use **a separate
interactive terminal**. Run the matching `approve` command, inspect the
request ID and summary and type `APPROVE` only to accept. DeltaSquad rejects
managed role contexts and non-interactive confirmation. It checks the
request and inputs again before recording the decision. Repeating an
approved ID shows the prior decision without granting new authority.
These checks cannot authenticate processes sharing your OS account.

Dispatch requires `builder` or `reviewer` and defaults to slot 1. The default
wait is 600 seconds. Set `DELTASQUAD_DISPATCH_TIMEOUT_MS` in milliseconds or
use `--timeout <seconds>` with a positive integer for a single call.
`--no-wait` sends once and returns. Use `--status` with the original UUID
to collect immediately, or add `--timeout <seconds>` to wait for the reply.
Recovery needs no role and never sends another assignment. It checks saved
receipts first. A missing or reused terminal ends the wait immediately,
even with `--timeout`. The assignment stays reserved without a final receipt.
Inspect the returned JSON `state` before acting on the result. An online
wait can also return `cliBlocked: true` for a live CLI reported as blocked.
This observation does not identify the cause. Retry `--status` with the
original UUID. A worker's own `state: "blocked"` carries a separate reply.
An earlier UUID remains recoverable when documents or approvals change.
See [timeout recovery](troubleshooting.md#an-assignment-timed-out).

## Verify and accept a candidate

| Operation | Command |
| --- | --- |
| Check execution conditions before Gate 2 | `dsq verify --session feature-search --preflight` |
| Capture a candidate after all Builders finish, before checks | `dsq candidate --session feature-search` |
| Run the [local batch](workflow.md#trusted-local-checks) or [isolated Node tests](workflow.md#automatic-node-tests) | `dsq verify --session feature-search --candidate <id>` |
| Import [reported results and logs](workflow.md#reported-checks) | `dsq record-checks --session feature-search --file checks.json` |
| Send a prepared review handoff | `dsq dispatch --session feature-search --role reviewer --slot 1` |
| Inspect current evidence and outstanding findings | `dsq status feature-search --json` |
| Request final acceptance when `delivery.ready` is true | `dsq request-approval --session feature-search --gate 3 --wait` |

Use the `id` from `candidate` with `verify`. Keep the writable Advisor view
open. A `local` batch needs one explicit decision for this candidate. It runs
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

If a [repair pause](workflow.md#resolve-findings) requires a human decision,
read the Advisor's `retrospective.md` and run
`dsq acknowledge-retrospective --session feature-search` in a separate interactive terminal.
Type `APPROVE` to authorize further repairs. Open findings remain in effect.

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
