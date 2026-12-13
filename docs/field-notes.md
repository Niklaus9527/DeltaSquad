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
- Model and declared provider for each role, CLI used, access issues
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
- Repeated explanations, manual handoffs, direction corrections, failed starts
- Rework after seven days, minutes and reopened defects
- Would I choose this workflow again for a similar task? Why?
- One change to try next, and the observation that would justify keeping it
```

When using v0.6.0 to work on v0.7.0, record v0.6.0 as the running
version and v0.7.0 as the target. Focus on one question at a time.

| Target | What to look for |
| --- | --- |
| v0.7.0 | Which open question changed the plan before implementation? What had to be explained twice? |
| v0.8.0 | Which acceptance criteria had current, independently checkable evidence? What did the human still have to verify? |
| v0.9.0 | After a break or a change of plan, which decisions survived? What work was repeated or delivered twice? |

For comparisons, use similar tasks with the same acceptance checks, starting
context, model capabilities and budget. Count time spent clarifying the
request as well as time saved in review. Keep failed and abandoned tasks
in the sample. Report observations from small samples individually.

Use `dsq status <session> --local` as a reminder, with `--details` when
needed. Record only the observations you need. Omit source code, raw session
files, transcripts, credentials, private paths, client names and hidden test
inputs. DeltaSquad does not upload these notes.
