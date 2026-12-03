# Architecture Design & Test Matrix (Gate 2)

## 1. Architecture & Data/Control Flow
- <High-level design and key trade-offs>

## 2. Architecture & Domain Boundary Compliance
- **Active Universal Rules (`DELTASQUAD_PROFILE`):** `<backend | frontend | algorithm | none>`
- **Private Repo Rules (`DELTASQUAD_CONVENTIONS`):** `<e.g. ARCHITECTURE_RULES.md, AGENTS.md>`
- **Boundary Check:**
  - Services / layers touched: `<list>`
  - Protected core domains modified? `<No | Yes — justify why extension/RPC/event cannot avoid modifying core>`
  - Dependency direction & contract backward-compatibility check: `<PASS + notes>`

## 3. Files to Create / Modify
| File Path | Action | Responsibility |
| :--- | :--- | :--- |
| `<path>` | Modify / Create | `<what changes>` |

## 4. Key Interfaces & Error Handling
- <Function signatures, API/RPC contracts, idempotency, failure/rollback modes>

## 5. Mandatory Test Matrix
| ID | Scenario | Type | Expected Outcome | Mocking Rule |
| :--- | :--- | :--- | :--- | :--- |
| T1 | <Happy path> | Happy | <Expected result> | No mocking on core logic |
| T2 | <Boundary / error case> | Edge / Error | <Expected error/behavior> | No mocking on core logic |

## 6. Verification Commands
```bash
# Unit tests (including any static architecture tests)
<test command>

# Lint / typecheck (if applicable)
<lint command>
```
