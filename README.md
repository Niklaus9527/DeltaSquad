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

With Node.js 20+ and npm, download the [v0.3.0 package](https://github.com/Niklaus9527/DeltaSquad/releases/download/v0.3.0/deltasquad-0.3.0.tgz)
and [verify its checksum](docs/getting-started.md). Run these commands
in the download directory. For a new machine, use the
[macOS, Linux or Windows installer](docs/getting-started.md) instead.

```sh
npm install -g ./deltasquad-0.3.0.tgz
dsq --version
```

Check for `0.3.0` before configuring your tools. If you see another version,
[check which launcher is on PATH](docs/troubleshooting.md#the-wrong-cli-runs-or-setup-reports-a-missing-tool).

```sh
dsq setup
dsq doctor
```

Choose **Terminal** for your first session, then pick a
preset or configure each role. Complete any required sign-in in the
provider's CLI. [Setup and model selection](docs/configuration.md)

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

For this workflow, expect three decisions. Confirm the requirements,
approve the design and test plan, then inspect the change, test results
and review report. The Lead handles dispatch. You can follow
[the full example](docs/workflow.md) without managing workers by hand.

### 3. Come back later

From the same project, choose the command that fits.

| I want to… | Command |
| --- | --- |
| Find a session | `dsq sessions` |
| Inspect the running roles and find the review directory | `dsq status feature-search` |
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

Use one session per working tree. In v0.3.0, file conflict checks cover
declared paths within a session. Actual write access depends on the agent CLI
and its environment. Check the final diff against the tested and reviewed
version. A completed assignment records the worker's reply. You decide
whether the result is ready. Commits, pushes and releases require separate
authorization under the [role contracts](docs/workflow.md).

## Documentation

| Goal | Guide |
| --- | --- |
| Install, upgrade or remove DeltaSquad | [Getting started](docs/getting-started.md) |
| Follow a task through review and acceptance | [Workflow](docs/workflow.md) |
| Find a command or recover a session | [CLI reference](docs/cli.md) · [Troubleshooting](docs/troubleshooting.md) |
| Choose tools or add a CLI | [Configuration](docs/configuration.md) · [Adapters](docs/adapters.md) |
| Understand the design or make a change | [Architecture](ARCHITECTURE.md) · [Contributing](CONTRIBUTING.md) |

[MIT license](LICENSE)
