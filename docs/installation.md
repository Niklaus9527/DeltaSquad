# Installation Guide (macOS & Linux)

DeltaSquad is **CLI-pluggable** — you only need to install the CLI tool(s) corresponding to the subscriptions you actually use (e.g., **Antigravity**, **Codex**, **Claude Code**, or any combination).

---

## Recommended Role & Model Presets

| Role | Default Recommendation | Alternative Recommendation | Focus |
| :--- | :--- | :--- | :--- |
| **Tech Lead** | `agy` · `Gemini 4 Neon (High)` | `claude` · `claude-opus-5-5` | Architecture design, spec boundaries & orchestration |
| **Coder** | `codex` · `gpt-6.1-sol` | `claude` · `claude-sonnet-5-5` | Fast, reliable multi-file coding & TDD execution |
| **Reviewer (Read-Only)** | `codex` · `gpt-6.1-terra` | `claude` · `claude-opus-5-5` *(or `codex` · `gpt-6-astra`)* | Deep bug detection, low false positives & test audit |

---

## Part 1: Install Core Runtime and Optional TUI

> **Which runtime tools are required?**
> Git, `hc`, and your chosen CLI binaries are required. `herdr` is optional.
> * **`herdr`** provides the multi-pane terminal workspace UI, remote SSH client (`herdr --remote`), and plugins like `herdr-reviewr`.
> * **`hc` (`herdr-core`)** is the headless background daemon (`hc run`, `hc send`, `hc wait`, `hc read`) that Tech Lead uses to orchestrate `coder` and `reviewer`.

```bash
# Required worker runtime (with Git and your selected agent CLIs)
curl -fsSL https://releases.herdr.dev/core/install.sh | sh

# Optional terminal UI / remote client
curl -fsSL https://herdr.dev/install.sh | sh

# Recommended: TUI git diff reviewer with inline comments back to your coding agent
herdr plugin install persiyanov/herdr-reviewr
```

---

## Part 2: Install Your Chosen AI Coding CLI(s)

Install **only the CLI(s)** you plan to assign to `lead`, `coder`, or `reviewer`:

### Option A: Google Antigravity CLI (`agy`) — *Default Tech Lead*
```bash
curl -fsSL https://antigravity.google/cli/install.sh | bash

# Launch and complete Google OAuth subscription sign-in
agy

# List exact available model names on your plan
agy models

# Register Antigravity CLI state-tracking hook with Herdr
herdr integration install antigravity-cli
```

### Option B: OpenAI Codex CLI (`codex`) — *Default Coder & Reviewer*
```bash
# Method 1: Official install script (Recommended — macOS & Linux)
curl -fsSL https://chatgpt.com/codex/install.sh | sh

# Method 2: Homebrew (macOS)
# brew install --cask codex

# Method 3: npm (requires Node.js; must include @openai/ scope)
# npm install -g @openai/codex

# Verify the CLI supports the runtime flags documented in adapters/README.md
codex --version

# Sign in with your ChatGPT / Codex subscription
codex

# Register Codex state-tracking hook with Herdr (required for accurate `hc wait`)
herdr integration install codex
```

### Option C: Anthropic Claude Code CLI (`claude`) — *Recommended Alternative for Lead / Coder / Reviewer*
```bash
# Method 1: Official native installer (Recommended — macOS & Linux)
curl -fsSL https://claude.ai/install.sh | bash

# Method 2: npm (requires Node.js 22+)
# npm install -g @anthropic-ai/claude-code

# Verify version (recommend >= 2.1.284 for Opus 5.5 & Sonnet 5.5 support)
claude --version

# Sign in with your Claude Pro / Max subscription (use /model inside to inspect models)
claude

# Register Claude Code state-tracking hook with Herdr (required for accurate `hc wait`)
herdr integration install claude
```

### Option D: Other Herdr-Supported CLIs (`opencode`, `cursor`, `pi`, `kimi`, `qwen`, `grok`, etc.)
Use the built-in `custom` passthrough adapter (select `Custom CLI & Model ID...` -> `custom` in `./scripts/setup.sh`) or contribute a dedicated adapter under [`adapters/`](../adapters/README.md).

---

## Part 3: Install DeltaSquad

### Path A: Interactive Arrow-Key Setup Wizard (Recommended)
Uses `↑`/`↓` arrow keys (no external dependencies) to choose each role's **CLI adapter + exact Model ID** with live input validation, links `roles/`, `rules/`, and workflow templates under `~/.config/deltasquad/`, installs both `deltasquad` and short alias **`dsq`**, and runs **`dsq doctor`**:

```bash
git clone https://github.com/Niklaus9527/DeltaSquad.git ~/deltasquad
cd ~/deltasquad
./scripts/setup.sh

# Ensure ~/.local/bin is in PATH (macOS: ~/.zshrc, Linux bash: ~/.bashrc)
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc
source ~/.zshrc
```

### Path B: Non-Interactive / Preset Install (Manual or Automated)
Skip prompts by passing `--yes` (uses `deltasquad.env`) or `--preset <file>` (Herdr hooks are always user-managed; `--no-hooks` remains a compatibility flag):

```bash
# Default preset (agy Neon Lead + codex 6.1-sol Coder + codex 6.1-terra Reviewer)
./scripts/setup.sh --preset presets/agy-codex.env

# Claude Opus 5.5 Lead + Codex Coder/Reviewer
./scripts/setup.sh --preset presets/claude-codex.env

# Triple-vendor: Neon Lead + Claude Sonnet 5.5 Coder + Codex Terra Reviewer
./scripts/setup.sh --preset presets/triple-vendor.env

# Pure Claude Code subscription
./scripts/setup.sh --preset presets/claude-only.env
```

---

## Part 4: Verify Installation

```bash
deltasquad doctor
deltasquad models
```

`deltasquad doctor` dynamically checks **only** the CLI binaries, Herdr integration hooks, and role configs required by your selected adapters.

## v0.1.0 configuration and footprint

Setup never changes global CLI settings, skills, profiles, or Herdr configuration.
The hook commands above are explicit user actions, separate from DeltaSquad
setup. Use `--no-doctor` to skip read-only diagnostics in an automated install.
No external runtime libraries are required; Bash 3.2+, Git, hc, and your selected
agent CLIs provide the runtime; Herdr TUI is optional. Python 3 and ShellCheck are development checks.

Setup reads `deltasquad.env` plus optional `deltasquad.local.env`; `--preset`
selects defaults + that preset instead of local overrides. It writes a resolved
`~/.config/deltasquad/active.env` snapshot. At launch, start flags override
`DELTASQUAD_*` role environment variables, which override that snapshot. If no
snapshot exists, runtime falls back to defaults + local overrides. Rerun setup
after editing tool config; use `dsq models` to see the actual selection.

The optional project `.deltasquad.env` created by `dsq init` controls rule packs,
verification commands, and conventions. It is not the tool-level model config.

```bash
dsq start --reset --session feat1 /path/to/project
dsq status /path/to/project
dsq stop /path/to/project
```

Status/stop use `.workflow/.workers` by default; explicit `--session` or
`DELTASQUAD_SESSION` selects a different scope. See [role contracts](../roles/README.md)
and [clean uninstall](troubleshooting.md).

## Optional sidebar auto-mount

Run `dsq start` directly in a plain terminal: it requires no TUI and never
launches one. Inside Herdr, `HERDR_ENV=1`, `HERDR_WORKSPACE_ID`, and
`HERDR_PANE_ID` enable automatic Lead/Coder/Reviewer labels and two background
viewer tabs with `--no-focus`. The event-driven viewer helper streams hc status
into sidebar badges and keeps `hc attach` interactive. It releases pane agent
metadata and reaps the event listener when detached or closed; workers stay alive.

`--no-panes` or `DELTASQUAD_HERDR_PANES=0` disables mounting. Herdr UI errors
produce warnings without blocking Lead. `dsq doctor` warns if the optional TUI
is absent. `dsq status` reads user-owned `~/.config/deltasquad/herdr-panes/` records,
showing verified, closed, or unavailable/unverified viewers. Workspace UI records
are ignored. Stop/reset close only viewers whose live labels and tab/pane
associations and immutable terminal IDs still match the socket-bound private
ownership record, retaining failed cleanup
for retry. Uninstall removes only the DeltaSquad-owned ownership index.
The same `HERDR_SOCKET_PATH` context is required for UI cleanup; missing or
different socket identities cannot select another server's record. No global
CLI/Herdr configuration is changed. `dsq -V` is a version alias.
