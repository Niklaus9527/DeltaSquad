# Remote Devbox & Lid-Closed Background Execution

On macOS, closing a MacBook lid puts the CPU into deep sleep — **no local software can continue executing code while the OS is asleep**.

DeltaSquad solves this cleanly via two options:

---

## Option A: Remote Linux Devbox / Always-On Mac Mini (Recommended)

Run the repository, CLIs, and `herdr-core` (`hc`) on a remote always-on host, and connect from your MacBook using `herdr --remote`.

### 1. Configure Passwordless SSH (`~/.ssh/config` on macOS)
```sshconfig
Host devbox
  HostName <server-ip-or-hostname>
  User <username>
  IdentityFile ~/.ssh/id_ed25519
  ServerAliveInterval 30
  ServerAliveCountMax 3
```

### 2. Replicate DeltaSquad on the Remote Host
```bash
ssh devbox

# Install Herdr, hc, and the CLI(s) you selected (agy / codex / claude)
curl -fsSL https://herdr.dev/install.sh | sh
curl -fsSL https://releases.herdr.dev/core/install.sh | sh
herdr plugin install persiyanov/herdr-reviewr

# Install only the AI CLIs you plan to use on this host:
curl -fsSL https://chatgpt.com/codex/install.sh | sh        # if using codex
curl -fsSL https://antigravity.google/cli/install.sh | bash # if using agy
# curl -fsSL https://claude.ai/install.sh | bash            # if using claude

# Register Herdr state hooks for the CLI(s) you installed:
herdr integration install antigravity-cli
herdr integration install codex
# herdr integration install claude

# Clone and apply DeltaSquad (or use --preset presets/<name>.env)
git clone https://github.com/Niklaus9527/DeltaSquad.git ~/deltasquad
~/deltasquad/scripts/setup.sh

# Add ~/.local/bin to PATH (bash: ~/.bashrc, zsh: ~/.zshrc)
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.bashrc
source ~/.bashrc
deltasquad doctor
```

### 3. One-Time Headless OAuth Login for Subscriptions
If the remote Linux host has no local browser:
* **Device Code flow:** Open the printed URL in your MacBook browser and enter the one-time code.
* **Localhost callback flow:** Forward the OAuth callback port over SSH while signing in:
  ```bash
  ssh -L <PORT>:127.0.0.1:<PORT> devbox
  ```
Credentials persist on the remote host once authenticated.

### 4. Daily Lid-Closed Workflow
```bash
# 1. Connect from your MacBook (UI runs locally; agents run remotely)
herdr --remote devbox

# 2. Start your squad in the remote repo, approve Gate 1 & Gate 2
deltasquad start --reset

# 3. Detach (Ctrl+b q) and close your MacBook lid — remote hc keeps running!
# 4. Reconnect later with `herdr --remote devbox` and complete Gate 3 review.
```

---

## Option B: Local-Only MacBook Workaround (Zero Extra Hardware)

If you don't have a remote machine and only want your Mac to stay awake with the screen locked while plugged in:

```bash
# In a separate terminal before locking your screen (keep lid open)
caffeinate -is
```

Codex roles use session-only sandbox and approval flags from the adapter,
including `-a on-request`; there are no generated global profile templates to
edit. Keep an approval channel available for blocked workers. Setup leaves all
global CLI and Herdr config untouched; hook registration above is a separate
manual action. On the remote host use `dsq status` to read active worker names
and progress, or `dsq start --reset --session task1` for a separate worker scope.
