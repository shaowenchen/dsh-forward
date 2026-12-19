#!/bin/sh
# Quick installer for the dsh-forward plugin (installed into local dsh).
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/shaowenchen/dsh-forward/master/scripts/install.sh \
#     | sh -s -- --server https://relay.example.com
# Options:
#   --server URL   relay address (required)
#   --profile NAME dsh profile (default: web)
#   --proxy URL    prefix for github/raw downloads when github.com is unreachable
set -eu

SERVER=""
PROFILE="web"
PROXY="${PROXY:-}"
REPO="shaowenchen/dsh-forward"
BRANCH="master"
PLUGIN_DIR="${DSH_FORWARD_PLUGIN_DIR:-$HOME/.dsh/plugins/dsh-forward}"
RAW_BASE="https://raw.githubusercontent.com/$REPO/$BRANCH"
GH_BASE="https://github.com/$REPO"

while [ $# -gt 0 ]; do
  case "$1" in
    --server) SERVER="${2:?missing value for --server}"; shift 2 ;;
    --server=*) SERVER="${1#*=}"; shift ;;
    --profile) PROFILE="${2:?missing value for --profile}"; shift 2 ;;
    --profile=*) PROFILE="${1#*=}"; shift ;;
    --proxy) PROXY="${2:?missing value for --proxy}"; shift 2 ;;
    --proxy=*) PROXY="${1#*=}"; shift ;;
    -h|--help) sed -n '2,9p' "$0" 2>/dev/null || true; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 1 ;;
  esac
done

PROXY="${PROXY%/}"
if [ -n "$PROXY" ]; then
  RAW_BASE="$PROXY/$RAW_BASE"
  GH_BASE="$PROXY/$GH_BASE"
fi

[ -n "$SERVER" ] || { echo "error: --server <relay-url> is required" >&2; exit 1; }
command -v dsh >/dev/null 2>&1 || { echo "error: dsh not found in PATH" >&2; exit 1; }
command -v node >/dev/null 2>&1 || { echo "error: node not found in PATH" >&2; exit 1; }

echo "==> downloading dsh-forward plugin to $PLUGIN_DIR"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
curl -fsSL "$GH_BASE/archive/refs/heads/$BRANCH.tar.gz" -o "$TMP/repo.tar.gz"
tar -xzf "$TMP/repo.tar.gz" -C "$TMP"
SRC="$(find "$TMP" -maxdepth 1 -type d -name 'dsh-forward-*' | head -1)"
[ -d "$SRC/plugin" ] || { echo "error: plugin directory missing in archive" >&2; exit 1; }
mkdir -p "$(dirname "$PLUGIN_DIR")"
rm -rf "$PLUGIN_DIR"
cp -R "$SRC/plugin" "$PLUGIN_DIR"

echo "==> installing plugin into dsh profile '$PROFILE'"
dsh plugin --profile "$PROFILE" add "file:$PLUGIN_DIR" >/dev/null

echo "==> configuring dsh-forward-server: $SERVER"
node - "$PROFILE" "$SERVER" <<'NODE'
const fs = require('fs')
const os = require('os')
const path = require('path')
const [profile, server] = process.argv.slice(2)
const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const file = path.join(home, 'profiles', profile, 'cordis.patch.yml')
let text = ''
try { text = fs.readFileSync(file, 'utf8') } catch {}
// Fresh profiles start with an empty `[]` placeholder; replace it before appending.
if (/^\s*\[\]\s*$/m.test(text)) text = text.replace(/^\s*\[\]\s*$/m, '')
const blockRe = /- insert:\n(?:    .*\n)*?    - id: dsh-forward\n(?:      .*\n(?:        .*\n)*?)*/
const newBlock = [
  '- insert:',
  '    - id: dsh-forward',
  '      name: dsh-forward',
  '      config:',
  '        dsh-forward-server: ' + server,
  '',
].join('\n')
if (blockRe.test(text)) {
  text = text.replace(blockRe, newBlock)
} else {
  text = text.replace(/\s*$/, '\n') + '\n' + newBlock
}
fs.writeFileSync(file, text)
NODE

echo
echo "Done. Restart dsh (e.g. systemctl --user restart dsh-web) and open:"
echo "  $SERVER/?token=<your dsh web token>"
