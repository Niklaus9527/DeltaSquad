# CLI reference

[DeltaSquad](../README.md) · [First task](getting-started.md) · [Troubleshooting](troubleshooting.md)

`dsq` and `deltasquad` run the same CLI. Use `dsq --version` to check the installed
version, `dsq --help` to list commands and `dsq dispatch --help` for command options.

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
| Inspect a task | `dsq status feature-search` | Shows the session directory, runtime, terminals and up to eight recent events. |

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
| `dsq doctor` | Report tool availability, authentication probe results, plugin warnings and declared isolation. |

On `start`, command flags take precedence over saved session roles, then global
defaults. The session saves the resulting choices. Use `--lead-cli` and
`--lead-model`, `--builder-cli` and `--builder-model`, or `--auditor-cli` and
`--auditor-model`. Changing a CLI requires an explicit model. Pass an empty
string for the CLI default where supported. See [adapters](adapters.md) for
custom command syntax.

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

In v0.3.0, Builder file checks use the session workspace even when the Worker
runs elsewhere. For a separate worktree, start a session rooted there with
`--dir` and use that same root for the entire review.

## Record decisions and dispatch work

Lead normally handles these operations. See the [workflow](workflow.md) for
handoffs and human decisions. Angle brackets below mark required values.

| Operation | Syntax |
| --- | --- |
| Record a real decision | `dsq approve --session <name> --gate <number> --evidence <text>` |
| Record a lightweight decision | `dsq approve --session <name> --lightweight --evidence <text>` |
| Send the prepared handoff | `dsq dispatch --session <name> --role <role> --slot <number>` |
| Collect an existing result | `dsq dispatch --session <name> --status <uuid>` |

Use Gate 1 for requirements and Gate 2 for design and tests. The alternative
`--lightweight` covers one new assignment. `--approver <name>` labels the record
and defaults to `user`. Gate 3 is a human review outside the `approve` command.

Dispatch requires `builder` or `auditor` and defaults to slot 1. The default
wait is 600 seconds. Set `DELTASQUAD_DISPATCH_TIMEOUT_MS` in milliseconds or
use `--timeout <seconds>` with a positive integer for a single call.
The timeout passed to `hc` has a minimum of 10 seconds.
`--no-wait` skips waiting for a reply. Poll `--status` promptly using the
original assignment UUID. It needs no role and never sends another assignment.
Inspect the returned JSON `state` before acting on the result.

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
