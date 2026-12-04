# Installation

Use macOS Bash 3.2+ or Linux GNU Bash. Install Git, `shasum` or `sha256sum`,
Herdr Core (`hc`) and the agent CLIs you select. Herdr's sidebar UI is optional.
Sign in to each CLI yourself before launching a squad. Adapter installation
hints and model lookup commands are available through `dsq models`.

```bash
git clone https://github.com/Niklaus9527/DeltaSquad.git
cd DeltaSquad
./scripts/setup.sh
export PATH="$HOME/.local/bin:$PATH"
dsq doctor
```

`dsq` also has the full alias `deltasquad`. Setup offers a CLI/model wizard in
a TTY, `--yes` for repository defaults or `--preset presets/<name>.env`.
`--no-doctor` skips the final diagnostics. Setup can be repeated safely.

```bash
./scripts/setup.sh --preset presets/claude-codex.env
./scripts/setup.sh --yes --no-doctor
```

Machine configuration lives only in `~/.config/deltasquad/active.env`.
Repository deltasquad.env and presets are read-only inputs. Runtime role flags
win over `DELTASQUAD_<ROLE>_{CLI,MODEL}`, which wins over active.env, then defaults.

Setup links roles/templates under `~/.config/deltasquad/`, renders session-only
Antigravity permissions when selected, and links commands in `~/.local/bin/`.
It never writes provider directories or repository agent guidance. Inspect
trusted executable config/preset files before loading them.

For optional Herdr state integrations, run the matching `herdr integration
install <name>` yourself. Names are in [adapters](../adapters/README.md).
Hook absence is a diagnostic warning, not a worker runtime failure.

Try [quickstart](quickstart.md). To uninstall, run `./scripts/uninstall.sh`;
provider credentials/configuration and project archives remain untouched.
