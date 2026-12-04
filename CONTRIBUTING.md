# Contributing

Preserve DeltaSquad → Herdr/`hc` → Agent CLIs, Bash 3.2+ compatibility and
provider configuration isolation. Read [AGENTS.md](AGENTS.md),
[adapter contracts](adapters/README.md), [role contracts](roles/README.md) and
[SECURITY.md](SECURITY.md). Avoid runtime Python/Node/jq dependencies or eval.

Run from repository root:

```bash
shellcheck bin/deltasquad* scripts/*.sh adapters/*.sh lib/*.sh tests/*.sh
/bin/bash ./tests/smoke.sh
python3 -m unittest discover -s examples/sandbox-demo -v
```

The smoke runner executes four focused suites and T1–T15: syntax/lint, config,
worker IDs, tokenizer/escaping, selector traps, init, setup/uninstall, adapter
argv/isolation, permission union, run lifecycle, timing, locking/retention,
Herdr ownership and viewer process cleanup, plus documentation/demo parity.
Core logic executes directly. Only external hc, Herdr and agent CLIs use stubs.
All temporary HOME and fixtures are created within the checkout and cleaned.

Add meaningful happy/failure/boundary assertions for behavior changes. Preserve
safety/concurrency coverage. Never commit credentials, private workflow artifacts
or machine-specific config. Use sanitized examples. CI requires ShellCheck and
runs `/bin/bash` on Linux and macOS. Consult ROADMAP.md for future scope.
