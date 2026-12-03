# Architecture & Design Principles

## 0. Three-Layer Decoupled Stack (DeltaSquad vs. Herdr vs. Agent CLIs)

DeltaSquad, Herdr, and your AI coding CLIs form three cleanly separated layers —
think of them as **Team SOP (DeltaSquad)**, **Office & Intercom Bus (Herdr)**,
and **Engineers with Their Own Subscriptions (Agent CLIs)**:

```text
┌──────────────────────────────────────────────────────────────────────┐
│  L3: DeltaSquad  (Workflow SOP, Guardrails & Pluggable Glue)         │
│  • Iron Triangle roles (Lead / Coder / Read-Only Reviewer)           │
│  • 3 Human Gates, 2-Round Circuit Breaker, Two-Layer Rules (`rules/`)│
│  • Pluggable `adapters/*.sh` + `deltasquad` (`dsq`) CLI & setup      │
└──────────────────────────────────┬───────────────────────────────────┘
                                   │ manages workers via `hc`, injects `roles/*.md`
                                   ▼
┌──────────────────────────────────────────────────────────────────────┐
│  L2: Herdr = herdr + hc (herdr-core)  (Runtime & Communication Bus)  │
│  • `hc`: persistent background PTYs + `send / wait / read / attach`  │
│  • Agent state hooks: tracks `working` / `blocked` / `done` / `idle` │
│  • `herdr`: terminal panes, `herdr-reviewr` diffs, `herdr --remote`  │
└──────────────────────────────────┬───────────────────────────────────┘
                                   │ runs real CLI binaries inside PTYs
                                   ▼
┌──────────────────────────────────────────────────────────────────────┐
│  L1: Agent CLIs (`agy` / `codex` / `claude` / `custom`...)           │
│  • Actual reasoning, code editing, test execution, and diff auditing │
│  • Direct BYOS subscription auth — zero proxy or API markup          │
└──────────────────────────────────────────────────────────────────────┘
```

Because each layer is decoupled:
* Swapping providers or models (`agy` ↔ `claude` ↔ `codex` ↔ `custom`) never touches workflow logic.
* Adding private company domain red lines (`ARCHITECTURE_RULES.md`) never touches Herdr or DeltaSquad core.
* Uninstalling DeltaSquad leaves Herdr and every Agent CLI completely intact.

---

DeltaSquad is built around six core engineering decisions:

---

## 1. Bring Your Own Subscriptions (BYOS)
Instead of wrapping metered LLM API keys inside a heavy Python/Node orchestration framework, DeltaSquad runs real terminal CLIs inside persistent background PTYs managed by **`herdr-core` (`hc`)**.

* Reuses your existing **Antigravity**, **Codex**, **Claude Code**, or other CLI subscriptions directly.
* Keeps worker context warm across review fix rounds instead of paying to re-read the whole codebase on every call.
* Allows instant human intervention (`hc attach coder`, detach via `Ctrl+\`) if an agent gets stuck.

---

## 2. Pluggable CLI Adapter Layer (`adapters/`)
DeltaSquad is **not** locked to Antigravity or Codex. Every role is defined by `<ROLE>_CLI` + `<ROLE>_MODEL` and dispatched through `adapters/<cli>.sh`:

* **`adapters/agy.sh`** — Google Antigravity CLI (`agy --model ...`, role prompt + session-only `--settings`)
* **`adapters/codex.sh`** — OpenAI Codex CLI (runtime sandbox, approval, startup-update, and developer-instruction flags)
* **`adapters/claude.sh`** — Anthropic Claude Code CLI (`claude --model ...`, appended role instructions, Lead orchestration tools, Reviewer allowed/disallowed tool policy)
* **`adapters/custom.sh`** — Generic passthrough for any other Herdr-supported CLI (`opencode`, `cursor`, `pi`, `kimi`, `qwen`, `grok`, `devin`, etc.)
* **Extensible:** Implement the validated 11-function contract for a new adapter (see [`adapters/README.md`](../adapters/README.md)). Every adapter implements `adapter_uninstall` so uninstall is pluggable too.

---

## 3. The Iron Triangle (`Δ`) — Separation of Duties

| Role | Process Name | Default / Alternative Stack | Sandbox & Guardrail |
| :--- | :--- | :--- | :--- |
| **Tech Lead** | `lead` | Default: `agy` / `Gemini 4 Neon (High)`<br>Alt: `claude` / `claude-opus-5-5` | Never edits production source code; manages `.workflow/` specs & `hc` dispatch |
| **Coder** | `coder` | Default: `codex` / `gpt-6.1-sol`<br>Alt: `claude` / `claude-sonnet-5-5` | `workspace-write`; high-throughput coding + unit test execution |
| **Reviewer** | `reviewer` | Default: `codex` / `gpt-6.1-terra`<br>Alt: `claude` / `claude-opus-5-5` *(high-risk: `codex` / `gpt-6-astra`)* | **Strictly `read-only`**; deep defect detection + architecture & unit test quality audit |

### Why Does Coder Also Write Unit Tests, While Reviewer Stays Isolated?
* Having `coder` write and run unit tests in the same context eliminates redundant repo scans and enables tight `code -> test -> fix -> green` loops.
* To prevent **confirmation bias** (writing tests that merely validate buggy code or over-mocking core logic), DeltaSquad enforces:
  1. **Pre-defined Mandatory Test Matrix:** Written by Tech Lead in `.workflow/02-design.md` and approved by you at Gate 2.
  2. **Read-Only Triple Audit:** An independent Reviewer checks production logic, architecture compliance, *and* unit test quality. Because `reviewer` is read-only, it prints its Markdown report to stdout, and Tech Lead captures it via `hc read` into `.workflow/03-review.md`.

---

## 4. Three Mandatory Human Gates + 2-Round Circuit Breaker
1. **Gate 1 — Requirements & Scope Boundary (`.workflow/01-requirements.md`)**
2. **Gate 2 — Architecture, Domain Compliance & Mandatory Test Matrix (`.workflow/02-design.md`)**
3. **Autonomous Execution + 2-Round Circuit Breaker:** Automatic `Reviewer -> Coder` reviews are limited by the Lead contract to **2 rounds**; unresolved `Blocker`/`Major` issues escalate to you immediately to prevent quota burn.
4. **Gate 3 — Final Architecture & Diff Sign-Off** (Delivery Report + `herdr-reviewr` / IDE inspection).

---

## 5. Configuration, sessions, and workspace modes

At runtime, CLI/model resolution is start flags → `DELTASQUAD_*` role environment
overrides → tool-level active.env. The last tier reads
`~/.config/deltasquad/active.env` if present, otherwise `deltasquad.env` followed
by optional `deltasquad.local.env`. Setup uses defaults + local overrides, or
an explicit preset instead of local overrides, and saves a resolved snapshot.
Edits to defaults/local files require rerunning setup when active.env exists.

Project `.deltasquad.env` has a separate purpose: rules, conventions, and test/lint
commands for agents. It does not override tool-level CLI/model selections.

`start --session feat1` (or `DELTASQUAD_SESSION=feat1`) uses `coder-feat1` and
`reviewer-feat1`. The slug is validated; omitted sessions preserve `coder` and
`reviewer`. Start writes `.workflow/.workers`; stop/status read it unless a
session flag or nonempty environment value is explicit. `--session ''` selects
legacy unscoped names. Reuse with `--reset` when changing task/cwd/model.
Session names scope workers, not workflow artifacts; use separate workspace
folders for concurrent tasks. Status displays artifacts and latest verdict,
not a machine-enforced human approval state.

Workspace detection supports `single-git` (root Git diff), `multi-git` (direct
child Git repositories, per-repo diff/build), and `non-git` (Coder preserves
originals under `.workflow/baseline/`, Reviewer uses `diff -u`).

## Session-only role injection and filesystem ownership

Setup links `roles/`, `rules/`, and `templates/workflow/` below
`~/.config/deltasquad/`, alongside active.env and optional agy-lead.settings.json.
The only other install paths are `~/.local/bin/{deltasquad,dsq}`. Nothing is
installed in CLI global skill/profile/settings directories or Herdr config.
Hooks and legacy migration are user-managed; setup and uninstall never mutate
provider directories.

All roles receive an instruction referencing their contract and active workers.
Antigravity uses interactive prompts and Lead session settings; Claude appends
system prompts; Codex uses escaped developer instructions and explicit sandbox
flags, `--no-daemon`, disabled startup updates, and on-request approvals.
Custom argv is tokenized without evaluation and supports `{PROMPT}` plus
`DELTASQUAD_ROLE_CONTRACT`. No global profile mechanism is required.

Codex Reviewer isolation is `hard`; Claude/Antigravity are `soft`; custom is
`prompt`. Only the first uses a CLI filesystem sandbox. Role/gate enforcement
is model-driven, including Lead's ban on source edits; it is not a deterministic
supervisor. See [security boundaries](../SECURITY.md).

## 6. Two-Layer Engineering & Domain Rules (`rules/` + Private Repo Rules)
To keep DeltaSquad completely agnostic to any private business codebase while still enforcing strict architectural discipline:
1. **Layer 1 — Universal Rule Packs (`rules/`):** Language-agnostic engineering rules for **Backend** (Java/Go/Python/Rust microservices & DDD), **Frontend**, and **Algorithm** projects, symlinked to `~/.config/deltasquad/rules/` by `setup.sh` and activated per repo via `DELTASQUAD_PROFILE`.
2. **Layer 2 — Private Repo Constitution (`DELTASQUAD_CONVENTIONS`):** Project-specific service layering tables, protected core domains, and anti-pattern red lines live exclusively in your own repository (scaffolded via `dsq init --profile backend --with-arch-rules`).

Both layers are verified by Tech Lead at **Gate 2** and audited by the read-only Reviewer at **Stage 4** (any red-line violation is a `Blocker`).

## Optional Herdr sidebar adapter

The worker runtime remains hc. In a plain terminal, `dsq start` starts workers
and enters Lead without calling or launching Herdr. Herdr is a recommended UI,
not a required runtime binary; doctor treats its absence as a warning.

Inside valid Herdr caller context, start labels the current tab/pane `lead` and
mounts full-width Coder/Reviewer tabs with `--no-focus`. Each runs
`bin/deltasquad-attach` with shell-quoted argv, including paths with spaces.
Role badges identify the CLI and Reviewer read-only discipline. Agent names
use lowercase `[a-z][a-z0-9_-]{0,31}`; the Lead gets a bounded background rename
retry while its CLI registers. Worker statuses are event-driven, never polled:

| hc state | Herdr sidebar state |
| --- | --- |
| working | working |
| blocked | blocked |
| idle, done | idle |
| error or unclassified | unknown |

The viewer reports an initial `hc get --json`, listens to
`hc events --json --terminal <worker>`, and keeps `hc attach` interactive. Its
EXIT/INT/TERM/HUP cleanup reaps the event producer, reader and attach client,
then releases the pane agent and display metadata, without killing the worker.

Authoritative ownership records live in user-owned
`~/.config/deltasquad/herdr-panes/`, with private directory/file modes (0700/0600)
and atomic writes. Their deterministic filename indexes canonical project path,
session and exact `HERDR_SOCKET_PATH`; all three full identities are checked as
well (paths are hex-encoded in KV records), so
checksum collisions fail closed. Project `.workflow/.herdr-panes` is ignored and
never authorizes UI actions. A whitelist KV reader never executes record data.

Before closing or reusing a viewer, scoped live tab/pane lists must establish the
expected socket path, workspace, tab label, tab ID, pane ID, tab/pane association,
and immutable `terminal_id`. Viewer terminal IDs come specifically from
`tab create`'s `root_pane.terminal_id`, then match live `pane list`. The Lead
terminal identity is captured from `pane get`. Identical public IDs/labels in
another server, or reused IDs with a different terminal, do not establish ownership.
Mutable pane labels do not authorize teardown. Pending launch flags let retries
reapply a failed pane rename and queue the viewer once; pending viewers can also
be safely closed before the first successful rename. Teardown uses only
`herdr pane close <pane_id>` after verification, never whole-tab close. Herdr
removes a sole-pane tab automatically; any user-added split pane stays untouched.

`READY=1` is persisted before `pane run`, recording launch intent. Later record
write or acknowledgement failures cannot queue another attach into that pane.
An ambiguous launch is recovered with `start --reset`, not an automatic resend.
Lookup returns 0 for verified existence, 1 only when both IDs are confirmed
absent, and 2 for query/JSON errors or unverified ownership. State 2 never closes
or recreates a viewer. Failed closes, unavailable Herdr, and unverified Lead
metadata retain private records for retry; successful partial cleanup removes
only the completed role IDs. `dsq status` distinguishes closed from unavailable
or unverified and displays the private record path. Session-targeted teardown
cannot select another session's record. Uninstall removes this DeltaSquad-owned
index without following symlinks into Herdr/provider directories.

`--no-panes` / `DELTASQUAD_HERDR_PANES=0` bypasses UI work even for reset.
Socket errors degrade to warnings. A validating POSIX AWK JSON parser handles
nested envelopes, nulls, decoded escapes and malformed input identically with
or without Python; duplicate keys and invalid Unicode escapes fail closed.
All UI interaction uses public CLI commands; Herdr/provider config is untouched.

The background reader tracks each active native parser or Herdr child, assigns
it a private process group, and traps EXIT/INT/TERM/HUP to signal cooperative
process-group members and reap the tracked child before exiting. This does not
claim control over descendants that call `setsid` or ignore TERM. Parent cleanup waits for the reader before
releasing pane identity. No signal is sent to the underlying hc worker.
