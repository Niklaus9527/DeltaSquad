# Architecture

DeltaSquad uses Bash 3.2+ and POSIX AWK with no Python/Node/jq runtime dependency.
The dependency direction is `bin/`, `scripts/` → `lib/` → `adapters/` →
Herdr/`hc` → agent CLIs. Adapters translate role/model selections into argv;
contracts define role behavior; templates structure workflow handoffs.

## Identity and lifecycle

`ds_canonical_dir` uses `cd -P`. SHA-256 of that canonical path supplies the
six-hex workspace ID; workers are `lead-<hash6>`, `builder-<hash6>` and
`auditor-<hash6>`. A workspace has one squad. Separate worktrees have separate
paths, workers and archives. `.workflow/.workers` is validated as inert data
against derived IDs; copied/malformed records fail closed in start/status/stop.

Each task has `.workflow/runs/<id>/` with meta.json, timeline.tsv, requirements,
design and review. Automatic IDs are `YYMMDD-HHMM-<rand4>`; explicit names use
letters/digits/underscore/hyphen, with `last` reserved. Metadata includes UTC
creation time, workspace mode, informational Git branch and worker IDs.
Resume never changes branches. Non-git originals belong in the run's baseline/.

- `dsq start [dir]`: reuse current run and live workers; create a run on first use.
- `dsq start --new [name] [dir]`: stop workers/viewers, create and activate a fresh run.
- `dsq start --resume [target] [dir]`: restore exact ID, unique prefix, `last`
  (newest non-current), or an arrow-key picker when omitted in a TTY.
- `dsq stop [dir]`: stop workers and verified viewers. Stop/start keeps the run.
- `dsq runs`, `status` and `gc`: inspect archives and safely prune history.

`--new`/`--resume` consume a following value only when it is not an option,
existing directory or path containing `/`. Use `--new=<name>` to disambiguate
an existing directory. The two lifecycle options are mutually exclusive.

## Atomic state and retention

Start and stop share the archive mkdir lock, including metadata validation,
viewer mount/teardown and worker teardown/startup. Acquisition intents protect live
processes before owner publication. Unique PID owner files, stale-owner cleanup
and a grace interval for empty locks prevent competing recoverers from evicting
live work. Invalid locks fail closed. Subshell traps preserve caller traps.

Activation creates a relative symlink on the same filesystem and atomically
renames it over current; readers see the previous or next run. New/resume
checks happen under the lock before worker teardown. Stop/removal failures
prevent activation. New archives are prepared before stopping workers. Existing
timelines must be writable, non-symlink regular files; a temporary sibling probes
creation when the timeline is missing. Preflight records no event and leaves a
missing timeline missing. Only after
worker teardown succeeds does start atomically activate the run and append its
start/resume event, while still holding the lock. A failed teardown leaves the
target timeline unchanged. A late append failure restores the previous active
run; a failed new launch discards only its own prepared files before activation.
GC plans and rechecks current under the same lock, excludes
symlinked archives and always preserves the active run. Fresh-directory GC
creates no state. Artifact presence and verdicts do not imply human approval.

## Timing

`dsq mark <stage> <start|done> [note]` appends five TSV columns:
`epoch`, `iso_utc`, `stage`, `action`, `note`. Stage names are 1–24 lowercase
letters/digits/underscore/hyphen; notes have controls collapsed to spaces and
are limited to 120 characters. No active run or a symlinked timeline is an error.
Creation automatically logs `run start created`; resume logs `run resume resumed`.

POSIX AWK pairs each stage start with the next done and accumulates review/fix
rounds. Repeated starts retain the first open boundary. Missing, empty or
malformed data is skipped safely. Total wall time spans first to last valid
event; open stages are not projected to the present. Formats include `45s`,
`3m12s`, `1h05m`. Status shows stages/total; runs shows total.

## Configuration and workspace modes

Runtime precedence is flags → role environment → active.env → deltasquad.env.
Setup writes only active.env and owned links/settings; project `.deltasquad.env`
is separate and contains verification commands and convention paths.
Repository agent guidance takes precedence over optional conventions.

Single-git workspaces use Git diffs and a local exclude entry. Multi-git
workspaces scope changes/tests/diffs per child repo. Non-git workspaces preserve
original files before edits for independent `diff -u` review.

## Optional Herdr UI

`hc` owns workers. Inside a valid Herdr context, viewers attach to them;
`--no-panes` or `DELTASQUAD_HERDR_PANES=0` opts out. Herdr is never required in
plain terminals. Hook registration is manual; doctor reports readiness.

Ownership lives in `~/.config/deltasquad/herdr-panes/<digest>.env`, indexed by
SHA-256 of `canonical_project + NUL + exact_socket`. Directories/files use
0700/0600, atomic writes and symlink refusal. Schema v1 has 15 whitelisted
keys: SCHEMA_VERSION, PROJECT_HEX, HERDR_SOCKET_PATH_HEX, WORKSPACE_ID,
LEAD_TAB_ID, LEAD_PANE_ID, LEAD_TERMINAL_ID, BUILDER_TAB_ID, BUILDER_PANE_ID,
BUILDER_TERMINAL_ID, BUILDER_READY, AUDITOR_TAB_ID, AUDITOR_PANE_ID,
AUDITOR_TERMINAL_ID and AUDITOR_READY. KV and JSON are parsed as data, never evaluated.

Every teardown verifies socket, project, Herdr workspace, tab/pane association,
tab label and immutable terminal ID. Lookup returns 0 live, 1 confirmed absent,
2 error/unverified. Error states retain records. READY=1 is persisted before
queueing the attach command, preventing duplicate launches after partial failures.
Only owned panes close; user splits survive. Workspace .herdr-panes is ignored.
`lib/herdr-attach.sh` forwards states/badges and reaps tracked cooperative child
processes on exit without killing the underlying worker.

See [security](../SECURITY.md) for trust boundaries and [roles](../roles/README.md)
for three human gates and the mandatory retrospective after three failed reviews.
