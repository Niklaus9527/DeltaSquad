# Security policy

The supported baseline is v0.1.0. Report suspected vulnerabilities privately
through this repository's GitHub **Security → Report a vulnerability** when
available. If private reporting is unavailable, contact a maintainer privately
before sharing exploit details; use a public issue only to request a private
reporting channel. Include affected versions, reproduction steps, impact, and
sanitized logs. Never include credentials or private source code in public reports.

## Filesystem footprint

Fresh setup writes `~/.config/deltasquad/` (active.env, role/rule/template links,
session-only Antigravity settings, and private Herdr viewer ownership records) and `~/.local/bin/{deltasquad,dsq}`.
It does not write `~/.gemini/`, `~/.codex/`, `~/.claude/`, or `~/.config/herdr/`.
Herdr hook registration is a separate, user-managed action. Running the vendor
CLIs or Herdr can create their own state; that state is outside DeltaSquad setup.
Project start writes `.workflow/` and, for Git workspaces, a local Git exclude
entry. `init` writes optional project config and architecture guidance.

Uninstall removes only DeltaSquad-owned paths. Both setup and uninstall leave
all files and links under `~/.gemini/`, `~/.codex/`, `~/.claude/`, and
`~/.config/herdr/` untouched, including legacy artifacts and settings backups.
Neither script deletes profiles/skills or restores provider settings. Manual
legacy migration is documented in [troubleshooting](docs/troubleshooting.md#manual-legacy-cleanup).
Binaries, credentials, unrelated files, and project workflow records are preserved.

## Isolation and trust

Codex Reviewer uses `hard` CLI sandbox isolation (`read-only`); this classification
relies on the installed Codex sandbox implementation and approved actions.
Claude and Antigravity use `soft` CLI/tool policy isolation; custom uses `prompt`
isolation only. Neither soft nor prompt policy is an OS sandbox. Reviewers never
write their own reports; Lead saves their terminal output.

Role contracts and human gates are model instructions, not a deterministic
security supervisor. Lead has workspace write permission to maintain workflow
artifacts; its prohibition on source/test edits is a role rule. Codex workspace
write roles disable sandbox network access and use on-request approval.

Tool-level env files and presets are trusted executable shell configuration;
inspect them before sourcing or setup. Project config is read by agents and
shown as data by status. Worker metadata is validated and never sourced.
Custom commands are tokenized without evaluation, but the selected executable
still runs with its own permissions. Treat repository content, provider output,
and custom wrappers as untrusted until reviewed.

Herdr viewer teardown trusts only the private user-owned ownership index, never
workspace-controlled `.workflow/.herdr-panes`. Each close also verifies live
exact `HERDR_SOCKET_PATH`, workspace, tab label, tab/pane relationship and
immutable terminal ID. Socket identity is part of both the filename index and
record contents. Mutable pane labels are not ownership evidence. Lookup errors,
ownership mismatches, and close failures retain records rather than closing or
recreating unverified viewers. The JSON parser validates the entire response
before returning fields or ownership decisions.
