# Δ DeltaSquad

**α Lead · β Builder · γ Auditor → Δ DeltaSquad**

A Bash workflow engine for subscription agent CLIs. Lead handles requirements,
design and orchestration; Builder implements; Auditor reviews independently.
Three explicit human gates keep scope, design and delivery under your control.

[简体中文](README.zh-CN.md) · [Quickstart](docs/quickstart.md) ·
[Architecture](docs/architecture.md) · [Security](SECURITY.md)

## How it works

```text
DeltaSquad → Herdr / hc → Agent CLIs
             persistent    agy / codex / claude / custom
             workers       session-only role instructions
```

1. Lead writes requirements. You approve **Gate 1**.
2. Lead writes the architecture and mandatory test matrix. You approve **Gate 2**.
3. Builder implements and verifies. Auditor reviews code, architecture and tests.
4. Lead presents the verified result. You approve **Gate 3**.

Automatic review/fix loops stop after three rounds. Remaining Blocker/Major
findings trigger a Lead **Design & Root-Cause Retrospective**, then a human
decision. Role contracts are instructions, not an enforced gate supervisor.

## Install

Requires Bash 3.2+, Git, a SHA-256 utility, `hc` and your selected agent CLIs.
Herdr is optional: workers also run in plain terminals. Python and ShellCheck
are development/test tools; Python, Node and jq are not runtime dependencies.
See [installation](docs/installation.md) for prerequisites and adapter setup.

```bash
git clone https://github.com/Niklaus9527/DeltaSquad.git
cd DeltaSquad
./scripts/setup.sh
export PATH="$HOME/.local/bin:$PATH"
dsq doctor
```

`dsq` is the CLI; `deltasquad` is its full alias. Setup writes tool configuration
only under `~/.config/deltasquad/` and command links in `~/.local/bin/`.
Provider configuration and repository agent guidance stay untouched.

## Start a task

```bash
cd /path/to/workspace
dsq start                    # continue current run; create one on first use
dsq start --new              # fresh run with an automatic ID
dsq start --new payments     # fresh named run and clean workers
dsq start --resume last      # newest historical run
dsq start --resume pay       # exact ID or unique prefix; omit for TTY picker
```

Run names accept letters, digits, `_` and `-`; `last` is reserved. If a name is
also an existing directory, use `--new=payments`. Each canonical workspace path
owns one squad. Use separate Git worktrees for parallel tasks.

```bash
dsq status                   # artifacts, verdict, timing and worker state
dsq runs                     # archives, titles, verdicts and total duration
dsq stop                     # stop workers and verified optional viewers
dsq start                    # restart workers on the same active task
dsq gc --keep 20 --dry-run    # preview archive retention
```

## Runs and timing

Tasks live in `.workflow/runs/<run_id>/`; `.workflow/current` is a relative
symlink to the active task. Automatic IDs use `YYMMDD-HHMM-<rand4>`. Metadata
records workspace mode, worker IDs and informational Git branch; resume never
checks out a branch. Artifacts include requirements, design and review.

```bash
dsq mark build start initial
dsq mark build done pass
```

Lead records gate/build/audit/fix/retro boundaries in append-only `timeline.tsv`.
Status sums paired stage durations across rounds; runs shows total wall time
between first and last recorded events. Timing does not imply gate approval.

## Configuration and adapters

Choose adapters/models with setup's wizard or a preset:

```bash
./scripts/setup.sh --preset presets/claude-codex.env
dsq models
dsq start --lead-cli claude --lead-model '<model-id>'
```

Runtime precedence: CLI flags → `DELTASQUAD_<ROLE>_{CLI,MODEL}` environment →
`~/.config/deltasquad/active.env` → repository `deltasquad.env`.
The repository defaults and presets are installation inputs; active.env holds
machine choices. [Adapters](adapters/README.md) document argv and isolation tiers.

Repository `AGENTS.md`, `CLAUDE.md` and `GEMINI.md` supply coding conventions.
Optional `dsq init --with-arch-rules` scaffolds `.deltasquad.env` for test/lint
commands and convention paths. It never overwrites existing files.
See [project integration](docs/project-integration.md) for all workspace modes.

## Optional viewer and verification

Inside Herdr, start mounts Builder/Auditor viewer tabs while retaining `hc`
workers. `--no-panes` disables viewers. Hook registration is user-managed;
`dsq doctor` explains missing integrations. Ownership checks protect user splits.

```bash
shellcheck bin/deltasquad* scripts/*.sh adapters/*.sh lib/*.sh tests/*.sh
/bin/bash ./tests/smoke.sh
python3 -m unittest discover -s examples/sandbox-demo -v
```

The modular smoke suite covers T1–T15 using real core logic and temporary HOME;
only external hc, Herdr and agent CLIs are stubbed. Try the
[sandbox demo](examples/sandbox-demo/README.md), inspect a
[sample run](examples/sample-run/README.md), or read
[troubleshooting](docs/troubleshooting.md) and [remote execution](docs/remote-sleep.md).
