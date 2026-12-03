# Universal Backend Engineering & Domain Architecture Rules

*Language-agnostic principles applicable to Java, Go, Python, Rust, C#, and Node.js backend services (microservices and modular monoliths).*

---

## 1. Domain Layering & Dependency Direction
Maintain strict unidirectional dependencies across architectural layers:

```text
API / BFF Layer  ──▶  Scenario / Orchestration Domains  ──▶  Core Capability / Ledger Domains  ──▶  Infrastructure
```

- **API / BFF Layer:** Handles authentication, request validation, protocol adaptation, and cross-service response aggregation. Must **not** absorb core domain state machines.
- **Scenario / Orchestration / Touchpoint Domains:** Own fast-changing product workflows (campaigns, tasks, notifications, marketing). May invoke core capability domains via RPC/HTTP contracts or consume domain events.
- **Core Capability / Ledger Domains (Protected):** Own stable, high-integrity primitives (accounts, ledgers, billing, identity, core resources). Must **never** depend on or become aware of upper-layer product scenarios.

## 2. Open-Closed Core Capabilities (No Scenario Invasion)
- When a core capability domain already supports atomic primitives (e.g., debit/credit, reserve/commit/rollback, audit trails), extend it via **stable extension points** (such as registering a new `BizType` / `TxType` enum or strategy contract) and orchestrate scenario logic in the owning scenario domain.
- **Anti-Pattern (Blocker):** Embedding campaign, promotion, or one-off scenario conditionals (`if biz == "SPECIAL_EVENT"`) directly inside core ledger or foundational domains.

## 3. Decoupling Cross-Cutting Consumers
- Cross-cutting consumers (messaging, audience targeting, analytics, search indexing) must subscribe to **neutral domain events** (MQ/event bus) or call **generic read-only query APIs**.
- **Anti-Pattern (Blocker):** Modifying multiple core domains so every domain becomes aware of a downstream touchpoint or targeting service.

## 4. Data Ownership & Contract Compatibility
- **Strict Data Ownership:** Never read or write another service's private database tables directly; cross-domain access must go through versioned RPC/HTTP clients or events.
- **Backward-Compatible Contracts:** Public RPC/HTTP schemas and client modules must preserve backward compatibility (additive fields, no breaking renames/removals without deprecation plan).
- **Multi-Repo Microservice Discipline:** Design cross-service changes holistically at Gate 2, but execute code/tests/diffs strictly within each service's own repository and build root.

## 5. Reliability, Idempotency & Security
- Every state-mutating endpoint, RPC, or MQ consumer must define **idempotency guarantees**, **transaction/rollback boundaries**, and **failure handling** (timeouts, retries, dead-letter or compensation behavior).
- Never trust client-supplied identity/tenant/price fields; enforce authorization and tenant isolation at domain boundaries.
- Do not log raw secrets, tokens, or sensitive PII.

## 6. Hard Guardrails (Recommended Companion Checks)
Pair prompt/review governance with deterministic static checks in your test suite:
- **Java:** ArchUnit tests + Maven Enforcer dependency rules
- **Go:** `depguard` / `go-arch-lint` + `internal/` package boundaries
- **Python:** `import-linter` contract checks
- **Rust:** Cargo workspace crate dependency boundaries
