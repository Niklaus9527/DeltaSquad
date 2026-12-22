# Field notes for a real task

[Workflow](workflow.md) · [CLI reference](cli.md)

Copy one record per task into your own private notes. Record the version
you **used** separately from the version you **built**. Capture the starting
conditions before planning, fill in the outcome at acceptance or abandonment,
then check for rework seven days later. Mark missing values as unknown.

Choose the scope by what you understand. A small change has a clear outcome
and a local boundary. A medium change needs a decision between approaches or
coordination across components. A large change has unresolved dependencies,
rollout risks or several acceptance points. Revisit the classification when
you learn something new. Track elapsed time separately.

```markdown
## Task <anonymous ID>

- Date, task type, live work or replay, one-line outcome
- Running DSQ version, target version, starting revision alias, platform
- Scope and reason, uncertainties at the start, risks, limits on time or cost
- Workflow used (solo, native subagents or DSQ), first run or repeat
- Model and declared provider for each role, CLI and version, real or scripted
- First trust, draft access, requests, local confirmations and repeated prompts
- Planned failing checks separately from unexpected defects
- Acceptance examples, one held-out scenario, conditions for pausing work

### Decisions and interruptions

| Point | What changed or was unclear | Who resolved it | Human minutes |
| --- | --- | --- | --- |
| Requirements | | | |
| Design, scope and tests | | | |
| Execution, retries and recovery | | | |
| Independent review and acceptance | | | |

### Outcome

- Accepted on first attempt, accepted after changes, blocked or abandoned
- Passed / failed / skipped, missed scenarios, severe defects and remaining risk
- Human minutes for setup, decisions, tool operation, review and repairs
- Elapsed time, waiting time, model usage and verified cost if available
- Repeated explanations, terminal switches, worker takeovers, prompts to continue
- External help, manual reruns, copied results, duplicate dispatches
- Extra prompts by role and cause (workspace trust, file tool, command,
  DSQ verification or unknown), whether a prompt appeared, outcome
- Rework after seven days, minutes and reopened defects
- Would I choose this workflow again for a similar task? Why?
- One change to try next, and the observation that would justify keeping it
```

For example, when using v0.8.0 to build v0.9.0, record v0.8.0 as the
running version. Focus on one question at a time.

| Target | What to look for |
| --- | --- |
| v0.7.0 | Which open question changed the plan before implementation? What had to be explained twice? |
| v0.8.0 | Could you stay in the Advisor view through acceptance? Which checks or decisions still needed outside help? |
| v0.9.0 | After a break or a change of plan, which decisions survived? What work was repeated or delivered twice? |
| v0.10.0 | Which assumption changed after review? Count manual relays, extra tool prompts and takeovers separately from human decisions. Did a serious defect escape review? |
| v0.11.0 | Could you reopen a task with `dsq`? During an update, did the active roles keep working? Record both versions and any lost, duplicated or manually recovered work. |
| v0.11.1 | After a worker stopped, could you send a message and see the next decision in the same Advisor view? Separate time spent on dispatch, model work, permissions, checks and review retries when observable. |
| v0.12.0 | Did you reach Gate 3? Count every intervention after plan approval, including delegated clicks. Distinguish check failures from review findings and record how many repairs each required. |
| v0.12.1 | Measure from plan approval to the Gate 3 request. Separate time before each dispatch, worker response, verification and final preparation. Compare first-pass and repair runs separately. |
| v0.12.2 | Count startup status prompts separately from dispatch prompts. For a worker error, record time to detection, the independently confirmed cause and whether the original assignment recovered without another send. |

For v0.15.2, compare `dispatch_result.observedAt` with the event's `ts`
and the next candidate's `capturedAt` or next dispatch. Record the worker's
finish-to-observation delay only if you independently saw it finish. Count
renewed waits separately from new sends. Distinguish missing evidence,
provider prompts, quota errors and ordinary waiting. Mark uncertain causes
as unknown. Note any manual transfer of reproduction details.

For comparisons, use similar tasks with the same acceptance checks, starting
context, model capabilities and budget. Count time spent clarifying the
request as well as time saved in review. Keep failed and abandoned tasks
in the sample. Report observations from small samples individually.

Use `dsq status <session> --local` as a reminder, with `--details` when
needed. Record only the observations you need. Omit source code, raw session
files, transcripts, credentials, private paths, client names and hidden test
inputs. DeltaSquad does not upload these notes.
