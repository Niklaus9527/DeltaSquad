# Pluggable CLI adapters

DeltaSquad → Herdr/`hc` → Agent CLIs remains the dependency direction. Adapters
translate role/model selections into argv arrays; they never call `bin/*` or
`scripts/*`. Built-ins are `agy`, `codex`, `claude`, and `custom`.

| Adapter | Role injection | Reviewer isolation | Herdr integration name |
| --- | --- | --- | --- |
| `agy` | `--prompt-interactive`; Lead also gets session `--settings` | `soft`: `--mode plan` | `antigravity-cli` |
| `codex` | `-c developer_instructions=...`; Lead initial prompt | `hard`: `-s read-only` | `codex` |
| `claude` | `--append-system-prompt` | `soft`: disallowed write tools plus read-only allowed tools | `claude` |
| `custom` | `{PROMPT}` substitution and contract-path environment variable | `prompt`: CLI must consume instructions | User-managed |

Every role reads its canonical [contract](../roles/README.md). Setup writes only
`~/.config/deltasquad/` and command links in `~/.local/bin/`; it never installs
skills/profiles in global CLI directories or registers Herdr hooks automatically.
Use `herdr integration install <name>` yourself if needed. Uninstall only removes DeltaSquad-owned paths; all provider files, including
legacy profiles, skills, current settings, and backups, are preserved. See
[manual legacy migration](../docs/troubleshooting.md#manual-legacy-cleanup).

Codex argv always includes `--no-daemon`, `-a on-request`,
`-c check_for_update_on_startup=false`, and an explicit sandbox. Coder and Lead
use `workspace-write` with `sandbox_workspace_write.network_access=false`;
Reviewer uses `read-only`. No role profile files or minimum profile-version
requirement are needed. The installed CLI must support these runtime flags.
Claude Reviewer combines `--disallowedTools Edit,Write,NotebookEdit` with
`Read,Glob,Grep` and constrained Git/diff Bash tools. Soft and prompt isolation
are not OS-enforced sandboxes; `start` and `doctor` warn about them.

## Custom command example

In tool-level `deltasquad.local.env` (then rerun setup), or as a runtime model:

```bash
CODER_CLI="custom"
CODER_MODEL='opencode --model "Gemini 4 Neon" --prompt "{PROMPT}"'
```

`ds_split_cmd` is a Bash 3.2 tokenizer: single/double quotes, escaped characters,
and empty arguments work. It rejects unmatched quotes and trailing backslashes.
It does not expand variables, wildcards, substitutions, pipelines, or redirects.
Use an executable wrapper for complex shell logic. Each `{PROMPT}` occurrence
inside an argument is replaced after splitting, preserving the instructions as
one argument. Without a placeholder the CLI must explicitly consume
`DELTASQUAD_ROLE_CONTRACT` (the role Markdown path). A custom Lead prints this tip.

## Required 11-function contract

1. `adapter_display_name`: human-readable name.
2. `adapter_install_hint`: installation guidance.
3. `adapter_models_hint`: model lookup guidance.
4. `adapter_herdr_integration`: integration name, or empty.
5. `adapter_reviewer_isolation`: exactly `hard`, `soft`, or `prompt`.
6. `adapter_check_binary`: success if the binary is available.
7. `adapter_version`: installed version string.
8. `adapter_setup_role <role> <model> <root_dir>`: only DeltaSquad-owned setup.
9. `adapter_check_role_config <role>`: role resources ready, or nonzero.
10. `adapter_uninstall`: idempotent cleanup only under DeltaSquad-owned paths; never mutate provider directories.
11. `adapter_build_cmd <role> <model> [coder_worker] [reviewer_worker]`:
    populate global `ADAPTER_CMD=(...)`, propagating errors.

`ds_load_adapter` clears all 11 functions before every load and validates the
complete contract and isolation value. Missing functions never inherit from a
previous adapter. Add real argv and filesystem assertions to
[`tests/smoke.sh`](../tests/smoke.sh) when adding an adapter; no mocks on core logic.
