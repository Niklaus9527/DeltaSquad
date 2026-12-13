# Δ DeltaSquad

[简体中文](README.zh-CN.md) · [Get started](docs/getting-started.md) · [CLI reference](docs/cli.md) · [Releases](https://github.com/Niklaus9527/DeltaSquad/releases)

**Plan a change with one coding agent, have a second implement it, and ask a third to review it.**

DeltaSquad runs the coding CLIs you already use in a shared task session.
Talk to the Lead in your terminal. You decide what to build, approve the plan
and review the result. The Lead passes the approved instructions to the other
agents and brings their work back to you.

| Role | What happens in a product search task |
| --- | --- |
| **α Lead** | Clarifies how filters combine and proposes the files and tests to change. |
| **β Builder** | Implements the approved filters and runs the checks. |
| **γ Auditor** | Reads the diff and tests independently. Checks what happens when a filter returns no products. |

Each role has its own process and can use its own model. One CLI can serve
all three roles. For another perspective, choose models from different
providers, especially for implementation and review.

## Try it in a project

DeltaSquad runs on macOS, Linux and Windows. A plain terminal needs
[Herdr Core](https://herdr.dev/core/) (`hc`) to keep the agents running.
Setup checks for it and the agent CLIs you select. You need access to the
models through those CLIs. Their sign-in, data handling and usage charges apply.

### 1. Install and choose your tools

[Download and verify a release package](docs/getting-started.md#choose-one-installation-path).
The installer opens setup automatically. If you installed the npm package,
run `dsq setup` to select your tools.

```sh
dsq --version
dsq doctor
```

Choose **Terminal** for your first session, then pick a
preset or configure each role. Sign in through the provider's CLI and
[verify access to the model](docs/configuration.md#check-sign-in), even
if it appears in the list.

### 2. Start a session

Open a terminal **in the root of the project you want to change**.
DeltaSquad uses the current directory as the workspace.

```sh
dsq start feature-search
```

You'll see the session name and directory, then connect to the Lead.
Try a request like this in a project with a product list.

> Add keyword and category filters to the product list. Keep the existing
> sort order. Show me the requirements first, then propose a design and
> tests. Have an independent Auditor review the change before I accept it.

The Lead requests your approval for the requirements, then the design,
files, model choices and checks. For final acceptance, inspect the diff,
test logs and independent review for the same candidate.

At each request, open a **separate terminal in the project**. Replace
`<id>` with that request's ID. Read the summary and type `APPROVE`
only if you agree. The Lead handles [dispatch and verification](docs/workflow.md).

```text
dsq status feature-search --local
dsq approve --session feature-search --request <id>
```

### 3. Come back later

From the same project, choose the command that fits.

| I want to… | Command |
| --- | --- |
| Find a session | `dsq sessions` |
| Check progress, blockers and the next action | `dsq status feature-search` |
| Inspect assignments, live roles and recent events | `dsq status feature-search --details` |
| Read saved decisions and evidence without connecting to Core | `dsq status feature-search --json` |
| Connect another terminal to the live session | `dsq attach feature-search` |
| Resume the saved task | `dsq resume feature-search` |
| Stop the workers and the Lead for this task | `dsq stop feature-search --include-lead` |

Closing a view detaches it. Herdr Core keeps the agent processes running.
You can also use the Herdr TUI or desktop app to view the same session.

## What stays with the task

- **Approved instructions.** Workers receive snapshots of the handoff,
  requirements and design. A change to an approved document blocks new
  dispatches until the relevant approval is renewed.
- **Recoverable assignments.** Each dispatch has an ID. If a reply is late,
  [check the existing assignment](docs/troubleshooting.md) before trying again.
- **Project files stay separate.** Session notes, approvals and reports
  live in your user state directory. Starting a task adds no workflow
  directory or guidance files to the project.

## What to check yourself

Use separate worktrees for parallel tasks. Sessions sharing a state directory
reserve a worktree while a Builder assignment is unresolved. Actual write
access depends on the agent CLI and its environment. Review the evidence
yourself. Changes to the candidate require renewed verification and
acceptance. Commits, pushes and releases require separate
authorization under the [role contracts](docs/workflow.md).

## Documentation

| Goal | Guide |
| --- | --- |
| Install or remove DeltaSquad | [Getting started](docs/getting-started.md) |
| Check for and install updates | [Update commands](docs/cli.md#check-or-install-an-update) |
| Follow a task through review and acceptance | [Workflow](docs/workflow.md) |
| Find a command or recover a session | [CLI reference](docs/cli.md) · [Troubleshooting](docs/troubleshooting.md) |
| Choose tools or add a CLI | [Configuration](docs/configuration.md) · [Adapters](docs/adapters.md) |
| Compare time, rework and outcomes across tasks | [Field notes template](docs/field-notes.md) |
| Understand the design or make a change | [Architecture](ARCHITECTURE.md) · [Contributing](CONTRIBUTING.md) |

[MIT license](LICENSE)
