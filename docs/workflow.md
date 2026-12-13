# From a request to a reviewed change

[DeltaSquad](../README.md) · [First session](getting-started.md) · [CLI reference](cli.md)

This walkthrough uses [v0.4.0](getting-started.md#choose-one-installation-path).
You want to add keyword and category filters to a product list while keeping
its price sort. Start the task from the project directory.

```sh
dsq start feature-search
```

**You** describe the outcome and approve each decision in a separate terminal.
**α Lead** prepares the documents, requests decisions and coordinates the work.
**β Builder** implements the change. **γ Auditor** reviews the resulting files
and evidence in a separate process.

## Approve the requirements

Tell the Lead what matters. For example, ask for both filters to apply
together, an empty state when nothing matches, and a test that clears one
filter without losing the other.

The Lead writes these cases to `01-requirements.md` and requests **Gate 1**.

```sh
dsq request-approval --session feature-search --gate 1
```

In **your own interactive terminal** in the same project, replace
`<request-id>` with the ID the Lead provides. Use this same procedure at
each gate, with the new ID each time.

```text
dsq status feature-search --local
dsq approve --session feature-search --request <request-id>
```

Check the session, request ID, contents and changes from the previous
decision. Type `APPROVE` only if you agree. Otherwise cancel and ask the
Lead to revise the draft and request a new decision. A newer request
replaces any pending one. Edits during confirmation invalidate the request.

The status output shows the **session directory**. All documents, handoffs,
reports and check logs below live there, outside the project. The Lead can
use `dsq status feature-search --json` to find `dir` and `approvals.pending.id`.

## Approve the design and plan

For Git, set `workspace` to the canonical worktree root so candidate checks
include sibling directories. List files relative to that root. If the session
started in a subdirectory, pass the same root to `dispatch --cwd` for each
worker. A nested repository or submodule needs its own plan.

The Lead writes `02-design.md` with the implementation approach, risks and
test cases. For **Gate 2**, check that each case has a way to verify it.

| Case | Expected behavior |
| --- | --- |
| Keyword and category selected | Only rows matching both appear. |
| No matches | The empty state appears. Clearing one filter keeps the other active. |
| Existing price sort | Matching rows preserve their relative order. |

The Lead also completes the session's `plan.json` template. The following
example assumes a project at `/work/shop` with an `npm test` script. Keep the
actual canonical workspace and role selections from the template unless
you explicitly choose different ones. Check model access with the CLI and
account you intend to use.

```json
{
  "workspace": "/work/shop",
  "files": ["src/search.ts", "tests/search.test.ts"],
  "roles": {
    "builder": { "cli": "codex", "model": "gpt-6.1-sol" },
    "auditor": { "cli": "codex", "model": "gpt-6.1-terra" }
  },
  "checks": [
    { "id": "unit", "command": "npm test" }
  ],
  "review": { "required": true }
}
```

- **Workspace and scope.** Use an existing absolute worktree path. List
  each file to edit or create relative to that root. Avoid directories,
  globs, duplicate paths and link aliases. For a different worktree, check
  the [Worker overrides](cli.md#worker-overrides).
- **Roles.** The effective CLI and model must match for each Worker. The
  roles may share a CLI. Prefer models from different providers for all
  three roles when available, especially for Builder and Auditor.
- **Provider requirements.** To require distinct providers, declare the
  actual model source in `roles.builder.provider` and `roles.auditor.provider`
  and set `review.differentProvider` to `true`. Keep `review.required` true.
  Missing, unknown or matching sources cannot establish independence.
  Check the declarations against the actual models, including earlier
  Builders on the worktree. A CLI name alone cannot establish provenance.
- **Checks and review.** Give each command a unique ID. Include at least one
  mandatory check. Mark an optional one with `"optional": true`. Independent
  review is required by default. A standard plan can explicitly set
  `review.required` to `false`. Review that exception at Gate 2.

The Lead now requests the design decision. Confirm the new ID as at Gate 1.

```sh
dsq request-approval --session feature-search --gate 2
```

Changing requirements requires a new Gate 1 and Gate 2. Changing the design,
plan or saved role choices requires a new Gate 2. Even formatting edits
change document digests. Keep routine progress notes in a separate file.

### Lightweight alternative

For a small, reversible task, the Lead may prepare both documents and the
plan together, then request **one decision in place of Gates 1 and 2**.

```sh
dsq request-approval --session feature-search --lightweight
```

Confirm the request in your own terminal. This permits one Builder assignment
UUID. Recovering that UUID and dispatching the Auditor are allowed. A second
Builder task, a larger scope or new instructions need renewed approval.
Checks, independent review and Gate 3 still apply.

## Dispatch and recover a Builder

The Lead prepares `handoffs/b1.md` for Builder slot 1. Use a fresh UUID for
each new assignment. Generate one with
`node -e "console.log(require('node:crypto').randomUUID())"`.
The UUIDs below illustrate one run.

```text
assignment_id: a4ae14fa-224a-41d7-8ae3-f373dd11d301
role: builder
slot: 1
files: ["src/search.ts", "tests/search.test.ts"]

Combine both filters without changing sort order. Test clearing one
filter after a zero-result search. Report the changes and any blockers.
```

```sh
dsq dispatch --session feature-search --role builder --slot 1
```

The declared files must be a subset of the approved list. Concurrent
Builders in one session need disjoint files. An unresolved Builder reserves
the worktree against other sessions sharing the same state directory. Use
separate worktrees for parallel tasks. Actual filesystem access depends on
the [adapter and its environment](adapters.md#what-protects-the-review-workspace).

Dispatch saves snapshots of the handoff, requirements and design. If the
send times out or the Lead used `--no-wait`, collect the result under the
**same UUID**. Substitute the actual assignment ID from this task.

```sh
dsq dispatch --session feature-search --status a4ae14fa-224a-41d7-8ae3-f373dd11d301
```

Recovery works even after approvals or draft files change. It never resends
the task. Inspect the JSON `state` and follow the
[recovery guide](troubleshooting.md#an-assignment-timed-out) if unresolved.
Each Worker emits one `DSQ_RESULT` line for its reply. DeltaSquad stores
the matching receipt in `handoffs/result-<uuid>.json`. A completed assignment
records the Worker's reply. Acceptance still depends on the current files.

## Record checks for the current candidate

After the Builders finish and **before running the approved checks**, the
Lead captures the candidate.

```sh
dsq candidate --session feature-search
```

Read the returned `id`, `changed` and `changes`. The candidate covers the
approved plan, a baseline saved at first dispatch and the current file
snapshot. Check pre-existing edits separately.

- In Git, coverage includes tracked files, non-ignored untracked files
  and explicitly approved paths. Inspect ignored files, submodule contents
  and external inputs yourself. Changes to HEAD, branch or index can block
  delivery. Preserve existing user changes.
- Outside Git, only explicitly listed files are covered. Check the rest of
  the workspace manually.
- Inspect `delivery.outside` for changes beyond the plan and
  `delivery.unattributed` for changes outside the dispatched Builder files.
  A file comparison cannot identify who made an edit.

Run the approved command separately in the intended worktree. Save its
raw output at a fresh path in the session directory. For example, after
running `npm test`, the Lead can prepare `checks.json` as follows. Replace
the candidate ID, working directory, source, exit code, counts and log
path with the actual results.

```json
{
  "candidateId": "<id returned by dsq candidate>",
  "checks": [
    {
      "id": "unit",
      "command": "npm test",
      "cwd": "/work/shop",
      "source": "human",
      "exitCode": 0,
      "passed": 12,
      "failed": 0,
      "skipped": 0,
      "output": "unit-run-1.log"
    }
  ]
}
```

Use the exact approved ID and command, an absolute `cwd` and a session-relative
`output` path. For local `self` and `independent` checks, `cwd` must be inside
the approved worktree. Use `ci` or `human` for results from those sources.
Report all three counts for tests. Zero passes, zero failures and zero
skips do not establish a successful test run. Omit counts for a build or
another check that has no test cases. Only optional checks may have skips,
with a `reason`. Use `"exitCode": null` and a reason
when skipping an entire optional check.

```sh
dsq record-checks --session feature-search --file checks.json
dsq status feature-search --json
```

The command checks the candidate and records the declared results and log
digests. It cannot verify who ran a command. Keep the original logs available
for inspection. If the files changed during testing, capture a fresh candidate
and repeat verification.

## Review the same candidate

The Lead prepares `handoffs/a1.md` for Auditor slot 1 and dispatches it.
Use a fresh review round and report path for a follow-up review.

```text
assignment_id: e3ae65c0-1c92-4fe3-9762-288b5447734b
role: auditor
slot: 1
round: 1
lens: Filter combinations and empty state
report: reports/r1-a1.md

Check the diff, the test for clearing a filter and the raw test output.
```

```sh
dsq dispatch --session feature-search --role auditor --slot 1
```

Dispatch binds the review to a candidate ID. The Auditor writes the assigned
report under `reports/`, including evidence and exactly one `DSQ_REVIEW` line
matching the dispatch. For a clean review, substitute the actual candidate ID
in the following example.

```text
DSQ_REVIEW {"assignment_id":"e3ae65c0-1c92-4fe3-9762-288b5447734b","candidateId":"<candidateId from dispatch>","slot":1,"round":1,"lens":"Filter combinations and empty state","findings":[]}
```

Only then does the Auditor emit a terminal receipt.

```text
DSQ_RESULT {"assignment_id":"e3ae65c0-1c92-4fe3-9762-288b5447734b","role":"auditor","slot":1,"status":"completed","summary":"Checked filter behavior and unit results."}
```

A prose report with only the assignment UUID can be retained as unverified
history. It cannot satisfy a required review. Check the latest review for
each lens on this candidate. Compare the report and preserved original
in `delivery.reports` with the [Auditor contract](../assets/roles/auditor.md).

### Resolve findings

Each finding needs an `id`, `category`, `severity` (`Blocker`, `Major`, `Minor`),
`status` (`open`, `resolved`, `recurred`) and `summary`. Keep the same ID,
category and severity across reviews. Have the Auditor explicitly resolve
or classify a recurrence. Omitting a finding leaves it open.

On the second recurrence of a defect class, stop for an invariant audit.
After three automatic fix rounds with unresolved Blocker or Major findings,
stop for a Design & Root-Cause Retrospective. A second opinion on the same
revision does not count as another fix round. Read the Lead's
`retrospective.md`. To authorize further repairs, run the following in your
independent terminal and confirm the displayed analysis with `APPROVE`.

```sh
dsq acknowledge-retrospective --session feature-search
```

This resumes repairs. The Auditor still needs to verify the fixes.

## Accept delivery

The Lead summarizes the results in `03-review.md`. Check
`dsq status feature-search --json`. When `delivery.ready` is true, the Lead
can request **Gate 3**.

```sh
dsq request-approval --session feature-search --gate 3
```

Review the actual changes, original reports, test outputs and limitations.
Confirm with `dsq approve --session feature-search --request <request-id>`
using this final request's ID. Check `approvals.gate3` in local JSON status.

If the code changes after review, earlier assignments can still show
`completed` while their evidence becomes stale. For an in-scope edit, capture
the new candidate, rerun checks, repeat the required review and request
Gate 3 again. See [delivery blockers](troubleshooting.md#gate-3-is-blocked).
Committing, pushing, opening or merging a pull request and publishing a
release all require separate authorization.
