# Getting started

[DeltaSquad](../README.md) · [Configuration](configuration.md) · [Troubleshooting](troubleshooting.md)

Install the current release, choose your tools once, then run `dsq` from
your project. Already installed? [Start a task](#start-in-a-project) or
[check for an update](cli.md#check-or-install-an-update).

## Choose one installation path

DeltaSquad requires Node.js 24 or newer to run. If your project
uses an older version, the platform installers can download a separate
runtime for DeltaSquad. Check `node --version` in the terminal where you
start `dsq` if you use a version manager.

Open the [latest stable release](https://github.com/Niklaus9527/DeltaSquad/releases/latest).
Download `SHA256SUMS` and **one** of the assets below from the same release.
Replace `X.Y.Z` in the commands with its version, without the leading `v`.

| Your environment | Download | Run after verifying |
| --- | --- | --- |
| Node.js 24+ and npm with a writable global prefix | `deltasquad-X.Y.Z.tgz` | `npm install -g --ignore-scripts ./deltasquad-X.Y.Z.tgz` |
| macOS or Linux with curl and tar | `install.sh` | `sh ./install.sh` |
| Windows with PowerShell | `install.ps1` | `.\install.ps1` |

### Verify the download

In the download directory, run the command for your platform. Substitute
the name of the script if you chose an installer.

| Platform | Command |
| --- | --- |
| macOS | `shasum -a 256 deltasquad-X.Y.Z.tgz` |
| Linux | `sha256sum deltasquad-X.Y.Z.tgz` |
| PowerShell | `Get-FileHash -Algorithm SHA256 .\deltasquad-X.Y.Z.tgz` |

Compare the full digest with the line for that filename in `SHA256SUMS`.
Stop on a mismatch. Both scripts are unsigned. If PowerShell policy
prevents running the script, use the npm package with an existing Node
installation.

### Install and start setup

Run the installation command from the first table in the download directory.

- **npm package** — Run `dsq --version` and check for the release version. Then run
  `dsq setup` to open the wizard.
- **Installer** — The script prepares a user-level Node runtime if needed,
  checks the downloaded package against an embedded digest and opens setup
  for you. It offers to update your user PATH. If you accept, open a fresh
  terminal after setup. Otherwise use the installed location printed by the
  script and ensure Node is on PATH. Check `dsq --version` there.

DeltaSquad installs two names for the same CLI. If `dsq` opens another
tool, use `deltasquad` throughout this guide, for example `deltasquad setup`.
After installation, [choose the agents](#choose-the-agents).

## Try the source build

Use Node.js 24+ and npm from the root of this checkout. Building leaves
the global launcher alone. **Setup overwrites the same user defaults as
a release installation.** Save any existing [configuration](configuration.md#locate-settings-and-state)
you want to keep before running it.

```sh
npm ci
npm run build
node dist/cli.js --version
node dist/cli.js --help
node dist/cli.js setup --ui plain
node dist/cli.js doctor
```

When using the source build, replace `dsq` with
`node` followed by the absolute path to the built `dist/cli.js` from
any terminal. Quote paths containing spaces. From the checkout you can
also run `node dist/cli.js start feature-search --dir path/to/your/project`.

## Choose the agents

1. Choose **Terminal** for the simplest setup (`--ui plain` selects it for
   you). Herdr Core (`hc`) keeps the roles running. The TUI and GUI are optional.
2. Pick a preset if you have the corresponding CLIs. The default
   `agy-codex` preset requires a manual Antigravity CLI installation.
   If you have one supported CLI, choose **Custom per-role** and select it
   for all three roles. One CLI can offer several model families.
3. Review the dependency plan. Setup asks once to install all missing
   tools it can manage. To install only some, decline and handle those
   manually. Sign in through each selected CLI.
4. Run `dsq doctor`. Check that `hc` and your selected CLIs are available.
   Check model visibility and sign-in separately. Confirm that the account
   you intend to use has access to the selected models.

See [configuration](configuration.md) for tool locations, presets and the
differences between setup and diagnostics.

## Start in a project

Use a project you are comfortable sharing with the selected coding tools.
Check for existing changes so you can distinguish them from the new work.
In the **project directory**, run

```sh
dsq
```

Choose **New session** for a timestamped name or select a saved task.
For a name you can reuse, run `dsq start feature-search` directly.
From another directory, add `--dir path/to/your/project` on each task
command. For a separate Git worktree, use its root for every role.

The terminal prints the session name and directory and attaches to the Advisor.
In a project with a product list, ask the Advisor to
[plan and review a search feature](workflow.md). The other roles start
on demand. Review the requirements first, then the design and test plan.
Finally check the proposed change against the test outputs and review report.

Stay in the writable Advisor view on macOS or Linux. When
a decision appears, use ↑ or ↓ to choose **Approve and continue**,
**View details** or **Return to discussion**, then press Enter. Nothing
is selected by default. Approval returns the decision to the waiting
Advisor. On Windows or if the prompt cannot open, use the
[separate terminal option](cli.md#review-a-pending-decision).
Approval never authorizes commits, pushes or releases.

### Return to a task

Run `dsq` again. **Continue** connects to a live Advisor. **Resume** reopens
the saved task. **Inspect** shows the diagnostic when DSQ cannot confirm its
state. You can also [use a session name directly](cli.md#choose-a-workspace-and-session).

For a task with existing work, compare **Persisted (offline)** with
**Live (Core)** to see what was decided, what finished and who acts next.
Use ↑ or ↓ and Enter for **View details**, then ← or → to page. Press Enter
on **Continue to Advisor** to connect. This screen grants no approval.
Windows and non-interactive terminals print the brief without waiting.

Use `dsq status feature-search --local --details` while Core is offline.
[Recover pending assignments](troubleshooting.md#an-assignment-timed-out)
before starting replacements. If the goal changed, ask the Advisor to
[compare the new scope](workflow.md#change-an-existing-task).

For the TUI, launch `herdr` in the project and run `dsq` inside a pane.
For the GUI, open a terminal in the project's space in the Herdr desktop app.
[CLI reference](cli.md) covers input transfer and stopping individual workers.

## Updates

Run `dsq update --check` to compare versions. Use `dsq update` in a separate
interactive terminal to install the latest stable release. Beginning with
v0.11.0, compatible updates leave active sessions on the version they
started with. See [update behavior and limits](cli.md#check-or-install-an-update).

## Uninstall

Finish active work, then [check which launcher and npm prefix you use](troubleshooting.md).
For a regular global npm installation, use the same Node environment.

```sh
npm uninstall -g deltasquad
```

For a release script installation, specify its prefix instead. Replace it
if you selected a custom location.

| Platform | Default script installation |
| --- | --- |
| macOS and Linux | `npm uninstall -g --prefix "$HOME/.local/share/deltasquad/npm" deltasquad` |
| PowerShell | `npm uninstall -g --prefix "$env:LOCALAPPDATA\DeltaSquad\npm" deltasquad` |

Removing the package leaves sessions, settings, installed tools, PATH changes
and saved builds under `<prefix>/.deltasquad-runtimes` in place. Keep saved
builds while any session might still need them.
