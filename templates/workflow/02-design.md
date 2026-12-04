# Architecture Design & Test Matrix (Gate 2)

## 1. Architecture & Data/Control Flow
- <High-level design and key trade-offs>

## 2. Architecture & Domain Boundary Compliance
- **Repository guidance consulted:** `<AGENTS.md, CLAUDE.md, GEMINI.md, CONTRIBUTING.md>`
- **Optional conventions:** `<DELTASQUAD_CONVENTIONS files>`
- **Boundary check:** modules touched, permitted dependency direction, public
  contract compatibility, ownership and protected boundaries; justify changes.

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
