# Δ DeltaSquad

**α Lead · β Builder · γ Auditor → Δ DeltaSquad**

DeltaSquad is a Node.js CLI that combines independent roles, CLI adapters, and
external task sessions. Lead coordinates the work and human decisions; Builder
implements the approved design; Auditor reviews source, architecture, and tests.
Any role can use any supported adapter and model.

[简体中文](README.zh-CN.md) · [Architecture](ARCHITECTURE.md) · [Repository conventions](AGENTS.md) · [MIT license](LICENSE)

## Install and configure

Requires Node.js 20+ and `hc` on `PATH`. Install the agent CLIs you select;
`herdr` and `herdr-app` are optional. DeltaSquad does not install provider hooks
or change provider configuration.

```sh
npm install -g deltasquad
dsq setup
dsq doctor
```

`dsq` and `deltasquad` are equivalent entrypoints. Setup offers presets or
per-role choices, discovers available models, pins recommendations, and allows
manual model IDs or an empty value for the selected CLI's default.

For repeatable setup:

```sh
dsq setup --preset agy-codex --yes
```

Built-in presets are `agy-codex` (default), `claude-codex`, `triple-vendor`, and
`copilot-codex`. `--yes` without `--preset` selects the default preset. Diagnostics
show missing dependencies and install hints; a missing optional dependency is
informational. `doctor` takes no workspace argument.

## Run a task

```sh
dsq start feature-search
dsq start feature-search --with builder=1,auditor=1
dsq start --last
dsq status feature-search
dsq stop feature-search
```

Bare `dsq start` creates a timestamped session. A named session resumes its saved
role choices and preserves its requirements, design, and review documents.
`--last` selects the most recently updated session for the workspace. Use
`--dir <path>` on `start`, `worker`, `status`, or `stop` to select another workspace.

Overrides follow **CLI flags → saved session → global configuration**. Start
persists effective role choices. Changing a CLI requires an explicit model;
`""` clears a previously saved model and selects that CLI's default:

```sh
dsq start feature-search --builder-cli claude --builder-model ""
dsq start feature-search --auditor-model gpt-6.1-terra
```

Each role accepts `--lead-cli`/`--lead-model`, `--builder-cli`/`--builder-model`,
or `--auditor-cli`/`--auditor-model`. Custom command models are executable argv
strings, for example `my-agent --prompt "{PROMPT}"`. Their tokenizer preserves
quoted arguments and performs no shell expansion, substitutions, or pipelines.
Use an executable wrapper when a command needs shell features.

## Inspect and manage workers

```sh
dsq worker start --session feature-search --role builder --slot 1
dsq worker start --session feature-search --role auditor --slot 1
dsq worker list --session feature-search
dsq worker stop --session feature-search --role builder --slot 1
dsq status --all
dsq stop --all
```

Workers support `--session`, `--role`, `--slot`, `--cwd`, `--cli`, `--model`, and
`--dir`. Start defaults to Builder slot 1; slots range from 1 to 99. A worker CLI
switch also requires `--model`. Per-worker overrides affect that worker launch.
A matching live worker is reused; CLI, model, or working-directory drift causes
replacement. Six labels identify workspace, session, role, slot, CLI, and model.

Worker startup loads the role contract and waits for a task. Lead prepares each
`handoffs/b<slot>.md` or `handoffs/a<slot>.md`, then dispatches with
`hc send --wait <worker> "..."`. Auditor dispatch and handoff must specify matching
round, slot, review lens, and exact `reports/r<N>-a<slot>.md` destination.

Status prints the session directory, live workers, and recent events. Commands
without a session select the latest session in the selected workspace. Stop
filters by workspace and session; `--all` covers all sessions in that workspace.
It does not stop the user's shared `hc` server.

## Configuration, state, and isolation

| Data | macOS / Linux | Windows |
| --- | --- | --- |
| Configuration | `${XDG_CONFIG_HOME:-$HOME/.config}/deltasquad/config.json` | `%APPDATA%\deltasquad\config.json` |
| Session state | `${XDG_STATE_HOME:-$HOME/.local/state}/deltasquad/<ws6>/<session>/` | `%LOCALAPPDATA%\deltasquad\<ws6>\<session>\` |

`ws6` is a six-character hash of the canonical workspace path. Each external
session contains `session.json`, `events.jsonl`, `01-requirements.md`,
`02-design.md`, `03-review.md`, `handoffs/`, and `reports/`. There is no nested
run directory, project configuration, or generated project `.workflow/`.
Windows uses the corresponding user AppData directories when its variables are
unset. Override a built-in contract with `<configDir>/roles/<role>.md`.

| Adapter | Declared Auditor isolation |
| --- | --- |
| `agy` | Soft CLI policy (`--mode plan`) |
| `codex` | OS sandbox, with the external report directory as writable scope |
| `claude` | Tool policy scoped to the report directory |
| `copilot` | Tool policy scoped to the report directory |
| `custom` | Prompt instructions only |

Tool, soft, and prompt policies are not OS sandboxes. OS sandbox behavior depends
on the installed CLI and platform; the dedicated real sandbox test checks it.
`doctor` displays declarations and any Lead-specific guidance. A shared model
family between Builder and Auditor produces an informational independence notice.

The shipped [Lead](assets/roles/lead.md), [Builder](assets/roles/builder.md), and
[Auditor](assets/roles/auditor.md) contracts define the work boundaries. Standard
and complex tasks require human Gate 1 (requirements), Gate 2 (design and test
matrix), and Gate 3 (independent review). Trivial reversible work can use a lighter
path. The second recurrence of a defect class halts for an invariant audit;
after three automatic fix rounds, unresolved Blocker/Major findings require a
Design & Root-Cause Retrospective. Contracts guide agents; they do not constitute
an enforced permission supervisor. Commits, pushes, and deployment need explicit
authorization.

## Build from source

```sh
npm ci
npm run build
npm test
```

See [Architecture](ARCHITECTURE.md) for implementation details and
[Repository conventions](AGENTS.md) for contribution rules.
