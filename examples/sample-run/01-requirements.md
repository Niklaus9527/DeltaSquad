# Requirements & Scope Boundary (Gate 1)

## 1. Goal & User Value
Prevent indefinite failure accumulation in `LoginAttemptTracker` by counting
failed attempts only within a sliding time window, and allow clearing failure
state upon a successful login.

## 2. In-Scope Requirements
1. Add `window_seconds: float = 300.0` parameter to `LoginAttemptTracker.__init__`
   (must be strictly positive, else raise `ValueError`).
2. Only failures within `(now - window_seconds, now]` count toward `max_failures`.
3. Add `reset(user_id: str) -> None` to clear both failure history and active
   lockout state for `user_id` (no-op if user is unknown).
4. Preserve existing constructor defaults so current callers remain backward-compatible.

## 3. Out-of-Scope (Non-Goals)
- Distributed storage (Redis/DB) or thread/process locking.
- Automatic background memory GC for inactive users.

## 4. Edge Cases & Constraints
- Failure occurring at exact boundary `now - window_seconds` is expired and must
  NOT count toward lockout.
- Calling `record_failure` while already locked must not extend the original
  lockout deadline.

## 5. Gate 1 Confirmation
- [x] Confirmed by human operator: in-memory implementation, boundary `<= now - window_seconds` expires.
