# DeltaSquad v0.3 architecture

**α Lead · β Builder · γ Auditor → Δ DeltaSquad**

[User guide](README.md) · [简体中文](README.zh-CN.md) · [Contributor conventions](AGENTS.md)

## Positioning and boundaries

DeltaSquad is a TypeScript 5 / Node.js 20+ ESM CLI for macOS, Linux, and Windows.
It combines role contracts with agent CLI adapters and task sessions. `dsq` and
`deltasquad` share one bundled entrypoint; `commander` handles routing and
`@clack/prompts` handles setup and session selection. Herdr Core (`hc`) owns persistent Lead and Worker
terminals. Plain terminals, Herdr TUI and Herdr GUI attach to those execution
instances. Each interface records its own view bindings.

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
- Human gate decisions are recorded with the approved document digests and
  evidence. Dispatch rejects stale or missing records. Role contracts govern
  agent write boundaries. Commits, pushes, and deployment require explicit
  authorization.

## Three orthogonal primitives

| Primitive | Contract |
| --- | --- |
| **Role** | Identity, mode, write scope, and Markdown instructions, independent of CLI/model selection. Lead uses `lead` mode and `session_dir`; Builder uses `worker` mode and `workspace`; Auditor uses `worker` mode and `report_dir`. Adapters also support `readonly`. |
| **Adapter** | Binary/model validation, read-only auth probing, model discovery, install metadata, isolation declaration, optional Lead guidance, and a pure `build(request)` translation into `{ argv, cwd, env }`. |
| **Session** | One task bound to a canonical workspace and session ID, with effective role choices, external artifacts, events, and reconciliation against live `hc` state. |

Built-in contracts are [Lead](assets/roles/lead.md), [Builder](assets/roles/builder.md),
and [Auditor](assets/roles/auditor.md). Same-named files in `<configDir>/roles/`
override them. Standard/complex tasks use human Gate 1 for requirements, Gate 2
for design, and Gate 3 for review. A repeated defect class triggers an invariant
audit; after three unresolved automatic fix rounds, Lead requests a design and
root-cause retrospective rather than starting a fourth round.

```mermaid
flowchart TD
    User["User"] --> CLI["dsq setup / doctor / sessions / start / resume / approve / dispatch / attach / status / stop"]
    Presets["assets/presets + global config"] --> CLI
    CLI --> Session["Session orchestration"]
    Roles["Role contracts"] --> Session
    Session --> Registry["Adapter registry"]
    Registry --> Command["argv + cwd + environment"]
    Command --> HC["hc run: persistent terminals"]
    HC --> Lead["Unique Lead CLI"]
    HC --> Workers["Builder / Auditor CLIs"]
    HC --> Views["Plain attach, TUI panes, GUI named tabs"]
    HC -. "live labels + cwd + state" .-> Session
    Session --> State["External session artifacts + events"]
```

## Collaboration: launch, then dispatch

`dsq worker start` reconciles a persistent interactive worker loaded with its
contract. It waits for a task; `dsq start --with builder=1,auditor=1` follows the
same protocol. Lead then writes `handoffs/b<slot>.md` or `handoffs/a<slot>.md`
and invokes `dsq dispatch --session <session> --role <role> --slot <n>`.
Dispatch validates the handoff and human approvals. It rechecks the approved
revisions after worker startup, records the intent to send, then passes literal
arguments to `hc send --wait`.
Unspecified `cwd`/CLI/model retain the verified prewarmed worker configuration,
including an independent worktree. Explicit `--cwd`, `--cli`, or `--model`
overrides use normal reconciliation. `--timeout <seconds>` controls waiting;
the default is 600 seconds or `DELTASQUAD_DISPATCH_TIMEOUT_MS`. `--no-wait`
sends without waiting and `--status <uuid>` recovers a result without requiring
`--role` or sending the task again.

The CLI serializes `dsq approve` operations per session. Each records human
evidence, the approver (`--approver`), and document SHA-256 digests in
`approval.json`. Gate 1 records requirements and clears any Gate 2 or lightweight
approval. Gate 2 accepts the design only while the requirements still match
Gate 1. The `--lightweight` alternative replaces numbered approvals and binds
both documents to one new assignment. Another UUID needs fresh approval on that
path. Querying an existing assignment never dispatches it again. Gate 3 stays
with the user.

Builder handoffs identify the slot, disjoint file scope, and verification
commands. Before reserving the slot and again before recording send intent,
the CLI checks each existing path component for symlinks. This also protects
files that have yet to be created. Auditor handoffs and messages must agree on `round`, `slot`, `lens`,
and `report` (`reports/r<N>-a<slot>.md`). Dispatch freezes the handoff under its
UUID and the approved documents under their SHA-256 digests. Workers read those
snapshots using paths relative to `DELTASQUAD_SESSION_DIR`, regardless of their
working directory. The CLI rejects serialized messages of 900 UTF-8 bytes or
more before sending to the terminal. Detailed instructions stay in the handoff.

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
    CLI->>HC: Create or reuse the unique managed Lead
    HC->>Lead: Load contract and session context
    Lead->>User: Request approval of the requirements
    User-->>Lead: Approve requirements
    Lead->>CLI: dsq approve --gate 1 with evidence
    CLI->>State: Save requirements digest and clear prior approvals
    Lead->>User: Request approval of the design and tests
    User-->>Lead: Approve design and tests
    Lead->>CLI: dsq approve --gate 2 with evidence
    CLI->>State: Check requirements digest and save design digest
    Lead->>State: Write approved handoffs/b1.md with assignment UUID
    Lead->>CLI: dsq dispatch --role builder --slot 1
    CLI->>HC: Reconcile or run with verified identity
    HC->>Builder: Load contract and await dispatch
    CLI->>State: Save snapshots and record send intent
    CLI->>HC: Send Builder the snapshot paths and assignment identity
    HC->>Builder: Deliver approved implementation task
    Builder-->>HC: DSQ_RESULT with verification summary
    HC-->>CLI: Terminal output
    CLI->>State: Save validated Builder result
    CLI-->>Lead: Task result
    Lead->>State: Write handoffs/a1.md with round, slot, lens and report
    Lead->>CLI: dsq dispatch --role auditor --slot 1
    CLI->>HC: Reconcile or run Auditor
    HC->>Auditor: Load contract and await dispatch
    CLI->>State: Save snapshots and record send intent
    CLI->>HC: Send Auditor the review assignment and snapshot paths
    HC->>Auditor: Deliver assignment and report path
    Auditor->>State: Write reports/r1-a1.md
    Auditor-->>HC: DSQ_RESULT with review summary
    HC-->>CLI: Terminal output
    CLI->>State: Check assigned report and save validated Auditor result
    CLI-->>Lead: Task result
    Lead->>State: Consolidate 03-review.md
    Lead->>User: Gate 3 delivery decision
```

Workers return one `DSQ_RESULT` line containing JSON. The CLI checks the
`assignment_id`, role, numeric slot, and status (`completed`, `failed`, or
`blocked`). Auditor writes only the assigned report. To accept Auditor completion,
the CLI also checks the exact report path and requires the assignment UUID in
the report. Neither an idle worker nor a report alone proves completion.

`dsq` saves validated replies in `handoffs/result-<uuid>.json`. Recovery accepts
existing matching files and can parse terminal output with common prefixes
and line wrapping. After `--no-wait`, poll
`dsq dispatch --session <id> --status <uuid>` before the reply scrolls out of
terminal history. Recorded `completed` and `failed` states persist even after
the terminal drops old output. A `blocked` assignment can advance when a new
matching reply arrives. An uncertain send can leave
`dispatch_unknown`. Lead can inspect `hc read` and query the same UUID safely.

## Adapter contract and implementations

Shared types and pure helpers are defined in [config.ts](src/config.ts), with
availability/process helpers in [hc.ts](src/hc.ts). The
[registry](src/adapters/index.ts) reexports the public adapter API.

```ts
interface Adapter {
  readonly id: string;
  readonly displayName: string;
  readonly familyHint: string;
  readonly isolation: 'os-sandbox' | 'tool-policy' | 'soft-policy' | 'prompt-only';
  readonly install: AdapterInstallSpec;
  readonly leadHint?: string;
  readonly builtin?: boolean;
  validateModel?(model: string): void;
  checkBinary(model?: string, env?: NodeJS.ProcessEnv): Promise<{
    ok: boolean; path?: string; version?: string; bin?: string;
  }>;
  checkAuth(env?: NodeJS.ProcessEnv): Promise<'verified' | 'required' | 'unknown'>;
  listModels(role: RoleId, env?: NodeJS.ProcessEnv): Promise<ModelOption[]>;
  build(req: BuildRequest): BuiltCommand;
}
interface AdapterInstallSpec {
  readonly kind: 'npm' | 'manual';
  readonly package?: string;
  readonly minimumNode?: number;
  readonly hint: string;
  readonly login: string;
  readonly docs?: string;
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
environment exposes `DELTASQUAD_*` session/role paths and entrypoint. Workers
receive the slot and handoff source at startup and read the immutable snapshot
named in each dispatch. All probes receive the caller's
environment. Custom commands validate and check their first literal token inside
their adapter; setup, doctor, session orchestration, and the registry have no
vendor-specific validation or authentication branches.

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

The registry merges built-ins with declarative user plugins loaded from
`<configDir>/adapters/*.json`. A minimal manual CLI plugin is:

```json
{
  "version": 1,
  "id": "my-agent",
  "displayName": "My Agent",
  "familyHint": "my-agent",
  "isolation": "prompt-only",
  "binary": "my-agent",
  "install": { "kind": "manual", "hint": "Install my-agent from its official source", "login": "Run my-agent to sign in" },
  "argv": { "base": ["my-agent"], "lead": ["{PROMPT}"], "builder": ["{PROMPT}"], "auditor": ["{PROMPT}"] }
}
```

Optional `models` and `argv.modelFlag` describe model selection. Optional
`auth.args` provides a read-only five-second probe; a successful command returns
`verified`, while exit 1 matching `auth.requiredPattern` returns `required` and
other outcomes return `unknown`. IDs use lowercase letters, digits, and hyphens,
cannot replace built-ins, and binaries must be plain names without paths.
Install package names are validated and documentation URLs require HTTPS.
Templates substitute only `{PROMPT}`, `{MODEL}`, `{CWD}`, `{WORKSPACE_DIR}`,
`{SESSION_DIR}`, and `{REPORT_DIR}` into literal argv tokens. No plugin JavaScript
or shell code is evaluated. Invalid manifests are surfaced by diagnostics and
when requesting an unavailable plugin; they do not block built-in adapters.

## Setup and managed dependencies

Interactive setup selects a supported interface before preset or per-role
configuration, then displays the deduplicated dependency plan and actual
`verified`/`required`/`unknown` authentication status. Setup offers installation
only for missing tools it can install. `dsq setup --yes --install-deps` saves
the configuration and prints diagnostics before returning a nonzero exit code
if an automatic installation fails. Manual steps and missing tools in
diagnostics-only mode (`--yes` without `--install-deps`) do not cause failure.

[core.json](assets/install/core.json) contains only pinned `hc` and `herdr`
artifacts, checked by digest and minimum version and atomically installed into
`<stateRoot>/bin`. Plain mode needs only `hc`; TUI adds `herdr`. Agent plugins
declare official npm packages or manual instructions. npm installs use
`--global --prefix <stateRoot>/npm --no-audit --no-fund`, enforce each plugin's
minimum Node version, and recheck its binary and authentication. Manual CLIs and
the GUI desktop app provide installation/login instructions without blocking
configuration saving. New-machine bootstrap assets separately prepare user-level
Node when needed.

`prependManagedBinPath` prepends only existing `<stateRoot>/bin` and
`<stateRoot>/npm/bin` directories (`<stateRoot>/npm` on Windows), removes empty
PATH entries, and deduplicates them. CLI startup reads no `tools.json` and no
`DELTASQUAD_EXECUTABLES` override. Managed binaries are discovered through the
same safe PATH lookup as existing user tools.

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
├── runtime.json          # coreId/corePid, providers, assignments, view bindings
├── approval.json         # human evidence and exact requirements/design digests
├── 01-requirements.md
├── 02-design.md
├── 03-review.md
├── handoffs/
│   ├── b<slot>.md                # Builder assignment
│   ├── a<slot>.md                # Auditor round, slot, lens, report path
│   ├── dispatch-<uuid>.md        # immutable handoff snapshot
│   ├── requirements-<sha256>.md  # approved requirements snapshot
│   ├── design-<sha256>.md        # approved design snapshot
│   └── result-<uuid>.json        # validated result saved by dsq
└── reports/
    └── r<N>-a<slot>.md
```

`ws6` is the first six SHA-256 hex characters of the canonical workspace path.
Session IDs are validated; bare `start` generates a timestamp ID with collision
suffixes. Resume preserves existing gate documents. Metadata/config writes are
atomic; events append as JSONL. Runtime records identify intent and ownership,
and are reconciled against the actual core before operating on a terminal.

`dsq sessions` (alias `dsq ls`) discovers workspace session metadata and enriches
it with live role labels from `hc`; `--all` spans workspaces and `--json` exposes
the summaries. `dsq resume [session]` restores a saved Lead and attaches to it.
`dsq attach [session]` connects to existing roles. Without an ID, interactive
resume/attach use a session selector (attach favors live sessions).
Noninteractive resume requires an explicit ID; bare attach
selects the most recently updated live session or asks for an ID. Legacy
foreground sessions without `runtime.json` require explicit confirmation that
the old Lead has stopped before restoration.

Configuration precedence is **current CLI flags → saved session roles → global
config**. `start` persists effective overrides for later worker launches.
Changing a CLI requires an explicit accompanying model; `--model ""` clears it
to the selected CLI default. Worker-specific overrides affect that launch.

The existing six labels remain part of role identity.

| Label | Meaning |
| --- | --- |
| `ds_ws` | Canonical workspace hash |
| `ds_session` | Validated session ID |
| `ds_role` | Lead, Builder or Auditor |
| `ds_slot` | Worker slot |
| `ds_cli` | Adapter ID |
| `ds_model` | First 12 SHA-256 hex characters of the model/command string |
| `ds_project` | Full digest of the canonical project path for new instances |
| `ds_instance` | Unique creation marker for a new provider instance |

`hc ls` filters candidates; `hc get` supplies full labels, cwd, and state.
Runtime operations serialize shared state, verify core and provider identity,
and retain sending intents across uncertain external results. Under the session
lock, an abandoned `preparing` record with no provider becomes `failed` when
its owner has exited. A recorded send intent keeps the slot reserved even if
that process exits. New assignments need distinct UUIDs. Use `--status` to
query an older UUID after its handoff or approval has changed. A matching
assignment-specific reply is required to complete it. Missing identity evidence
halts automatic operation on that instance.

`HcClient.coreIdentity()` returns `{ id, pid }`. Runtime records store stable
`coreId` and current `corePid` separately. A PID change under the same ID triggers
provider revalidation and cleanup of stale providers/views; `not_found` permits
safe recreation. A different core ID remains a cross-core ownership error.

Each state update uses an `O_CREAT|O_EXCL` file containing PID, process birth,
random token, and creation time. Contenders wait for a live holder. To recover
a dead holder, a contender first acquires a temporary sibling lock with the
`.reap` suffix. It rechecks the original inode and token under that lock before
unlinking, so a second contender cannot delete the next owner's file. Recovery
of an abandoned cleanup lock uses the same protocol and deadline. A partial
record gets a short grace period, while malformed or unknown records require
inspection. Release verifies the owner's token. The mechanism requires local
exclusive-create and atomic-rename semantics, uses no hard links, and leaves no
`.lock-participants-*` directory. Network filesystems have not been verified;
native platform and real-process checks remain part of the mandatory matrix.

Stop is scoped by canonical project and session. Worker-only stop preserves the
managed Lead. Explicit `--include-lead` targets one named session. View bindings
also carry frontend instance and ownership evidence, so closing or moving a UI
container cannot change provider ownership.

Role labels use `α Lead · session @ project`, `β Builder 1 · session @ project`
and `γ Auditor 1 · session @ project`. Colliding project names expand to the
shortest distinct path suffix and return to short names when the conflict ends.
Start, attach, dispatch, stop, and viewer cleanup trigger name reconciliation;
there is no two-second whole-machine polling loop. Corrupt or foreign historical
sessions do not block the current frontend. Writable attachments use `fs.watch`
on `runtime.json` plus a one-second fallback to revoke input when ownership
changes, closing the watcher and interval when detached. TUI uses lifecycle
sources and display metadata. GUI uses one
named tab per role with a viewer of the same provider address. The installed
GUI's status protocol cannot express an unknown provider status in its Agents
list. Diagnostics retain that capability limitation and the actual core status.

## Module boundaries and dependency direction

The diagram describes the current modules. Split a module when its responsibilities
change independently or when extracting shared logic removes duplication. Keep
the dependency graph acyclic and the interface of each module small.

Role contracts define responsibilities, adapters translate requests, and the
registry selects an adapter. Reusable combinations of roles, CLIs and models
belong in presets. `doctor` recommends models from different providers for
the three roles. All three can share a single CLI. An adapter's `familyHint`
does not establish which provider supplies a selected model.

Applications use the adapter registry as their entrypoint. An adapter can keep
private helpers in its own subdirectory and share logic with other adapters
through `src/adapters/shared/`. Vendor-neutral utilities can live in `src/shared/`.
Keep these utilities independent of orchestration and the adapter registry.

Arrows point from a dependency to its consumer. `session.ts` delegates approvals,
handoff validation, snapshots, and compact message construction to `dispatch.ts`.
`receipts.ts` validates file and terminal replies and saves results. Both modules
depend only on `config.ts` and Node built-ins. Concrete adapters never import the
registry or services.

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
    Dispatch["dispatch.ts"]
    Receipts["receipts.ts"]
    Session["session.ts"]
    Doctor["doctor.ts"]
    Setup["setup.ts"]
    CLI["cli.ts"]
    Config --> Agy & Codex & Claude & Copilot & Custom
    HC --> Agy & Codex & Claude & Copilot & Custom
    Agy & Codex & Claude & Copilot & Custom --> Registry
    Registry --> Session & Doctor & Setup
    Config --> Dispatch & Receipts
    Dispatch & Receipts --> Session
    Config --> Registry & Session & Doctor & Setup & CLI
    HC --> Registry & Session & Doctor & Setup & CLI
    Doctor --> Setup
    Session & Doctor & Setup --> CLI
```

The bundle preserves this module boundary while shipping a single ESM CLI and
role/preset assets. See [AGENTS.md](AGENTS.md) for contributor rules and checks;
see the [user guide](README.md) for installation and commands.
