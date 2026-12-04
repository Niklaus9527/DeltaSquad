# Sandbox demo (Python standard library)

Exercise the full requirements → design → build → independent audit → delivery
workflow with `LoginAttemptTracker`, a small login-lockout implementation.

```bash
cd examples/sandbox-demo
python3 -m unittest discover -v
dsq start
```

For an isolated exercise, copy this folder to a fresh directory first. Git and
Herdr are optional for this demo; plain folders use saved originals for diffs.

Ask α Lead:

> Extend LoginAttemptTracker to count attempts over a sliding window_seconds
> window and add reset(user_id) for successful logins. Start with Gate 1 scope.

Approve the requirements and design separately before implementation. Inspect
exact expiry-boundary tests and the independent report before Gate 3.
`dsq status` shows progress/timing. `dsq start --new exercise` creates another
task; `dsq stop && dsq start` restarts workers on the current one.
See [sample artifacts](../sample-run/README.md).
