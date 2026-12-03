# Δ DeltaSquad

**v0.1.0 — The Pluggable Iron-Triangle Multi-Agent Engineering Workflow — Bring Your Own Subscriptions (BYOS), Zero Extra API Costs.**

[![CI](https://github.com/Niklaus9527/DeltaSquad/actions/workflows/ci.yml/badge.svg)](https://github.com/Niklaus9527/DeltaSquad/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![OS](https://img.shields.io/badge/OS-macOS%20%7C%20Linux-lightgrey)](#)

English | [简体中文](./README.zh-CN.md)

---

## Why DeltaSquad?

Most developers already pay for CLI coding subscriptions (**Antigravity**, **Codex**, **Claude Code**, etc.), yet still stitch together `Requirements -> Design -> Code -> Unit Test -> Code Review` manually — or pay steep API bills in heavy agent frameworks.

**DeltaSquad** (`Δ` = **Iron Triangle** + **`git diff` code delta**) runs on top of [Herdr](https://herdr.dev) (`herdr` + `hc`) with a **pluggable CLI adapter architecture (`adapters/`)** so you can freely assign *any* supported CLI and model ID to each of the 3 roles:

* **Pluggable Providers & Models:** Built-in adapters for **Antigravity (`agy`)**, **Codex (`codex`)**, **Claude Code (`claude`)**, plus a zero-code **`custom`** passthrough adapter for any other Herdr-supported CLI (`opencode`, `cursor`, `pi`, `kimi`, `qwen`, `grok`, etc.).
* **Zero Global CLI Config Pollution:** Setup owns only `~/.config/deltasquad/` and `~/.local/bin/{deltasquad,dsq}`; [role contracts](./roles/README.md) are injected at launch. No global skills, Codex profiles, CLI settings changes, or automatic Herdr hook registration.
* **Clean 3-Layer Decoupling:** **DeltaSquad** (Workflow SOP & Guardrails) → **Herdr / `hc`** (Persistent Terminal Runtime & Agent Bus) → **Agent CLIs** (Your Own Subscriptions).
* **Single Point of Contact:** You talk **only** to your **Tech Lead**; the Lead dispatches and supervises `coder` and `reviewer` via `hc`.
* **Separation of Duties (The Iron Triangle):**
  * **Tech Lead** clarifies scope, designs architecture & test matrices, and orchestrates workers — *never edits business code directly*.
  * **Coder** (`workspace-write`) implements code, writes & runs unit tests, and fixes review issues.
  * **Independent Reviewer** (**read-only by role contract**) audits diffs, architecture compliance, *and* unit test quality (catching over-mocking and weak assertions).
* **3 Mandatory Human Gates + 2-Round Circuit Breaker:** Gate 1 (Requirements) → Gate 2 (Design, Domain Boundary Check & Test Matrix) → Autonomous Loop (capped at 2 review rounds) → Gate 3 (Final Sign-Off).
* **Multi-Repo & Non-Git Friendly:** Works seamlessly in standard single Git repos, **multi-repo microservice workspaces** (root folder without `.git`, child service repos), and plain non-Git folders.
* **Two-Layer Engineering Rules (`rules/`):** Language-agnostic universal rule packs for **Backend** (Java/Go/Python/Rust microservices & DDD), **Frontend**, and **Algorithm** projects — cleanly separated from your private repository's `ARCHITECTURE_RULES.md`.
* **Lid-Closed Background Execution:** Deploy on a remote Linux devbox and attach from macOS via `herdr --remote`.

### Recommended Role & Model Matrix (Pluggable)

Every role requires a **CLI adapter + exact Model ID**. You can pick interactively during `./scripts/setup.sh`, choose a preset in [`presets/`](./presets/), or override per run:

| Role | Default Recommendation | Alternative Recommendation | Focus & Rationale |
| :--- | :--- | :--- | :--- |
| **Tech Lead** | `agy` · `Gemini 4 Neon (High)` | `claude` · `claude-opus-5-5` | Deep architecture trade-offs, spec clarity & multi-turn orchestration |
| **Coder** | `codex` · `gpt-6.1-sol` | `claude` · `claude-sonnet-5-5` | High-speed agentic coding, strong Terminal-Bench execution & TDD iteration |
| **Reviewer** | `codex` · `gpt-6.1-terra` | `claude` · `claude-opus-5-5` *(or `codex` · `gpt-6-astra` for high-risk audits)* | Strictly **read-only**; deep defect capture, edge-case hunting & test audit |

```mermaid
flowchart TD
    User["👤 You (Human-in-the-Loop)"] <-->|"Sole chat interface"| Lead["🧠 Tech Lead\nDefault: agy / Gemini 4 Neon\nAlt: claude / claude-opus-5-5"]
    Lead --> G1{"🚦 Gate 1\nScope Boundary"}
    G1 -->|"Approved"| G2{"🚦 Gate 2\nDesign & Test Matrix"}
    G2 -->|"Approved"| Coder["💻 Coder (workspace-write)\nDefault: codex / gpt-6.1-sol\nAlt: claude / claude-sonnet-5-5"]
    Coder --> Reviewer["🔍 Reviewer (read-only)\nDefault: codex / gpt-6.1-terra\nAlt: claude / claude-opus-5-5"]
    Reviewer -->|"Blocker / Major (round 1)"| Coder
    Reviewer -->|"Unresolved after round 2 -> Escalate"| User
    Reviewer -->|"APPROVE"| G3{"🚦 Gate 3\nFinal Human Review & Merge"}
```

---

## Quick Install (Arrow-Key Wizard + Self-Check)

> Prerequisites: Git, `hc`, plus whichever CLI(s) you choose; `herdr` is an optional TUI. Choose `agy`, `codex`, `claude`, or custom. See the full [Installation Guide](./docs/installation.md).

```bash
# 1. Clone DeltaSquad
git clone https://github.com/Niklaus9527/DeltaSquad.git ~/deltasquad
cd ~/deltasquad

# 2. Interactive setup (↑/↓ arrow-key selection, input validation, session role contracts,
#    installs `deltasquad` + short alias `dsq`, and runs `dsq doctor`)
./scripts/setup.sh
export PATH="$HOME/.local/bin:$PATH"   # add to ~/.zshrc or ~/.bashrc
```

Non-interactive preset install (for CI or fast devbox provisioning):

```bash
./scripts/setup.sh --preset presets/agy-codex.env       # Default: Antigravity + Codex
./scripts/setup.sh --preset presets/claude-codex.env    # Claude Opus 5.5 Lead + Codex workers
./scripts/setup.sh --preset presets/triple-vendor.env   # Neon Lead + Sonnet 5.5 Coder + Terra Reviewer
./scripts/setup.sh --preset presets/claude-only.env     # Pure Claude Code subscription
```

Launch in any Git repo, multi-repo workspace, or plain folder using the short alias **`dsq`** (same as `deltasquad`):

```bash
cd /path/to/your-project
# Works directly in any terminal; no Herdr TUI launch is required.
dsq start --reset

# Or temporarily override CLI/model without editing configs:
dsq start --reset --lead-cli claude --lead-model claude-opus-5-5 --coder-model gpt-6.1-sol
```

```bash
dsq start --reset --session feat1   # coder-feat1 / reviewer-feat1
dsq status                        # reads .workflow/.workers
dsq stop                          # stops the recorded workers
```

Inside Herdr (`HERDR_ENV=1` with valid workspace/pane context), startup labels
the current tab/pane `lead` and mounts full-width `coder` and `reviewer` tabs
without moving focus. Each viewer streams `hc events` into real-time sidebar
badges: working, blocked, idle (including done), or unknown (errors/unclassified).
Role badges show `Lead · <cli>`, `Coder · <cli>`, and `Reviewer · <cli> (RO)`;
agent names are normalized and bounded to 32 characters. Session suffixes apply
to role labels too. Reruns reuse live viewer tabs; reset/stop close only the verified viewer panes.
Herdr removes empty tabs automatically; user-added split panes stay untouched.
`dsq status` shows their recorded tab/pane IDs and availability.

Use `dsq start --no-panes` or `DELTASQUAD_HERDR_PANES=0` to opt out. Plain-terminal
start makes no Herdr UI calls and never launches the TUI. UI failures warn and
leave hc workers and Lead startup available. Closing/detaching a viewer ends
its event listener, not the worker. Authoritative UI ownership records live under user-owned
`~/.config/deltasquad/herdr-panes/`, keyed by canonical project path, session, and exact `HERDR_SOCKET_PATH`.
Workspace `.workflow/.herdr-panes` files are ignored. Before closing a viewer,
DeltaSquad verifies its live socket identity, workspace, tab label, tab/pane association, and immutable
`terminal_id` captured at creation. Lookup
or close failures preserve the record for retry; no global Herdr configuration
is written. Use `dsq -V`
(or `-v`, `--version`, `version`) to print the version.

Worker names are host-wide. Use a unique session per concurrent workspace and
`--reset` when switching tasks/models. Session names use letters, digits, `_`,
and `-`; `DELTASQUAD_SESSION` is the environment equivalent. Workflow artifacts
are shared within a workspace; separate folders for concurrent tasks are advised.

Configuration has three runtime tiers: start flags → `DELTASQUAD_*` role
overrides → tool-level `~/.config/deltasquad/active.env`. Without that snapshot,
the tool reads `deltasquad.env` then git-ignored `deltasquad.local.env`.
Setup reads defaults plus local overrides, or an explicit `--preset` instead of
local overrides, then writes active.env. Rerun setup to apply edited tool files.
Project `.deltasquad.env` is separate: it declares rules, tests, and conventions,
not CLI/model selection; create it with `dsq init` only in downstream projects.

Reviewer isolation: Codex `hard` (read-only sandbox), Claude and Antigravity
`soft` (CLI/tool policy), custom `prompt`. The latter two are not OS sandboxes.
Gates and role boundaries rely on model instructions; see [SECURITY.md](./SECURITY.md).

> 👉 **New to DeltaSquad?** Follow the **[5-Minute Quickstart](./docs/quickstart.md)** using the bundled Python 3 sandbox demo!

---

## Documentation

| Guide | What You'll Learn |
| :--- | :--- |
| [Architecture](./docs/architecture.md) | Iron Triangle, Pluggable Adapters, BYOS, 3 Gates, Read-Only Audit & 2-Round Breaker |
| [Installation](./docs/installation.md) | macOS & Linux install for **Codex, Antigravity, Claude Code, Herdr & `hc`** + Interactive vs Manual setup |
| [5-Minute Quickstart](./docs/quickstart.md) | End-to-end walkthrough using our zero-dependency Python 3 sandbox demo |
| [Project Integration](./docs/project-integration.md) | Zero-invasion default usage, `.deltasquad.env`, Two-Layer Rules (`rules/` + private `ARCHITECTURE_RULES.md`) |
| [Universal Rule Packs](./rules/README.md) | Language-agnostic Backend, Frontend & Algorithm architectural rules |
| [Remote & Sleep Mode](./docs/remote-sleep.md) | Remote Linux devbox + lid-closed background execution (`herdr --remote`) |
| [Troubleshooting](./docs/troubleshooting.md) | Model ID lookup across all CLIs, unblocking workers, clean uninstall |
| [Pluggable Adapters](./adapters/README.md) | 11-function adapter contract and Reviewer isolation tiers |

---

## Included Demo & Sample Run

* **Runnable Sandbox ([`examples/sandbox-demo/`](./examples/sandbox-demo/)):** 30-line Python 3 stdlib project (`unittest`, zero dependencies) for a safe 3-minute trial.
* **Sample Artifacts ([`examples/sample-run/`](./examples/sample-run/)):** Real `.workflow/01-requirements.md`, `02-design.md`, and `03-review.md` showing Round 1 catching a boundary bug + weak test, followed by Round 2 approval.

---

## Roadmap & Contributing

See [ROADMAP.md](./ROADMAP.md) and [CONTRIBUTING.md](./CONTRIBUTING.md).  
Released under the [MIT License](./LICENSE).
