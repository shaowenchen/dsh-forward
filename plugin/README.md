# dsh-forward plugin

Cordis/dsh bundle that connects the local dsh web UI to a dsh-forward relay. The source lives in this directory; the installable package manifest is at the repository root (`package.json`, `cordis.patch.yml`, `locale/`, `icon.svg`), and `index.js` re-exports this plugin for the bundle row.

## Install (standard dsh bundle)

Two supported ways; no npm registry or npm account is needed.

Install straight from GitHub (`master`; add `#vX.Y.Z` or a commit to pin):

```bash
dsh plugin --profile web add github:shaowenchen/dsh-forward
```

Or install a GitHub Release tarball (`dsh-forward-<version>.tgz` attached to each `v*` tag):

```bash
dsh plugin --profile web add ./dsh-forward-0.3.0.tgz
# or directly from the release:
dsh plugin --profile web add https://github.com/shaowenchen/dsh-forward/releases/download/v0.3.0/dsh-forward-0.3.0.tgz
```

Update by re-running `add` with the new spec, or `dsh plugin --profile web update dsh-forward` for a GitHub-installed package (a tag-pinned install stays on its tag until you add a new one). For local development, `npm pack` produces the same tarball, or link the checkout with `dsh plugin --profile web add ./`.

The bundle inserts the plugin row itself. Configure the relay URL either in **Plugins > dsh-forward** (the settings form exposes the relay address `dsh-forward-server`, an optional explicit token, and the tunnel/upstream options) or by overriding the bundle's row in the profile's `cordis.patch.yml`:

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
| `dsh-forward-server` | `''` | Relay base URL. Empty leaves the plugin inactive with a warning. |
| `relayUrl` | `''` | Alias used only when `dsh-forward-server` is empty. |
| `token` | `''` | Explicit dsh launch token (secret field in the settings form). Auto-discovered when empty. |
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
