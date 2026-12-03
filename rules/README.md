# Universal Engineering Rule Packs (`rules/`)

DeltaSquad separates **universal, language-agnostic engineering rules** (bundled
here) from **private, project-specific domain rules** (kept inside your own
repositories).

## How the Two-Layer Constraint System Works

| Layer | Where It Lives | Scope | Purpose |
| :--- | :--- | :--- | :--- |
| **Layer 1: Universal Rules** | `rules/<profile>.md` (synced to `~/.config/deltasquad/rules/`) | Cross-language, cross-project | Architectural & domain principles shared by all backend (Java/Go/Python/Rust), frontend, or algorithm projects |
| **Layer 2: Private Repo Rules** | Your repo (e.g. `ARCHITECTURE_RULES.md`, `AGENTS.md`) | Specific to your company / repo | Exact service catalog, protected core domains, anti-pattern red lines, and static guardrails |

## Built-In Rule Packs

- [`backend.md`](./backend.md) — Layered & microservice/DDD boundaries, dependency direction, open-closed core capabilities, contract compatibility, idempotency, and static architecture checks.
- [`frontend.md`](./frontend.md) — Separation of API/state/UI, explicit async states, strict boundary typing, accessibility, i18n, and visual Gate 3 sign-off.
- [`algorithm.md`](./algorithm.md) — Determinism, numerical rigor, complexity bounds, pure-core separation, and regression benchmarks.

## Activating Rules in a Project

In your repository's `.deltasquad.env` (created via `deltasquad init --profile backend`):

```bash
# Activate one or more comma-separated universal rule packs: backend | frontend | algorithm
DELTASQUAD_PROFILE="backend"

# Attach private project-specific rules (kept in your own repo)
DELTASQUAD_CONVENTIONS="AGENTS.md,ARCHITECTURE_RULES.md"
```

When configured, Tech Lead enforces both layers at **Gate 2 (Design)**, and the
read-only Reviewer audits compliance at **Stage 4 (Review)** — flagging any
red-line architecture violation as a **`Blocker`**.
