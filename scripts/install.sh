#!/bin/sh
# LEGACY convenience installer for the dsh-forward bundle.
#
# The standard way is:
#   dsh plugin --profile web add dsh-forward
# (or `add ./dsh-forward-0.3.0.tgz` before the npm release, or `add ./` for a
# local checkout). This script only wraps the same `dsh plugin add` call,
# optionally passing a relay URL to configure, and no longer copies plugin files
# into ~/.dsh/plugins.
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/shaowenchen/dsh-forward/master/scripts/install.sh \
#     | sh -s -- --server https://relay.example.com
# Options:
#   --server URL   relay address to write into the profile patch (optional)
#   --profile NAME dsh profile (default: web)
#   --spec SPEC    package spec (default: dsh-forward; use ./dsh-forward-0.3.0.tgz locally)
#   --proxy URL    reserved for compatibility; unused by the bundle install
set -eu

SERVER=""
PROFILE="web"
SPEC="dsh-forward"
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
    -h|--help) sed -n '2,20p' "$0" 2>/dev/null || true; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 1 ;;
  esac
done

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
if [ -n "$SERVER" ]; then
  echo "  $SERVER/?token=<your dsh web token>"
else
  echo "  Configure the relay URL in Plugins > dsh-forward, restart dsh, then open https://<relay>/?token=<your dsh web token>"
fi
