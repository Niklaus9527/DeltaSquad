# Role contracts

**α Lead · β Builder · γ Auditor → Δ DeltaSquad**

| Contract | Responsibility | Permission |
| --- | --- | --- |
| [lead.md](lead.md) | Requirements, design, orchestration, human gates | Workflow artifacts only; no source/test edits |
| [builder.md](builder.md) | Approved implementation, verification, review fixes | Workspace write |
| [auditor.md](auditor.md) | Independent code, architecture and test audit | Strictly read-only |

Setup links these contracts into `~/.config/deltasquad/roles/`. Adapters inject
instructions to read the appropriate file at launch. A custom command must
consume `{PROMPT}` or `DELTASQUAD_ROLE_CONTRACT` explicitly.

Repository `AGENTS.md`, `CLAUDE.md` and `GEMINI.md` take precedence over optional
`DELTASQUAD_CONVENTIONS` for coding and domain boundaries. Read those files;
never install or modify repository guidance during setup/start.

These role contracts govern permissions, three explicit human gates and the
three-round review cap. They are instructions, not an enforced gate supervisor.
After Round 3 with Blocker/Major findings, Lead delivers a **Design & Root-Cause
Retrospective** and waits for a human decision. No fourth automatic round.

Read `.workflow/.workers` as inert data; use injected workspace-scoped IDs as
fallback. Never use bare host-global worker names. Keep the active run across
review/fix rounds; only `dsq start --new` or `--resume` switches tasks.

Task handoffs live in `.workflow/current/`. In non-git workspaces, preserve
originals in `baseline/<relative-path>` before editing; never overwrite them.
See [adapter isolation](../adapters/README.md) and [security](../SECURITY.md).
