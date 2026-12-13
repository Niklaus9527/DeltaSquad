# CLI reference

[DeltaSquad](../README.md) · [First task](getting-started.md) · [Troubleshooting](troubleshooting.md)

This reference covers [v0.4.0](getting-started.md#choose-one-installation-path).
Check `dsq --version` in every terminal you use. For a local build, substitute
`node /absolute/path/to/dist/cli.js` for `dsq`. Installed packages also expose
`deltasquad`. Use `dsq --help` or, for example, `dsq dispatch --help`.

## Choose a workspace and session

Run task commands from the project directory. To work elsewhere, pass
`--dir <path>` on **each** command for that project. A session name belongs to
one workspace. It uses 1–64 ASCII letters, digits, dots, underscores or hyphens
and starts with a letter or digit.

Choose the command that matches your situation. These are independent examples.

| Goal | Command | Effect |
| --- | --- | --- |
| Start a new task | `dsq start` | Creates a timestamped session and attaches to Lead. |
| Name a task | `dsq start feature-search` | Creates the session or reopens it with its saved documents and role choices. |
| Return to the most recently updated session | `dsq start --last` | Requires an existing session. Omit the session name. |
| Find a task | `dsq sessions` or `dsq ls` | Lists saved sessions with live roles, update times and CLI choices. |
| Continue a specific task | `dsq resume feature-search` | Reuses or starts the managed Lead using the saved role choices. |
| Connect from another terminal | `dsq attach feature-search` | Connects to existing roles. If another view owns Lead input, this one observes. |
| Move Lead input here | `dsq attach feature-search --write` | Requests input transfer and waits for the previous writer to release it. |
| Inspect a task | `dsq status feature-search` | Shows decisions, evidence, next steps, live roles and up to eight recent events. |
| Check offline | `dsq status feature-search --local` | Shows the session directory and a local summary without contacting Core. |
| Inspect structured evidence | `dsq status feature-search --json` | Returns local status as JSON, including the current candidate and blockers when available. |

Both `resume` and `attach` offer a picker in an interactive terminal when you
omit the name. In scripts, `resume` requires a name. Bare `attach` selects the
most recently updated live session or fails when none is live.
For [legacy sessions](troubleshooting.md#legacy-sessions), `start` and
`resume` accept `--confirm-legacy-lead-stopped`. Only use it after verifying
that the previous foreground Lead has exited.

**Scope of `--all`** varies by command. `dsq sessions --all --json` returns
structured summaries across workspaces. `dsq status --all` and `dsq stop --all`
cover sessions in the selected workspace only. For those two commands, choose
either a name or `--all`. Without either, they select the latest session there.

Both local status modes can read the worktree, Git metadata, logs and reports.
In JSON, check `dir` for the session directory, `approvals.pending.id` for a
pending request, `assignments` for existing UUIDs and `next` for a suggested
action. When `delivery` is available, inspect `delivery.issues` before requesting
Gate 3. If it is null, check `approvals.reason` and `problem`. With `--all`,
`status --json` returns an array.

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
defaults. The session saves the resulting choices. Use `--lead-cli` and
`--lead-model`, `--builder-cli` and `--builder-model`, or `--auditor-cli` and
`--auditor-model`. Changing a CLI requires an explicit model. Pass an empty
string for the CLI default where supported. See [adapters](adapters.md) for
custom command syntax.

An available CLI can still reject a model for the current account.
Startup and resume check the session models. Worker startup and new
dispatches check the effective selection, including overrides. An unlisted
model triggers a warning when the CLI provides a live catalog. Recovery by
UUID skips this check. Diagnostics never run inference or switch models. After changing an approved role, have the Lead check the
[plan](workflow.md#approve-the-design-and-plan) and request fresh approval.

## Manage Workers

Lead normally starts Workers on first dispatch. For a session with a managed
Lead, these commands address individual Builder or Auditor slots. Specify
`--session` to avoid selecting the latest session by accident.

| Command | Behavior |
| --- | --- |
| `dsq worker list --session feature-search` | List Workers as JSON. Filter by `--role`, `--slot` or both. |
| `dsq worker start --session feature-search --role auditor --slot 1` | Prepare a waiting Worker. Defaults are `builder` and slot `1`. |
| `dsq worker stop --session feature-search --role auditor --slot 1` | Stop the specified Worker. Omitting both filters targets every Worker in the session. |

Slots range from 1 to 99 per role. To prepare several Workers at startup, use
`dsq start feature-search --with builder=1,auditor=1`. Each count allocates
consecutive slots starting at 1. Workers wait for an explicit assignment.

### Worker overrides

Both `worker start` and `dispatch` accept `--cli <id>`, `--model <model>` and
`--cwd <path>`. An override affects the Worker instance and leaves the saved
session roles unchanged. A matching live instance can be reused. A change
can replace an idle Worker, while an unresolved assignment can block replacement.

- Omit **all three** overrides on dispatch to retain a verified live Worker's
  settings, including a separate working directory.
- Supply **any one** and DeltaSquad resolves the remaining settings from the
  session. For example, passing only `--model` can return a Worker to the
  session workspace. Changing `--cli` requires `--model`.

For a new assignment, the effective CLI, model and worktree must match
`plan.json`, including any settings inherited from a waiting Worker.
`--dir` always locates the session. If you approve a separate worktree,
pass its absolute path as `--cwd` on both Builder and Auditor dispatches.
Builder file paths resolve from that worktree. Depending on the
[adapter](adapters.md#what-protects-the-review-workspace), the Auditor
process may start in the session's report directory.

## Record decisions and dispatch work

The Lead prepares the [documents and handoffs](workflow.md) and requests
each decision when its inputs are ready. Only the person reviewing the
request runs `approve`. Replace angle brackets and their contents with
the indicated value.

| Operation | Syntax |
| --- | --- |
| Request approval of requirements | `dsq request-approval --session feature-search --gate 1` |
| Request approval of the design and plan after Gate 1 | `dsq request-approval --session feature-search --gate 2` |
| Combine the first two decisions for one small, reversible Builder task | `dsq request-approval --session feature-search --lightweight` |
| Inspect and confirm one request | `dsq approve --session feature-search --request <request-id>` |
| Send a prepared Builder handoff | `dsq dispatch --session feature-search --role builder --slot 1` |
| Collect an existing result | `dsq dispatch --session feature-search --status <assignment-uuid>` |

Choose either `--gate` or `--lightweight` for each request. Add `--json` to
`request-approval` for its `id`, `gate`, `digest`, `summary` and `approved`
flag. Each new request supersedes the pending one. A lightweight request
still requires both documents, a plan, checks, independent review and Gate 3.

In a **separate interactive terminal** in the same project, inspect the
request ID and summary. Type `APPROVE` only to accept. DeltaSquad rejects
managed role contexts and non-interactive confirmation. It checks the
request and inputs again before recording the decision. Repeating an
approved ID shows the prior decision without granting new authority.
These checks cannot authenticate processes sharing your OS account.

Dispatch requires `builder` or `auditor` and defaults to slot 1. The default
wait is 600 seconds. Set `DELTASQUAD_DISPATCH_TIMEOUT_MS` in milliseconds or
use `--timeout <seconds>` with a positive integer for a single call.
The timeout passed to `hc` has a minimum of 10 seconds.
`--no-wait` skips waiting for a reply. Poll `--status` promptly using the
original assignment UUID. It needs no role and never sends another assignment.
Inspect the returned JSON `state` before acting on the result.
An earlier UUID remains recoverable when documents or approvals change.
See [timeout recovery](troubleshooting.md#an-assignment-timed-out).

## Verify and accept a candidate

| Operation | Command |
| --- | --- |
| Capture a candidate after all Builders finish, before checks | `dsq candidate --session feature-search` |
| Record [check results and logs](workflow.md#record-checks-for-the-current-candidate) | `dsq record-checks --session feature-search --file checks.json` |
| Send a prepared review handoff | `dsq dispatch --session feature-search --role auditor --slot 1` |
| Inspect current evidence and outstanding findings | `dsq status feature-search --json` |
| Request final acceptance when `delivery.ready` is true | `dsq request-approval --session feature-search --gate 3` |

Use the `id` from `candidate` as `candidateId` in the check manifest.
Supply the manifest and output paths relative to the **session directory**.
Run checks separately. `record-checks` validates the results and hashes the
logs without executing any commands from the plan. Auditor dispatch binds
the review to the current candidate. For Gate 3, run `approve` with the
new request ID in your own terminal. Git and release operations require
separate permission.

If a [repair pause](workflow.md#resolve-findings) requires a human decision,
read the Lead's `retrospective.md` and run
`dsq acknowledge-retrospective --session feature-search` in your terminal.
Type `APPROVE` to authorize further repairs. Open findings remain in effect.

## Migrate a v0.3.0 session

Keep the same workspace, session name and state directory. Collect outstanding
replies with their original assignment UUIDs and stop the old roles before
switching versions. Check [legacy session guidance](troubleshooting.md#legacy-sessions).
On resume, ask the Lead to fill in `plan.json` and request fresh decisions.
Old `approval.json` records and receipts remain historical evidence.
Replace calls to `approve --gate ... --evidence ...` or
`approve --lightweight --evidence ...` with the two-step request and
interactive confirmation above. Neither `--evidence` nor `--approver` grants
approval.

## Stop a task

Check `dsq status feature-search` first. Stopping a Worker can interrupt
unfinished work. Closing a viewer leaves the underlying role running.

| Intended scope | Command |
| --- | --- |
| Workers in one session, keeping Lead | `dsq stop feature-search` |
| Workers and Lead in one named session | `dsq stop feature-search --include-lead` |
| Workers across every session in this workspace, keeping Leads | `dsq stop --all` |

`--include-lead` requires one explicit session name. Session files remain
available for recovery and the shared Herdr Core keeps running.
