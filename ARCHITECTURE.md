# DeltaSquad architecture

[User guide](README.md) · [Task walkthrough](docs/workflow.md) · [Contributing](CONTRIBUTING.md)

You decide what to build, approve the plan and accept the result.
The [Advisor](assets/roles/advisor.md) clarifies the request and coordinates
the work, the [Builder](assets/roles/builder.md) implements the approved
change, and the [Reviewer](assets/roles/reviewer.md) independently checks
the code and evidence. DeltaSquad keeps three facts separate.

| Signal in `dsq status <session> --json` | What it establishes |
| --- | --- |
| An assignment is `completed` | The worker returned a matching completion receipt. A review also needs its assigned report. |
| `delivery.ready` is true | The candidate satisfies the evidence checks and review policy. The Advisor still needs to validate the outcome and finish the delivery note. |
| `approvals.gate3` is true | A person accepted this candidate and its evidence, and that decision is still current. |

If a tracked file changes after review, the receipt survives. The Advisor
must arrange fresh verification before you can accept the new revision.
Acceptance gives no permission to commit, push or publish.

## System boundary

```mermaid
flowchart LR
    User["User"] -->|start, resume, attach| CLI["dsq"]
    CLI -->|read and persist| State["Local session files"]
    CLI -->|launch, inspect, send| Core["Herdr Core"]
    Core --> Advisor["α Advisor"]
    Core --> Builder["β Builder"]
    Core --> Reviewer["γ Reviewer"]
    Advisor -->|request approval and dispatch| CLI
    User -->|review and decide| CLI
    CLI -->|verify approved checks| Copy["Temporary candidate copy"]
    Builder -->|implement| Tree["Project working tree"]
    Reviewer -->|inspect| Tree
    Reviewer -->|write report| State
    Views["Terminal, TUI or GUI"] -->|attach| Core
```

- **DeltaSquad** selects roles, validates dispatches and records what it
  knows about each assignment. Its two entrypoints, `dsq` and `deltasquad`,
  run the same Node.js program.
- **Herdr Core** owns persistent terminals. An attached view can disappear
  without ending the agent process. A plain terminal is sufficient.
- **Agent CLIs** own their model connections, authentication and tool
  execution. A local coordinator can still involve remote model calls.
- **People** decide in the writable Advisor view where supported, or a
  separate interactive terminal. DeltaSquad rechecks the inputs before
  recording each decision.

### How a decision reaches the terminal

[Session status](src/control/status.ts) combines saved decisions with optional
[live observations](src/session/observations.ts). A live hint belongs to the
original assignment only while its Core, role instance and address match.
The [progress rules](src/core/progress.ts) select one next step for the Advisor,
CLI and read-only recovery panel. A local snapshot cannot establish liveness.
Status never authorizes execution.

The [direct repair link](src/core/review-context.ts) compares two revisions
against one baseline. Only a newly bound Reviewer input receives that context.
It never changes a previously sealed evidence or acceptance digest.

[Agent drivers](src/core/ports/agent.ts) build commands. The [host
entry](src/adapters/host/index.ts) supplies the current implementation of
process and view operations. The session owns assignment identity and input
rights. Losing a tab does not transfer those rights. Host diagnostics and
protocol parsing stay within the host implementation. The built-in Advisor
uses the packaged [dispatch guide](assets/guides/dispatch.md) only for explicit
work or recovery. User contract overrides keep their own instructions.

### Future browser client and local service

A future browser client could use a local service sharing the CLI's session,
approval and delivery rules. It would need to authenticate human decisions
and revalidate the exact request displayed. Today the CLI owns this workflow.

[AgentHost](src/core/ports/host.ts) relies on Herdr Core and terminal
identities. A replacement would need to verify worker ownership, match
receipts to assignments and recover uncertain sends. [Agent CLI adapters](docs/adapters.md)
translate role and model choices into launch arguments independently of
that transport.

## Design decisions

| Choice | Why | Consequence |
| --- | --- | --- |
| Three role contracts | Planning, implementation and independent review need different instructions and access. | One Advisor can assign multiple Builder or Reviewer slots as needed. |
| Separate role, adapter and model | One CLI can serve several model families. | Roles can share a CLI. A CLI label or model fingerprint cannot prove model provenance. |
| Local files outside the project | A task can survive terminal restarts without adding configuration or workflow files to the checkout. | Moving the workspace changes its identity. Concurrent state changes need locks. |
| Persistent workers and explicit dispatch | Reusing a process saves startup work, but a previous handoff can still be present. | Startup loads a contract. Only a separate dispatch authorizes a task turn. |
| Record intent before sending | A caller may exit between an external send and its acknowledgement. | Recovery checks the original assignment. An uncertain outcome can require human inspection. |

## One task, several identities

A **session** belongs to a canonical workspace path and a session name.
The first six hex digits of the path's SHA-256 digest select a storage
bucket. Session loading also checks the workspace and metadata to detect
collisions. History reads each metadata file once per listing, sorts validated
records in memory and can add live roles from one Core listing. An unreachable
or unrelated Core leaves activity unknown. Implicit
mutation targets and batch stops reject ambiguous or damaged histories.
A named session is checked independently, including sibling workspace claims.
See [paths and overrides](docs/configuration.md#locate-settings-and-state).

A **slot** identifies a role within that session, such as `builder/1`.
A **provider instance** is the process serving the slot. An **assignment**
identifies one task sent to that instance by UUID. A second assignment
can reuse the process. Replacing the process does not authorize replaying
the first assignment.

| Session artifact | Owner and purpose |
| --- | --- |
| `session.json` | Workspace, session ID, timestamps and saved role choices |
| `01-requirements.md`, `02-design.md`, `03-review.md` | Advisor's requirements, design and test matrix, and consolidated review |
| `plan.json` | Exact worktree and files, allowed Builder and Reviewer configurations, required checks and review policy |
| `control/request-<id>.json`, `control/approvals.json` | Frozen requests and decisions, including the repair policy and initial lightweight assignment |
| `control/preflight.json`, `control/verification.json` | Execution requests and their current status |
| `evidence/index.json`, `evidence/` | Baselines, candidates, check references, sealed report bytes, findings and acknowledged retrospectives |
| `handoffs/b1.md`, `handoffs/r1.md` | Advisor's editable instructions for slot 1 of each worker role |
| `handoffs/dispatch-<uuid>.md` | Sealed copy of that assignment's handoff |
| `handoffs/input-<instance>.md` | Read-only handoff and approved documents for one worker, plus the evidence manifest and eligible logs for review |
| `handoffs/requirements-<sha256>.md`, `handoffs/design-<sha256>.md` | Document snapshots addressed by digest |
| `handoffs/evidence-<sha256>.json` | Candidate and required check results, plus worktree coverage and changes for new candidates |
| `logs/<uuid>.log` | Output streamed by the coordinator for one check |
| `runtime.json` | Execution build and generation, Core identity, providers, assignments, view bindings and input ownership |
| `handoffs/result-<uuid>.json` | Matching worker reply saved by the coordinator |
| `reports/.incoming/<instance>.md` | Optional reusable submission file for one live Reviewer |
| `reports/round-1-r1.md` | Working copy of the report for review round 1, Reviewer slot 1 |
| `events.jsonl` | Append-only event stream used for diagnostics, including `provider_start`, `approval`, `dispatch_result` and `provider_stop` |

Some artifacts appear only after the corresponding operation. The event
stream is a record of observations. Recovery also needs the runtime state,
saved results and live Core identity.

Join `dispatch_start`, `dispatch_send_start`, `dispatch_send_end` and
`dispatch_result` by assignment UUID. Preparation includes worker startup.
Sending can overlap view updates. A recovery duration covers only that call.
`dispatch_wait` records a renewed serial wait. On collection, `observedAt`
records when the collector saw the receipt and `ts` records its disposition.
Compare that event with the next candidate's `capturedAt` or dispatch start.
The actual time a worker finished may be unknown.
Join `verification_queued`, `verification_started` and `verification` by request
ID. Queue time ends at claim. Execution time starts after authorization and
includes recording evidence. Missing timing data stays unknown.

## How sessions survive an update

A normal global npm installation keeps a verified copy of each build under
`<prefix>/.deltasquad-runtimes/<digest>`. The copy includes the entry point,
contracts, presets and production dependencies. Sessions share a copy and
keep their own state. Local source builds use the checkout directly.

[Session startup](src/session/continuity.ts) serializes first binding with
installation. It records the installation identity, digest, display version
and a fresh execution generation before starting a role. An in-flight launch
also records the initiating process until a provider is registered.
The [CLI](src/cli.ts) selects the recorded build for later work, including
new views and workers. It can load that package in the current process so
input ownership stays with the foreground terminal. Each write checks the
original binding under the session lock, including after a wait for input.

A compatible [update](src/update.ts) replaces the global installation.
The old build can reconnect an Advisor while its Builder finishes a task.
A full stop releases the binding once writers, checks, assignments and
decisions have settled. A later launch checks for abandoned processes and
can select the installed build when the session is idle. All builds share
worktree reservations, session locks and the same human decision rules.

The updater checks the session protocol marker in the verified archive.
For a session without a saved build, it uses the same idle check as resume.
The original Core must confirm that every recorded role finished or left.
Its identity and process must remain stable across those probes.
The updater leaves the records intact and rechecks them and outstanding
work under the installation lock. Only verified builds can keep working.
If compatibility, installation identity or active state cannot be verified,
the installation waits for a new explicit request. Old copies are retained.
One state directory cannot establish that all users of a prefix have
released a build. See [update limits](docs/cli.md#check-or-install-an-update).

## From approval to delivery

```mermaid
sequenceDiagram
    actor User
    participant Advisor
    participant CLI as dsq
    participant State as Session files
    participant Core as hc
    participant Worker
    loop Gate 1 requirements, then Gate 2 design and plan
        Advisor->>CLI: Request approval
        CLI->>State: Freeze inputs and parent decision
        User->>CLI: Review the frozen request and choose an action
        CLI->>State: Recheck inputs and record confirmation
        CLI-->>Advisor: Return the current decision
    end
    loop Implementation, then independent review
        Advisor->>State: Prepare slot handoff with fresh UUID
        Advisor->>CLI: Dispatch role and slot
        CLI->>State: Check approval and reserve slot and scope
        CLI->>Core: Verify or launch the worker
        CLI->>State: Recheck, seal snapshots and persist intent
        CLI->>Core: Send assignment
        Core->>Worker: Deliver snapshot references
        opt Reviewer task
            Worker->>State: Write assigned report
        end
        Worker-->>Core: DSQ_RESULT
        CLI->>Core: Read terminal output
        CLI->>State: Save receipt and assignment state
        CLI-->>Advisor: Return result or unresolved state
        opt After Builders finish
            Advisor->>CLI: Capture candidate before checks
            Advisor->>CLI: Request approved checks or import reported results
            opt Trusted local batch without prior plan consent
                CLI->>User: Show the exact candidate, commands and host access
                User->>CLI: Authorize this run
            end
            CLI->>State: Record results and log digests for this candidate
        end
    end
    CLI-->>Advisor: Return the current delivery marker with ready evidence
    Advisor->>CLI: Save outcome, exceptions and marker, then request Gate 3
    CLI->>State: Validate and freeze the delivery note and current evidence
    CLI->>User: Present the excerpt and separate evidence summary
    User->>CLI: Confirm the exact candidate
    CLI->>State: Recompute and record acceptance if still valid
```

For Gates 1 and 2 and lightweight approval, the [approval module](src/control/approvals.ts)
checks drafts against the session templates when creating, previewing or
confirming a pending request. Only this comparison normalizes CRLF and trims
outer whitespace. Historical decisions retain their original snapshots.

For Gate 3, [evidence](src/control/evidence.ts) binds the candidate, checks
and reports. Only ready results expose a marker derived
from that digest. The approval module requires a regular UTF-8
`03-review.md`, a nonempty body beyond the default placeholder and exactly
one matching final comment. The request binds the original text alongside
`Candidate and evidence` and `Delivery`. A pending request rechecks these
inputs. Older requests still compare both original fields. After acceptance,
status checks the frozen decision and current evidence independently of
the working note. Editing it cannot rewrite history or grant repair rights.

The next plan pins the preceding approved candidate for that worktree.
The checkpoint records how many checks and reports existed for the candidate
at acceptance. Later entries affect live status while the original evidence
remains verifiable against its files.
Replaying its cumulative file fingerprints over the initial baseline
recovers the accepted comparison point without another copy of the tree.
Later coverage batches record newly observed paths separately. Dispatch
grants expire at acceptance. Finding identities are local to each worktree,
while repair limits and recurrence audits apply across the session.
Pre-checkpoint decisions require their original delivery digest, including
the historical cross-worktree report list.

[Integration branch observations](src/control/base-branch.ts) read local
Git objects. They stay outside candidate and delivery identity. Gate 3
checks for conflicting updates since its own snapshot before confirmation.
The timeline and recovery panel read the same approval ledger. Reopening
an ordinary wait revalidates ownership and the request, then hands off
to the existing decision listener.

The [commands](src/control/commands.ts) share one Gate 3 summary across
GUI, TUI and independent terminals. The bounded excerpt comes from the
snapshot, with a requirements fallback for older decisions. The actual
check sources, counts, review bindings and risks come from validated
records. Details retain the complete snapshot. The [role contracts](assets/roles/)
govern prose, counterexamples and exceptions to business requirements.
User overrides continue to replace their bundled counterparts.

With `request-approval --wait`, the [writable view](src/control/interaction.ts)
on an interactive POSIX terminal pauses its local attach client and waits for
it to close. The Advisor stays alive. The user can inspect details, approve or
return the proposal for discussion. The view reconnects and checks that it
still owns input before recording a decision. The waiting call rechecks that
the exact ID remains current. A timeout grants no authority. Ordinary
decisions can [resume by ID](docs/cli.md#review-a-pending-decision).
An expired or dismissed start cannot be replayed by gate number. The
Advisor waits for the user, then names the pending ID to request a fresh
decision against unchanged inputs. A separate approval records a decision only.

A revised serial plan can replace the sole blocked Builder of a paused
run in the same worktree. The prompt identifies the assignment. DSQ
rechecks ownership at acceptance and before stopping that instance,
then dispatches only after the old reservation is settled. CLI hints,
uncertain sends and manual control never qualify for this transition.

New supported Advisors get a [request file](src/control/advisor-channel.ts)
under `requests/<instance>/`. The writable view publishes a single-use token
with the response under `control/`. It replaces that token after each action
and on attachment. The token prevents accidental replay within the existing
same-user trust model. The [action handler](src/control/advisor.ts) takes no
shell program, tool override, terminal address or input keystrokes. It calls
the same approval, dispatch and evidence code as the CLI. Only the user
can accept a pending decision. A new writer never inherits queued requests.

[Dispatch preparation](src/dispatch.ts) checks approval against the exact
document contents. Gate 1 resets prior design and lightweight approval.
Gate 2 requires the current Gate 1. Lightweight approval combines both
decisions for one initial Builder assignment and serial repairs within its
scope. A repair needs a failed mandatory check or an open Blocker or Major
from a verified review of the current candidate. Older single-assignment
approvals retain their UUID limit. Only a standard plan can explicitly
waive review at Gate 2.

[Serial execution](src/serial.ts) is opt-in. Only a new interactive
approval with an explicit start intent creates a continuation in the
writable view. This keeps Core access in the view. The Advisor waits for
a result without writing a new file for each handoff. A separate async
task uses the existing dispatch, receipt, candidate and verification
paths while the input loop remains available for batch decisions.

The view pins built-in executables before the decision. Generated handoffs
use the same parser and immutable snapshots as manual ones. The response
slot alone cannot authorize a repair. The original view must still hold
the failed run and its evidence in memory.

- For native file tools the start request binds the approving view. Its
  response returns a run ID. That view checks the ID and evidence and can
  start one repair directly, without a second queue or a file-based secret.
- For a separate CLI client the start request binds a public key. The
  waiting client holds the one-use signing key. Each signed repair note
  binds the evidence, writer, request, expiry and next key.

Keep tool transcripts private. Within the same-user trust model, the view checks the lease,
approval, pending work and delivery evidence again before recording send
intent. Losing the view discards the continuation. Receipt collection by
UUID remains available. No historical record launches a new worker.

The coordinator checks the slot and declared file scope before startup.
After selecting an instance it verifies identity, rechecks the approval,
handoff and Builder paths, then seals the snapshots. Reusing a snapshot
path with different content fails. A compact message carries relative
paths and identities to the worker. Its serialized size must be below
900 UTF-8 bytes. Long instructions belong in the handoff.

[`ROLE_DEFS`](src/config.ts) declares the mode and write scope for each role.
The registry rejects inconsistent launch requests before invoking an adapter.
Adapters select tool rules from the scope, supported options and target path.
Model selection remains part of process identity. Neither a model name nor a
role prompt can grant additional permissions.

A Builder can start before the scope is known. The coordinator supplies
one input path per instance and refreshes it under the slot reservation.
The dispatch includes the exact approved subset so the Builder can compare
it before editing. If the full list would exceed the message limit, the
Builder reads and hashes the original snapshots. The coordinator never
truncates a scope. A combined input also works without native file rules.

For review, the coordinator adds the candidate's evidence manifest and up
to 16 KiB of complete, digest-checked UTF-8 logs from its own checks.
The original paths remain authoritative. Imported logs stay separate.
Older candidates retain their original manifest bytes and coverage.

For [single-file submission](docs/adapters.md#when-can-a-reviewer-submit-without-a-prompt),
the coordinator chooses the file at launch, before a round exists. The
instance ID and tool arguments bind the choice to that process. A handoff
cannot select a different submission file. Existing processes keep their
launch policy.

## Assignment recovery

```mermaid
stateDiagram-v2
    [*] --> preparing
    preparing --> failed: Preparation fails or owner exits
    preparing --> intent: Persist send intent
    intent --> dispatch_unknown: No conclusive evidence
    intent --> blocked: Worker needs input
    intent --> completed: Confirmed completion
    intent --> failed: Worker reports failure
    dispatch_unknown --> blocked: Matching reply
    dispatch_unknown --> completed: Late completion
    dispatch_unknown --> failed: Late failure
    blocked --> completed: Follow-up completion
    blocked --> failed: Follow-up failure
    intent --> interrupted: Stop confirmed
    blocked --> interrupted: Stop confirmed
    dispatch_unknown --> interrupted: Stop confirmed
```

The diagram shows common transitions. A Reviewer completion with a missing
or mismatched report can also move a blocked task to `dispatch_unknown`.
The slot and declared files remain reserved during preparation, outstanding
intent, uncertainty and a block.

An outstanding Reviewer protects its whole worktree candidate until
collection. The Builder checks this both at reservation and before intent.
The report can then supply the existing repair link without inferring a
repair from stale findings. Optional before/after notes from completed
Builders in the approved worktree are frozen with the candidate for review.
They confer no execution or verification authority.

- **Before intent**, a preparation with no provider and an exited owner can
  be marked failed. A replacement assignment needs a fresh UUID.
- **After intent**, the coordinator sends once and checks for a receipt.
  It waits for output in bounded intervals and checks again before timing
  out. A Core notification or idle terminal cannot establish completion.
  Recovery by UUID skips new dispatch preparation. A repeat dispatch with
  a changed role, slot or handoff digest conflicts with the existing record.
  A serial wait can renew in the original writable view after checking the
  live worker, approval and pinned tools. The same collector retains its
  block history. Renewal neither sends work nor transfers a continuation.
- **During a wait**, an initial dispatch can surface a structured folder
  trust prompt immediately. Collecting the same UUID keeps waiting.
  A failed send to a blocked CLI surfaces immediately after checking for
  a receipt. The collector checks identity before and after reading the
  terminal and checks disk again for a late reply. The `cliBlocked` hint
  lives only on the response. A worker's own blocked reply is persisted.
  [Progress rules](src/core/progress.ts) track consecutive ordinary blocks
  in memory by assignment, instance and address. After at least ten seconds,
  [the wait loop](src/session.ts) rechecks ownership, pending state and
  receipt availability before one notice. A break in observations resets
  the interval. The notice changes neither the deadline nor the original
  send. Folder trust and confirmed CLI errors keep their own timing.
- **On receipt**, [the collector](src/receipts.ts) checks the UUID, role,
  numeric slot and status. It prefers a definitive saved reply and otherwise
  inspects recent terminal output. It can remove a two-space continuation
  indent after a hyphen in the expected UUID. A reply can still scroll away.
  For new Builder completions, the coordinator rechecks the sealed handoff,
  the original approval snapshots and any combined input used. A mismatch
  keeps the receipt and blocks the assignment until explicit stop. Restoring
  the bytes cannot rehabilitate a rejected completion.
  A Reviewer completion also needs the expected report containing the UUID.
  For a submission file, the coordinator validates the structured record
  against the task, slot, round, lens and candidate. It publishes an independent
  copy at the round path without replacing an existing report. Recovery can
  reuse an identical copy after an interrupted publication.
- **After completion**, recovery returns the recorded outcome. Editing the
  code or replacing the report later does not invalidate that history.
  Human acceptance requires checking that the evidence still applies.

See [recovery procedures](docs/troubleshooting.md) for timeouts and missing
reports. A saved send intent establishes that the coordinator intended to
send. It cannot prove that an external program acted exactly once.

## Runtime ownership and concurrency

**Process identity.** [Session reconciliation](src/session/providers.ts) locates
candidates with `hc ls` and verifies labels, working directory and liveness
with `hc get`. New instances carry `ds_ws`, `ds_session`, `ds_role`,
`ds_slot`, `ds_cli`, `ds_model`, plus the full project digest `ds_project`
and a unique `ds_instance`. Legacy instances require additional evidence.
A PID change under the same Core ID triggers revalidation. A different Core
ID blocks automatic reuse.

**Worktree ownership.** [Scope checks](src/scope.ts) reject aliases, traversal
and overlapping files. One session can hold several disjoint Builder scopes.
Sessions under the same state root can share a tree for review. A Builder
requires exclusive access across sessions. The existing registry in
`.worktrees/writers.json` points to the participating sessions. Their runtime
assignments determine whether they still hold a reservation. The next
claim rechecks that state. A timeout alone cannot release an uncertain send.

**State changes.** A reservation takes the worktree registry lock before the
session lock. A per-slot lock serializes launch and stop. Calls to Core,
terminal reads, view operations and interactive prompts run outside the
session lock. The coordinator rechecks the selected instance and approval
before committing send intent. It can recover an interrupted launch from the
persisted instance labels. [File utilities](src/shared/files.ts) replace JSON atomically and acquire
locks by writing the owner record privately, then publishing it with an
exclusive hard link on the same filesystem. A process interrupted during the
write can leave a private temporary file, while the lock name stays available.
Cleanup checks process identity, serializes
stale-lock removal with a temporary `.reap` lock and rechecks the inode and
token before deletion. This relies on local filesystem semantics. Network
filesystems remain unverified.

**Input ownership.** One attached view at a time can write to the Advisor.
A transfer requests revocation, then waits for release. The writer watches
`runtime.json` and checks ownership every second as a fallback. This controls
input to a terminal. Separately, dispatch checks the file paths declared
in each Builder handoff.
The stop barrier serializes launches and dispatches. An attached writer
checks the Advisor's own phase, execution, Core, instance and lease.
Stopping a Builder or Reviewer cannot revoke the Advisor's input.
A [worker view](src/session/worker-input.ts) on macOS or Linux can
temporarily take input for an outstanding assignment. The coordinator
binds it to a single view, worker instance and UUID. The worker cannot
accept another assignment until input detaches. Other views keep observing.

A GUI row represents the attached view even when the provider publishes
no activity. The session list reports the input lease separately from
process liveness. Live status also checks the physical views.
If the original GUI space disappears, the coordinator can rebind the
session after verifying the new caller, the providers and the release
of the previous writer. A live or ambiguous space keeps its binding.

## Who runs verification?

The Advisor requests verification by candidate ID. Missing input returns
`undelivered`. An unclaimed request expires after 15 seconds. Neither case
opens an approval prompt. Once claimed, the request records when user input
is needed, and only check evidence proves success.
The [writable view](src/control/verification.ts)
resolves the checks from the approved plan and launches short-lived child
processes independently of the Builder. No push or CI service is required.
The coordinator retains any restrictions imposed by its own launch environment.

For a plan with just `node-test`, `candidate --verify` captures the revision,
releases the session lock and requests the existing verification service.
It checks the approval, scope and outstanding work again before execution
and reads the result from the evidence ledger. Retrying a check on unchanged
code still needs confirmation, even if a previous retry expired unclaimed.

| Execution mode | Authority and limits |
| --- | --- |
| `node-test` | One fixed Node test command in a read-only macOS sandbox. The isolation probe must succeed. |
| `local` | One ordered batch in a temporary copy with the user's OS permissions. Interactive plan consent with required review binds the current view, tools and bounded revisions by default. |
| Reported | An authorized executor supplies results. The Advisor imports the logs for inspection. |

The plan can combine reported checks with either managed mode. For a
[local batch](src/control/local-checks.ts), DeltaSquad resolves each tool
outside the worktree, rechecks its digest and passes the approved argument
list directly. The `command` string describes the check. A tool such as npm
can itself execute project scripts. A temporary copy and filtered environment
do not isolate code from files or networks accessible to the user.

## What makes evidence current?

1. Before the first managed write, the coordinator captures a baseline.
   [Candidate snapshots](src/control/candidate.ts) hash paths, file type,
   executable bits and contents. Git supplies tracked and unignored untracked
   paths, HEAD and index information. Approved paths are included explicitly.
   Existing local changes stay in place. Outside Git, coverage is limited to
   declared files. Ignored files outside the plan, submodule contents and
   external inputs need separate inspection.
2. After writing, `candidate` identifies a revision with its approval and
   baseline. For managed checks, the [executor](src/control/executor.ts)
   verifies the copy against the candidate, streams each check's output to a
   session log and binds the result to the revision and log digest.
   `record-checks` validates reported commands, paths, counts
   and log digests. An import cannot claim a managed run.
3. Once mandatory checks pass, Reviewer dispatch binds the candidate and a
   digest of those results to the UUID, slot, round, lens and report path.
   For tasks marked `documents.verifyOnReceipt`, [evidence collection](src/control/evidence.ts)
   rechecks the sealed dispatch and document bytes against the original
   assignment and approval, then checks mandatory results and log hashes.
   A matching report and receipt complete the assignment even when those
   inputs have changed. The report records the failure and cannot resolve
   findings or satisfy review. Editable slot drafts play no part in recovery.
   Replacing required evidence requires a new review. The digest excludes
   report text and editable summaries. A second review of unchanged code
   does not add a repair round.
4. [Decision rules](src/control/decisions.ts) track findings by stable ID
   and defect category. Mandatory check failures and unresolved Blocker or
   Major findings share a limit of three automatic repair rounds. A failure
   after the third repair requires a design and root-cause retrospective.
   A second confirmed recurrence requires an invariant audit. Both pauses
   require human acknowledgment to resume. Separately, the last three
   reviewed revisions must be distinct and agree on an open severe ID for a
   persistence hint. Same-revision lenses count together. Conflicting or
   missing evidence breaks agreement. Acknowledging a retrospective restarts
   observation. Hints stay outside the retrospective and Gate 3 digests.
5. Gate 3 recomputes eligibility at request and confirmation. Missing or
   altered required evidence, stale code, scope violations, outstanding work
   and unresolved severe findings block acceptance. When the approved plan
   remains valid, run checks and review again on the new candidate. Summary
   edits and window changes leave candidate identity intact.

## What enforces each boundary?

| Concern | Enforcement | Remaining responsibility |
| --- | --- | --- |
| Human decisions | [Approval commands](src/control/commands.ts) require an interactive terminal and reject known managed roles. [Requests](src/control/approvals.ts) bind the displayed inputs to a decision. | Same-user processes can edit state or imitate a terminal. Git, PR and release actions require separate permission. |
| Write scope | Check the declared paths, reserve the worktree, verify the launch directory and compare observable changes. | Review isolation and CLI permission settings. Other editors, state roots and machines do not participate in the registry. |
| Role independence | Separate processes and contexts. An optional provider constraint compares declared model providers. | Verify provider declarations and model routing. The same CLI can serve several providers. |
| Evidence | Recheck snapshots, report originals and log digests. | Check [runner limits](docs/workflow.md#record-checks-for-the-current-candidate), external CI revisions, output sources and coverage gaps. The OS user can edit local files. Snapshots detect net changes but cannot identify who edited a file. |
| CLI updates | Verify the archive, both launchers, the session protocol and active builds before updating the npm prefix. | The archive and checksum share a release source. Manual npm replacement falls outside session continuity guarantees. |

## Code map

- [CLI](src/cli.ts) handles commands and terminal interaction.
  [Update](src/update.ts) checks stable release metadata on demand, verifies
  the archive and shares an installation lock with [build preparation](src/installation.ts).
  [Setup](src/setup.ts) and [doctor](src/doctor.ts) share model discovery.
- [Control](src/control/) separates permission to work from eligibility for
  acceptance. [Approvals](src/control/approvals.ts) freeze the plan and
  decisions. [Candidates](src/control/candidate.ts) identify revisions.
  [Evidence](src/control/evidence.ts) binds checks and reports to them.
  [Decision rules](src/control/decisions.ts) allow in-scope repairs while
  unresolved issues can still block delivery.
- [Session operations](src/session.ts) coordinate [storage](src/session/store.ts),
  [runtime transitions](src/session/runtime.ts), [provider lifecycle](src/session/providers.ts)
  and [views](src/session/views.ts). Preflight, launch and dispatch resolve the
  same effective role selection. Runtime identity is checked against Core.
  [Dispatch](src/dispatch.ts) seals instructions and
  [receipts](src/receipts.ts) collect replies. The
  [assignment paths](src/shared/assignment-paths.ts) identify the handoff
  by slot and the review report by round and slot.
- The [adapter registry](src/adapters/agent/index.ts) selects a
  [contract](src/core/ports/agent.ts) that translates a role into arguments, environment
  and launch directory. Vendor-specific behavior stays inside adapters.
  See [extending the CLI](docs/adapters.md).
- [Shared hash](src/shared/hash.ts) and [validation](src/shared/validation.ts)
  have no orchestration dependencies. Each caller owns its serialization
  format, identity and authorization checks.
- [Process utilities](src/shared/process.ts) use literal arguments and `shell: false`.
  Windows command resolution recognizes supported shims and rejects
  unsupported wrappers.

[Contribution guide](CONTRIBUTING.md) · [Repository conventions](AGENTS.md)
