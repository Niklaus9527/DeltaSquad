<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/banner-dark.svg">
    <img src=".github/assets/banner-light.svg" width="100%" alt="DeltaSquad — You decide. Your squad delivers.">
  </picture>
</h1>

<p align="center">
  <strong>Multi-agent orchestration for software development</strong><br>
  Clarify what you need with your Advisor and approve the plan.<br>
  Your squad turns that plan into working code for your final sign-off.
</p>

<p align="center">
  <a href="https://github.com/Niklaus9527/DeltaSquad/actions/workflows/pr.yml"><img alt="Pull request checks" src="https://github.com/Niklaus9527/DeltaSquad/actions/workflows/pr.yml/badge.svg?event=pull_request"></a>
  <a href="https://github.com/Niklaus9527/DeltaSquad/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/Niklaus9527/DeltaSquad?color=0e9271"></a>
</p>

<p align="center">
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="docs/getting-started.md">Get started</a> ·
  <a href="docs/workflow.md">Workflow</a> ·
  <a href="docs/cli.md">CLI</a>
</p>

Start with the part you already know. For example, you might want better
product search without having settled every detail of how the filters should work.

> Add keyword and category filters to the product list. Keep the price sort.
> Before coding, ask me what should happen when a user clears a filter.

| Role | On this task |
| --- | --- |
| **α&nbsp;Advisor** | Asks “Keep the keyword when clearing the category?” Proposes tests and coordinates the work you approve. |
| **β&nbsp;Builder** | Implements the filters and tests that the keyword and sort order survive a category reset. |
| **γ&nbsp;Reviewer** | Independently checks the diff and test results, including the case where a search returns no matches. |

**What do you get back?** Say you chose to keep the keyword. The Advisor
explains whether it survived a category reset, what happened to the sort
order and which cases remain untested. [Gate 3](docs/workflow.md#accept-delivery)
shows this conclusion alongside the check sources, separate check and test
counts, independent review and remaining risks. Open the details to compare
the frozen delivery note with the evidence. Changed code needs fresh evidence.

**More changes after acceptance?** [Continue in the same session](docs/workflow.md#continue-after-acceptance).
Approve only the next edits, even with uncommitted work. Check each worktree's
acceptance, cumulative changes and local integration branch in `dsq status --details`.

## Try it in your project

Choose a [supported CLI](docs/adapters.md#built-in-choices) you already use.
DeltaSquad works with Codex CLI, Claude Code, Antigravity (`agy`) and GitHub Copilot CLI.

[Install a release](docs/getting-started.md) on macOS, Linux or Windows.
The npm package requires Node.js 24+.
For a [source build](docs/getting-started.md#try-the-source-build), replace
`dsq` with `node /absolute/path/to/dist/cli.js`.

1. Run `dsq setup` if the installer hasn't opened it. Choose **Terminal → Custom per-role**.
   Review the install plan for [Herdr Core](https://herdr.dev/core/) (`hc`), which keeps sessions running.
2. **One CLI can serve all three roles.** If your account offers several model
   families, try different ones for implementation and review. Check access,
   data handling and usage charges with your chosen tools.
3. In the project root, check the diagnostics, then choose **New session**.

```sh
dsq doctor
dsq
```

To name the session yourself, use `dsq start feature-search` instead.
Try the request above. The Advisor checks project conventions,
code and tests first, cites what they establish and brings open behavior
choices to you before coding. The other roles start on demand.

A writable Advisor view on a supported POSIX terminal can
show the decision in place. Choose **Approve and continue**, **View details**
or **Return to discussion**. If the window cannot take a decision, use the
[separate terminal fallback](docs/cli.md#review-a-pending-decision). For a [small, reversible change](docs/workflow.md#lightweight-alternative)
you can approve requirements and design together. Checks, review and final
acceptance still apply.

For [serial plans](docs/workflow.md#continuous-execution), approving the
plan in this view starts the Builder, checks and independent review in order.
Before you approve, the Advisor explains which steps need further permission.
After a repair, the Reviewer can compare the checks and file changes across revisions.

If the Reviewer finds that a saved search restores a cleared filter, the
Advisor coordinates the fix and recheck without another plan decision.
Keep the writable view open for [up to three repair rounds](docs/workflow.md#resolve-findings).
On supported CLIs the view handles dispatch, progress, receipt collection
and evidence. The CLI can still ask you to trust a new project folder.
If a worker stays blocked, the view alerts you once and keeps waiting for
the original reply. Inspect the worker prompt before taking action.

Before the first plan decision, the Advisor identifies which checks need
write access. With independent review, interactive Gate 2 includes
[local checks](docs/workflow.md#trusted-local-checks) by default. Check the
commands and access carefully. Project scripts, including future repairs,
run with your OS permissions. The grant ends with this view. The Advisor
collects the remaining reports without asking you to approve each one.

## Pick up where you left off

Run `dsq` again in the project. Choose a task to continue with its Advisor
or inspect an uncertain connection. If you know the name, use it directly.

| Goal | Command |
| --- | --- |
| Find a task | `dsq ls` |
| See who needs to act next | `dsq status feature-search` |
| Return to the Advisor | `dsq resume feature-search` |
| Stop all roles for this task | `dsq stop feature-search --include-advisor` |

With a global npm installation, [`dsq update`](docs/cli.md#check-or-install-an-update)
can install a compatible release while the squad works. Active sessions
keep their original build. New sessions use the update.
User [role overrides](docs/configuration.md) still replace the bundled
contracts. Compare them after updating, especially the Gate 3 instructions.

If the scope changes, [check which decisions need renewal](docs/workflow.md#change-an-existing-task).
If a reply is late, the Advisor can [recover the original assignment](docs/troubleshooting.md#an-assignment-timed-out).

Closing a view leaves the session running. Records live outside your repository.
Write access depends on the tools and environment. Inspect the diff and original
outputs before accepting. Commits, pushes and releases need separate permission.

[Configuration](docs/configuration.md) · [Adapters](docs/adapters.md) · [Troubleshooting](docs/troubleshooting.md) · [Field notes](docs/field-notes.md) · [Architecture](ARCHITECTURE.md) · [Contributing](CONTRIBUTING.md) · [MIT](LICENSE)
