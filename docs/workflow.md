# From a request to a reviewed change

[DeltaSquad](../README.md) · [First session](getting-started.md) · [CLI reference](cli.md)

Use the [current source build](getting-started.md#try-the-source-build).
Start in a project that already has a product list.

```sh
dsq start feature-search
```

Tell the **α Advisor** what you need.

> Add keyword search and a category filter. Keep the existing price sort.
> Before changing anything, show me how you would handle empty results
> and what you'll test.

| Your decision | What the squad brings back |
| --- | --- |
| Gate 1 · Is this the right behavior? | The Advisor clarifies interactions, exceptions and scope. |
| Gate 2 · Is this a sound plan? | The Advisor proposes files, role choices, checks and review criteria. |
| Gate 3 · Can I accept the result? | The Advisor presents the β Builder's changes, the checks and the γ Reviewer's independent assessment of the same revision. |

You run the approval commands. The Advisor handles dispatch and coordinates
verification. Expand the examples below to inspect the underlying protocol.

## Approve the requirements

The Advisor first checks project and subdirectory rules, docs, code, tests
and CI without making changes. If the sort tests already define the price
order, the Advisor can cite them and focus on the open question. Should
clearing a category after a search returns no matches keep the keyword?
Here you decide to keep it. The Advisor records that in `01-requirements.md`
and requests Gate 1.

In v0.7.0, Gate 1 rejects the default requirements draft. The design can
wait until Gate 2, which checks the approved requirements, `02-design.md`
and `plan.json`. Lightweight requests need both drafts edited. A single
line can suffice. Changing only line endings or outer whitespace leaves
the placeholder intact. The Advisor can [revise and request again](troubleshooting.md#an-approval-is-missing-or-stale).

Check the executable, project and request ID in the approval command.
Run it in **your own interactive terminal**. From the same project, the
short form is shown below. Replace `<request-id>` with the current ID.
Use the same procedure at each gate.

```text
dsq status feature-search --local
dsq approve --session feature-search --request <request-id>
```

Check the session, request ID, contents and changes from the previous
decision. Type `APPROVE` only if you agree. Otherwise cancel and ask the
Advisor to revise the draft and request a new decision. Only a successfully
created request replaces a pending one. Edits during confirmation invalidate
the request.

The status output shows the **session directory**. All documents, handoffs,
reports and check logs below live there, outside the project.

## Approve the design and plan

The Advisor writes `02-design.md` and completes `plan.json`. At **Gate 2**,
check the files to change, the models that will handle your code and how
the squad will verify each case.

| Case | Expected behavior |
| --- | --- |
| Keyword and category selected | Only rows matching both appear. |
| No matches | The empty state appears. Clearing one filter keeps the other active. |
| Existing price sort | Matching rows preserve their relative order. |

<details>
<summary>Inspect a sample plan and its review policy</summary>

The example assumes a project at `/work/shop` with an `npm test` script.
Keep the actual workspace and role choices from the session template unless
you explicitly choose different ones.

```json
{
  "workspace": "/work/shop",
  "files": ["src/search.ts", "tests/search.test.ts"],
  "roles": {
    "builder": { "cli": "codex", "model": "gpt-6.1-sol" },
    "reviewer": { "cli": "claude", "model": "claude-opus-5-5" }
  },
  "checks": [
    { "id": "unit", "command": "npm test" }
  ],
  "review": { "required": true }
}
```

- **Workspace and scope.** Use the canonical Git worktree root. If the
  session started in a subdirectory, pass that root to `dispatch --cwd`
  for both workers. A nested repository needs its own plan. List
  each file to edit or create relative to that root. Avoid directories,
  globs, duplicate paths and link aliases. For a different worktree, check
  the [worker overrides](cli.md#worker-overrides).
- **Roles.** Match each worker's CLI and model to the plan. One CLI can
  serve several model families. Prefer different families for Builder
  and Reviewer when available.
- **Provider requirements.** To require distinct providers, declare the
  actual model source in `roles.builder.provider` and `roles.reviewer.provider`
  and set `review.differentProvider` to `true`. Keep `review.required` true.
  Missing, unknown or matching sources cannot establish independence.
  Check the declarations against the actual models, including earlier
  Builders on the worktree. A CLI name alone cannot establish provenance.
- **Checks and review.** Give each command a unique ID. Include at least one
  mandatory check. Mark an optional one with `"optional": true`. A standard
  plan can explicitly set `review.required` to `false` if it also omits or
  disables `review.differentProvider`.

</details>

Independent review is on by default. Check any proposed exception before
you approve. In the standard workflow, changed requirements need fresh
Gates 1 and 2. A changed design, plan or saved role choice needs a new
Gate 2. Even formatting edits change document digests.

### Lightweight alternative

For a small, reversible task with clear boundaries, the Advisor can use
[`--lightweight`](cli.md#record-decisions-and-dispatch-work) to request
**one decision in place of Gates 1 and 2**. This permits one Builder
assignment, recovery of that same assignment and independent review.
Checks, review and Gate 3 still apply. A second Builder task or a changed
plan requires a new lightweight decision or both standard gates.

## Dispatch and recover a Builder

The Builder works on the approved files. Check `dsq status feature-search`
for pending work and the next step. If the worker times out, ask the Advisor
to [recover the original assignment](troubleshooting.md#an-assignment-timed-out)
before sending another.

<details>
<summary>Inspect the Builder handoff, dispatch and recovery</summary>

The Advisor prepares `handoffs/b1.md` for Builder slot 1. Use a fresh UUID for
each new assignment. Generate one with
`node -e "console.log(require('node:crypto').randomUUID())"`.
The UUIDs below illustrate one run.

```text
assignment_id: a4ae14fa-224a-41d7-8ae3-f373dd11d301
role: builder
slot: 1
files: ["src/search.ts", "tests/search.test.ts"]

Check project rules and guidance for src/ and tests/ in DELTASQUAD_PROJECT_DIR.
Combine both filters without changing sort order. Test clearing one filter
after a zero-result search. Report the changes and any blockers.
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
send times out or the Advisor used `--no-wait`, collect the result under the
**same UUID**. Substitute the actual assignment ID from this task.

```sh
dsq dispatch --session feature-search --status a4ae14fa-224a-41d7-8ae3-f373dd11d301
```

Recovery works even after approvals or draft files change. It never resends
the task. Inspect the JSON `state` and follow the
[recovery guide](troubleshooting.md#an-assignment-timed-out) if unresolved.
Each worker emits one `DSQ_RESULT` line for its reply. DeltaSquad stores
the matching receipt in `handoffs/result-<uuid>.json`. A completed assignment
records the worker's reply. Acceptance still depends on the current files.

</details>

## Record checks for the current candidate

After the Builder finishes, the Advisor captures the code revision
**before the checks run**. Confirm who ran each check and which revision
it covered. DeltaSquad records reported results and hashes the logs.
It cannot verify who ran a command.

<details>
<summary>Inspect a candidate, the check manifest and saved logs</summary>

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
running `npm test`, the Advisor can prepare `checks.json` as follows. Replace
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

Keep the original logs for inspection. If files changed during testing,
capture a fresh candidate and repeat verification.

</details>

## Review the same candidate

The Reviewer checks the actual diff and the test output. For this feature,
look for a test that clears one filter after a zero-result search and checks
that the other still applies. A passing suite alone cannot show that the
case was covered.

<details>
<summary>Inspect the Reviewer handoff, report and receipt</summary>

The Advisor prepares `handoffs/r1.md` for Reviewer slot 1 and dispatches it.
Use a fresh review round and report path for a follow-up review.

```text
assignment_id: e3ae65c0-1c92-4fe3-9762-288b5447734b
role: reviewer
slot: 1
round: 1
lens: Filter combinations and empty state
report: reports/round-1-r1.md

Even from reports/, read the project, src/ and tests/ rules in DELTASQUAD_PROJECT_DIR.
Check the diff, the test for clearing a filter and the raw test output.
```

```sh
dsq dispatch --session feature-search --role reviewer --slot 1
```

Dispatch binds the review to a candidate ID. The Reviewer writes the assigned
report under `reports/`, including evidence and exactly one `DSQ_REVIEW` line
matching the dispatch. For a clean review, substitute the actual candidate ID
in the following example.

```text
DSQ_REVIEW {"assignment_id":"e3ae65c0-1c92-4fe3-9762-288b5447734b","candidateId":"<candidateId from dispatch>","slot":1,"round":1,"lens":"Filter combinations and empty state","findings":[]}
```

Only then does the Reviewer emit a terminal receipt.

```text
DSQ_RESULT {"assignment_id":"e3ae65c0-1c92-4fe3-9762-288b5447734b","role":"reviewer","slot":1,"status":"completed","summary":"Checked filter behavior and unit results."}
```

A prose report with only the assignment UUID can be retained as unverified
history. It cannot satisfy a required review. Check the latest review for
each lens on this candidate. Compare the report and preserved original
in `delivery.reports` with the [Reviewer contract](../assets/roles/reviewer.md).

</details>

### Resolve findings

The Builder investigates each finding and the Reviewer rechecks it after
a fix. Keep IDs, categories and severity stable. Omitting a finding leaves
it open. Unresolved Blocker or Major findings prevent acceptance.

On the second recurrence of a defect class, stop for an invariant audit.
After three automatic fix rounds with unresolved Blocker or Major findings,
stop for a Design & Root-Cause Retrospective. A second opinion on the same
revision does not count as another fix round. Read the Advisor's
`retrospective.md`. To authorize further repairs, run the following in your
independent terminal and confirm the displayed analysis with `APPROVE`.

```sh
dsq acknowledge-retrospective --session feature-search
```

This resumes repairs. The Reviewer still needs to verify the fixes.

## Accept delivery

The Advisor summarizes the results in `03-review.md`. When `delivery.ready`
is true in `dsq status feature-search --json`, the Advisor can request
**Gate 3**. Review the actual changes, original reports, test outputs and
limitations. If satisfied, run the approval command for this final request.
Check that `approvals.gate3` is true in the same status output.

If the code changes after review, earlier assignments can still show
`completed` while their evidence becomes stale. For an in-scope edit, capture
the new candidate, rerun checks, repeat the required review and request
Gate 3 again. See [delivery blockers](troubleshooting.md#gate-3-is-blocked).
Committing, pushing, opening or merging a pull request and publishing a
release all require separate authorization.
