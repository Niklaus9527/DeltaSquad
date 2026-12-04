#!/bin/bash
# shellcheck source=tests/helpers.sh
source "$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)/helpers.sh"


scripts=(bin/deltasquad* scripts/*.sh adapters/*.sh lib/*.sh tests/*.sh)
for file in "${scripts[@]}"; do /bin/bash -n "$file"; done
echo 'PASS T1: all scripts parsed individually by /bin/bash'
if command -v shellcheck >/dev/null 2>&1; then
  shellcheck "${scripts[@]}"
  echo 'PASS T1: ShellCheck (zero warnings)'
else
  fail 'T1: ShellCheck is required'
fi

split_eq 'opencode --model neon' opencode --model neon
split_eq 'opencode --model "Gemini 4 Neon"' opencode --model 'Gemini 4 Neon'
split_eq "opencode --model 'Gemini 4 Neon'" opencode --model 'Gemini 4 Neon'
split_eq 'opencode Gemini\ 4\ Neon' opencode 'Gemini 4 Neon'
split_eq ''
split_eq $' \t\n'
split_eq "cmd \"\" '' x\"y\"z" cmd '' '' xyz
# Literal shell syntax is untrusted test data and must not expand.
# shellcheck disable=SC2016
split_eq 'cmd "a\"b\\c\$d\q"' cmd 'a"b\c$d\q'
# Literal shell syntax is untrusted test data and must not expand.
# shellcheck disable=SC2016
split_eq 'cmd $(touch sentinel) * ; $HOME' cmd '$(touch' 'sentinel)' '*' ';' '$HOME'
[ ! -e sentinel ]
reject ds_split_cmd 'cmd "unterminated'
eq "${#DS_SPLIT_OUT[@]}" 0
reject ds_split_cmd "cmd 'unterminated"
eq "${#DS_SPLIT_OUT[@]}" 0
reject ds_split_cmd "cmd trailing\\"
eq "${#DS_SPLIT_OUT[@]}" 0
lead_prompt="$(ds_role_instructions lead builder-policy auditor-policy)"
contains "$lead_prompt" 'three-round review limit'
contains "$lead_prompt" 'Design & Root-Cause Retrospective'
contains "$lead_prompt" '01-requirements.md'
contains "$lead_prompt" '02-design.md'
echo 'PASS T4: quote-aware splitting, no evaluation, invalid input, and three-round Lead retrospective policy'

mkdir -p "$TEST_TMP/a/same" "$TEST_TMP/b/same"
first_scope="$(ds_workspace_id "$TEST_TMP/a/same")"
second_scope="$(ds_workspace_id "$TEST_TMP/b/same")"
[ "$first_scope" != "$second_scope" ]
[[ "$first_scope" =~ ^[0-9a-f]{6}$ ]]
ln -s "$TEST_TMP/a/same" "$TEST_TMP/alias"
eq "$(ds_workspace_id "$TEST_TMP/alias")" "$first_scope"
for role in lead builder auditor; do eq "$(ds_worker_name "$role" "$first_scope")" "$role-$first_scope"; done
for bad in '' abc 'a/b' deadBEEF; do reject ds_worker_name builder "$bad"; done
main_tree="$TEST_TMP/git-main/same"; linked_tree="$TEST_TMP/git-linked/same"
mkdir -p "$(dirname "$main_tree")" "$(dirname "$linked_tree")"
git clone -q --shared "$ROOT_DIR" "$main_tree"
git -C "$main_tree" worktree add --detach "$linked_tree" >/dev/null
ds_resolve_workers "$main_tree"
main_builder="$BUILDER_WORKER"
ds_resolve_workers "$linked_tree"
[ "$BUILDER_WORKER" != "$main_builder" ]
eq "$BUILDER_WORKER" "builder-$(ds_workspace_id "$linked_tree")"
mkdir -p "$linked_tree/.workflow"
printf 'BUILDER_WORKER=%s\nAUDITOR_WORKER=%s\n' "$BUILDER_WORKER" "$AUDITOR_WORKER" > "$linked_tree/.workflow/.workers"
ds_resolve_workers "$linked_tree"
cp "$linked_tree/.workflow/.workers" "$TEST_TMP/valid-workers"
for bad in 'BUILDER_WORKER=builder
AUDITOR_WORKER=auditor' 'BUILDER_WORKER=builder-old-deadbe
AUDITOR_WORKER=auditor-old-deadbe' 'BUILDER_WORKER=builder-ffffff
AUDITOR_WORKER=auditor-ffffff' 'NOPE=value' 'BUILDER_WORKER=a
BUILDER_WORKER=b'; do
  printf '%b\n' "$bad" > "$linked_tree/.workflow/.workers"
  reject ds_resolve_workers "$linked_tree"
done
cp "$TEST_TMP/valid-workers" "$linked_tree/.workflow/.workers"
cp -R "$linked_tree/.workflow" "$TEST_TMP/b/same/"
reject ds_resolve_workers "$TEST_TMP/b/same"
echo 'PASS T3: deterministic six-hex worker IDs, symlink aliases, Git worktrees and inert fail-closed records'
for preset in "$ROOT_DIR"/presets/*.env; do
  /bin/bash scripts/setup.sh --preset "$preset" --no-doctor > "$TEST_TMP/setup.log"
  test -f "$HOME/.config/deltasquad/active.env"
  for resource in roles templates/workflow; do test -L "$HOME/.config/deltasquad/$resource"; test -d "$HOME/.config/deltasquad/$resource"; done
  test -L "$HOME/.local/bin/dsq"
  "$HOME/.local/bin/dsq" models > "$TEST_TMP/models.log"
  if grep -q '^LEAD_CLI="agy"' "$preset"; then
    test -f "$HOME/.config/deltasquad/agy-lead.settings.json"
    python3 - "$HOME/.config/deltasquad/agy-lead.settings.json" <<'PY'
import json, sys
settings = json.load(open(sys.argv[1]))
assert 'command(dsq)' in settings['permissions']['allow']
assert 'command(diff)' in settings['permissions']['allow']
assert settings['permissions']['allow'][:2] == ['user allow','command(dsq)']
assert settings['permissions']['allow'].count('user allow') == 1
assert 'quote " 中文\nline' in settings['permissions']['allow']
assert settings['permissions']['deny'][:2] == ['user deny','command(rm -rf)']
for cmd in ('status','diff','log','show','branch'):
    assert 'command(git -C * '+cmd+'*)' in settings['permissions']['allow']
PY
  fi
  snapshot > "$TEST_TMP/global.after"
  diff -u "$TEST_TMP/global.before" "$TEST_TMP/global.after"
  /bin/bash scripts/uninstall.sh > "$TEST_TMP/uninstall.log"
  test ! -e "$HOME/.config/deltasquad"
  test ! -L "$HOME/.local/bin/dsq"; test ! -L "$HOME/.local/bin/deltasquad"
  snapshot > "$TEST_TMP/global.after"
  diff -u "$TEST_TMP/global.before" "$TEST_TMP/global.after"
done
# Exercise --yes and repeat setup against real source copied to an isolated
# checkout, so a developer's private deltasquad.local.env is never sourced.
fixture="$TEST_TMP/checkout with spaces"
mkdir -p "$fixture"
fixture="$(cd "$fixture" && pwd -P)"
cp -R scripts lib adapters bin roles templates "$fixture/"
cp deltasquad.env "$fixture/"
printf 'LEAD_MODEL="fixture local override"\n' > "$fixture/deltasquad.local.env"
for attempt in 1 2; do
  /bin/bash "$fixture/scripts/setup.sh" --yes --no-doctor > "$TEST_TMP/setup-$attempt.log"
  grep -Fq 'LEAD_MODEL=Gemini\ 4\ Neon\ \(High\)' "$HOME/.config/deltasquad/active.env"
  test "$(readlink "$HOME/.config/deltasquad/roles")" = "$fixture/roles"
done
mkdir -p "$HOME/.config/deltasquad/herdr-panes"
printf 'private ownership fixture\n' > "$HOME/.config/deltasquad/herdr-panes/example.env"
printf 'incomplete atomic write fixture\n' > "$HOME/.config/deltasquad/herdr-panes/.record.example"
/bin/bash "$fixture/scripts/uninstall.sh" > "$TEST_TMP/uninstall.log"
test ! -e "$HOME/.config/deltasquad"
snapshot > "$TEST_TMP/global.after"
diff -u "$TEST_TMP/global.before" "$TEST_TMP/global.after"
# Idempotent uninstall must preserve legacy files and a direct skill symlink too.
/bin/bash scripts/uninstall.sh > "$TEST_TMP/uninstall.log"
snapshot > "$TEST_TMP/global.after"
diff -u "$TEST_TMP/global.before" "$TEST_TMP/global.after"
# Uninstall must unlink a redirected private directory without following it.
mkdir -p "$HOME/.config/deltasquad"
ln -s "$HOME/.codex" "$HOME/.config/deltasquad/herdr-panes"
/bin/bash scripts/uninstall.sh > "$TEST_TMP/uninstall-link.log"
test ! -L "$HOME/.config/deltasquad/herdr-panes"
snapshot > "$TEST_TMP/global.after"
diff -u "$TEST_TMP/global.before" "$TEST_TMP/global.after"
echo 'PASS T7: all presets and repeated setup/uninstall preserve every provider file/link and metadata'
# Each config starts with all six variables unset, so missing keys fail under
# nounset rather than inheriting a value from another file or the parent shell.
(
  unset LEAD_CLI LEAD_MODEL BUILDER_CLI BUILDER_MODEL AUDITOR_CLI AUDITOR_MODEL
  # shellcheck source=/dev/null
  source "$ROOT_DIR/deltasquad.env"
  # Config is sourced above; assignments are intentionally unset before loading.
  # shellcheck disable=SC2153
  ds_write_env_file "$TEST_TMP/default.env" '' "$LEAD_CLI" "$LEAD_MODEL" "$BUILDER_CLI" "$BUILDER_MODEL" "$AUDITOR_CLI" "$AUDITOR_MODEL"
)
(
  unset LEAD_CLI LEAD_MODEL BUILDER_CLI BUILDER_MODEL AUDITOR_CLI AUDITOR_MODEL
  # shellcheck source=/dev/null
  source "$ROOT_DIR/presets/agy-codex.env"
  ds_write_env_file "$TEST_TMP/preset.env" '' "$LEAD_CLI" "$LEAD_MODEL" "$BUILDER_CLI" "$BUILDER_MODEL" "$AUDITOR_CLI" "$AUDITOR_MODEL"
)
cmp "$TEST_TMP/default.env" "$TEST_TMP/preset.env"
eq "$(bin/deltasquad version)" 'dsq 0.1.0'
# Real config precedence without reading the developer's local overrides.
mkdir -p "$TEST_TMP/config-root"
cp deltasquad.env "$TEST_TMP/config-root/deltasquad.env"
printf 'LEAD_MODEL="local override"\n' > "$TEST_TMP/config-root/deltasquad.local.env"
ds_load_active_config "$TEST_TMP/config-root"
eq "$LEAD_MODEL" 'Gemini 4 Neon (High)'
ds_remove_path "$(ds_active_config_path)" > /dev/null
ds_load_active_config "$TEST_TMP/config-root"
eq "$LEAD_MODEL" 'Gemini 4 Neon (High)'
echo 'PASS T2: default/preset parity, v0.1.0, active config and ignored local config'
python3 -m unittest discover -s examples/sandbox-demo -v
echo 'PASS T15: Python sandbox regression'

# T5: selector must preserve caller traps on both non-TTY failure and TTY success.
(
  trap 'printf caller-exit' EXIT
  trap ':' INT
  trap ':' TERM
  before="$(trap -p EXIT INT TERM)"
  reject ds_select_option 'pick' one two < /dev/null
  eq "$(trap -p EXIT INT TERM)" "$before"
) > "$TEST_TMP/trap-output"
eq "$(cat "$TEST_TMP/trap-output")" caller-exit
python3 - "$ROOT_DIR" <<'PY_TRAPS'
import os, pty, select, subprocess, sys, time
master, slave=pty.openpty()
code=r'''source "$1/lib/common.sh"
trap ':' EXIT; trap ':' INT; trap ':' TERM
before="$(trap -p EXIT INT TERM)"
ds_select_option pick one two || exit 1
[ "$(trap -p EXIT INT TERM)" = "$before" ] || exit 2
[ "$SELECTED_IDX" = 1 ] || exit 3
printf TRAPS_OK
'''
proc=subprocess.Popen(['/bin/bash','-c',code,'selector',sys.argv[1]],stdin=slave,stdout=slave,stderr=slave)
os.close(slave); output=b''; sent=False
try:
    deadline=time.monotonic()+10
    while time.monotonic()<deadline:
        if select.select([master],[],[],.1)[0]:
            try: chunk=os.read(master,65536)
            except OSError: break
            if not chunk: break
            output+=chunk
            if not sent and b'confirm' in output:
                os.write(master,b'j\n'); sent=True
        if proc.poll() is not None: break
    assert proc.wait(timeout=2)==0, output
    while select.select([master],[],[],0)[0]:
        try: chunk=os.read(master,65536)
        except OSError: break
        if not chunk: break
        output+=chunk
    assert b'TRAPS_OK' in output and b'\x1b[?25h' in output, output
finally:
    if proc.poll() is None: proc.kill(); proc.wait()
    os.close(master)
PY_TRAPS
echo 'PASS T5: caller EXIT/INT/TERM traps survive selector failure and real TTY success'

# T6: real init is optional, domain-neutral and idempotent.
for mode in non-git single-git multi-git; do
  workspace="$TEST_TMP/init-$mode"; mkdir -p "$workspace"
  case "$mode" in
    single-git) git -C "$workspace" init -q ;;
    multi-git) mkdir "$workspace/child"; git -C "$workspace/child" init -q ;;
  esac
  out="$(bin/deltasquad init --with-arch-rules "$workspace")"
  contains "$out" "mode=$mode"
  cp "$workspace/.deltasquad.env" "$TEST_TMP/init.before"
  cp "$workspace/ARCHITECTURE_RULES.md" "$TEST_TMP/arch.before"
  bin/deltasquad init --with-arch-rules "$workspace" >/dev/null
  cmp "$TEST_TMP/init.before" "$workspace/.deltasquad.env"
  cmp "$TEST_TMP/arch.before" "$workspace/ARCHITECTURE_RULES.md"
  reject grep -q DELTASQUAD_PROFILE "$workspace/.deltasquad.env"
  reject bin/deltasquad init --profile backend "$workspace"
done
echo 'PASS T6: init in all workspace modes, idempotency and removed option rejection'

# T7: reject setup redirects before any provider content is reached.
reject /bin/bash scripts/setup.sh --no-hooks
for redirect in active.env templates agy-lead.settings.json; do
  mkdir -p "$HOME/.config/deltasquad"
  ln -s "$HOME/.codex" "$HOME/.config/deltasquad/$redirect"
  reject /bin/bash scripts/setup.sh --yes --no-doctor
  rm "$HOME/.config/deltasquad/$redirect"
done
rmdir "$HOME/.config/deltasquad"
ln -s "$HOME/.codex" "$HOME/.config/deltasquad"
reject /bin/bash scripts/setup.sh --yes --no-doctor
/bin/bash scripts/uninstall.sh >/dev/null
snapshot > "$TEST_TMP/global.after"
diff -u "$TEST_TMP/global.before" "$TEST_TMP/global.after"
echo 'PASS T7: setup/uninstall reject or unlink redirects without provider mutation'

# T15: contracts, templates and examples share the same schema and current CLI.
python3 - "$ROOT_DIR" <<'PY_DOCS'
from pathlib import Path
import re, sys
root=Path(sys.argv[1])
paths=[*root.glob('roles/*.md'),*root.glob('templates/**/*.md'),*root.glob('examples/**/*.md'),*root.glob('docs/*.md'),root/'README.md',root/'README.zh-CN.md']
for p in paths:
    text=p.read_text()
    for stale in ('DELTASQUAD_PROFILE','deltasquad.local.env','--session','--reset','--run ', 'rules/', 'templates/agy', 'Tech Lead', 'Lead Orchestrator'):
        assert stale not in text,(p,stale)
    for link in re.findall(r'\]\(([^)#]+)(?:#[^)]*)?\)',text):
        if '://' not in link and not link.startswith('<'):
            assert (p.parent/link).exists(), (p,link)
sections=['### A. Code Review Findings','### B. Architecture & Domain Boundary Audit','### C. Unit Test Quality Audit']
for relative in ('templates/workflow/03-review.md','roles/auditor.md','examples/sample-run/03-review.md'):
    text=(root/relative).read_text()
    for section in sections: assert section in text,(relative,section)
assert (root/'CHANGELOG.md').read_text().count('## [')==1
assert re.findall(r'^## .+', (root/'ROADMAP.md').read_text(),re.M)==['## v0.1.0','## Future']
assert not (root/'rules').exists() and not (root/'templates/agy').exists()
assert (root/'lib/herdr-attach.sh').is_file() and not (root/'bin/deltasquad-attach').exists()
PY_DOCS
echo 'PASS T15: clean first-edition documentation, local links and shared review schema'

# T4: independently decode every representable JSON control byte.
control_input=$'quote " \\ \001\002\003\004\005\006\007\010\011\012\013\014\015\016\017\020\021\022\023\024\025\026\027\030\031\032\033\034\035\036\037 中文'
ds_json_escape "$control_input" > "$TEST_TMP/controls.json-fragment"
python3 - "$TEST_TMP/controls.json-fragment" "$control_input" <<'PY_CONTROLS'
import json, sys
text=open(sys.argv[1]).read()
assert all(ord(c)>=32 for c in text)
assert json.loads('"'+text+'"')==sys.argv[2]
PY_CONTROLS
echo 'PASS T4: all JSON control bytes, quotes, backslashes and Unicode round-trip'

# T3: actual status/start/stop must reject untrusted or copied worker metadata.
workspace="$TEST_TMP/worker-metadata"; mkdir -p "$workspace/.workflow"
for bad in 'BUILDER_WORKER=builder-ffffff\nAUDITOR_WORKER=auditor-ffffff' 'BUILDER_WORKER=builder\nAUDITOR_WORKER=auditor' 'BUILDER_WORKER=a\nBUILDER_WORKER=b'; do
  printf '%b\n' "$bad" > "$workspace/.workflow/.workers"
  reject bin/deltasquad status "$workspace"
  reject bin/deltasquad stop "$workspace"
  reject bin/deltasquad start "$workspace"
done
# Literal command substitution is test data, never evaluated.
# shellcheck disable=SC2016
printf 'BUILDER_WORKER=$(touch sentinel)\nAUDITOR_WORKER=auditor\n' > "$workspace/.workflow/.workers"
reject bin/deltasquad status "$workspace"
reject bin/deltasquad stop "$workspace"
[ ! -e sentinel ]
echo 'PASS T3: entrypoints reject malicious, legacy, duplicate and mismatched worker records'

# T7: even an owned-root symlink below a redirected parent is foreign state.
unsafe_home="$TEST_TMP/unsafe-parent-home"
provider="$TEST_TMP/foreign-provider"; target="$TEST_TMP/foreign-target"
mkdir -p "$unsafe_home" "$provider" "$target"
ln -s "$provider" "$unsafe_home/.config"
ln -s "$target" "$provider/deltasquad"
reject env HOME="$unsafe_home" /bin/bash scripts/uninstall.sh
reject env HOME="$unsafe_home" /bin/bash scripts/setup.sh --yes --no-doctor
[ -L "$provider/deltasquad" ]
echo 'PASS T7: redirected parent refusal preserves nested foreign symlinks'
