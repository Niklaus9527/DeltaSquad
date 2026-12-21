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

Use Node.js 24+ and npm. From the repository root, run these commands.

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
argument construction under `src/adapters/agent/`. A single CLI may offer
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

To require both real Core and the Codex sandbox on a supported host, run
`npm test -- --real-core`. This form also works as a trusted local check
without putting environment assignments in the plan.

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
- Run `node tests/upgrade-continuity.mjs` after building to test two offline
  npm packages on a private Core. The test holds an assignment and a Gate
  open across an update, checks worktree exclusion and recovers the original
  receipt. The TUI and GUI tests also install an update with live views.
  The test packages use scripted roles and a local release fixture.
- For a local packaging check, run `node tests/package-smoke.mjs --roundtrip`
  after building. It packs once, installs into a temporary prefix, exercises
  both commands and setup, then removes its files even on failure. Installation
  needs access to npm.

To retain the archive, both generated installers and `SHA256SUMS`, set `OUT`
to an absolute, empty directory outside the repository. Verify that same
candidate and exercise the platform installer with these commands.

```sh
node tests/package-smoke.mjs --pack "$OUT"
DSQ_QA_ARTIFACT_DIR="$OUT" npm run qa -- release
```

[PR checks](.github/workflows/pr.yml) run on Ubuntu and Windows with Node 24.
Each builds and runs the compiled suite once. Ubuntu also checks types,
requires real Herdr Core and exercises an in-flight update and the TUI. New pushes cancel older runs
of the same PR. Test macOS-specific changes on a Mac before merging.

## Submit for review

Include the problem, scope, user-visible effect and any migration steps.
List the commands you ran with pass, fail and skip counts. Identify any
checks you could not run, their blockers and remaining risks. For a change
to terminal behavior, a redacted transcript helps reviewers reproduce it.

Request independent review once the change is ready. Resolve findings and
wait for both checks on the current revision. If the base changed, update
the branch and recheck before squashing into `main`. Pushes to `main` do
not repeat the PR checks.

## Verify a release

The [session protocol marker](assets/session-protocol-v1.json) covers
runtime and configuration formats, worktree locks, the pinned CLI entry
points, role contracts and decision semantics. Change the marker filename
and version together when concurrent use with an earlier build would be
unsafe. Keep exactly one marker in the archive. Verify that an incompatible
update defers while any session needs the earlier protocol.

Run [Release checks](.github/workflows/ci.yml) on the reviewed `main` commit
with `gh workflow run ci.yml --ref main`. Ubuntu builds and tests one archive.
Windows downloads that archive and exercises the PowerShell installer.
Other refs produce a `preview-package` for rehearsals only.

On a trusted Mac with Node 24+, GitHub CLI, `hc` and `herdr`, check out the
exact release commit in a clean working tree. Set `RUN_ID` to the successful
run's numeric ID. Verify the downloaded files and run the Mac checks locally.

```sh
(
  set -eu
  node -e '
    console.log(process.platform, process.arch, process.version)
    if (process.platform !== "darwin" || parseInt(process.versions.node) < 24) process.exit(1)
  '
  repo=Niklaus9527/DeltaSquad
  sha=$(gh api "repos/$repo/actions/runs/${RUN_ID:?Set RUN_ID}" --jq '
    select(.path == ".github/workflows/ci.yml" and .event == "workflow_dispatch"
      and .head_branch == "main" and .conclusion == "success") | .head_sha')
  test "$sha" = "$(git rev-parse HEAD)"
  test -z "$(git status --porcelain)"
  out=$(mktemp -d)
  echo "Run $RUN_ID at $sha in $out"
  gh run download "$RUN_ID" -R "$repo" -n candidate-package -D "$out"
  DSQ_QA_ARTIFACT_DIR="$out" npm run qa -- release
  npm ci
  npm run build
  node node_modules/typescript/lib/tsc.js -p tsconfig.test.json
  DELTASQUAD_REQUIRE_REAL_HC=1 node --test .test-dist/tests/hc-e2e.test.js \
    .test-dist/tests/herdr.test.js .test-dist/tests/verification.test.js
  npm run qa -- tui
)
```

Record the run ID, commit, package SHA-256 and Mac results. Tag that commit
and publish the verified files from the printed directory only after all
three platforms pass. A new release commit or package needs fresh checks.
Tagging and publication remain separate maintainer actions.
