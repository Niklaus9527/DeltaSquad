# CLI adapters

DeltaSquad → Herdr/`hc` → agent CLIs. Adapters translate role/model choices
into argv arrays; they never call bin/ or scripts/. All three roles read their
[contracts](../roles/README.md). Setup/start never writes provider directories.

| Adapter | Role injection | Auditor isolation | Herdr integration |
| --- | --- | --- | --- |
| agy | --prompt-interactive; Lead also uses --settings | soft: --mode plan | antigravity-cli |
| codex | developer_instructions plus Lead initial prompt | hard: read-only sandbox | codex |
| claude | --append-system-prompt | soft: tool allow/deny policy | claude |
| custom | {PROMPT} substitution or contract environment | prompt only | user-managed |

Soft/prompt policy is not an OS sandbox; start/doctor report it. Codex always
uses --no-daemon, on-request approval, update checks disabled and an explicit
sandbox. Lead/Builder workspace-write disables sandbox network access.
Claude Auditor disallows Edit/Write/NotebookEdit, allowing reads and constrained
Git/diff commands, including git -C for child repositories.

## Custom commands

Set a model command in active.env, or pass it as a runtime override:

```bash
dsq start --builder-cli custom \
  --builder-model 'opencode --model "Gemini 4 Neon" --prompt "{PROMPT}"'
```

The Bash 3.2 tokenizer preserves quotes, escapes and empty arguments; it rejects
unmatched quotes and trailing backslashes. It performs no shell expansion,
substitution, pipelines or redirects. Use an executable wrapper for complex logic.
Each {PROMPT} occurrence is replaced after tokenization as part of one argument.
Without a placeholder, the command must consume DELTASQUAD_ROLE_CONTRACT.

## Eleven-function contract

1. adapter_display_name: human-readable name.
2. adapter_install_hint: installation guidance.
3. adapter_models_hint: model lookup guidance.
4. adapter_herdr_integration: integration name, or empty.
5. adapter_auditor_isolation: hard, soft or prompt.
6. adapter_check_binary: availability status.
7. adapter_version: installed version.
8. adapter_setup_role role model root_dir: only owned configuration.
9. adapter_check_role_config role: resource readiness.
10. adapter_uninstall: idempotent cleanup only of owned paths.
11. adapter_build_cmd role model [builder_worker] [auditor_worker]: fill ADAPTER_CMD.

The loader clears every contract function before loading and validates all
functions/isolation, preventing inheritance from an incomplete adapter. Tests
exercise exact argv across all adapters and roles; core logic is never mocked.

Antigravity defaults are inline in agy.sh, including command(diff). The validating
json.awk parser builds a deduplicated allow/deny union with user settings,
preserving user order first. Invalid JSON is rejected; user files are read-only.
Only ~/.config/deltasquad/agy-lead.settings.json is written, with JSON-escaped
model/control characters and omission of an empty model. This explicit union
preserves user restrictions even when the CLI replaces permission lists.

Herdr hooks are user-managed. Uninstall removes only DeltaSquad-owned state;
see [security](../SECURITY.md) for provider preservation and trust boundaries.
