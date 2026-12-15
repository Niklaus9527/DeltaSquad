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
shows you the code changes and how the squad verified that clearing the
category preserves both the keyword and the price sort. If the code changes
after review, DeltaSquad requires fresh evidence before you can accept it.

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

If a filter fails after you clear it, the squad checks related paths such
as resetting the form and restoring a saved search. When a serious finding
stays open across three reviewed revisions, the Advisor [revisits the
assumption behind the fix](docs/workflow.md#resolve-findings).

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

If the scope changes, [check which decisions need renewal](docs/workflow.md#change-an-existing-task).
For a missing reply, ask the Advisor to [recover the original assignment](docs/troubleshooting.md#an-assignment-timed-out).

Closing a view leaves the session running. Records live outside your repository.
Write access depends on the tools and environment. Inspect the diff and original
outputs before accepting. Commits, pushes and releases need separate permission.

[Configuration](docs/configuration.md) · [Adapters](docs/adapters.md) · [Troubleshooting](docs/troubleshooting.md) · [Field notes](docs/field-notes.md) · [Architecture](ARCHITECTURE.md) · [Contributing](CONTRIBUTING.md) · [MIT](LICENSE)
