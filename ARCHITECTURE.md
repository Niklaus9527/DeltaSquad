# DeltaSquad architecture

[User guide](README.md) · [Task walkthrough](docs/workflow.md) · [Contributing](CONTRIBUTING.md)

This describes **v0.3.0**. The central design question is how to keep a
task going when a terminal closes, a worker takes time to reply or a user
switches coding tools. DeltaSquad separates the task record, the running
agent and the window that displays it.

## System boundary

```mermaid
flowchart LR
    User["User"] -->|start, resume, attach| CLI["dsq"]
    CLI -->|read and persist| State["Local session files"]
    CLI -->|launch, inspect, send| Core["Herdr Core"]
    Core --> Lead["α Lead"]
    Core --> Builder["β Builder"]
    Core --> Auditor["γ Auditor"]
    Lead -->|record decisions and dispatch| CLI
    Builder -->|implement| Tree["Project working tree"]
    Auditor -->|inspect| Tree
    Auditor -->|write report| State
    Views["Terminal, TUI or GUI"] -->|attach| Core
```

- **DeltaSquad** selects roles, validates dispatches and records what it
  knows about each assignment. Its two entrypoints, `dsq` and `deltasquad`,
  run the same Node.js program.
- **Herdr Core** owns persistent terminals. An attached view can disappear
  without ending the agent process. A plain terminal is sufficient.
- **Agent CLIs** own their model connections, authentication and tool
  execution. A local coordinator can still involve remote model calls.
- **People** decide scope, design and acceptance. The Lead coordinates
  those decisions and records evidence of them.

## Design decisions

| Choice | Why | Consequence |
| --- | --- | --- |
| Three role contracts | Planning, implementation and independent review need different instructions and access. | One Lead can assign multiple Builder or Auditor slots as needed. |
| Separate role, adapter and model | A single CLI can offer models from several providers. | Presets are combinations of choices. A CLI label or model fingerprint cannot prove review independence. |
| Local files outside the project | A task can survive terminal restarts without adding configuration or workflow files to the checkout. | Moving the workspace changes its identity. Concurrent state changes need locks. |
| Persistent workers and explicit dispatch | Reusing a process saves startup work, but a previous handoff can still be present. | Startup loads a contract. Only a separate dispatch authorizes a task turn. |
| Record intent before sending | A caller may exit between an external send and its acknowledgement. | Recovery checks the original assignment. An uncertain outcome can require human inspection. |

## One task, several identities

A **session** belongs to a canonical workspace path and a session name.
The first six hex digits of the path's SHA-256 digest select a storage
bucket. Session loading also checks the workspace and metadata to detect
collisions. See [paths and overrides](docs/configuration.md#locate-settings-and-state).

A **slot** identifies a role within that session, such as `builder/1`.
A **provider instance** is the process serving the slot. An **assignment**
identifies one task sent to that instance by UUID. A second assignment
can reuse the process. Replacing the process does not authorize replaying
the first assignment.

| Session artifact | Owner and purpose |
| --- | --- |
| `session.json` | Workspace, session ID, timestamps and saved role choices |
| `01-requirements.md`, `02-design.md`, `03-review.md` | Lead's requirements, design and test matrix, and consolidated review |
| `approval.json` | Latest decision evidence and applicable document digests |
| `handoffs/b1.md`, `handoffs/a1.md` | Lead's editable instructions for slot 1 of each worker role |
| `handoffs/dispatch-<uuid>.md` | Sealed copy of that assignment's handoff |
| `handoffs/requirements-<sha256>.md`, `handoffs/design-<sha256>.md` | Document snapshots addressed by digest |
| `runtime.json` | Core identity, providers, assignments, view bindings and input ownership |
| `handoffs/result-<uuid>.json` | Matching worker reply saved by the coordinator |
| `reports/r1-a1.md` | Original report for review round 1, Auditor slot 1 |
| `events.jsonl` | Append-only event stream used for diagnostics, including `provider_start`, `approval`, `dispatch_result` and `provider_stop` |

Some artifacts appear only after the corresponding operation. The event
stream is a record of observations. Recovery also needs the runtime state,
saved results and live Core identity.

## From approval to delivery

```mermaid
sequenceDiagram
    actor User
    participant Lead
    participant CLI as dsq
    participant State as Session files
    participant Core as hc
    participant Worker
    User->>Lead: Confirm requirements, then design and tests
    Lead->>CLI: Record each decision separately
    CLI->>State: Store evidence and document digests
    loop Implementation, then independent review
        Lead->>State: Prepare slot handoff with fresh UUID
        Lead->>CLI: Dispatch role and slot
        CLI->>State: Check approval and reserve slot and scope
        CLI->>Core: Verify or launch the worker
        CLI->>State: Recheck, seal snapshots and persist intent
        CLI->>Core: Send assignment
        Core->>Worker: Deliver snapshot references
        opt Auditor task
            Worker->>State: Write assigned report
        end
        Worker-->>Core: DSQ_RESULT
        CLI->>Core: Read terminal output
        CLI->>State: Save receipt and assignment state
        CLI-->>Lead: Return result or unresolved state
    end
    Lead->>User: Present changes, verification and review for Gate 3
```

[Dispatch preparation](src/dispatch.ts) checks approval against the exact
document contents. Gate 1 resets prior design and lightweight approval.
Gate 2 requires the current Gate 1. Lightweight approval replaces the two
gates and binds both documents to one new assignment UUID.

The coordinator checks the slot and declared file scope before startup.
After selecting an instance it verifies identity, rechecks the approval,
handoff and Builder paths, then seals the snapshots. Reusing a snapshot
path with different content fails. A compact message carries relative
paths and identities to the worker. Its serialized size must be below
900 UTF-8 bytes. Long instructions belong in the handoff.

## Assignment recovery

```mermaid
stateDiagram-v2
    [*] --> preparing
    preparing --> failed: Preparation fails or owner exits
    preparing --> intent: Persist send intent
    intent --> dispatch_unknown: No conclusive evidence
    intent --> blocked: Worker needs input
    intent --> completed: Confirmed completion
    intent --> failed: Worker reports failure
    dispatch_unknown --> blocked: Matching reply
    dispatch_unknown --> completed: Late completion
    dispatch_unknown --> failed: Late failure
    blocked --> completed: Follow-up completion
    blocked --> failed: Follow-up failure
    intent --> interrupted: Provider discarded
    blocked --> interrupted: Provider discarded
    dispatch_unknown --> interrupted: Provider discarded
```

The diagram shows common transitions. An Auditor completion with a missing
or mismatched report can also move a blocked task to `dispatch_unknown`.
The slot and declared files remain reserved during preparation, outstanding
intent, uncertainty and a block.

- **Before intent**, a preparation with no provider and an exited owner can
  be marked failed. A replacement assignment needs a fresh UUID.
- **After intent**, a timeout leaves open the possibility of delivery.
  Querying by UUID skips new dispatch preparation. A repeat dispatch with
  a changed role, slot or handoff digest conflicts with the existing record.
- **On receipt**, [the collector](src/receipts.ts) checks the UUID, role,
  numeric slot and status. It prefers a definitive saved reply and otherwise
  inspects recent terminal output. A reply can scroll away before collection.
  An Auditor completion also needs the expected report containing the UUID.
- **After completion**, recovery returns the recorded outcome. Editing the
  code or replacing the report later does not invalidate that history.
  Human acceptance requires checking that the evidence still applies.

See [recovery procedures](docs/troubleshooting.md) for timeouts and missing
reports. A saved send intent establishes that the coordinator intended to
send. It cannot prove that an external program acted exactly once.

## Runtime ownership and concurrency

**Process identity.** [Session reconciliation](src/session.ts) locates
candidates with `hc ls` and verifies labels, working directory and liveness
with `hc get`. New instances carry `ds_ws`, `ds_session`, `ds_role`,
`ds_slot`, `ds_cli`, `ds_model`, plus the full project digest `ds_project`
and a unique `ds_instance`. Legacy instances require additional evidence.
A PID change under the same Core ID triggers revalidation. A different Core
ID blocks automatic reuse.

**State changes.** Runtime updates and CLI approval writes take the session
lock. Some operations, including startup, call Core while holding that lock.
The external assignment send happens after persisting intent and releasing
the lock. [File utilities](src/config.ts) replace JSON atomically and acquire
locks by exclusive creation. Cleanup checks process identity, serializes
stale-lock removal with a temporary `.reap` lock and rechecks the inode and
token before deletion. This relies on local filesystem semantics. Network
filesystems remain unverified.

**Input ownership.** One attached view at a time can write to the Lead.
A transfer requests revocation, then waits for release. The writer watches
`runtime.json` and checks ownership every second as a fallback. This controls
input to a terminal. Separately, dispatch checks the file paths declared
in each Builder handoff.
Closing a viewer and stopping an agent are separate operations.

## What enforces each boundary?

| Concern | v0.3.0 enforcement | What still needs verification |
| --- | --- | --- |
| Approval | CLI checks evidence fields, order and document digests. | A person actually made the decision. Gate 3 is a human review. |
| File scope | Checks exact Builder paths for symlinks and active conflicts in one session. | The design prose, actual writes and changes by other sessions may differ. |
| Working directory | A verified prewarmed worker keeps its settings when all three overrides are absent. | Scope checks use the session root even if execution uses a different `--cwd`. Prefer one session rooted at the actual worktree. |
| Review | CLI checks the reply and report location and looks for the UUID in the report. | Findings, report integrity, passing tests and coverage of the final revision require inspection. |
| Isolation | Adapters request host-specific permissions. | Effective privileges depend on the CLI, environment and OS. See [adapter limits](docs/adapters.md). |
| Repair limits and publication | The [Lead contract](assets/roles/lead.md) specifies escalation and separate authorization. | These are instructions to the agents. The CLI cannot supervise every action they take. |

## Code map

Arrows follow the import direction from consumer to dependency. The diagram
groups related imports and omits Node built-ins.

```mermaid
flowchart TD
    CLI["cli.ts"] --> Setup["setup.ts"]
    CLI --> Doctor["doctor.ts"]
    CLI --> Session["session.ts"]
    Setup --> Doctor
    Session --> Dispatch["dispatch.ts"]
    Session --> Receipts["receipts.ts"]
    Setup & Doctor & Session --> Registry["adapters/index.ts"]
    Registry --> Adapters["Individual adapters"]
    CLI & Setup & Doctor & Session & Registry & Adapters --> HC["hc.ts"]
    CLI & Setup & Doctor & Session & Registry & Adapters --> Config["config.ts"]
    Dispatch & Receipts --> Config
```

- [CLI](src/cli.ts) handles arguments, attachment and command output.
  [Setup](src/setup.ts) plans and installs dependencies with permission.
  [Doctor](src/doctor.ts) reports diagnostics for the selected global roles.
- [Session](src/session.ts) coordinates providers, assignments and views.
  [Dispatch](src/dispatch.ts) prepares instructions. [Receipts](src/receipts.ts)
  handles replies. The two helpers depend only on configuration utilities and Node.
- [Adapters](src/adapters/index.ts) implement the [contract](src/config.ts)
  that translates role requests to arguments, environment and a proposed
  working directory. The coordinator passes its own selected directory to
  [Herdr Core](src/hc.ts). A CLI option can change the agent's working
  directory independently of the launch directory.
- Processes use literal arguments and `shell: false`. Windows command
  resolution recognizes supported shims and rejects unsupported wrappers.
  Built-in vendor logic stays in `src/adapters/`. See [extending the CLI](docs/adapters.md)
  for the JSON format, trust considerations and when to write a built-in adapter.

[Contribution guide](CONTRIBUTING.md) · [Repository conventions](AGENTS.md)
