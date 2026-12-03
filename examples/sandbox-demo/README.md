# DeltaSquad Sandbox Demo (Python 3 Stdlib)

A zero-dependency 30-line Python project designed to let you test the complete
**DeltaSquad** workflow (`Gate 1 -> Gate 2 -> Coder -> Read-Only Reviewer -> Gate 3`)
in ~3 minutes without touching your production repositories.

## Try It in 3 Steps

1. Copy this folder to an isolated temporary Git repo (so you don't dirty the `deltasquad` repo itself) and verify baseline tests:
   ```bash
   cp -r ~/deltasquad/examples/sandbox-demo /tmp/deltasquad-demo
   cd /tmp/deltasquad-demo
   git init && git add . && git commit -m "chore: baseline demo"
   python3 -m unittest discover -v
   ```
2. Launch DeltaSquad inside Herdr:
   ```bash
   herdr
   # Inside Herdr:
   deltasquad start --reset
   ```
3. Paste this sample prompt into your Tech Lead:
   > Extend `LoginAttemptTracker` so
   > that attempts are counted over a sliding `window_seconds` window (instead
   > of forever), and add a `reset(user_id)` method for successful logins. Start
   > with Gate 1 requirements and scope boundaries.
