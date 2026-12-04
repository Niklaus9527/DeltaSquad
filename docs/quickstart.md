# Five-minute sandbox walkthrough

After [installation](installation.md), use the bundled Python demo:

```bash
cd examples/sandbox-demo
python3 -m unittest discover -v
dsq start
```

Ask Lead: “Add configurable login lockout tracking. Confirm the scope and design
with me, then have Builder implement and Auditor review exact expiry boundaries.”
The demo README describes the starting implementation and exercise.

1. Review `.workflow/current/01-requirements.md` and approve Gate 1.
2. Review the architecture and test matrix in `02-design.md`; approve Gate 2.
3. Builder implements and runs tests. Auditor reports code, architecture and
   test-quality findings. Lead saves `03-review.md` and coordinates fixes.
4. Inspect changes and verification evidence before approving Gate 3.

```bash
dsq status
dsq runs
dsq stop
```

Lead records stage boundaries with `dsq mark`. A fresh exercise uses
`dsq start --new exercise`; restore an earlier one with `dsq start --resume`.
A task switch restarts workers; stop/start restarts them on the same task.
See [sample artifacts](../examples/sample-run/README.md) for a complete handoff.
