# Configure roles and tools

Use `dsq setup` to set defaults for new sessions. Use `dsq start` with role
flags to try a different combination in one session. For a first task,
follow [Getting started](getting-started.md).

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

| Preset | α Lead | β Builder | γ Auditor |
| --- | --- | --- | --- |
| [agy-codex](../assets/presets/agy-codex.json) (default) | Antigravity | Codex | Codex |
| [claude-codex](../assets/presets/claude-codex.json) | Claude Code | Codex | Codex |
| [triple-vendor](../assets/presets/triple-vendor.json) | Antigravity | Codex | Claude Code |
| [copilot-codex](../assets/presets/copilot-codex.json) | GitHub Copilot | Codex | Codex |

Each link shows the exact model IDs. For other combinations, choose
**Custom per-role**. Pick a CLI and a suggested model, enter an ID, or
leave the model empty to use the CLI default. Check that your account can
use each selection. All three roles can share one CLI. For a more
independent review, prefer models from different providers when available.

For the `custom` adapter, the model field must contain a complete command.
For example, enter `my-agent --prompt "{PROMPT}"` if your executable accepts
that flag. DeltaSquad splits quoted arguments first, then inserts the prompt
as literal text. There is no variable expansion, command substitution or
piping. Keep credentials out of this field. It appears in saved settings and
diagnostics. See [Adapters](adapters.md) to register a reusable CLI instead.

## Review the installation plan

Setup groups repeated CLI choices, checks their executables and asks before
installing missing tools it can manage. It checks the minimum versions in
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
runs and shows each role's executable availability and declared isolation.
It does not test a live assignment or check session overrides.

| Authentication | Next action |
| --- | --- |
| `verified` | The status command succeeded. Confirm model access with the CLI if needed. |
| `required` | Complete the provider's sign-in flow and run `dsq doctor` again. |
| `unknown` | Check the CLI directly. The adapter may lack a probe, or the result was inconclusive. |

## Override one session

From the project directory, this starts or resumes `feature-search` with
Claude Code as Builder and clears the previous Builder model.

```sh
dsq start feature-search --builder-cli claude --builder-model ""
```

For each role, `start` uses explicit flags first, then saved session choices,
then global defaults. It saves the result for that session. When changing
CLIs, specify the corresponding model flag even if you want the new default.
Existing sessions keep their choices when you rerun setup. For temporary
worker overrides and prewarmed slots, see the [CLI reference](cli.md).

## Locate settings and state

| Root | macOS and Linux | Windows |
| --- | --- | --- |
| `<configDir>` | `${XDG_CONFIG_HOME:-$HOME/.config}/deltasquad` | `%APPDATA%\deltasquad` |
| `<stateRoot>` | `${XDG_STATE_HOME:-$HOME/.local/state}/deltasquad` | `%LOCALAPPDATA%\deltasquad` |

Windows falls back to the user's roaming and local AppData directories.

- `<configDir>/config.json` holds the three CLI and model choices.
  `roles/<role>.md` overrides a bundled role contract and `adapters/*.json`
  adds [CLI adapters](adapters.md) under the same root.
- `<stateRoot>` holds [session records](workflow.md) and managed tools.
  DeltaSquad prepends existing `bin` and `npm/bin` directories under this root
  to its process PATH. On Windows the managed npm directory is `npm`.
  If a tool resolves differently in your shell, see [Troubleshooting](troubleshooting.md).
