"""Baseline unit tests for LoginAttemptTracker (Python stdlib unittest)."""

from __future__ import annotations

import unittest

from rate_limiter import LoginAttemptTracker


class FakeClock:
    def __init__(self, start: float = 1000.0) -> None:
        self.now = start

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


class TestLoginAttemptTracker(unittest.TestCase):
    def test_locks_after_reaching_threshold(self) -> None:
        clock = FakeClock()
        tracker = LoginAttemptTracker(max_failures=3, lockout_seconds=60.0, clock=clock)

        self.assertFalse(tracker.record_failure("alice"))
        self.assertFalse(tracker.record_failure("alice"))
        self.assertTrue(tracker.record_failure("alice"))
        self.assertTrue(tracker.is_locked("alice"))

    def test_unlocks_after_lockout_expires(self) -> None:
        clock = FakeClock()
        tracker = LoginAttemptTracker(max_failures=2, lockout_seconds=30.0, clock=clock)

        tracker.record_failure("bob")
        self.assertTrue(tracker.record_failure("bob"))

        clock.advance(29.9)
        self.assertTrue(tracker.is_locked("bob"))

        clock.advance(0.1)
        self.assertFalse(tracker.is_locked("bob"))

    def test_invalid_configuration_raises(self) -> None:
        with self.assertRaises(ValueError):
            LoginAttemptTracker(max_failures=0)
        with self.assertRaises(ValueError):
            LoginAttemptTracker(lockout_seconds=-5.0)


if __name__ == "__main__":
    unittest.main()
