# Project Integration Guide

DeltaSquad is designed to work **zero-invasion by default**, while supporting optional team-level project configs when you want strict consistency.

---

## Level 1: Zero-Invasion Default (Any Existing Git Repo)

You do **not** need to commit any DeltaSquad files into your repository:

```bash
cd /path/to/any-git-repo
git checkout -b feat/your-task
# Direct terminal startup; Herdr UI is optional.
deltasquad start --reset
```

* DeltaSquad creates `.workflow/` locally and appends `.workflow/` to `.git/info/exclude` (local Git metadata), so `git status` and your repository's `.gitignore` stay untouched.
* Tech Lead automatically reads existing repo guidelines (`README.md`, `AGENTS.md`, `GEMINI.md`, etc.) during Stage 1.

---

## Level 2: Optional Team Project Config (`.deltasquad.env`) & Two-Layer Constraints

DeltaSquad keeps **universal engineering principles** in the open-source `rules/` directory (`backend`, `frontend`, `algorithm`) and keeps **your company's private domain boundaries** strictly inside your own repositories.

Initialize `.deltasquad.env` (plus an optional private `ARCHITECTURE_RULES.md` starter) in your repo:

```bash
cd /path/to/your-repo

# Basic project config with universal backend rules
deltasquad init --profile backend

# Or also scaffold a private ARCHITECTURE_RULES.md template in your repo
deltasquad init --profile backend --with-arch-rules
```

Edit `.deltasquad.env` to match your stack:

```bash
# Example: Java / Spring Boot microservice
DELTASQUAD_PROFILE="backend"
DELTASQUAD_TEST_CMD="mvn test"
DELTASQUAD_LINT_CMD=""
DELTASQUAD_CONVENTIONS="AGENTS.md,ARCHITECTURE_RULES.md"
```

```bash
# Example: Go microservice
DELTASQUAD_PROFILE="backend"
DELTASQUAD_TEST_CMD="go test -race ./..."
DELTASQUAD_LINT_CMD="golangci-lint run"
DELTASQUAD_CONVENTIONS="AGENTS.md,ARCHITECTURE_RULES.md"
```

```bash
# Example: Rust service
DELTASQUAD_PROFILE="backend"
DELTASQUAD_TEST_CMD="cargo test"
DELTASQUAD_LINT_CMD="cargo clippy --all-targets -- -D warnings"
DELTASQUAD_CONVENTIONS="AGENTS.md,ARCHITECTURE_RULES.md"
```

```bash
# Example: TypeScript / React frontend
DELTASQUAD_PROFILE="frontend"
DELTASQUAD_TEST_CMD="pnpm test"
DELTASQUAD_LINT_CMD="pnpm lint && pnpm typecheck"
DELTASQUAD_CONVENTIONS="AGENTS.md"
```

When Tech Lead runs Stage 0, it automatically loads:
1. **Universal Rule Pack(s)** from `~/.config/deltasquad/rules/<profile>.md` (e.g., unidirectional layering, open-closed core capability domains, backward-compatible contracts);
2. **Private Repo Rules** listed in `DELTASQUAD_CONVENTIONS` (your exact service layering table, protected core modules, and team anti-patterns).

Both layers are checked at **Gate 2 (Design)** and audited by the read-only Reviewer at **Stage 4 (Review)** — any red-line violation is flagged as a **`Blocker`**.

> **Multi-Repo Microservice Workspaces (`multi-git`) & Non-Git Folders (`non-git`):**  
> `dsq start --reset` and `dsq init` do **not** require the workspace root itself to be a Git repo:
> * In a **multi-git** workspace (root without `.git`, child folders are separate Git service repos), DeltaSquad stores `.workflow/` at the workspace root and instructs Reviewer to run `git -C <service-dir> diff` per touched service.
> * In a **non-git** folder, Coder backs up original files to `.workflow/baseline/` before editing so Reviewer can inspect exact `diff -u .workflow/baseline/<file> <file>` changes.

---

## Working With Existing `AGENTS.md` / `GEMINI.md` / `CLAUDE.md`
* Keep repo-wide coding style, folder conventions, and forbidden patterns in `AGENTS.md` / `GEMINI.md` / `CLAUDE.md`.
* Keep orchestration in DeltaSquad's `roles/lead.md` contract, linked under `~/.config/deltasquad/roles/` and automatically injected on launch. Coder and Reviewer receive their own contracts too. No global skills are installed.
* Both load cleanly together without duplicating workflow instructions in every repository.

---

## Switching Projects or Starting a New Task
Because `hc` worker names (`coder`, `reviewer`) are host-wide, **always pass `--reset`** when switching repositories or starting an unrelated feature so workers launch in the right working directory with a clean context:

```bash
deltasquad start --reset
```

## Tool config versus project config

Project `.deltasquad.env` is optional and declares rules/tests/conventions only.
The framework repository itself does not need one. CLI/model config belongs in
tool-level `deltasquad.env` and git-ignored `deltasquad.local.env`, or a preset
selected at setup. Setup persists active.env under `~/.config/deltasquad/`.
Runtime uses start flags → `DELTASQUAD_*` role environment overrides → active.env;
only when active.env is absent does it read defaults + local overrides.

## Concurrent workspaces and status

```bash
dsq start --reset --session payments /path/to/payments
dsq status /path/to/payments
dsq stop /path/to/payments
```

The session slug permits letters/digits/underscores/hyphens and produces
`coder-payments` / `reviewer-payments`. `DELTASQUAD_SESSION` is an equivalent
default. Without a session start uses legacy names; stop/status instead read the
last `.workflow/.workers` unless explicitly scoped. Workflow Markdown is shared
per workspace, so use different folders for parallel tasks. Status shows mode,
project config, gate artifact presence, review rounds/latest verdict, and live
`hc get` output. Artifact presence alone does not establish gate approval.
