#!/bin/sh
set -eu

version='@DSQ_VERSION@'
package_sha='@DSQ_SHA256@'
node_version='@NODE_VERSION@'
base=${DSQ_RELEASE_BASE_URL:-"https://github.com/Niklaus9527/DeltaSquad/releases/download/v$version"}
case "$base" in https://*) ;; *) printf '%s\n' 'The release source must use HTTPS.' >&2; exit 1 ;; esac
case "$package_sha" in *'@'*) printf '%s\n' 'Use the generated installer from a candidate artifact or Release.' >&2; exit 1 ;; esac
command -v curl >/dev/null || { printf '%s\n' 'curl is required.' >&2; exit 1; }
command -v tar >/dev/null || { printf '%s\n' 'tar is required.' >&2; exit 1; }

ask() {
  printf '%s [y/N] ' "$1"
  IFS= read -r choice || return 1
  case "$choice" in y|Y|yes|YES) return 0 ;; *) return 1 ;; esac
}
if [ "${DSQ_INSTALL_YES:-0}" != 1 ]; then
  ask "Install DeltaSquad $version and prepare the selected tools in your user directory?" || exit 0
fi

root="$HOME/.local/share/deltasquad"
prefix=${DSQ_INSTALL_PREFIX:-"$root/npm"}
mkdir -p "$root"
temporary=$(mktemp -d "$root/.bootstrap.XXXXXX")
trap 'rm -rf "$temporary"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d ' ' -f 1
  else shasum -a 256 "$1" | cut -d ' ' -f 1; fi
}
fetch() { curl --fail --location --proto '=https' --proto-redir '=https' "$1" --output "$2"; }

use_existing=false
if [ "${DSQ_BOOTSTRAP_MANAGED_NODE:-0}" != 1 ] && command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1; then
  if node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)'; then use_existing=true; fi
fi
node_bin=''
if [ "$use_existing" = false ]; then
  case "$(uname -s)" in Darwin) os=darwin ;; Linux) os=linux ;; *) printf '%s\n' 'Use the PowerShell installer on Windows.' >&2; exit 1 ;; esac
  case "$(uname -m)" in arm64|aarch64) arch=arm64 ;; x86_64|amd64) arch=x64 ;; *) printf '%s\n' 'Unsupported CPU architecture.' >&2; exit 1 ;; esac
  case "$os-$arch" in
    darwin-arm64) node_sha='@NODE_DARWIN_ARM64_SHA@' ;;
    darwin-x64) node_sha='@NODE_DARWIN_X64_SHA@' ;;
    linux-arm64) node_sha='@NODE_LINUX_ARM64_SHA@' ;;
    linux-x64) node_sha='@NODE_LINUX_X64_SHA@' ;;
  esac
  node_home="$root/node/$node_version-$os-$arch"
  if [ ! -x "$node_home/bin/node" ]; then
    archive="node-$node_version-$os-$arch.tar.gz"
    fetch "https://nodejs.org/dist/$node_version/$archive" "$temporary/node.tar.gz"
    [ "$(sha256 "$temporary/node.tar.gz")" = "$node_sha" ] || { printf '%s\n' 'Node.js checksum mismatch.' >&2; exit 1; }
    mkdir -p "$root/node" "$temporary/node"
    tar -xzf "$temporary/node.tar.gz" --strip-components=1 -C "$temporary/node"
    "$temporary/node/bin/node" --version
    [ ! -e "$node_home" ] || { printf '%s\n' 'Incomplete managed Node directory exists. Inspect it before retrying.' >&2; exit 1; }
    mv "$temporary/node" "$node_home"
  fi
  node_bin="$node_home/bin"
  PATH="$node_bin:$PATH"
  export PATH
fi

fetch "$base/deltasquad-$version.tgz" "$temporary/deltasquad.tgz"
[ "$(sha256 "$temporary/deltasquad.tgz")" = "$package_sha" ] || { printf '%s\n' 'DeltaSquad checksum mismatch.' >&2; exit 1; }
npm install --global --prefix "$prefix" --no-audit --no-fund "$temporary/deltasquad.tgz"
PATH="$prefix/bin:$PATH"
export PATH
[ "$("$prefix/bin/dsq" --version)" = "$version" ]
[ "$("$prefix/bin/deltasquad" --version)" = "$version" ]
printf '%s\n' "Installed DeltaSquad $version into $prefix"

update_path=${DSQ_UPDATE_PATH:-0}
if [ "$update_path" != 1 ] && [ "${DSQ_INSTALL_YES:-0}" != 1 ]; then
  if ask 'Add the default DeltaSquad tool directories to your shell PATH for future terminals?'; then update_path=1; fi
fi
if [ "$update_path" = 1 ] && [ "$prefix" = "$root/npm" ]; then
  save_path() {
    profile=$1
    line='export PATH="$HOME/.local/share/deltasquad/npm/bin:$PATH"'
    grep -Fqx "$line" "$profile" 2>/dev/null || printf '\n%s\n' "$line" >> "$profile"
    if [ -n "$node_bin" ]; then
      line="export PATH=\"\$HOME/.local/share/deltasquad/node/$node_version-$os-$arch/bin:\$PATH\""
      grep -Fqx "$line" "$profile" 2>/dev/null || printf '%s\n' "$line" >> "$profile"
    fi
    printf '%s\n' "PATH saved in $profile. Open a new terminal after setup."
  }
  case "${SHELL:-/bin/sh}" in
    */zsh) save_path "$HOME/.zprofile"; save_path "$HOME/.zshrc" ;;
    */bash) save_path "$HOME/.bash_profile"; save_path "$HOME/.bashrc" ;;
    */sh) save_path "$HOME/.profile" ;;
    *) printf '%s\n' 'Add the printed tool directory to your shell PATH.' ;;
  esac
fi
printf '%s\n' "Current dsq command: $prefix/bin/dsq"
if [ "${DSQ_INSTALL_YES:-0}" = 1 ]; then
  "$prefix/bin/dsq" setup --preset agy-codex --ui tui --install-deps --yes "$@"
else
  "$prefix/bin/dsq" setup "$@"
fi
