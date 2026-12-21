# Agent CLI adapters

An adapter turns a role's instructions, model choice and session paths into
arguments for an interactive CLI. The [session coordinator](../ARCHITECTURE.md)
owns startup, dispatch and recovery. For an existing adapter, use
[role configuration](configuration.md) to select it.

**Choose the model independently of the CLI.** One CLI can offer several
model families. Two different CLIs can run the same model. The adapter's
`familyHint` describes the integration and cannot verify which provider
served a request.

## Built-in choices

The Node versions below apply to DeltaSquad's managed npm installs. For
manual tools, install the executable and make it available on PATH.

| Adapter ID | Installation | Model suggestions | Sign-in probe |
| --- | --- | --- | --- |
| [agy](../src/adapters/agent/agy.ts) | Manual | `agy models`, then static suggestions if unavailable | Unknown |
| [codex](../src/adapters/agent/codex.ts) | `@openai/codex`, Node 20+ | `codex debug models`, then cached and static suggestions if unavailable | `codex login status` |
| [claude](../src/adapters/agent/claude.ts) | `@anthropic-ai/claude-code`, Node 22+ | Built-in list | `claude auth status --json` |
| [copilot](../src/adapters/agent/copilot.ts) | `@github/copilot`, Node 22+ | Built-in list | Unknown |
| [custom](../src/adapters/agent/custom.ts) | Manual | Enter a command | Unknown |

Setup filters hidden and duplicate model IDs from structured catalogs.
If the Codex probe fails, the adapter can read `models_cache.json` under
`CODEX_HOME` or the user's default `.codex` directory. The cache is optional.
An [unknown model status](configuration.md#check-sign-in) leaves the choice
with you. Discovery never sends a prompt or edits provider settings.

### Which actions can run without an extra prompt?

DeltaSquad selects rules by role, target path and CLI capability. Changing
the model needs no permission setup. A [role change after approval](configuration.md#override-one-session)
still requires checking the plan. The CLI enforces access. Editing a role's
Markdown cannot grant tools.

| Role | Routine work | Optional file rules in agy, Claude Code and Copilot |
| --- | --- | --- |
| Advisor | Read supplied paths directly and reuse the current status | Write the three numbered drafts, `plan.json`, the Builder and Reviewer handoffs for slots 1 and 2 |
| Builder | Read the assignment and edit only its reserved files | Read its input and edit eligible files named in the approved assignment |
| Reviewer | Read one input with the handoff, documents and evidence manifest, then check the raw logs and code | Read its own input and write one submission file per instance |

The coordinator verifies the inputs when dispatching and collecting work.
An oversized Builder file list travels in full with the assignment input.
DSQ checks its digest at dispatch and receipt. A worker without an input
file still verifies the three original snapshots before editing.
Prewarming grants no native file edits. A dispatch refreshes an idle
native worker when its exact edit rules change. The launcher excludes
aliases, rule metacharacters, secrets and sensitive configuration from
automatic edit grants. Managed Claude Code sessions with the corresponding
rules use `dontAsk` to return other tool requests to the agent. They can
read, search and inspect Git status, diffs and history. Role instructions
restrict those reads to relevant project and session inputs. These are
behavioral limits on reads. No role can approve a human gate.

On macOS and Linux, keep the writable Advisor view open. It handles
[scoped requests](cli.md#record-decisions-and-dispatch-work) including
drafts, gate requests, progress, approved dispatch, receipt collection,
candidate capture and verification. Dispatch follows the approved built-in
session models and worktree. The view can release one blocked Builder after
a new plan for that worktree supersedes its assignment. It cannot approve
gates, operate unrelated terminals or execute shell text from a request.

Herdr workers keep their Advisor parent with `--no-notify`. This stops
delayed activity messages from entering the Advisor prompt. DSQ still
checks the worker, the current assignment and its receipt.

- The managed Codex Advisor starts in its private request directory.
  DSQ does not add the worktree, response or ledger as writable roots.
  The `coordinate` client waits on the same request through completion.
- Claude Code, Copilot and agy get exact write access to the request and
  read access to the response when their native file rules are available.
  The same view runs the serial plan and handles in-scope repairs.
  Strict rules, unsupported paths and CLI trust decisions still apply.
- Windows, custom adapters and existing processes retain their original
  command path. A session already running keeps its pinned build.

For agy, [session settings](https://antigravity.google/docs/cli/settings/) replace permission lists.
Advisor and Builder keep existing allows and add the exact role files.
The [Reviewer](#when-can-a-reviewer-submit-without-a-prompt) gets only the
submission and input rules. All three preserve denies. When merging local
rules, DSQ passes a private settings file by path and removes it when the
provider is retired. If file settings are unsupported, or you configured
strict mode or explicit Ask rules, DSQ leaves the CLI policy alone.

Preflight reports `advisorDraftAccess: managed` when a writable view can
save drafts. Access from the model itself remains unverified until use.
Custom tools receive role
guidance through `{PROMPT}` and use their own flags.

### What protects the review workspace?

| Adapter | Declared isolation | Reviewer launch behavior |
| --- | --- | --- |
| `agy` | `soft-policy` | Requires plan mode. Requests exact file permissions when supported. |
| `codex` | `os-sandbox` | Passes `-C` with the report directory, requests workspace writes and disables sandbox network access. |
| `claude` | `tool-policy` | Requests reads, specific Git commands and an [Edit rule](https://code.claude.com/docs/en/permissions#read-and-edit) for edits and writes to the submission file. Disallows NotebookEdit. |
| `copilot` | `tool-policy` | Requests `read` for the instance's input and `write` for its submission file without adding a trusted directory. |
| `custom` | `prompt-only` | Relies on the supplied tool and role instructions. |

New [Codex](https://developers.openai.com/codex/cli/reference/) Builders,
Reviewers and Advisors with a coordination channel use `-a never`.
Authorized coordination runs through the view. Advisor launches without
a channel retain `on-request`. Provider policies still apply.

Claude Code and Copilot Reviewers return a receipt in their own terminal.
DeltaSquad no longer preauthorizes reading or sending to another terminal
for these roles. When the requested grants change, recover outstanding
tasks by their original UUID before starting a fresh Reviewer.

### When can a Reviewer submit without a prompt?

Use the normal `reports/round-<N>-r<slot>.md` path in the handoff. If the
launch contract specifies a submission file, the Reviewer writes only
that file. DeltaSquad checks the receipt and report before publishing a
separate copy. The next round reuses the same process and submission file.
If a directory alias or special character prevents an exact rule, these
adapters omit the file grant. They never substitute a directory wildcard.
Copilot may still ask about paths outside the project. Its
[`--add-dir` option](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference)
also trusts skills and agents, so DeltaSquad leaves it off.

Changing the model or installing a CLI update does not by itself disable
submission. For `agy`, a new Reviewer checks `--help` for plan mode and
[`--settings`](https://antigravity.google/docs/settings/?tab=cli).
The session rule replaces this process's allow list with `read_file` for
its input and `write_file` for its submission. It grants no shell commands.
The CLI must support plan mode even when the optional session rule is unavailable.

DeltaSquad omits the rule if it cannot verify support, read the policy
or express one unambiguous path. This includes explicit CLI `ask` rules,
strict mode and drive-qualified paths because
[agy drops the drive letter](https://antigravity.google/docs/permissions/?tab=cli).
DeltaSquad never saves settings in a provider directory.
Project trust, account access and human approvals remain separate.

These settings describe launch requests. The installed CLI, account,
organization policy and operating system determine actual access. Plan
mode and tool rules may still prompt for input. A directory grant does
not restrict writes to a single report. Test the intended boundary in a
disposable workspace before relying on it.

The [launcher](../src/session/providers.ts) uses the working directory
validated by the [registry](../src/adapters/agent/index.ts). Builders work in the
approved worktree. On macOS and Linux a new managed Codex Builder opens
an empty private directory under `scratch/<instance>` and receives the
worktree via `--add-dir`. It reads project guidance from
`DELTASQUAD_PROJECT_DIR` and runs project commands there. The Builder
contract limits edits to the handed-off files within this writable tree.
DSQ checks for out-of-scope changes before verification and delivery. DSQ never
marks the repository trusted or accepts a CLI prompt on the user's behalf.
For a Codex Reviewer both the process directory and
`-C` point to the session's `reports/` directory. `DELTASQUAD_PROJECT_DIR`
still identifies the worktree to read. Other built-ins start the Reviewer
in the worktree.

## Register a CLI without changing the source

If your interactive tool accepts `my-agent --model NAME --prompt TEXT`,
save the following as `<configDir>/adapters/my-agent.json`. See
[configuration paths](configuration.md#locate-settings-and-state).
Replace the executable and options with those your tool supports.

```json
{
  "version": 1,
  "id": "my-agent",
  "displayName": "My Agent",
  "familyHint": "multi",
  "isolation": "prompt-only",
  "binary": "my-agent",
  "install": {
    "kind": "manual",
    "hint": "Install my-agent and add it to PATH.",
    "login": "Sign in through my-agent."
  },
  "models": ["example-model"],
  "argv": {
    "base": ["my-agent"],
    "modelFlag": "--model",
    "advisor": ["--prompt", "{PROMPT}"],
    "builder": ["--prompt", "{PROMPT}"],
    "reviewer": ["--prompt", "{PROMPT}"]
  }
}
```

Run `dsq setup`, select **Custom per-role**, then choose **My Agent**.
Run `dsq doctor` to inspect the configuration and any loading errors.
Before using real project data, try a [small assignment](workflow.md).
Workers must stay interactive, wait for dispatch and return a matching
`DSQ_RESULT`. Test report writing separately for the Reviewer.

### Manifest rules

- Use a unique ID starting with a lowercase letter, followed by lowercase
  letters, digits or hyphens. Built-in IDs are reserved. The registry loads
  JSON files in filename order and reports duplicates and malformed entries.
- `binary` is an executable name without a path. It must match the first
  item in `argv.base`. When both `modelFlag` and a model are set, the adapter
  appends that pair before the role's arguments. A read-only request
  selects `argv.readonly` instead of the role's arguments.
- Use `advisor`, `builder` and `reviewer` for role-specific arrays. The only
  other supported `argv` keys are `base`, `modelFlag` and `readonly`.
- Each array item is one literal argument. Placeholders are `{PROMPT}`,
  `{MODEL}`, `{CWD}`, `{WORKSPACE_DIR}`, `{SESSION_DIR}` and `{REPORT_DIR}`.
  DeltaSquad substitutes values within each argument and uses `shell: false`.
- `install.kind` accepts `manual` or `npm`. The latter requires a valid
  `install.package`. Optional `install.minimumNode` is an integer of at
  least 20 and `install.docs` must be an HTTPS URL.

**Review manifests before enabling them.** The registry loads data only,
but setup can install the named npm package and both setup and doctor can
execute the selected binary with optional `auth.args`. Use a read-only
status command. DeltaSquad cannot verify its side effects. A successful
probe yields `verified`. Exit code 1 with output matching
`auth.requiredPattern` yields `required`. All other outcomes, including
an omitted probe, yield `unknown`.

## Develop a built-in adapter

Use the [AgentDriver interface](../src/core/ports/agent.ts) when a CLI requires custom
model discovery, authentication handling or argument translation.
Implement it under `src/adapters/agent/` and add it to the
[registry](../src/adapters/agent/index.ts). Keep vendor logic there and reusable
role combinations in [presets](../assets/presets/). The `build` method
returns arguments, a working directory and environment data. A built-in that
launches a Reviewer in the report directory declares `reviewerCwd: 'report_dir'`.
When adding tool grants, reuse `toolPolicy(request)` in
`build` so the same arguments identify which process can be reused.
Implement `canUseRoleFiles(dir, env, role)` to check paths and optional
CLI capabilities at launch. Translate the coordinator's [role files](../src/adapters/agent/shared/permissions.ts)
to exact rules. Omit the grant if the CLI cannot express its scope.
Use `modelCatalog` only for bounded discovery and return an unknown result
when access cannot be determined. Leave process launch and orchestration
to the coordinator.

Cover each role, literal argument handling, authentication outcomes and
isolation limits in [adapter tests](../tests/adapters.test.ts). See
[Troubleshooting](troubleshooting.md) for runtime failures.
