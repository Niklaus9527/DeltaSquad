# Contributing to DeltaSquad

Changes should preserve DeltaSquad → Herdr/`hc` → Agent CLIs, macOS Bash 3.2+
and Linux GNU Bash compatibility, and zero global CLI configuration pollution.
Useful contributions include tested adapters/presets, portable shell fixes,
role contract improvements under `roles/`, and project rule packs.

Run from the repository root before opening a PR:

```bash
./tests/smoke.sh
shellcheck bin/deltasquad* scripts/*.sh adapters/*.sh lib/*.sh tests/*.sh
```

The smoke suite executes T1–T14 from the design: individual `/bin/bash -n`
checks, ShellCheck if installed locally, adapter isolation, quote-aware command
splitting, every role's actual argv, sessions, real multi-preset setup/uninstall
in temporary HOME, init/status in three workspace modes, config/version parity,
Python demo regression, optional-Herdr behavior, sidebar lifecycle, safe KV and
JSON parsing, role naming, event forwarding, and listener teardown. Core logic is never mocked. External hc/CLI boundaries use isolated test executables for the lifecycle
checks; DeltaSquad scripts and functions remain real. No provider sessions or
credentials are required. CI requires ShellCheck on
both Ubuntu and macOS and uses `/bin/bash` for the suite.

Adapters must implement the [11-function contract](adapters/README.md), inject
all three [role contracts](roles/README.md), accurately declare Reviewer
isolation, and leave all provider directories completely untouched during setup/uninstall. Do not introduce
`eval`, Bash 4-only features, mandatory runtime dependencies, or global skills,
profiles, hook installation, or CLI settings writes.

Never commit secrets, personal hosts/IPs, proxy URLs, credentials,
`deltasquad.local.env`, or real private `.workflow/` artifacts. Use sanitized
examples under `examples/`. The framework repository itself needs no project
`.deltasquad.env`; that optional file belongs in downstream workspaces.
See [SECURITY.md](SECURITY.md) for security boundaries and private reporting.
