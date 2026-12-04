# Architecture Design & Test Matrix (Gate 2)

## 1. Architecture & Data Flow
Replace `_failures: dict[str, int]` with `_failures: dict[str, deque[float]]`
storing failure timestamps per user. On `record_failure(user_id)`:
1. Check `is_locked(user_id)`; if locked, return `True` without modifying `_locked_until`.
2. Evict timestamps `<= now - window_seconds` from the left of the deque.
3. Append `now`; if `len(deque) >= max_failures`, set `_locked_until[user_id] = now + lockout_seconds`, clear the deque, and return `True`.

## 2. Architecture & Domain Boundary Compliance
- Repository README and optional .deltasquad.env provide exercise conventions.
- LoginAttemptTracker owns lockout state; no new external dependencies.
- Existing constructor behavior remains compatible through a default window.

## 3. Files to Modify
| File Path | Action | Responsibility |
| :--- | :--- | :--- |
| `rate_limiter.py` | Modify | Add `window_seconds`, deque sliding window eviction, and `reset(user_id)` |
| `test_rate_limiter.py` | Modify | Add all Mandatory Test Matrix cases using `FakeClock` |

## 4. Key Interfaces & Error Handling
- Add positive window_seconds to the constructor, rejecting non-positive input.
- reset(user_id) removes pending failures and active lock state idempotently.
- Preserve the original lock expiry when recording another failure while locked.

## 5. Mandatory Test Matrix
| ID | Scenario | Type | Expected Outcome | Mocking Rule |
| :--- | :--- | :--- | :--- | :--- |
| T1 | Failures spread beyond `window_seconds` | Happy | Does NOT trigger lockout | Real `LoginAttemptTracker` + `FakeClock` only |
| T2 | Failure at exact `now - window_seconds` boundary | Edge | Expired; does NOT count | No mocking of eviction helper |
| T3 | `record_failure` called while already locked | Edge | Original lockout expiry unchanged | Real state inspection |
| T4 | `reset(user_id)` clears partial failures and active lock | Happy | User unlocked & counter reset | Real `LoginAttemptTracker` |
| T5 | `reset("unknown")` on non-existent user | Edge | No exception raised | Real `LoginAttemptTracker` |
| T6 | `window_seconds <= 0` | Error | Raises `ValueError` | Real constructor |

## 6. Verification Commands
```bash
python3 -m unittest discover -v
```
