# Troubleshooting & Clean Uninstall

## Quick Diagnostics
Always start by running:
```bash
deltasquad doctor
deltasquad models
hc ls
```

---

## Common Issues & Fixes

### 1. `hc wait coder` hangs or misses completion
* **Cause:** Worker CLI state hooks are not registered with Herdr.
* **Fix:** Run `herdr integration install codex` (and/or `herdr integration install claude` if using Claude Code workers), then verify with `herdr integration status`.

### 2. A worker is stuck waiting for permission (`blocked`)
* **Fix:** Attach directly to the worker terminal, approve or guide it, then detach with **`Ctrl+\`** (note: `Ctrl+b q` detaches the outer `herdr` TUI, whereas `Ctrl+\` detaches `hc attach`):
  ```bash
  hc attach coder
  # or
  hc attach reviewer
  ```
* To inspect recent output without attaching:
  ```bash
  hc read --lines 100 coder
  ```

### 3. Model ID error after provider updates
* **Antigravity (`agy`):**
  ```bash
  agy models
  ```
* **Codex (`codex`):**
  ```bash
  grep -E '"(slug|id)"' ~/.codex/models_cache.json
  # or bundled catalog:
  codex debug models --bundled
  ```
* **Claude Code (`claude`):** Launch `claude` and run `/model` (standard IDs: `claude-opus-5-5`, `claude-sonnet-5-5`).
* Update `deltasquad.env` (or `deltasquad.local.env`) and re-run `./scripts/setup.sh --yes`.

### 4. Codex startup flags or prompts

DeltaSquad uses runtime flags, not `--profile` or generated TOML files. Every
role gets `--no-daemon`, explicit sandbox/approval flags, disabled startup update
checks, and developer instructions. There is no `>= 0.134.0` profile requirement.
Check `codex --help` for supported flags if your distribution rejects one.
Inspect `hc read --lines 100 <worker>` at startup or when blocked; a folder-trust
dialog can require `hc keys <worker> enter` after checking the workspace path.
Do not poll in a loop; use `hc wait` after ensuring state hooks are configured.

### 5. Tasks accidentally sent to an older project directory
* **Fix:** Always run `deltasquad start --reset` when switching repositories or starting a new feature branch.

### 6. Opening `herdr-reviewr` manually for Gate 3
```bash
herdr plugin action invoke open --plugin persiyanov.reviewr
```

---

## Clean Uninstall
DeltaSquad is completely reversible and never deletes your CLI binaries or subscription credentials:

```bash
cd ~/deltasquad
deltasquad stop || true
./scripts/uninstall.sh
```

This removes `~/.local/bin/deltasquad`, `~/.local/bin/dsq`, `~/.config/deltasquad/` (`active.env`, `roles`, `rules`, workflow template links, and session Antigravity settings). Both setup and uninstall leave `~/.gemini/`, `~/.codex/`, `~/.claude/`, and `~/.config/herdr/` completely untouched, including legacy profiles, skill links, current settings, and backups. Unrelated files and project workflow artifacts are preserved.

## Sessions and configuration confusion

Run `dsq status [dir]` for mode, project rules, gate artifacts, latest review
verdict, and live workers. Use its worker names for `hc read` / `hc attach`;
`--session feat1` or `DELTASQUAD_SESSION=feat1` selects scoped names. Stop/status
otherwise read `.workflow/.workers`; `--session ''` explicitly chooses legacy
names. Reset only the intended session when changing project/task/model.

`dsq models` shows tool-level active.env, not project `.deltasquad.env`.
Rerun setup to apply changes to defaults/local files when active.env exists;
without it runtime falls back to `deltasquad.env` + `deltasquad.local.env`.
Start flags and `DELTASQUAD_*` role environment variables override tool selection.
Project `.deltasquad.env` controls rules/tests/conventions independently.

For a custom Lead without `{PROMPT}`, configure the CLI or wrapper to read the
file named by `DELTASQUAD_ROLE_CONTRACT`, or add a prompt argument containing
`{PROMPT}`. Custom isolation is prompt-only. Claude/agy policy isolation is
soft; neither is equivalent to Codex's read-only filesystem sandbox.

## Manual legacy cleanup

For installations predating this baseline, inspect these paths yourself:

- `~/.gemini/config/skills/deltasquad-lead`
- `~/.codex/skills/deltasquad-lead` and `~/.claude/skills/deltasquad-lead`
- `~/.codex/{lead,coder,reviewer}.config.toml`
- `~/.gemini/antigravity-cli/settings.json.deltasquad.bak`

Back up current files before making changes. Remove a profile or skill link only
when you have confirmed that the old DeltaSquad installation created it and it
contains no user changes. Compare a legacy settings backup with the current
settings.json and merge wanted settings manually; do not overwrite the current
file merely because a backup exists. Setup/uninstall deliberately perform none
of these actions and leave both versions untouched.

## Optional Herdr sidebar and live badges

Plain-terminal `dsq start` works with hc alone. It never opens the Herdr TUI;
launch `herdr` yourself if you want sidebar tabs. Missing Herdr is only a doctor
warning. Inside Herdr, check that `HERDR_ENV=1` and workspace/pane IDs are set,
and that neither `--no-panes` nor `DELTASQUAD_HERDR_PANES=0` disables mounting.

`dsq status` displays recorded Lead/Coder/Reviewer tab/pane IDs and whether the
viewers are mounted, closed, or unavailable. A repeated start reuses surviving
viewers and recreates manually closed ones. `start --reset` / `stop` closes the
recorded viewers and clears Lead metadata; socket errors warn and can require
manually closing tabs. The worker itself remains controlled by hc.

Live badges follow hc events: done maps to idle, error maps to unknown. Check
worker state hooks if badges remain idle. A detached viewer stops its listener
and releases its pane identity; closing a viewer does not stop the worker.
UI ownership state lives under `~/.config/deltasquad/herdr-panes/`, indexed by
canonical project path, session, and exact `HERDR_SOCKET_PATH`. `dsq status` displays that record's path.
Workspace `.workflow/.herdr-panes` files, including legacy ones, are ignored;
copying IDs into them cannot authorize closing tabs. Records are read as KV
data, never sourced or evaluated.

If status says unavailable or ownership unverified, inspect the real tab/pane
and retry `dsq stop` once the Herdr socket is available. Lookup errors never
cause recreation. Close errors retain the private record; successful partial
cleanup clears only those role IDs. A manually renamed tab or moved viewer requires
you to restore its expected tab label/association or close it yourself. Pane
labels are presentation only: a failed initial pane rename can retry safely,
using the immutable terminal identity, without queuing a duplicate attach
command. Run cleanup from the same socket context; without that identity,
DeltaSquad preserves the original server's records instead of guessing.
Teardown closes only the verified viewer pane, preserving user splits in the
same tab. Launch intent is committed before `pane run`; after an ambiguous
launch or later write failure, use `start --reset` instead of resending an
attach command into an interactive pane. Never
edit a record to target an unrelated tab. Uninstall removes private index files
without following redirects into `~/.config/herdr/` or provider directories.
The Lead rename helper retries registration for up to about five seconds;
long session agent names are normalized/truncated to fit Herdr's 32-character
limit, while tab labels retain the original session suffix.
