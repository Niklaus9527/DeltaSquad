"""Minimal login failure tracker used for the DeltaSquad 3-minute demo."""

from __future__ import annotations

from collections import defaultdict
from typing import Callable
import time


class LoginAttemptTracker:
    """Tracks failed login attempts and locks out users after a threshold."""

    def __init__(
        self,
        max_failures: int = 5,
        lockout_seconds: float = 900.0,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        if max_failures <= 0:
            raise ValueError("max_failures must be positive")
        if lockout_seconds <= 0:
            raise ValueError("lockout_seconds must be positive")
        self.max_failures = max_failures
        self.lockout_seconds = lockout_seconds
        self._clock = clock
        self._failures: dict[str, int] = defaultdict(int)
        self._locked_until: dict[str, float] = {}

    def is_locked(self, user_id: str) -> bool:
        """Return True if the user is currently locked out."""
        unlock_at = self._locked_until.get(user_id)
        if unlock_at is None:
            return False
        if self._clock() >= unlock_at:
            self._locked_until.pop(user_id, None)
            self._failures.pop(user_id, None)
            return False
        return True

    def record_failure(self, user_id: str) -> bool:
        """Record a failed login attempt and return True if user is now locked."""
        if self.is_locked(user_id):
            return True
        self._failures[user_id] += 1
        if self._failures[user_id] >= self.max_failures:
            self._locked_until[user_id] = self._clock() + self.lockout_seconds
            return True
        return False
