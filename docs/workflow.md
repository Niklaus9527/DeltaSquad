# From a request to a reviewed change

[DeltaSquad](../README.md) · [First session](getting-started.md) · [CLI reference](cli.md)

Imagine a product list that already sorts by price. You want keyword search
and category filters. The examples below follow one named session,
`feature-search`, from the same project directory throughout.

## 1. Decide what counts as success

Run `dsq start feature-search` and tell the **Lead** what you want.

> Add keyword and category filters to the product list. Keep the current
> sort order. Show me the requirements before designing the change.
> Have an Auditor check what happens when no products match.

The Lead might ask whether a product must match both filters and whether
clearing one filter should preserve the other. Resolve those questions in
`01-requirements.md`. Confirm the scope once it reflects your intent.
This is **Gate 1**.

You can locate all the files mentioned here in the session directory printed
by `dsq status feature-search`. They live outside your project.

## 2. Approve a plan you can check

The Lead writes `02-design.md`. For **Gate 2**, look for the affected files,
the proposed change and the exact verification commands. For this task,
ask for at least these cases.

| Case | Expected behavior |
| --- | --- |
| Keyword and category selected | Only products matching both appear. |
| No matches | Show the empty state. Clearing a filter restores the expected rows. |
| Existing price sort | The filtered rows keep their relative order. |

The Lead records each real decision with [`dsq approve`](cli.md#record-decisions-and-dispatch-work).
The CLI stores the evidence and document digests. It cannot authenticate
who supplied the text. If you change the requirements, review both gates
again. A design-only change needs a fresh Gate 2.

For an explicitly approved, small, reversible edit, a lightweight decision
can replace Gates 1 and 2. It covers the current documents and **one new
assignment UUID**. A separate review assignment needs another decision.
Use the standard path for the two assignments in this example.

## 3. Follow the implementation

The Lead prepares a handoff and dispatches the **Builder**. The Builder
receives a snapshot of the instructions, implements the change and reports
what it actually ran. A worker that is already open waits for dispatch.

In v0.3.0, keep one writing session per worktree. DeltaSquad compares the
paths declared by active Builders in that session. It cannot infer an
approved file list from the design prose or observe every file write.
Inspect the actual diff, including new files. If the scope needs to expand,
return to the relevant approval before continuing.

## 4. Review the result and decide

The Lead gives a separate **Auditor** the implementation, test evidence and
a review focus. For example, the Auditor might notice that a test asserts
the empty state but never clears the category filter. Ask for the trigger,
expected behavior and file evidence. The Builder checks the finding before
changing code. Recheck the fix against the original acceptance cases.

The [Lead contract](../assets/roles/lead.md) calls for a class-wide audit
on the second recurrence of a defect class. After three automatic fix rounds
with unresolved Blocker or Major findings, the Lead must present a design
and root-cause retrospective and wait for your decision. The agents follow
these instructions through their role contracts.

**Gate 3** is your review of the actual change. Read the Lead's
`03-review.md` alongside the original report in `reports/` and the test
output. Ask these questions before accepting.

- Does the diff match the scope, including files that were already modified?
- Which checks passed, failed or were skipped? Are any serious findings open?
- Has the code changed since testing or review? If so, request a new check
  of the current revision. An earlier completion remains in the history.

In this version, Gate 3 takes place in conversation. The `approve` command
records only Gates 1 and 2 or a lightweight decision. Committing, pushing
or releasing requires separate authorization.

## Inside a handoff

This section is for people inspecting or integrating with the protocol.
The Lead normally prepares these files. Generate a fresh UUID for each
new assignment. The examples show the format with illustrative IDs and paths.

**Builder slot 1** uses `handoffs/b1.md`. The file list contains exact
workspace-relative paths, including files to create. Avoid symlinks.

```text
assignment_id: a4ae14fa-224a-41d7-8ae3-f373dd11d301
role: builder
slot: 1
files: ["src/search.ts", "tests/search.test.ts"]

Combine both filters without changing sort order.
Run the checks from the approved design and report the actual results.
```

**Auditor slot 1** uses `handoffs/a1.md`. The report path is determined by
the review round and slot.

```text
assignment_id: e3ae65c0-1c92-4fe3-9762-288b5447734b
role: auditor
slot: 1
round: 1
lens: Filter combinations and empty state
report: reports/r1-a1.md

Check the diff and tests for clearing a filter after a zero-result search.
```

Dispatch seals the handoff and approved documents in the session's
`handoffs/` directory. The worker resolves the message paths from
`DELTASQUAD_SESSION_DIR`, verifies the snapshots and emits a single
`DSQ_RESULT` line. An example reply from a worker that needs clarification
might look like this.

```text
DSQ_RESULT {"assignment_id":"a4ae14fa-224a-41d7-8ae3-f373dd11d301","role":"builder","slot":1,"status":"blocked","summary":"Which fields should keyword search include?"}
```

DeltaSquad saves a matching reply in `handoffs/result-<uuid>.json`.
An Auditor also needs the assigned report containing the UUID to complete.
A report can contain serious findings even when the assignment completed.
If a reply is late, [recover the same assignment](troubleshooting.md#an-assignment-timed-out)
before considering another dispatch.
