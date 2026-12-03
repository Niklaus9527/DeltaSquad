# Changelog

## [0.1.0] - 2026-12-03

Initial consolidated open-source baseline:

- Three-layer workflow: DeltaSquad → Herdr/`hc` → subscription Agent CLIs.
- Symmetrical Lead, Coder, and read-only Reviewer contracts under `roles/`,
  injected at launch; automatic turn-zero Lead preflight, three human gates,
  architecture/domain and test-quality audits, and a two-round review limit.
- Pluggable agy/codex/claude/custom adapters with validated 11-function contracts,
  explicit hard/soft/prompt Reviewer isolation, and quote-aware custom argv.
- Zero global CLI config pollution: session Antigravity settings, runtime Codex
  sandbox/developer flags (including `--no-daemon` and disabled startup updates),
  and appended Claude role prompts. Herdr hooks are user-managed.
- `deltasquad` / `dsq` start, stop, status, doctor, init, models, and version;
  optional session-scoped workers; single-git, multi-git, and non-git workspaces.
- Interactive and preset setup, self-contained runtime links under
  `~/.config/deltasquad/`, uninstall that preserves every provider file (including legacy artifacts),
  tool-level config snapshot/local fallback and per-run overrides.
- Optional Herdr sidebar auto-mount: three role identities, full-width Coder and
  Reviewer tabs, live hc event status sync, idempotent reuse/reset/stop cleanup,
  and `--no-panes` / environment opt-out, with no Herdr/provider configuration writes.
- Private per-workspace/session/socket Herdr ownership records with immutable
  terminal identity and live tab/pane verification before teardown, tri-state lookups and retryable cleanup failures.
- Verified viewer-pane cleanup preserves user-added split panes in the same tab.
- Recoverable pending viewers and durable pre-queue launch intent prevent
  duplicate attach commands after later write failures.
- One validating JSON parser with or without Python; event reader traps reap
  cooperative parser/reporter process groups and reap tracked children without
  signalling hc workers.
- Plain-terminal startup with hc alone, optional Herdr in doctor, and `-V` alias.
- Universal rule packs, private project conventions, workflow templates,
  Python sandbox demo, and sanitized sample review artifacts.
- T1–T14 smoke suite, strict macOS/Linux CI, security policy, contributor and PR
  guidance, bilingual README, and installation/project/remote documentation.
