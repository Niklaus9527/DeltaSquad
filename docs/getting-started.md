# Getting started

[DeltaSquad](../README.md) · [Configuration](configuration.md) · [Troubleshooting](troubleshooting.md)

Choose an installer for **v0.4.0** or [build from source](#try-v040-from-source).
If you have active sessions, read [upgrading](#upgrade-an-existing-installation) first.

## Choose one installation path

Download **one** of the following files and [SHA256SUMS](https://github.com/Niklaus9527/DeltaSquad/releases/download/v0.4.0/SHA256SUMS)
from the [v0.4.0 release](https://github.com/Niklaus9527/DeltaSquad/releases/tag/v0.4.0).
The source archives are for developers.

| Your environment | Download | Run after verifying |
| --- | --- | --- |
| Node.js 20+ and npm with a writable global prefix | [deltasquad-0.4.0.tgz](https://github.com/Niklaus9527/DeltaSquad/releases/download/v0.4.0/deltasquad-0.4.0.tgz) | `npm install -g ./deltasquad-0.4.0.tgz` |
| macOS or Linux with curl and tar | [install.sh](https://github.com/Niklaus9527/DeltaSquad/releases/download/v0.4.0/install.sh) | `sh ./install.sh` |
| Windows with PowerShell | [install.ps1](https://github.com/Niklaus9527/DeltaSquad/releases/download/v0.4.0/install.ps1) | `.\install.ps1` |

### Verify the download

In the download directory, run the command for your platform. Substitute
the name of the script if you chose an installer.

| Platform | Command |
| --- | --- |
| macOS | `shasum -a 256 deltasquad-0.4.0.tgz` |
| Linux | `sha256sum deltasquad-0.4.0.tgz` |
| PowerShell | `Get-FileHash -Algorithm SHA256 .\deltasquad-0.4.0.tgz` |

Compare the full digest with the line for that filename in `SHA256SUMS`.
Stop on a mismatch. Both scripts are unsigned. If PowerShell policy
prevents running the script, use the npm package with an existing Node
installation.

### Install and start setup

Run the installation command from the first table in the download directory.

- **npm package** — Run `dsq --version` and check for `0.4.0`. Then run
  `dsq setup` to open the wizard.
- **Installer** — The script prepares a user-level Node runtime if needed,
  checks the downloaded package against an embedded digest and opens setup
  for you. It offers to update your user PATH. If you accept, open a fresh
  terminal after setup. Otherwise use the installed location printed by the
  script and ensure Node is on PATH. Check `dsq --version` there.

Both `dsq` and `deltasquad` run the same command.
After installation, [choose the agents](#choose-the-agents).

## Try v0.4.0 from source

Use Node.js 20+ and npm from the root of this checkout. If you want to
keep existing defaults, skip the setup step. Setup writes to the same
user configuration as a release installation.

```sh
npm ci
npm run build
node dist/cli.js --version
node dist/cli.js setup
node dist/cli.js doctor
```

Check for `0.4.0`. Building leaves the global launcher alone.

When using the source build, replace `dsq` with
`node` followed by the absolute path to the built `dist/cli.js` from
any terminal. Quote paths containing spaces. From the checkout you can
also run `node dist/cli.js start feature-search --dir path/to/your/project`.

## Choose the agents

1. Choose **Terminal** for the simplest setup. This uses Herdr Core (`hc`)
   to keep the roles running. Herdr TUI and GUI are optional.
2. Pick a preset if you have the corresponding CLIs. The default
   `agy-codex` preset requires a manual Antigravity CLI installation.
   If you have one supported CLI, choose **Custom per-role** and select it
   for all three roles. Choose a model your account can use for each role.
3. Review the dependency plan. Approve the installations you want and
   complete any manual steps. Use each provider's own CLI to sign in.
4. Run `dsq doctor`. Check that `hc` and your selected CLIs are available.
   Check model visibility and sign-in separately. Confirm that the account
   you intend to use has access to the selected models.

See [configuration](configuration.md) for tool locations, presets and the
differences between setup and diagnostics.

## Start in a project

Use a project you are comfortable sharing with the selected coding tools.
Check for existing changes so you can distinguish them from the new work.
From a terminal in the **project directory**, run the following command.

```sh
dsq start feature-search
```

Alternatively, from another directory, use
`dsq start feature-search --dir path/to/your/project`. Use the same
`--dir` for subsequent task commands. If you use a separate Git worktree,
choose its root here for every role.

The terminal prints the session name and directory and attaches to the Lead.
In a project with a product list, ask the Lead to
[plan and review a search feature](workflow.md). The other roles start
on demand. Review the requirements first, then the design and test plan.
Finally check the proposed change against the test outputs and review report.

At each step, wait for the Lead's request ID. In a separate interactive
terminal in the same project, replace `<id>` with the current ID.

```text
dsq status feature-search --local
dsq approve --session feature-search --request <id>
```

Read the exact decision and type `APPROVE` to accept. Otherwise, cancel
and discuss changes with the Lead. Each revised request has its own ID.
Approval never authorizes commits, pushes or releases.

| When you return | What to run |
| --- | --- |
| I forgot the name | `dsq sessions` |
| I want another view of the same live task | `dsq attach feature-search` |
| I want to continue the saved task | `dsq resume feature-search` |
| Work is finished and I want to stop all roles in this session | `dsq stop feature-search --include-lead` |

For the TUI, launch `herdr` in the project and start or attach inside a pane.
For the GUI, open a terminal in the project's space in the Herdr desktop app.
[CLI reference](cli.md) covers input transfer and stopping individual workers.

## Upgrade an existing installation

- Finish active assignments before switching versions. Keep the original
  [configuration and state directories](configuration.md#locate-settings-and-state).
  A new installation can still pick up old role overrides.
- Install the verified archive using the same npm environment or run the
  corresponding release installer. Check `dsq --version` and `dsq doctor`.
  Use `dsq setup` if you need to change global defaults.
- **From v0.3.0 to v0.4.0** — Collect outstanding results and stop
  the old roles before switching. Inspect old overrides under
  `<configDir>/roles/` for obsolete approval instructions. The new CLI can
  [read an old session](troubleshooting.md#legacy-sessions), but a new
  assignment needs a current plan and fresh human approval.
- **From v0.2.0** — For a session that used a foreground Lead, confirm that
  process has exited before [restoring it](troubleshooting.md#legacy-sessions).
- **From the Bash release** — Keep the old checkout and run history.
  Check for old launcher and role links and follow the
  [v0.2.0 migration notes](https://github.com/Niklaus9527/DeltaSquad/releases/tag/v0.2.0).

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

Removing the package leaves saved sessions, configuration, separately
installed tools and PATH changes in place. Review those separately before
removing anything you may still need.
