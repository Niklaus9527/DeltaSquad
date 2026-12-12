# Δ DeltaSquad

**α Lead · β Builder · γ Auditor → Δ DeltaSquad**

DeltaSquad is a Node.js CLI that combines independent roles, CLI adapters, and
external task sessions. Lead coordinates the work and human decisions; Builder
implements the approved design; Auditor reviews source, architecture, and tests.
Any role can use any supported adapter and model.

[简体中文](README.zh-CN.md) · [Architecture](ARCHITECTURE.md) · [Repository conventions](AGENTS.md) · [MIT license](LICENSE)

## Install and configure

Download the files you need from the [v0.3.0 release](https://github.com/Niklaus9527/DeltaSquad/releases/tag/v0.3.0).
Before running an installer or installing the archive, compare its SHA-256
digest with the matching entry in [SHA256SUMS](https://github.com/Niklaus9527/DeltaSquad/releases/download/v0.3.0/SHA256SUMS).
Use `shasum -a 256 <file>` on macOS, `sha256sum <file>` on Linux or
`Get-FileHash -Algorithm SHA256 <file>` in PowerShell.

**With Node.js 20+ and npm**, download [deltasquad-0.3.0.tgz](https://github.com/Niklaus9527/DeltaSquad/releases/download/v0.3.0/deltasquad-0.3.0.tgz)
and run these commands from the download directory with a writable npm prefix.

```sh
npm install -g ./deltasquad-0.3.0.tgz
dsq --version
dsq setup
dsq doctor
```

**On a new machine**, download [install.sh](https://github.com/Niklaus9527/DeltaSquad/releases/download/v0.3.0/install.sh)
and run `sh ./install.sh` on macOS or Linux. On Windows, download
[install.ps1](https://github.com/Niklaus9527/DeltaSquad/releases/download/v0.3.0/install.ps1)
and run `.\install.ps1` if your PowerShell policy permits unsigned scripts.
The installer prepares a user-level Node.js runtime when needed, checks the
downloaded package against its embedded digest, installs DeltaSquad and opens
setup. Run `dsq doctor` afterwards.

To build the same set of files from source, run `npm ci`, `npm run build` and
`node tests/package-smoke.mjs --pack <empty-output-directory>`.

`dsq` and `deltasquad` are equivalent entrypoints. Interactive setup first selects
a supported interface, then a preset or per-role CLI/model choices. Model
discovery offers recommendations, manual IDs, and the selected CLI's default.
It displays a deduplicated dependency plan and read-only authentication results
(`verified`, `required`, or `unknown`). It asks about installation only when an
installable tool is missing, then saves the configuration. With `--yes`, enable
installation explicitly with `--install-deps`. Provider CLIs perform their own
interactive login; account authorization and device codes require the user.

```sh
dsq setup --preset agy-codex --ui tui --install-deps --yes
```

Built-in presets are `agy-codex` (default), `claude-codex`, `triple-vendor`, and
`copilot-codex`. `--yes` without `--preset` selects the default preset. Diagnostics
show missing dependencies and install hints. If an automatic install fails,
`dsq setup --yes --install-deps` saves the configuration and prints diagnostics
before exiting with a nonzero status. Tools that require manual installation
and missing optional tools only produce guidance. With `--yes` alone, setup saves
the configuration and runs diagnostics without installing anything.

Plain mode needs `hc`, TUI adds `herdr`, and GUI
adds the desktop app. The small [core manifest](assets/install/core.json) pins
only `hc` and `herdr`; verified binaries install into `<stateRoot>/bin`. Agent
plugins declare official npm installs (under `<stateRoot>/npm`) or manual steps.
GUI installation remains a manual step. Existing managed executable directories
are prepended to `PATH`, with empty entries removed. Startup reads no `tools.json`
and uses no `DELTASQUAD_EXECUTABLES` mapping. `doctor` takes no workspace argument.

## Run a task

```sh
dsq start feature-search
dsq start --last
dsq sessions
dsq ls --all --json
dsq resume feature-search
dsq resume
dsq attach feature-search
dsq status feature-search
dsq stop feature-search
```

Bare `dsq start` creates a timestamped session. A named session resumes its saved
role choices and preserves its requirements, design, and review documents.
`--last` selects the most recently updated session for the workspace. Use
`--dir <path>` to select another workspace. Start creates or reuses one managed
Lead. Builder and Auditor start on their first assignment. Advanced
`--with builder=1,auditor=1` warms workers in the background while they await
explicit dispatch.

`dsq sessions` (alias `dsq ls`) lists live and stopped sessions in the workspace,
including update times and role CLIs; `--all` spans workspaces and `--json`
returns structured metadata. `dsq resume [session]` restores a saved Lead without
changing its role choices. In an interactive terminal, omitting the session
opens a selection list; in scripts, give an ID or use `dsq start --last`.
`dsq attach [session]` offers the same interactive selection, with live sessions
first. In a noninteractive terminal, bare `attach` selects the latest live
session, or asks for an explicit ID if none is live.

For TUI, run `herdr` from the project and execute `dsq start feature-search` in
that workspace's pane. For GUI, open the project's space and run the same command
in its terminal. Run `dsq attach feature-search` in the other interface to view
the same execution instances. Background role views preserve the current focus.
Additional views observe by default. Use `dsq attach feature-search --write` to
transfer the single interactive connection after its previous owner releases it.
When restoring a foreground session from v0.2.0 (formerly v1.0.0), end that Lead in its original terminal
and explicitly use `dsq start feature-search --confirm-legacy-lead-stopped`.

Both interfaces use `α Lead · feature-search @ project`,
`β Builder 1 · feature-search @ project`, and
`γ Auditor 1 · feature-search @ project`. Same-named projects expand to the
shortest distinct path suffix and return to short names when the conflict ends.
Names refresh on start, attach, dispatch, stop, and view cleanup events.
Full paths and execution addresses are available
through `dsq status`. Closing a view detaches it from its provider process.
Herdr GUI 0.1.20 cannot list providers whose status is unknown in Agents. Such
providers retain a named terminal tab and an explicit capability error in status.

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

### Approve and dispatch work

Workers load their role contracts and wait for dispatch. Lead records each human
decision with `dsq approve`. The CLI serializes approvals within a session and
saves the evidence and SHA-256 digests in `approval.json`.

- **Gate 1** approves the requirements. Recording it again clears any prior
  Gate 2 or lightweight approval.
- **Gate 2** approves the design and test matrix. The requirements must still
  match Gate 1. If they change, repeat both approvals in order.
- **Lightweight approval** replaces the numbered approvals and covers the next
  new assignment for a small, reversible change. It binds both document versions.
  Each new UUID on this path needs fresh approval, even for unchanged documents.

Gate 3 remains a human review decision.

```sh
dsq approve --session feature-search --gate 1 --evidence "User approved requirements"
dsq approve --session feature-search --gate 2 --evidence "User approved design and tests"
# Alternative for an approved lightweight task:
dsq approve --session small-fix --lightweight --evidence "User approved the small fix"
```

Choose one of `--gate 1`, `--gate 2`, or `--lightweight` per command. Use
`--approver` to record the approver's name. Lead prepares `handoffs/b<slot>.md`
or `handoffs/a<slot>.md` with a fresh UUID in `assignment_id`, the role, and
the slot. Builder handoffs list disjoint workspace-relative `files` as a JSON
array. Use direct paths without symlinks, even for files yet to be created.
Auditor handoffs include `round`, `lens`, and `report` (`reports/r<N>-a<slot>.md`).
The dispatch message carries the same review fields.

Dispatch accepts `--cwd`, `--cli`, and `--model` overrides. Without overrides it
retains the prewarmed slot's working directory, CLI, and model, including a
separate worktree. `--timeout <seconds>` controls the wait (default 600 seconds,
or `DELTASQUAD_DISPATCH_TIMEOUT_MS`); `--no-wait` sends and returns immediately.

```sh
dsq dispatch --session feature-search --role builder --slot 1 --cwd ../feature-worktree --timeout 1800
dsq dispatch --session feature-search --role auditor --slot 1 --no-wait
dsq dispatch --session feature-search --status <assignment-uuid>
```

Workers read the frozen handoff and approved documents at
`handoffs/dispatch-<uuid>.md`, `handoffs/requirements-<sha256>.md`, and
`handoffs/design-<sha256>.md`. Resolve message paths against
`DELTASQUAD_SESSION_DIR`. The CLI rejects dispatch messages of 900 UTF-8 bytes
or more. If the message is too long, shorten `lens` and put the details in the
handoff body.

### Collect results

Workers emit one `DSQ_RESULT` line with JSON fields `assignment_id`, `role`,
`slot`, `status`, and `summary`. Auditor writes only the assigned report and
includes the UUID. `dsq` validates the reply and saves it to
`handoffs/result-<uuid>.json`. It also accepts existing matching result files.
Once recorded, `completed` and `failed` survive terminal history rotation.

**After `--no-wait`, poll `dsq dispatch --session <session> --status <uuid>`
promptly** to collect the reply before it scrolls out of terminal history.
Use the same query after a timeout (`dispatch_unknown`) or if the approval or
handoff has changed. Repeating a dispatch with an unchanged handoff and valid
approval checks the same UUID without resending it. If the dispatcher exits
before recording a send intent, the next check marks the task `failed` and
releases its slot. Use a new UUID for the replacement task.

Status prints the session directory, live workers, and recent events. `status`,
`stop`, and worker commands without a session select the latest workspace session. Stop
filters by workspace and session; `--all` covers all sessions in that workspace.
Use `dsq stop feature-search --include-lead` to end one complete managed session.
The shared core serves other sessions independently.

## Configuration, state, and isolation

| Data | macOS / Linux | Windows |
| --- | --- | --- |
| Configuration | `${XDG_CONFIG_HOME:-$HOME/.config}/deltasquad/config.json` | `%APPDATA%\deltasquad\config.json` |
| Session state | `${XDG_STATE_HOME:-$HOME/.local/state}/deltasquad/<ws6>/<session>/` | `%LOCALAPPDATA%\deltasquad\<ws6>\<session>\` |

`ws6` is a six-character hash of the canonical workspace path. Each external
session contains `session.json`, `events.jsonl`, `01-requirements.md`,
`02-design.md`, `03-review.md`, `runtime.json`, `approval.json`, `handoffs/`, and
`reports/`. There is no nested
run directory, project configuration, or generated project `.workflow/`.
Windows uses the corresponding user AppData directories when its variables are
unset. Override a built-in contract with `<configDir>/roles/<role>.md`.
State updates use an `O_CREAT|O_EXCL` lock file with a per-owner token. Only
dead-owner recovery uses a temporary `.reap` lock to serialize cleanup and
recheck the original file's identity and token before removal. No hard links or
`.lock-participants-*` directories are required. Local exclusive-create and
atomic-rename semantics are required; network filesystems have not been verified.
Unknown or malformed lock records produce an inspection error. Runtime records
separate stable `coreId` from `corePid`: a restart with the same core ID refreshes
the PID and removes stale providers; missing terminals can be recreated. A
different core ID remains an ownership error. Writable attachments watch
`runtime.json` through `fs.watch` with a one-second fallback to release input
when writer ownership changes.

## Agent CLI plugins

Built-in adapters and user plugins share binary/model validation, read-only auth
checks, model discovery, install metadata, and literal argv translation. Add a
declarative JSON file under `<configDir>/adapters/*.json` to make another CLI
available in setup, doctor, start, and dispatch without editing source. For
example, `<configDir>/adapters/my-agent.json` can contain:

```json
{
  "version": 1,
  "id": "my-agent",
  "displayName": "My Agent",
  "familyHint": "my-agent",
  "isolation": "prompt-only",
  "binary": "my-agent",
  "install": { "kind": "manual", "hint": "Install my-agent from its official source", "login": "Run my-agent to sign in" },
  "models": ["default-model"],
  "argv": { "base": ["my-agent"], "modelFlag": "--model", "lead": ["--prompt", "{PROMPT}"], "builder": ["--prompt", "{PROMPT}"], "auditor": ["--prompt", "{PROMPT}"] }
}
```

Plugins are data, never executable JavaScript. IDs cannot override built-ins,
binary names cannot contain paths, npm package names are validated, and optional
documentation links must use HTTPS. Optional `auth.args` runs a read-only status
command; without it, authentication is `unknown`. Supported placeholders are
`{PROMPT}`, `{MODEL}`, `{CWD}`, `{WORKSPACE_DIR}`, `{SESSION_DIR}`, and `{REPORT_DIR}`.
Arguments run with `shell: false`; plugin isolation is a declaration to evaluate
against the chosen CLI. Invalid plugin files appear in diagnostics without
preventing built-in adapters from running.

| Adapter | Declared Auditor isolation |
| --- | --- |
| `agy` | Soft CLI policy (`--mode plan`) |
| `codex` | OS sandbox, with the external report directory as writable scope |
| `claude` | Tool policy scoped to the report directory |
| `copilot` | Tool policy scoped to the report directory |
| `custom` | Prompt instructions only |

Tool, soft, and prompt policies are not OS sandboxes. OS sandbox behavior depends
on the installed CLI and platform; the dedicated real sandbox test checks it.
`doctor` displays isolation declarations and Lead-specific guidance. For
independent review, consider models from different providers for Lead, Builder,
and Auditor. This is optional. One CLI can serve all three roles, and `doctor`
does not infer the model provider from the CLI.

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
