# From a request to a reviewed change

[DeltaSquad](../README.md) · [First session](getting-started.md) · [CLI reference](cli.md)

After [setup](getting-started.md), run `dsq` in a project with a product list.
To use the name in this example, start the task directly.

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

Discuss the requirements and plan for as long as you need. Once you approve
the plan, the Advisor coordinates implementation, verification, review and
[in-scope repairs](#resolve-findings). Keep the writable Advisor view open.
You can step away if the checks run in isolation and your tools need no
additional permissions.

Use the conversation language and one task title across the three Gate
documents. Lead with the decision or result and important exceptions.
Keep routine cases brief. Explain high-risk assumptions and link to prior
decisions and original logs. The Advisor separates verified facts, agreed
choices and predictions that need testing. If you use [custom role
contracts](configuration.md), compare them with the [bundled roles](../assets/roles/)
after an update. Your files continue to replace the defaults.

## Continuous execution

All four built-in Advisors can use the same execution path. Look for
**Serial** on the plan decision. Accepting it in the writable
Advisor view starts one Builder on all listed files. DeltaSquad captures
the result, verifies it and requests independent review only after the
checks pass. The Advisor diagnoses failures and directs each repair.
You still decide whether to accept the result at Gate 3.

This path requires the original Git worktree, built-in session roles,
one Reviewer and only managed checks. Keep the interactive macOS or Linux
view open. For [trusted local checks](#trusted-local-checks), you decide
at plan approval or per revision. Native CLI prompts may also appear. Multi-Builder work, external
evidence, custom commands and Windows use explicit dispatch.

After disconnection, check status. If automatic execution still owns the
assignment, leave collection to the original view. If ownership is unclear,
verify the original process and recover outstanding receipts by their IDs. Reattaching or resuming an approval never starts new
work. If the original execution owner is gone, reconcile the existing
changes and agree a fresh plan before starting another run.

## Approve the requirements

The Advisor first checks project and subdirectory rules, docs, code, tests
and CI without making changes. If the sort tests already define the price
order, the Advisor can cite them and focus on the open question. Should
clearing a category after a search returns no matches keep the keyword?
Here you decide to keep it. The Advisor records that in `01-requirements.md`
and requests Gate 1.

Gate 1 rejects the default requirements draft. The design can
wait until Gate 2, which checks the approved requirements, `02-design.md`
and `plan.json`. Lightweight requests need both drafts edited. A single
line can suffice. Changing only line endings or outer whitespace leaves
the placeholder intact. The Advisor can [revise and request again](troubleshooting.md#an-approval-is-missing-or-stale).

In a writable Advisor view on macOS or Linux, choose **View details** to
inspect the frozen request. Use ← and → to page through long documents.
**Approve and continue** returns the decision to the waiting Advisor.
**Return to discussion** withdraws this request so you can revise the
proposal. Esc leaves the decision pending. If no prompt appears, see
[approval options](cli.md#review-a-pending-decision).

Use `dsq status feature-search --local` to locate the **session directory**.
The documents, handoffs, reports and logs below live outside the project.
The three numbered documents and `plan.json` live at the session root.
An Advisor with a [coordination channel](adapters.md) submits drafts
through the writable view. Its private request directory holds only
the request, never the approved documents.

## Approve the design and plan

The Advisor writes `02-design.md` and completes `plan.json`. At **Gate 2**,
check the files to change, the models that will handle your code and how
the squad will verify each case. Agree on who can run each check and what
access it needs. The Advisor can [preflight the checks](#record-checks-for-the-current-candidate)
without running project code. Resolve gaps before approving.

For example, an offline Maven test may still write to `target/`. Include
that test in the trusted local batch at the first Gate 2. Verify that the
selected JDK, dependencies and test summary work with the fresh home and
filtered environment. A project runner can emit the required final JSON
counts. Keep a diff audit and other accessible read-only checks as reports.
The Advisor requests the batch through the writable view and collects
the reports for the same candidate. This works across CLI adapters without
giving the agent a general shell grant.

| Case | Expected behavior |
| --- | --- |
| Keyword and category selected | Only rows matching both appear. |
| No matches | The empty state appears. Clearing one filter keeps the other active. |
| Existing price sort | Matching rows preserve their relative order. |

<details>
<summary>Inspect a sample plan and its review policy</summary>

This example assumes a trusted project at `/work/shop` with a lockfile
and an `npm test` script that prints Node.js TAP totals. A [local batch](#trusted-local-checks)
is included in the interactive plan decision in this example.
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
    {
      "id": "deps", "action": "local", "counts": false,
      "argv": ["npm", "ci", "--ignore-scripts"], "command": "npm ci --ignore-scripts"
    },
    {
      "id": "unit", "action": "local", "counts": true,
      "argv": ["npm", "test"], "command": "npm test"
    }
  ],
  "review": { "required": true }
}
```

- **Workspace and scope.** Use the canonical Git worktree root. With no
  overrides, built-in model adapters use that approved root even if the
  session started in a subdirectory. When starting a custom command or a
  manifest adapter in a different worktree, pass `--cwd` explicitly. A nested repository needs its own plan. List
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
- **Checks and review.** Give each check a unique ID. Include at least one
  mandatory check. Managed actions are mandatory. Reported checks can
  use `"optional": true` to allow a documented skip. A standard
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
**one decision in place of Gates 1 and 2**. It covers one initial Builder
assignment and [repairs](#resolve-findings) within that scope, one at a
time. Checks, independent review and Gate 3 still apply. Older approvals
limited to one assignment keep that limit after an update.

## Change an existing task

Continue in the same session. Ask the Advisor to explain how the
change affects users, existing work and tests. Run
`dsq status feature-search --local --details` to compare the drafts with
the last approved snapshots, even while approval is stale. Look for file
and check changes, role fingerprints, review policy and Git drift.

| What changed | Next human decision |
| --- | --- |
| Requirements under standard approval | Renew Gate 1, then Gate 2 |
| Only the design, plan or saved role defaults | Keep Gate 1 and renew Gate 2 |
| Any input after lightweight approval | Renew lightweight approval or use standard Gates 1 and 2 |

For example, removing a file from the plan leaves earlier edits in the
worktree. Check `continuity.changes.outsideDraft` in `status --json`.
Resolve those edits with the user before proceeding. Changes outside the
approved scope block further Builder work and delivery. Collect pending
UUIDs even when the plan has expired. Preserve the old decisions, checks
and reports as history. For a changed plan or candidate, capture the current
candidate and repeat required checks and independent review before Gate 3.
Unresolved Blocker and Major findings still need a disposition.

### Continue after acceptance

Leave accepted work in place. Each new Gate 2 or lightweight request uses
the last verified Gate 3 candidate for that worktree as its comparison point.
If seven accepted files remain untouched and the next change needs six more,
approve only those six. The Reviewer sees six incremental changes and 13
cumulative changes from the initial baseline. The cumulative count reflects
the current net difference. Reverting an accepted edit still counts as a new
change and needs scope. No intermediate commit is required.

Every new plan needs its own candidate, checks and review. An older acceptance
can be reused only when DSQ can reproduce its delivery digest. Otherwise
review the full scope against the initial baseline. Missing or altered
evidence for a bound acceptance stops work. Preserve the original records.

Keep one active plan at a time. Switching repositories preserves each
worktree's acceptance history. Use `dsq status feature-search --details` to
recheck the other trees. Ask the Advisor to assess consumers of shared APIs,
data structures or rules before treating the whole feature as accepted.
Serial execution still requires the original worktree.

### Check the integration branch

Set optional `baseRef` in `plan.json` to follow project conventions. Use
`upstream/main` for a remote-tracking branch, `main` for a local branch or
`refs/heads/release/1` for a local branch containing a slash. Without a
target, DSQ uses a single available remote HEAD. Ambiguous or unavailable
targets appear as unknown. The development branch's upstream is independent.

DSQ records the local tip with the plan and compares it before first dispatch
and at Gate 3. An overlapping update pauses first dispatch for reassessment.
An overlap while Gate 3 is pending needs a fresh delivery request. Unrelated
updates leave the candidate and its evidence intact. A local match cannot
confirm remote freshness. The Advisor assesses dependencies and suggests
regressions or a sync when needed. DSQ never fetches, merges, rebases or
changes tracking during these checks.

## Dispatch and recover a Builder

The Builder usually implements the change and its regression tests together.
If the approved design contradicts the code, the Builder pauses with the
trigger, actual behavior and source locations. Fix implementation errors
within the approved scope. If the design cannot deliver the agreed behavior,
keep a valid Gate 1 and reopen Gate 2. A changed business goal goes back
to Gate 1. Preserve the original assertions and permissions throughout.
Split the work when the plan requires stages or independent owners.
DeltaSquad sends each assignment once. If the wait times out, the Advisor can
[recover the original assignment](troubleshooting.md#an-assignment-timed-out).

<details>
<summary>Inspect the Builder handoff, dispatch and recovery</summary>

The Advisor prepares `handoffs/b1.md` for Builder slot 1. Each new assignment
needs a fresh UUID. The Advisor can take an unused `nextAssignmentId` from
the plan decision, isolated check or review result, or generate a UUID.
The suggestion grants no authority. Recovery always uses the original ID.

```text
assignment_id: a4ae14fa-224a-41d7-8ae3-f373dd11d301
role: builder
slot: 1
files: ["src/search.ts", "tests/search.test.ts"]

Combine both filters without changing sort order. Test clearing one filter
after a zero-result search. Stop if this requires a change to the search API.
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

DeltaSquad can run a trusted local batch or one isolated Node test action.
Choose either mode without a push, a CI service or changes to the Builder's
permissions. You can also use [reported checks](#reported-checks) alone
or alongside either mode.

1. Keep the writable Advisor view open. Before Gate 2 the Advisor
   checks whether the planned tools are available without running project
   code. If a direct CLI request reaches the view with an unavailable tool,
   the view returns `unavailable` to the Advisor before prompting. The
   Advisor runs preflight and corrects the plan. The checks themselves
   can still fail.
2. After the Builder finishes, the Advisor [captures the revision](cli.md#verify-and-accept-a-candidate)
   **before running checks** and uses its ID for verification.
3. DeltaSquad records each result and its log digest. Review can begin once
   every mandatory check passes for this candidate.

Use a trusted DeltaSquad installation and Node runtime outside the target
Git worktree. Keep secrets out of the candidate, arguments and logs. Both
modes require regular files without symlinks, nested repositories or
submodules. Inputs such as `.env`, `.npmrc` and private keys can block a run.

### Trusted local checks

On macOS and Linux, the writable Advisor view includes the exact batch at
Gate 2 or lightweight review by default when independent review is required.
**Only approve code you trust.** Project scripts can
access files, credentials and networks available to your OS account. The
temporary copy keeps build outputs separate but provides no security sandbox.
Check the resolved tools and arguments, then choose **Approve plan and
automatic local runs**. This authorizes scripts in **future in-scope code**
with your account's file, credential and network access. The view allows
one run per revision, up to the initial run and three repairs. A different
tool, changed approval, Git drift or changes to copied inputs outside
the plan invalidate that permission, even before first dispatch. An explicit
retry needs a new decision. After reconnecting or approving separately,
the new writable view can reopen the interactive plan's execution terms
once for its remaining runs, including for direct `dsq verify` requests.
It keeps the approval ID and prior results. To opt into
per-candidate approval, specify `"localApproval": "candidate"`. Plans without
independent review also retain per-candidate confirmation.

Before approval, preflight describes the proposed interactive decision.
After approval it uses the saved terms. A separate approval can require
confirmation for every candidate. If the plan allows automatic runs but
this view lacks the grant, preflight sets both `renewalRequired` and
`requiresBatchConfirmation`. A changed tool, changed fixed input or exhausted
grant fails preflight. Probing never grants permission or consumes a run.

In the sample plan, DeltaSquad installs dependencies and then runs the tests
in the same fresh copy. List preparation steps explicitly. Checks start with
a temporary home and filtered environment, without your existing
`node_modules` or personal registry settings.

- Each `local` check supplies an `argv` array. Start with the name of a tool
  on `PATH` outside the worktree. Give each literal argument its own entry.
  Set `command` to those entries joined with single spaces.
- Set `counts` to `true` for tests. End stdout with Node.js TAP totals or
  a JSON line such as `{"passed":12,"failed":0,"skipped":0}`. Missing counts,
  zero tests and skips cannot pass. Use `false` for setup and build steps.
- Checks run in order and stop at the first failure. An authorized
  [retry](troubleshooting.md#an-automatic-check-cannot-run) rebuilds the
  entire batch in a fresh copy.

### Automatic Node tests

For self-contained Node tests on macOS, the Advisor can propose one
required action in the plan's `checks` array.

```json
{ "id": "unit", "action": "node-test", "command": "node --test --test-reporter=tap" }
```

When this is the only check, the Advisor can capture the revision and request
the check in one call. The writable Advisor view still verifies the exact
candidate against the approved plan. It uses a read-only
copy, allows writes only to temporary storage and has no installed dependencies,
network or socket access. On the first run for a candidate, if the isolation
probe fails to start with `EAGAIN`, DeltaSquad retries the probe once before
running project code. Isolation must succeed. DeltaSquad never falls back
to host execution.

### Reported checks

For a report, omit `action` and `argv`. New plans must declare the evidence
`source` for every mandatory report.
Use `self` only for inspections the Advisor can already perform read-only.
Use `independent`, `ci` or `human` for a separate authorized executor.
For example, a test run by CI can use
`{ "id": "unit", "command": "npm test", "counts": true, "source": "ci" }`.
Before creating a new Gate 2 or lightweight request, DSQ flags mandatory
counted tests and common build commands without a separate executor.
Use a managed action for local execution. The command check is a planning
aid and cannot infer the permissions of arbitrary scripts. DSQ never executes
reported command strings. It checks a declared source on import but cannot
authenticate the author. Review the tested revision at Gate 3.
Existing decisions keep their original terms.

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
      "source": "ci",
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

All required checks must pass before dispatch. For new reviews, DSQ verifies
the sealed inputs and mandatory logs at dispatch and receipt. The Reviewer
checks the assignment, scope, code and original logs independently. New
candidates include the worktree coverage, changed paths and Git drift.
The worker input can include complete short logs from DSQ checks. For
any missing or truncated log, read the path in the evidence manifest. Older
dispatches and projects requiring independent hashes still need manual
digest verification by the Reviewer. The Reviewer writes the assigned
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

If required evidence changes, request a follow-up for the affected review
with the complete current evidence. An earlier report remains available
but cannot establish that the Reviewer examined later results.

</details>

A repaired candidate can include **Repair comparison** in the bound
Reviewer input. It links the immediately preceding candidate, the repair
assignment, changed file hashes, prior mandatory checks and original reports.
The current manifest still decides which checks count. When ordering matters,
such as reproducing a defect before a fix, include it in the approved design.
If required proof is missing the Reviewer reports a blocker. A matching file
hash alone cannot establish the meaning of an assertion.

### Resolve findings

The Reviewer starts from the user's criteria and constructs an independent
counterexample. For example, a category reset might preserve the keyword
only while the list contains matches. Check whether the plan, code and
tests all missed the empty list. When Builder and Reviewer use the same
model, disclose the risk of shared assumptions in the design, review and
delivery note.

If a mandatory check fails or a verified review leaves a Blocker or Major
open, the Advisor can send the failure back to the Builder without another
plan decision. Each repair stays within the approved scope. The Advisor
captures the changed code, repeats the checks and requests fresh review.
[Local batches](#trusted-local-checks) use the original view's grant.
The Reviewer rechecks each finding under its original ID,
category and severity. Omitting a finding leaves it open.

For example, a filter might clear correctly in the form but survive in a
saved search. On the first serious finding, the Reviewer checks related
paths. The Advisor groups work by cause and points to the original report.
The Builder tests the failure and a normal case. The Reviewer tries a
different input and explicitly rechecks each ID.

If the same serious ID stays open across three distinct reviewed revisions,
the Advisor records the failed assumption and what to test next in
`03-review.md`. The hint can include manual edits and adds no repair round.
It clears after the issue closes or a retrospective is acknowledged.

Check failures and serious review findings share **three automatic repair
rounds** in a session. Start a new session for a separate task after acceptance.
The initial implementation and additional opinions on unchanged
code do not count. For example, if two repairs get the tests passing, one
round remains for a defect found in review. If a required check still fails
or a Blocker or Major remains open after the third repair, the squad stops
for a Design & Root-Cause Retrospective. A second confirmed recurrence of
the same defect class triggers an earlier invariant audit. Read the Advisor's
`retrospective.md`. If you want to authorize further repairs, follow
the [decision prompt](cli.md#review-a-pending-decision) shown by the
Advisor or `dsq status feature-search`. The Reviewer still needs to
verify the fixes.

## Accept delivery

When `delivery.ready` is true, the Advisor compares the original reports and
test outputs with each agreed behavior. A Minor finding might question
whether clearing a category preserves the keyword. Pause acceptance and
investigate even if every check passed. Keep the working draft unmarked,
preserve the sealed report and seek the appropriate decision. A Minor
alone grants no automatic repair.

Open `03-review.md` with the user-visible outcome and exceptions. Distinguish
direct tests, review-only support, partial results, unverified cases and
failures. Cite the evidence for each conclusion. These are writing guidelines.
DSQ checks the file and its binding without interpreting the prose.

Copy `delivery.deliveryMarker` from `dsq status feature-search --json` or
`deliveryMarker` from the serial ready result onto the last nonblank line
exactly once. Request Gate 3. The short view separates the Advisor's excerpt
from DSQ's check sources and counts, skipped coverage, review and findings.
Inspect the frozen draft and evidence in **View details** or type `DETAILS`
in the [separate terminal](cli.md#review-a-pending-decision).

Edits while waiting require a fresh request. After acceptance, editing the
working note leaves the decision and its snapshot intact. A current
acceptance sets `approvals.gate3` to true. Further Builder work needs a new
plan decision.

If the code changes after review, earlier assignments can still show
`completed` while their evidence becomes stale. For an in-scope edit, capture
the new candidate, rerun checks, repeat the required review and request
Gate 3 again. See [delivery blockers](troubleshooting.md#gate-3-is-blocked).
Committing, pushing, opening or merging a pull request and publishing a
release all require separate authorization.
