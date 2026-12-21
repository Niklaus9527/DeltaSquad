# Configure roles and tools

Use `dsq setup` to set defaults for new sessions. Use `dsq start` with
role flags to try a different combination in one session.

## Choose an interface

```sh
dsq setup --ui plain
```

The interface determines which tools setup checks. Only the role choices
are saved in `config.json`. Where you run `dsq start` determines which
interface you use.

| Setup option | What you need in addition to your agent CLIs |
| --- | --- |
| `--ui plain` | Herdr Core (`hc`) and an ordinary terminal |
| `--ui tui` | `hc` and `herdr`. Start the session in a Herdr pane. |
| `--ui gui` | `hc` and the Herdr desktop app. Install the app manually and use a project terminal in it. |

Omit `--ui` to choose interactively. The wizard offers the TUI on platforms
with a managed installer for it.

## Pick a preset or configure each role

| Preset | α Advisor | β Builder | γ Reviewer |
| --- | --- | --- | --- |
| [agy-codex](../assets/presets/agy-codex.json) (default) | Antigravity | Codex | Codex |
| [claude-codex](../assets/presets/claude-codex.json) | Claude Code | Codex | Codex |
| [triple-vendor](../assets/presets/triple-vendor.json) | Antigravity | Codex | Claude Code |
| [copilot-codex](../assets/presets/copilot-codex.json) | GitHub Copilot | Codex | Codex |

Each link shows the model IDs. Check that your account can run them.
The `triple-vendor` preset combines Gemini, GPT and Claude. For other
combinations, choose **Custom per-role**. Pick a CLI, then a suggested
model, an explicit ID or the CLI default where available.

All three roles can share one CLI. To bring another perspective to review,
prefer different model families for the Builder and Reviewer when available.
You can also [require distinct model providers](#override-one-session).

For the `custom` adapter, the model field must contain a complete command.
For example, enter `my-agent --prompt "{PROMPT}"` if your executable accepts
that flag. DeltaSquad splits quoted arguments first, then inserts the prompt
as literal text. There is no variable expansion, command substitution or
piping. Keep credentials out of this field. Diagnostics hide the command,
but settings and approval snapshots can contain it. See
[Adapters](adapters.md) to register a reusable CLI.

## Review the installation plan

Setup groups repeated CLI choices, checks their executables and asks once
about installing all missing tools it can manage. It checks the minimum versions in
[core.json](../assets/install/core.json) and verifies downloads of `hc` and
`herdr`. Managed npm installs for individual agents can require a newer Node
version than DeltaSquad itself. See the [adapter table](adapters.md).

For unattended setup, this example **overwrites the global role defaults**
and runs diagnostics without installing tools.

```sh
dsq setup --yes --ui plain --preset triple-vendor
```

With `--yes`, omitting `--preset` selects `agy-codex` and omitting `--ui`
plans for the TUI. Add `--install-deps` to authorize automatic installation.
If that installation fails, setup still saves the configuration and prints
diagnostics before exiting with an error. Manual steps and missing optional
tools can still appear after a successful exit.

## Check sign-in

Run `dsq doctor` to inspect global choices. It checks whether `hc --version`
runs and shows each role's executable, declared isolation, sign-in status
and model visibility. Session overrides are checked separately at `start`.

| Authentication | Next action |
| --- | --- |
| `verified` | The status command succeeded. Confirm model access with the CLI if needed. |
| `required` | Complete the provider's sign-in flow and run `dsq doctor` again. |
| `unknown` | Check the CLI directly. The adapter may lack a probe, or the result was inconclusive. |

Setup uses the [CLI's current model list](adapters.md#built-in-choices)
when available. Cached entries and static suggestions can be stale.
You can enter an explicit ID even if discovery fails. An empty model
asks the CLI to select its default, which can depend on its own settings.

Sign-in checks and model lists cannot prove your account can run a model.
DeltaSquad makes no inference request during discovery, leaves provider
settings alone and never automatically replaces the selected model.
An explicit ID missing from a current CLI list produces a warning.
[Recover from a rejected model](troubleshooting.md#a-cli-rejects-the-selected-model).

## Override one session

From the project directory, this starts or resumes `feature-search` with
Claude Code as Builder and clears the previous Builder model.

```sh
dsq start feature-search --builder-cli claude --builder-model ""
```

For each role, `start` uses explicit flags first, then saved session choices,
then global defaults. It saves the result for that session. When changing
CLIs, specify the corresponding model flag even if you want the new default.
Existing sessions keep their choices when you rerun setup. `resume` also
keeps them. If you change a role after approval, have the Advisor check
`plan.json` and renew approval before dispatch. A standard plan needs a
fresh Gate 2. A lightweight plan needs another lightweight approval or
both standard gates.

The plan names the approved Builder and Reviewer CLI and model. To require
different model providers, set `review.required` and `review.differentProvider`
to `true` and supply distinct `provider` names in `roles.builder` and
`roles.reviewer`. These are declarations. Verify the actual model routing
with the provider. Both roles can use the same CLI.

Decide this **before the first Builder dispatch**. Each assignment records
the declared provider at dispatch. Editing the plan later cannot fill in
missing declarations for earlier Builders on the same worktree.

Dispatch uses the approved role and worktree by default. A matching
prewarmed worker stays in place when its file grants match. DSQ replaces
an idle Builder when its exact edit permissions need to change.
If an idle worker conflicts with the
plan, the Advisor can prepare a handoff for a free slot. Explicit overrides
use the session defaults for omitted fields and must still match the plan.
For custom commands and manifest adapters, explicitly pass changed settings
when starting a new worker. See [worker overrides](cli.md#worker-overrides).

## Locate settings and state

| Root | macOS and Linux | Windows |
| --- | --- | --- |
| `<configDir>` | `${XDG_CONFIG_HOME:-$HOME/.config}/deltasquad` | `%APPDATA%\deltasquad` |
| `<stateRoot>` | `${XDG_STATE_HOME:-$HOME/.local/state}/deltasquad` | `%LOCALAPPDATA%\deltasquad` |

Windows falls back to the user's roaming and local AppData directories.

- `<configDir>/config.json` holds the CLI and model for `roles.advisor`,
  `roles.builder` and `roles.reviewer`. Under the same root, a file named
  `roles/advisor.md`, `roles/builder.md` or `roles/reviewer.md` replaces the
  corresponding [role contract](../assets/roles/). Compare local overrides
  with the bundled contracts after updating, especially the approval and
  review instructions. Use `adapters/*.json`
  to add [CLI adapters](adapters.md).
- `<stateRoot>/<workspace-hash>/<session>` holds [session records](workflow.md),
  including `plan.json`, approval snapshots, handoffs, reports and evidence.
  Find the exact directory with `dsq status feature-search --local`.
- `<stateRoot>` also holds managed tools.
  DeltaSquad prepends existing `bin` and `npm/bin` directories under this root
  to its process PATH. On Windows the managed npm directory is `npm`.
  If a tool resolves differently in your shell, see [Troubleshooting](troubleshooting.md).
