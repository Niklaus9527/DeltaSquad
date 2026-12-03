# Iron Triangle role contracts

`lead.md` owns requirements, design, worker orchestration, and three explicit
human gates. `coder.md` owns implementation and verification. `reviewer.md`
owns independent read-only code, architecture, and test-quality audits.

Setup links this directory to `~/.config/deltasquad/roles/`. Each adapter injects
a short instruction to read its contract at launch: Codex developer instructions,
Claude appended system prompts, Antigravity interactive prompts. Lead activates
at turn zero; no user trigger phrase or globally installed skill is needed.
Active workers come from `.workflow/.workers`, including session suffixes.

Custom commands can include `{PROMPT}` in an argument; every process also gets
`DELTASQUAD_ROLE_CONTRACT` containing the contract path. Without `{PROMPT}`, the
custom CLI must explicitly consume that environment variable. These contracts
are model instructions, not a deterministic gate supervisor or a security sandbox.
See [adapter isolation tiers](../adapters/README.md) and [security](../SECURITY.md).
