# DeltaSquad repository conventions

Use macOS system Bash 3.2+ and Linux GNU Bash. Avoid Bash 4-only features,
mandatory Python/Node/jq runtime dependencies, and shell evaluation of metadata.

Preserve the dependency direction: DeltaSquad (`bin/`, `scripts/` → `lib/` →
`adapters/`) → Herdr/`hc` → Agent CLIs. Adapters translate contracts into argv;
they never call entrypoints. Keep provider directories (`~/.gemini/`, `~/.codex/`,
`~/.claude/`, `~/.config/herdr/`) untouched. Session configuration belongs only
under `~/.config/deltasquad/`. Never create or edit user repository `AGENTS.md`,
`CLAUDE.md`, or `GEMINI.md` as part of tool setup/start.

Canonical role IDs are `lead`, `builder`, and `auditor`, displayed as
**α Lead · β Builder · γ Auditor → Δ DeltaSquad**. Do not add legacy role aliases.
Task artifacts live under `.workflow/current/`; worker scope is per workspace.

Read CONTRIBUTING.md, adapters/README.md, roles/README.md, and SECURITY.md.
Run strict checks before delivery:

```bash
shellcheck bin/deltasquad* scripts/*.sh adapters/*.sh lib/*.sh tests/*.sh
/bin/bash ./tests/smoke.sh
python3 -m unittest discover -s examples/sandbox-demo -v
```

Core logic must execute directly in tests. Only external hc, Herdr, and agent
CLI processes may be isolated with test stubs.
