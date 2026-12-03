# DeltaSquad roadmap

## v0.1.0 — current baseline

- [x] Three-layer stack, pluggable agy/codex/claude/custom adapters.
- [x] Three injected role contracts, automatic Lead activation, three human gates.
- [x] Architecture/domain and test-quality audits, two-round circuit breaker.
- [x] Zero provider-directory mutation in setup and uninstall; manual legacy cleanup.
- [x] Interactive/preset setup, active config snapshot and runtime overrides.
- [x] Optional Herdr sidebar role tabs and live hc events; plain-terminal startup.
- [x] `dsq status`, optional `--session`, and all three workspace modes.
- [x] Rule packs, workflow templates, Python demo, and bilingual documentation.
- [x] T1–T14 smoke suite and strict ShellCheck/macOS/Linux CI.

## Future work

- [ ] More community-tested CLI adapters and language-specific project packs.
- [ ] First-class Git worktree creation and lifecycle management.
- [ ] Optional deterministic gate supervisor independent of model instructions.
- [ ] PR draft generation from workflow artifacts and optional run metrics.

Session suffixes already scope host-wide workers; worktree automation and a
multi-session workflow artifact store remain future work. Contributions should
preserve the current dependency direction and configuration footprint.
See [CONTRIBUTING.md](CONTRIBUTING.md).
