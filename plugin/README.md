# dsh-forward plugin

Cordis/dsh bundle that connects the local dsh web UI to a dsh-forward relay. The source lives in this directory; the installable package manifest is at the repository root (`package.json`, `cordis.patch.yml`, `locale/`, `icon.svg`), and `index.js` re-exports this plugin for the bundle row.

## Install (standard dsh bundle)

Install the latest version straight from GitHub (the default `master` branch); no npm registry or npm account is needed:

```bash
dsh plugin --profile web add github:shaowenchen/dsh-forward
```

To pin a specific commit, append `#<commit>`. Update with `dsh plugin --profile web update dsh-forward`, or by re-running the `add` command. A future release may optionally be installed from a tarball path or URL with `dsh plugin --profile web add <tarball path or URL>`.

Local `link:`/`file:` installs are deprecated and not supported for this plugin. To apply a local change, commit and push it to `github.com/shaowenchen/dsh-forward` first, then update the profile from GitHub with `dsh plugin --profile web update dsh-forward` (or re-run the `add` command above). Editing the local checkout alone does not update the installed profile.

The bundle inserts the plugin row itself. Configure the relay URL either in **Plugins > Forward > Settings** (the **Relay domain** field edits `dsh-forward-server`; a bare domain uses `https://`) or by overriding the bundle's row in the profile's `cordis.patch.yml`:

```yaml
- id: dsh-forward
  name: dsh-forward
  config:
    dsh-forward-server: https://relay.example.com
```

A patch row with an `id` replaces the row's entire `config`, so restate any other keys you need (for example `token`) in that block. Restart dsh after editing the profile patch. On startup the plugin reads the local dsh token and web address automatically, dials the relay outbound, registers the tunnel, and reconnects/re-registers on its own. Open `https://relay.example.com/?token=<dsh token>`.

## Configuration

| Key | Default | Meaning |
| --- | --- | --- |
| `dsh-forward-server` | `''` | Relay domain or base URL. Empty leaves the plugin inactive with a warning. |
| `relayUrl` | `''` | Alias used only when `dsh-forward-server` is empty. |
| `token` | `''` | Explicit dsh launch token. Auto-discovered when empty. |
| `tokenFile` | `''` | File containing the token (or JSON with a `token` field). |
| `upstreamHost` / `upstreamPort` | `127.0.0.1` / `3080` | Local dsh web address. |
| `upstreamUrl` | `''` | Full local dsh URL; overrides host/port. |
| `tunnelPath` | `/tunnel` | Relay tunnel path. |
| `rewriteHost` | `true` | Rewrite Host/Origin to the loopback upstream. |
| `reconnectMinDelayMs` / `reconnectMaxDelayMs` | `3000` / `3000` | Reconnect delay range. |
| `heartbeatIntervalMs` / `heartbeatTimeoutMs` | `15000` / `45000` | Tunnel heartbeat. |
| `reregisterIntervalMs` | `30000` | Re-registration interval. |
| `debug` | `false` | Log tunnel lifecycle messages to stderr. |

All fields are volatile, so the Settings/Plugins form updates the running plugin without remounting it; a relay or explicit token change reconnects the tunnel.

## Uninstall

```bash
dsh plugin --profile web remove dsh-forward
```

Remove any hand-written `dsh-forward` insert block from the profile's `cordis.patch.yml`, then restart dsh.

## Upgrading from the old `file:` install

Older copies lived at `~/.dsh/plugins/dsh-forward` and were installed with `dsh plugin --profile web add file:...`. Remove the dependency (`dsh plugin --profile web remove dsh-forward`), install the bundle as above, delete the old hand-written patch block, and remove `~/.dsh/plugins/dsh-forward`. The `dsh-forward-server` key is unchanged.

## Standalone entry (testing only)

```bash
node plugin/bin/dsh-remote.js --relay http://127.0.0.1:8080 --upstream http://127.0.0.1:3080 --token <dsh_token>
```

The package exposes the same binary as `dsh-forward` and the subpath modules `dsh-forward/protocol` and `dsh-forward/tunnel-client`.
