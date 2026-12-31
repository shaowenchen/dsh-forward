#!/bin/sh
# Optional convenience installer for the dsh-forward bundle. It wraps the
# supported install command (`dsh plugin add github:...`, which installs the
# latest version from the default branch) and optionally writes the relay URL
# into the profile patch. It is not required. Local link:/file: installs are
# deprecated: push changes to GitHub first, then run this installer or
# `dsh plugin --profile web update dsh-forward`.
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/shaowenchen/dsh-forward/master/scripts/install.sh \
#     | sh -s -- --server https://relay.example.com
# Options:
#   --server URL   relay address to write into the profile patch (optional)
#   --profile NAME dsh profile (default: web)
#   --spec SPEC    package spec (default: github:shaowenchen/dsh-forward;
#                  local file:/link: specs are refused)
#   --proxy URL    reserved for compatibility; unused by the bundle install
set -eu

SERVER=""
PROFILE="web"
SPEC="github:shaowenchen/dsh-forward"
PROXY="${PROXY:-}"

while [ $# -gt 0 ]; do
  case "$1" in
    --server) SERVER="${2:?missing value for --server}"; shift 2 ;;
    --server=*) SERVER="${1#*=}"; shift ;;
    --profile) PROFILE="${2:?missing value for --profile}"; shift 2 ;;
    --profile=*) PROFILE="${1#*=}"; shift ;;
    --spec) SPEC="${2:?missing value for --spec}"; shift 2 ;;
    --spec=*) SPEC="${1#*=}"; shift ;;
    --proxy) PROXY="${2:?missing value for --proxy}"; shift 2 ;;
    --proxy=*) PROXY="${1#*=}"; shift ;;
    -h|--help) sed -n '2,17p' "$0" 2>/dev/null || true; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 1 ;;
  esac
done

case "$SPEC" in
  file:*|link:*|/*|./*|../*|~*)
    echo "error: local link:/file: installs are deprecated; push the repo to GitHub, then use github:shaowenchen/dsh-forward" >&2
    exit 1
    ;;
esac

command -v dsh >/dev/null 2>&1 || { echo "error: dsh not found in PATH" >&2; exit 1; }

echo "==> installing dsh-forward into dsh profile '$PROFILE'"
dsh plugin --profile "$PROFILE" add "$SPEC" >/dev/null

if [ -n "$SERVER" ]; then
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
if (/^\s*\[\]\s*$/m.test(text)) text = text.replace(/^\s*\[\]\s*$/m, '')
// The bundle inserts the dsh-forward row; configure it by overriding that row.
// A patch row with an id replaces the whole config, so restate it here.
const blockRe = /- id: dsh-forward\n(?:  .*\n(?:    .*\n)*?)*/
const newBlock = [
  '- id: dsh-forward',
  '  name: dsh-forward',
  '  config:',
  '    dsh-forward-server: ' + server,
  '',
].join('\n')
if (blockRe.test(text)) {
  text = text.replace(blockRe, newBlock)
} else {
  text = text.replace(/\s*$/, '\n') + '\n' + newBlock
}
fs.writeFileSync(file, text)
NODE
fi

echo
echo "Done. Restart dsh (e.g. systemctl --user restart dsh-web) and open:"
echo "  Local updates require pushing to GitHub first, then: dsh plugin --profile $PROFILE update dsh-forward"
if [ -n "$SERVER" ]; then
  echo "  $SERVER/?token=<your dsh web token>"
else
  echo "  Configure the relay domain in Plugins > Forward > Settings, restart dsh, then open https://<relay>/?token=<your dsh web token>"
fi
