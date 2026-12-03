# 5-Minute Quickstart

Follow this walkthrough using the bundled zero-dependency Python 3 demo (`examples/sandbox-demo/`) to experience the full DeltaSquad workflow without risking your production codebase.

---

## Step 1: Prepare an Isolated Copy of the Sandbox Demo

```bash
cp -r ~/deltasquad/examples/sandbox-demo /tmp/deltasquad-demo
cd /tmp/deltasquad-demo
git init && git add . && git commit -m "chore: baseline demo"

# Confirm baseline tests pass
python3 -m unittest discover -v
```

---

## Step 2: Launch DeltaSquad in Any Terminal

```bash
# Git, hc, and your chosen agent CLIs are sufficient.
deltasquad start --reset
```

Lead reads `roles/lead.md` and runs Stage 0 automatically on turn zero; no trigger
phrase is required. All three roles receive their contracts.

Optionally launch `herdr` yourself and run the same command in its terminal.
DeltaSquad then labels the Lead tab and adds full-width Coder/Reviewer tabs
without changing focus, with live status from `hc events`. Use `--no-panes` or
`DELTASQUAD_HERDR_PANES=0` to disable the UI enhancement; it is never required.

This starts persistent `coder` and `reviewer` background workers bound to `/tmp/deltasquad-demo` and opens your interactive **Tech Lead** session.

---

## Step 3: Gate 1 — Clarify Requirements & Scope

Send this prompt to your Tech Lead:

> Extend `LoginAttemptTracker` so failed attempts expire after a sliding `window_seconds` window (default 300s), and add a `reset(user_id)` method for successful logins. Start by inspecting the code and drafting Gate 1 requirements.

Review `.workflow/01-requirements.md`, then confirm Gate 1:

> Gate 1 approved. Keep storage in-memory; failures at exact `now - window_seconds` should expire. Proceed to Gate 2 design.

---

## Step 4: Gate 2 — Approve Design & Mandatory Test Matrix

Review `.workflow/02-design.md` (architecture, file changes, Mandatory Test Matrix, and `python3 -m unittest discover -v`). Confirm Gate 2:

> Gate 2 approved. Dispatch Coder and Reviewer now.

---

## Step 5: Autonomous Execution + Gate 3 Sign-Off

Tech Lead automatically:
1. Sends implementation + unit testing instructions to `coder` (`hc send` -> `hc wait` -> `hc read`).
2. Sends code & test audit instructions to read-only `reviewer` (`hc send` -> `hc wait` -> `hc read`), saving the report to `.workflow/03-review.md`.
3. Loops back to `coder` automatically if any `Blocker`/`Major` is found (capped at 2 rounds).
4. Presents the final **Delivery Report** for **Gate 3**.

Inspect the final diff via `herdr-reviewr` (or `git diff`), and when done clean up background workers:

```bash
dsq status
deltasquad stop
```

To run another squad concurrently, use `dsq start --reset --session demo2` in a
separate workspace. Worker names become `coder-demo2` and `reviewer-demo2`;
status/stop read the recorded names from `.workflow/.workers`. Reviewer isolation
is shown at start: `hard` for Codex, `soft` for agy/Claude, `prompt` for custom.
Register required Herdr state hooks manually as described in the installation
guide before relying on `hc wait`.
