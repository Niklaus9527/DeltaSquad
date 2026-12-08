# DeltaSquad v0.2 architecture

**α Lead · β Builder · γ Auditor → Δ DeltaSquad**

[User guide](README.md) · [简体中文](README.zh-CN.md) · [Contributor conventions](AGENTS.md)

## Positioning and boundaries

DeltaSquad is a TypeScript 5 / Node.js 20+ ESM CLI for macOS, Linux, and Windows.
It combines role contracts with agent CLI adapters and task sessions. `dsq` and
`deltasquad` share one bundled entrypoint; `commander` handles routing and
`@clack/prompts` handles setup. Herdr Core (`hc`) owns persistent worker terminals;
Herdr UI tools are optional. Lead runs in the foreground through a direct spawn.

The architectural redlines are:

- Roles, adapters, and models remain independent. Concrete vendor identifiers
  appear only under `src/adapters/` within production source.
- Adapters translate context into argv, cwd, and environment; they do not call
  orchestration entrypoints or launch agents themselves.
- Processes use `execFile` / `spawn` with `shell: false`. Windows lookup prefers
  PATHEXT executables; supported batch shims resolve to Node/script or executable
  targets, while unsupported wrappers fail safely.
- Configuration and session state live outside the target project. Setup/start
  create no project workflow directory, symlinks, or repository guidance files.
- Provider configuration is never modified. The sole model-cache lookup is a
  read-only read of `~/.codex/models_cache.json`; no parallel provider settings
  files or per-launch blocking sandbox probes are generated.
- Human gates and role write boundaries are agent instructions, not a gate
  supervisor. Commits, pushes, and deployment require explicit authorization.

## Three orthogonal primitives

| Primitive | Contract |
| --- | --- |
| **Role** | Identity, mode, write scope, and Markdown instructions, independent of CLI/model selection. Lead uses `lead` mode and `session_dir`; Builder uses `worker` mode and `workspace`; Auditor uses `worker` mode and `report_dir`. Adapters also support `readonly`. |
| **Adapter** | Binary availability, model options, isolation declaration, optional Lead guidance, and a pure `build(request)` translation into `{ argv, cwd, env }`. |
| **Session** | One task bound to a canonical workspace and session ID, with effective role choices, external artifacts, events, and reconciliation against live `hc` state. |

Built-in contracts are [Lead](assets/roles/lead.md), [Builder](assets/roles/builder.md),
and [Auditor](assets/roles/auditor.md). Same-named files in `<configDir>/roles/`
override them. Standard/complex tasks use human Gate 1 for requirements, Gate 2
for design, and Gate 3 for review. A repeated defect class triggers an invariant
audit; after three unresolved automatic fix rounds, Lead requests a design and
root-cause retrospective rather than starting a fourth round.

```mermaid
flowchart TD
    User["User"] --> CLI["dsq: setup / doctor / start / worker / status / stop"]
    Presets["assets/presets + global config"] --> CLI
    CLI --> Session["Session orchestration"]
    Roles["Role contracts"] --> Session
    Session --> Registry["Adapter registry"]
    Registry --> Command["argv + cwd + environment"]
    Command --> Direct["Direct foreground spawn"]
    Direct --> Lead["Lead CLI"]
    Command --> HC["hc run: persistent terminals"]
    HC --> Workers["Builder / Auditor CLIs"]
    HC -. "live labels + cwd + state" .-> Session
    Session --> State["External session artifacts + events"]
```

## Collaboration: launch, then dispatch

`dsq worker start` reconciles a persistent interactive worker loaded with its
contract. It waits for a task; `dsq start --with builder=1,auditor=1` follows the
same protocol. Lead then writes `handoffs/b<slot>.md` or `handoffs/a<slot>.md`
and sends a separate task turn with `hc send --wait <worker> "..."`.

Builder handoffs identify approved requirements/design, slot, disjoint scope,
and verification commands. Auditor handoffs and dispatch messages must agree on
round, slot, review lens, and the exact `reports/r<N>-a<slot>.md` destination.
Session initialization creates the directories, not those assignments. Missing
or conflicting assignments leave a worker waiting. For example, slot 1 uses:

```mermaid
sequenceDiagram
    actor User
    participant CLI as dsq CLI
    participant Lead as Lead
    participant State as External session
    participant HC as hc Core
    participant Builder
    participant Auditor
    User->>CLI: dsq start task
    CLI->>State: Initialize or resume metadata and artifacts
    CLI->>Lead: Foreground launch with contract and session context
    Lead->>User: Requirements and design: Gates 1 and 2
    User-->>Lead: Approve scope and design
    Lead->>CLI: dsq worker start --role builder --slot 1
    CLI->>HC: Reconcile or run with six labels
    HC->>Builder: Load contract and await dispatch
    CLI-->>Lead: Worker address
    Lead->>State: Write handoffs/b1.md
    Lead->>HC: hc send --wait builder-address: read handoffs/b1.md
    HC->>Builder: Deliver approved implementation task
    Builder-->>HC: Implementation and verification evidence
    HC-->>Lead: Task result
    Lead->>CLI: dsq worker start --role auditor --slot 1
    CLI->>HC: Reconcile or run Auditor
    HC->>Auditor: Load contract and await dispatch
    CLI-->>Lead: Worker address
    Lead->>State: Write handoffs/a1.md: round, slot, lens, reports/r1-a1.md
    Lead->>HC: hc send --wait auditor-address: exact review assignment
    HC->>Auditor: Deliver assignment and report path
    Auditor->>State: Write reports/r1-a1.md
    Auditor-->>HC: Review result
    HC-->>Lead: Task result
    Lead->>State: Consolidate 03-review.md
    Lead->>User: Gate 3 delivery decision
```

Lead inspects `hc read` before acting on blocked or timed-out workers. A bare
`idle` state or an existing report file is not completion evidence. Reusing a
worker does not dispatch another task automatically.

## Adapter contract and implementations

Shared types and pure helpers are defined in [config.ts](src/config.ts), with
availability/process helpers in [hc.ts](src/hc.ts). The
[registry](src/adapters/index.ts) reexports the public adapter API.

```ts
interface Adapter {
  readonly id: string;
  readonly displayName: string;
  readonly familyHint: string;
  readonly installHint: string;
  readonly isolation: 'os-sandbox' | 'tool-policy' | 'soft-policy' | 'prompt-only';
  readonly leadHint?: string;
  checkBinary(model?: string): Promise<{
    ok: boolean; path?: string; version?: string; bin?: string;
  }>;
  listModels(role: RoleId): Promise<ModelOption[]>;
  build(req: BuildRequest): BuiltCommand;
}
interface BuiltCommand {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
}
```

`BuildRequest` carries role/mode/write scope, model, prompt, workspace/cwd,
session/report/contract paths, the runnable dsq command, and an optional parent
terminal ID. `ModelOption` carries value, label, and optional hint. The common
environment exposes `DELTASQUAD_*` session/role paths and entrypoint; workers also
receive their exact slot and handoff path. `checkBinary(model)` lets custom
commands check their first token without vendor-specific doctor logic.

| Adapter | Model options | Auditor translation | Declared isolation |
| --- | --- | --- | --- |
| [agy](src/adapters/agy.ts) | Recommendations plus deduplicated `agy models` | `--mode plan`; contract through interactive prompt | `soft-policy` |
| [codex](src/adapters/codex.ts) | Role recommendations plus read-only model cache | Both cwd and `-C` use report dir; `workspace-write`, on-request approval, sandbox network disabled, developer instructions | `os-sandbox` |
| [claude](src/adapters/claude.ts) | Static recommendations | Report-scoped Write/Edit allow rules; NotebookEdit denied; normalized policy paths | `tool-policy` |
| [copilot](src/adapters/copilot.ts) | Static recommendations with manual input | Interactive mode, report directory grant, and exact validated parent `hc send` permission when provided | `tool-policy` |
| [custom](src/adapters/custom.ts) | User-supplied executable command | Strict quote/backslash tokenization, literal per-token `{PROMPT}` replacement, common environment | `prompt-only` |

Only the Codex Auditor changes process cwd to the report directory; other
adapters retain the requested cwd. These are isolation declarations that depend
on the installed CLI. Tool, soft, and prompt policies are not OS sandboxes, and
a declaration or skipped integration check is not proof of runtime enforcement.

## External sessions and runtime truth

Global config is `${XDG_CONFIG_HOME:-$HOME/.config}/deltasquad/config.json` on
POSIX and `%APPDATA%\deltasquad\config.json` on Windows. State defaults to
`${XDG_STATE_HOME:-$HOME/.local/state}/deltasquad/` or
`%LOCALAPPDATA%\deltasquad\`; Windows falls back to the corresponding user
AppData directories when those variables are unset.

```text
<stateRoot>/<ws6>/<session_id>/
├── session.json          # workspace, timestamps, effective roles and isolation
├── events.jsonl          # start / worker_start / worker_stop / stop / error
├── 01-requirements.md
├── 02-design.md
├── 03-review.md
├── handoffs/
│   ├── b<slot>.md        # Builder assignment
│   └── a<slot>.md        # Auditor round, slot, lens, exact report destination
└── reports/
    └── r<N>-a<slot>.md
```

`ws6` is the first six SHA-256 hex characters of the canonical workspace path.
Session IDs are validated; bare `start` generates a timestamp ID with collision
suffixes. Resume preserves existing gate documents. Metadata/config writes are
atomic; events append as JSONL. There are no nested runs or local worker tables.

Configuration precedence is **current CLI flags → saved session roles → global
config**. `start` persists effective overrides for later worker launches.
Changing a CLI requires an explicit accompanying model; `--model ""` clears it
to the selected CLI default. Worker-specific overrides affect that launch.

Live workers are identified by six `hc` labels:

| Label | Meaning |
| --- | --- |
| `ds_ws` | Canonical workspace hash |
| `ds_session` | Validated session ID |
| `ds_role` | Builder or Auditor |
| `ds_slot` | Worker slot |
| `ds_cli` | Adapter ID |
| `ds_model` | First 12 SHA-256 hex characters of the model/command string |

`hc ls` filters candidates; `hc get` supplies full labels, cwd, and state.
Under a per-slot filesystem lock, reconciliation removes finished terminals,
reuses exactly one live worker with matching labels and canonical cwd, or
replaces drifted/duplicate live workers. Stop is scoped by workspace plus
session; `--all` expands only to sessions in that workspace. Unexpected process
errors surface with diagnostics and worker failures append error events.

## Twelve-file acyclic layering

Arrows below point from a dependency to its consumer. Consumers import toward
the leaves. `config.ts` and `hc.ts` import only Node built-ins; concrete adapters
never import the registry or services. The diagram includes direct utility
imports and setup's use of doctor diagnostics.

```mermaid
flowchart BT
    Config["config.ts: types, paths, config, presets"]
    HC["hc.ts: safe processes and hc client"]
    Agy["adapters/agy.ts"]
    Codex["adapters/codex.ts"]
    Claude["adapters/claude.ts"]
    Copilot["adapters/copilot.ts"]
    Custom["adapters/custom.ts"]
    Registry["adapters/index.ts"]
    Session["session.ts"]
    Doctor["doctor.ts"]
    Setup["setup.ts"]
    CLI["cli.ts"]
    Config --> Agy & Codex & Claude & Copilot & Custom
    HC --> Agy & Codex & Claude & Copilot & Custom
    Agy & Codex & Claude & Copilot & Custom --> Registry
    Registry --> Session & Doctor & Setup
    Config --> Registry & Session & Doctor & Setup & CLI
    HC --> Registry & Session & Doctor & CLI
    Doctor --> Setup
    Session & Doctor & Setup --> CLI
```

The bundle preserves this module boundary while shipping a single ESM CLI and
role/preset assets. See [AGENTS.md](AGENTS.md) for contributor rules and checks;
see the [user guide](README.md) for installation and commands.
