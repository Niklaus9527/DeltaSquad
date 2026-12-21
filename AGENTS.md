# DeltaSquad repository conventions

Use TypeScript 5, Node.js 24+, and ESM. Keep production code under `src/`.
Organize modules by responsibility, with no file or line quotas. Keep related
logic together and extract shared behavior behind small, testable interfaces.
Introduce a strategy or factory when it simplifies a real choice of behavior
or construction. Verify behavior with the approved test matrix and independent
review. Runtime dependencies are `commander` and `@clack/prompts`. Development
dependencies are `typescript`, `tsup`, and `@types/node`.

Keep decisions in `core/` free of CLI, I/O and implementation imports.
CLI and orchestration use the public entries in `adapters/agent/` and
`adapters/host/`. Agent drivers translate policy into argv. Hosts manage
processes, communication and views. Neither imports the other or calls
orchestration. Keep concrete vendor identifiers inside `src/adapters/`
and presets in assets.

All subprocesses use `shell: false`. Resolve supported Windows shims to their
executable targets; reject unsupported wrappers. Never evaluate metadata or
custom commands as shell code. Custom commands use literal tokenization.

Keep configuration under the OS user configuration directory and sessions under
the OS user state directory. Never create project `.workflow/` directories,
symlinks, or repository guidance during setup/start. Never modify provider
configuration directories. Preserve the active `.workflow/` and `LICENSE`.

Canonical roles are **α Advisor · β Builder · γ Reviewer → Δ DeltaSquad**.
Follow approved requirements, design, human Gates 1/2/3, and disjoint worker
scopes. Halt for an invariant audit at the second recurrence of a defect class.
After three automatic fix rounds with unresolved Blocker/Major findings, require
a Design & Root-Cause Retrospective. Never implicitly commit, push, or deploy.

Run `npm run typecheck`, `npm run build`, and `npm test` before delivery.
For required real-core verification run `DELTASQUAD_REQUIRE_REAL_HC=1 npm test`.
Execute core logic directly in tests; stub only external processes. Real process
tests must isolate their socket, session, state, and configuration, and clean up
only their own resources. Report exact pass/fail/skip counts and blockers.
