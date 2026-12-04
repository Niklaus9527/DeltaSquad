#!/bin/bash
# shellcheck source=tests/helpers.sh
source "$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)/helpers.sh"

for file in adapters/*.sh; do
  ds_load_adapter "$ROOT_DIR" "$(basename "$file" .sh)"
  for func in "${DS_ADAPTER_CONTRACT_FUNCS[@]}"; do declare -F "$func" >/dev/null; done
  case "$(adapter_auditor_isolation)" in hard|soft|prompt) ;; *) fail isolation ;; esac
done
mkdir -p "$TEST_TMP/incomplete/adapters"
printf 'adapter_display_name() { echo incomplete; }\n' > "$TEST_TMP/incomplete/adapters/broken.sh"
ds_load_adapter "$ROOT_DIR" codex
reject ds_load_adapter "$TEST_TMP/incomplete" broken
for func in "${DS_ADAPTER_CONTRACT_FUNCS[@]}"; do reject declare -F "$func"; done
reject ds_load_adapter "$ROOT_DIR" ../codex
echo 'PASS T8: 11-function adapter contract and isolation after incomplete load'
for cli in agy codex claude custom; do
  ds_load_adapter "$ROOT_DIR" "$cli"
  for role in lead builder auditor; do
    model='test-model'
    if [ "$cli" = custom ]; then model='env --model "Gemini 4 Neon" --prompt "{PROMPT}"'; fi
    adapter_build_cmd "$role" "$model" builder-123abc auditor-123abc
    joined="${ADAPTER_CMD[*]}"
    contains "$joined" "roles/$role.md"
    contains "$joined" builder-123abc; contains "$joined" auditor-123abc
    case "$cli" in
      agy)
        flag --prompt-interactive "$(ds_role_instructions "$role" builder-123abc auditor-123abc)"
        if [ "$role" = lead ]; then flag --settings "$HOME/.config/deltasquad/agy-lead.settings.json"; fi
        if [ "$role" = auditor ]; then flag --mode plan; fi ;;
      codex)
        contains "$joined" --no-daemon
        flag -a on-request
        flag -c check_for_update_on_startup=false
        flag -c "developer_instructions=\"$(ds_toml_escape "$(ds_role_instructions "$role" builder-123abc auditor-123abc)")\""
        if [ "$role" = auditor ]; then
          flag -s read-only
          [[ "$joined" != *sandbox_workspace_write.network_access* ]] || fail 'Auditor write options'
        else
          flag -s workspace-write
          flag -c sandbox_workspace_write.network_access=false
        fi
        if [ "$role" = lead ]; then eq "${ADAPTER_CMD[${#ADAPTER_CMD[@]}-1]}" "$(ds_lead_bootstrap_prompt builder-123abc auditor-123abc)"; fi ;;
      claude)
        flag --append-system-prompt "$(ds_role_instructions "$role" builder-123abc auditor-123abc)"
        if [ "$role" = auditor ]; then
          flag --disallowedTools Edit,Write,NotebookEdit
          flag --allowedTools 'Read,Glob,Grep,Bash(git status*),Bash(git diff*),Bash(git log*),Bash(git show*),Bash(git branch*),Bash(git -C * status*),Bash(git -C * diff*),Bash(git -C * log*),Bash(git -C * show*),Bash(git -C * branch*),Bash(diff *)'
        fi
        if [ "$role" = lead ]; then contains "$joined" 'Bash(dsq *)'; contains "$joined" 'Bash(deltasquad *)'; fi ;;
      custom)
        eq "${#ADAPTER_CMD[@]}" 5
        eq "${ADAPTER_CMD[2]}" 'Gemini 4 Neon'
        eq "${ADAPTER_CMD[4]}" "$(ds_role_instructions "$role" builder-123abc auditor-123abc)" ;;
    esac
  done
done
reject adapter_build_cmd lead '"bad'
reject adapter_build_cmd lead ''
mkdir -p "$HOME/.config/deltasquad/roles"
cp roles/*.md "$HOME/.config/deltasquad/roles/"
export LEAD_MODEL='"/usr/bin/env" --model "with spaces"'
adapter_check_role_config lead
mv "$HOME/.config/deltasquad/roles/lead.md" "$TEST_TMP/lead-contract"
reject adapter_check_role_config lead
mv "$TEST_TMP/lead-contract" "$HOME/.config/deltasquad/roles/lead.md"
export LEAD_MODEL='"unterminated'
reject adapter_check_role_config lead
eq "$(ds_toml_escape $'a\\b"c\nd\te\r')" 'a\\b\"c\nd\te\r'
reject grep -Fq '\"' roles/lead.md
rm -rf "$HOME/.config/deltasquad/roles"
echo 'PASS T8: all adapters and roles, scoped workers, policy flags, custom placeholders'
# Empty agy models are omitted; explicit permission union preserves all user rules.
ds_load_adapter "$ROOT_DIR" agy
adapter_setup_role lead '' "$ROOT_DIR"
python3 - "$HOME/.config/deltasquad/agy-lead.settings.json" <<'PY_EMPTY'
import json, sys
settings=json.load(open(sys.argv[1]))
assert 'model' not in settings
assert settings['permissions']['deny'][:2] == ['user deny','command(rm -rf)']
PY_EMPTY
snapshot > "$TEST_TMP/global.after"
diff -u "$TEST_TMP/global.before" "$TEST_TMP/global.after"
# Render every control byte Bash can carry, quotes, backslashes, and Unicode.
# NUL cannot be represented in Bash strings or argv, so it cannot reach the
# helper. Bytes 0x01-0x1F must all round-trip without raw JSON control bytes.
control_model=$'model "quoted" \\ path \001\002\003\004\005\006\007\010\011\012\013\014\015\016\017\020\021\022\023\024\025\026\027\030\031\032\033\034\035\036\037 中文'
ds_json_escape "$control_model" > "$TEST_TMP/escaped-model"
ds_load_adapter "$ROOT_DIR" agy
adapter_setup_role lead "$control_model" "$ROOT_DIR"
python3 - "$TEST_TMP/escaped-model" "$HOME/.config/deltasquad/agy-lead.settings.json" <<'PY_JSON'
import json, sys
expected = 'model "quoted" \\ path ' + ''.join(chr(i) for i in range(1, 32)) + ' 中文'
escaped = open(sys.argv[1], encoding='utf-8').read()
assert all(ord(ch) >= 32 for ch in escaped), repr(escaped)
assert json.loads('"' + escaped + '"') == expected
assert json.load(open(sys.argv[2], encoding='utf-8'))['model'] == expected
PY_JSON
/bin/bash scripts/uninstall.sh > "$TEST_TMP/uninstall.log"
snapshot > "$TEST_TMP/global.after"
diff -u "$TEST_TMP/global.before" "$TEST_TMP/global.after"

# T9: inline defaults include diff; invalid provider settings leave output intact.
bootstrap
ds_load_adapter "$ROOT_DIR" agy
adapter_setup_role lead '' "$ROOT_DIR"
python3 - "$HOME/.config/deltasquad/agy-lead.settings.json" <<'PY_DIFF'
import json, sys
settings=json.load(open(sys.argv[1]))
assert 'command(diff)' in settings['permissions']['allow']
assert settings['permissions']['allow'][:2]==['user allow','command(dsq)']
assert len(settings['permissions']['allow'])==len(set(settings['permissions']['allow']))
assert 'model' not in settings
PY_DIFF
invalid_home="$TEST_TMP/invalid-home"
mkdir -p "$invalid_home/.gemini/antigravity-cli" "$invalid_home/.config/deltasquad"
for bad in '{bad}' '{"permissions":{"allow":[1]}}' '{"permissions":{"deny":"x"}}'; do
  printf '%s' "$bad" > "$invalid_home/.gemini/antigravity-cli/settings.json"
  printf 'preserved' > "$invalid_home/.config/deltasquad/agy-lead.settings.json"
  reject env HOME="$invalid_home" /bin/bash -c 'source "$1/lib/common.sh"; ds_load_adapter "$1" agy; adapter_setup_role lead x "$1"' adapter-test "$ROOT_DIR"
  eq "$(cat "$invalid_home/.config/deltasquad/agy-lead.settings.json")" preserved
  eq "$(cat "$invalid_home/.gemini/antigravity-cli/settings.json")" "$bad"
done
snapshot > "$TEST_TMP/global.after"
diff -u "$TEST_TMP/global.before" "$TEST_TMP/global.after"
echo 'PASS T9: inline diff permission, ordered deduplication, invalid JSON and read-only provider union'

# T8: inspect complete argv at the real process boundary for every adapter/role.
for cli in agy claude codex custom; do
  if [ ! -e "$STUB_BIN/$cli" ] && [ "$cli" != custom ]; then ln -s stub-agent "$STUB_BIN/$cli"; fi
  workspace="$TEST_TMP/argv-$cli"; mkdir -p "$workspace"
  : > "$DS_TEST_STATE/agent.jsonl"
  : > "$DS_TEST_STATE/hc.jsonl"
  if [ "$cli" = custom ]; then
    custom_start --no-panes "$workspace" >/dev/null
  else
    "$HOME/.local/bin/dsq" start --no-panes --lead-cli "$cli" --lead-model "$cli-lead" \
      --builder-cli "$cli" --builder-model "$cli-builder" --auditor-cli "$cli" --auditor-model "$cli-auditor" "$workspace" >/dev/null
  fi
  python3 - "$DS_TEST_STATE" "$HOME" "$workspace" "$cli" <<'PY_ARGV'
import hashlib, json, sys
from pathlib import Path
state,home,w=map(Path,sys.argv[1:4]); cli=sys.argv[4]
scope=hashlib.sha256(str(w.resolve()).encode()).hexdigest()[:6]
agents=[json.loads(s) for s in (state/'agent.jsonl').read_text().splitlines()]
assert len(agents)==3,agents
read_tools='Read,Glob,Grep,Bash(git status*),Bash(git diff*),Bash(git log*),Bash(git show*),Bash(git branch*),Bash(git -C * status*),Bash(git -C * diff*),Bash(git -C * log*),Bash(git -C * show*),Bash(git -C * branch*),Bash(diff *)'
by_role={}
for a in agents:
    role=Path(a['contract']).stem; by_role[role]=a
    contract=str(home/'.config/deltasquad/roles'/(role+'.md'))
    assert a['contract']==contract and a['cwd']==str(w),a
    args=a['argv']; model=cli+'-'+role
    if cli=='agy':
        prompt=args[-1]; expected=['--model',model]
        if role=='lead': expected+=['--settings',str(home/'.config/deltasquad/agy-lead.settings.json')]
        if role=='auditor': expected+=['--mode','plan']
        expected+=['--prompt-interactive',prompt]
    elif cli=='claude':
        prompt=args[3]; expected=['--model',model,'--append-system-prompt',prompt]
        if role=='lead': expected+=['--allowedTools',read_tools+',Bash(hc *),Bash(herdr *),Bash(dsq *),Bash(deltasquad *)']
        if role=='auditor': expected+=['--disallowedTools','Edit,Write,NotebookEdit','--allowedTools',read_tools]
    elif cli=='codex':
        sandbox='read-only' if role=='auditor' else 'workspace-write'
        expected=['--no-daemon','-s',sandbox,'-a','on-request','-c','check_for_update_on_startup=false']
        if role!='auditor': expected+=['-c','sandbox_workspace_write.network_access=false']
        policy=next(x for x in args if x.startswith('developer_instructions='))
        expected+=['-c',policy,'-m',model]
        if role=='lead': expected+=[args[-1]]
        prompt=policy
    else:
        prompt=args[-1]; expected=['--model','Gemini 4 Neon','--prompt',prompt]
    assert args==expected,(cli,role,args,expected)
    assert contract in prompt and 'builder-'+scope in prompt and 'auditor-'+scope in prompt
assert set(by_role)=={'lead','builder','auditor'}
runs=[json.loads(s) for s in (state/'hc.jsonl').read_text().splitlines() if json.loads(s)['argv'][0]=='run']
assert len(runs)==2,runs
for call in runs:
    args=call['argv']; name=args[args.index('--name')+1]; role=name.split('-')[0]
    binary='stub-agent' if cli=='custom' else cli
    contract=by_role[role]['contract']
    assert args==['run','--bg','--no-parent','--outlive-parent','--keep','--name',role+'-'+scope,'--cwd',str(w),'--','env','DELTASQUAD_ROLE_CONTRACT='+contract,binary]+by_role[role]['argv'],args
    assert call['contract']==contract
PY_ARGV
  "$HOME/.local/bin/dsq" stop "$workspace" >/dev/null
done
# Entrypoints resolve chained relative symlinks before sourcing libraries.
mkdir -p "$TEST_TMP/links"
for file in bin/deltasquad* lib/herdr-attach.sh; do
  name="${file##*/}"
  ln -s "$ROOT_DIR/$file" "$TEST_TMP/links/$name.first"
  ln -s "$name.first" "$TEST_TMP/links/$name"
  "$TEST_TMP/links/$name" --help >/dev/null
done
snapshot > "$TEST_TMP/global.after"
diff -u "$TEST_TMP/global.before" "$TEST_TMP/global.after"
echo 'PASS T8: exact end-to-end argv for 4 adapters × 3 roles, contracts, hc flags and chained entrypoints'
