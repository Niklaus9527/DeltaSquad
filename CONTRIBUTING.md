# Contributing to DeltaSquad

For a first change, pick one observable behavior to improve and describe
how someone else can check it. A small documentation fix can go straight
to a pull request. For changes to approvals, storage, permissions or
compatibility, explain the proposed behavior and trade-offs before coding.

[Architecture](ARCHITECTURE.md) · [Repository conventions](AGENTS.md) · [User guide](README.md)

## Work on a short branch

Use a branch from the latest `main` in your clone or fork. Keep structural
changes separate from behavioral changes when they can be reviewed
independently. Open a draft PR against `main` for early feedback.

Use Node.js 20+ and npm. From the repository root, run these commands.

```sh
npm ci
npm run typecheck
npm run build
node dist/cli.js --version
node dist/cli.js --help
```

Use `node dist/cli.js` when testing the source build. A global `dsq` may
point to a different version. To coordinate a change with DeltaSquad itself,
use a separately installed release to run the team. Keep the test sessions,
state, configuration and Core socket separate from the coordinating process.

## Where changes belong

| Change | Start here |
| --- | --- |
| CLI commands, flags or output | [CLI](src/cli.ts), [decision commands](src/control/commands.ts) and [command reference](docs/cli.md) |
| Session lifecycle or role processes | [Session modules](src/session/), [coordinator](src/session.ts) and [session tests](tests/session.test.ts) |
| Assignment boundaries and replies | [Dispatch](src/dispatch.ts), [worktree reservations](src/scope.ts) and [receipts](src/receipts.ts) |
| Approval, candidate or review decisions | [Control modules](src/control/), [approval tests](tests/approvals.test.ts), [evidence tests](tests/evidence.test.ts) and [workflow](docs/workflow.md) |
| Another CLI or new preset | [Adapter guide](docs/adapters.md), [presets](assets/presets/) and [adapter tests](tests/adapters.test.ts) |
| Installation, model discovery or authentication | [Setup](src/setup.ts), [diagnostics](src/doctor.ts) and [configuration](docs/configuration.md) |

Keep modules focused on a responsibility. Share behavior through small
interfaces when real use cases need it. Keep vendor-specific probes and
argument construction under `src/adapters/`. A single CLI may offer
several providers, so test the effective role and model independently.

Keep the English and Chinese READMEs aligned on the main workflow, command
examples, limitations and release links. Use the focused guides for details.
Describe released behavior separately from proposed changes. Check examples
against the CLI and keep personal paths, credentials and private task logs
out of documentation and PRs.

## Verify the change

Run the type check and build above before the tests. Some tests execute
the built CLI. The last command below checks the CI packaging harness.

```sh
npm test
node --test tests/ci-smoke.test.mjs
```

For real Core verification, put a compatible `hc` from the
[tool manifest](assets/install/core.json) on PATH and run the same suite
with real Core required.

```sh
DELTASQUAD_REQUIRE_REAL_HC=1 npm test
```

In PowerShell, use a dedicated terminal for the check.

```powershell
$env:DELTASQUAD_REQUIRE_REAL_HC = "1"
npm test
```

- For bug fixes, reproduce the problem first and add a regression test.
  Exercise the actual orchestration logic. Substitute only external processes.
- Give real process tests their own socket, session, state and configuration.
  Clean up only resources owned by the test. Never operate on a user's active
  sessions or provider settings.
- Test failure and recovery paths as well as success. For changes to
  dispatch, check duplicate sends, isolation between tasks and what happens
  when the caller exits before a reply.
- For decision changes, cover a human confirmation, a stale request, a
  candidate changed after verification and a legacy session. Exercise
  `status --local` and `status --json` without a running Core. Keep signed-in
  status, model visibility and actual account access distinct in tests.
- For package changes, build once and use the same candidate for installation
  checks. Set `OUT` to a fresh, empty directory outside the repository.

```sh
node tests/package-smoke.mjs --pack "$OUT"
node tests/package-smoke.mjs "$OUT"
```

The pack step generates the npm archive, both platform installers and
`SHA256SUMS`. Installer files in `assets/install/` are templates.
[CI](.github/workflows/ci.yml) tests Linux, macOS and Windows on Node 20
and 24, checks installation on all three systems and exercises real Herdr
Core and the TUI on Linux.

## Submit for review

Include the problem, scope, user-visible effect and any migration steps.
List the commands you ran with pass, fail and skip counts. Identify any
checks you could not run, their blockers and remaining risks. For a change
to terminal behavior, a redacted transcript helps reviewers reproduce it.

Request independent review once the change is ready. Resolve findings,
verify the current revision and wait for CI before merging. Squash each
reviewed change into `main`. Version tags and releases are separate
maintainer actions.
