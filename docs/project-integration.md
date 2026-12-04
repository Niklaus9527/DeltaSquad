# Project integration

Run `dsq start /path/to/workspace` directly. DeltaSquad reads repository-native
`AGENTS.md`, `CLAUDE.md` and `GEMINI.md`; setup/start never creates or edits them.
These files take precedence over optional project convention references.

For explicit test/lint commands and extra conventions:

```bash
dsq init --with-arch-rules /path/to/workspace
```

This optionally creates ARCHITECTURE_RULES.md and `.deltasquad.env`, preserving
existing files. The latter declares `DELTASQUAD_TEST_CMD`, `DELTASQUAD_LINT_CMD`
and comma-separated `DELTASQUAD_CONVENTIONS` paths. Agents read it; status
prints known keys as data without sourcing it. Tool adapters/models belong in
`~/.config/deltasquad/active.env` or runtime role overrides.

| Workspace | Implementation and review |
| --- | --- |
| single-git | Root status, unstaged/staged diffs and new files |
| multi-git | Commands and diffs per touched child repository |
| non-git | Save originals under active baseline/, then compare with diff -u |

Start writes `.workflow/.workspace-mode`, `.workflow/.workers` and task archives.
For a single Git repository it adds `.workflow/` to local `.git/info/exclude`.
Each run has requirements, approved design/test matrix, review and timing data.
Only `--new` and `--resume` switch tasks; stop/start retains the active task.

Worker identity is the canonical path's SHA-256 prefix, independent of run IDs.
Use separate worktrees for parallel tasks. Moving/copying a workspace changes
identity; stale worker metadata is rejected rather than controlling old workers.
Metadata's Git branch is informational: resume never checks it out.

The three role contracts govern role permissions and human gates. Lead maintains
workflow artifacts; Builder edits source/tests; Auditor remains read-only.
See [architecture](architecture.md) for timing, locks and archive retention.
