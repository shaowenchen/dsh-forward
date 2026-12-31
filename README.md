# dsh-forward

English | [简体中文](./README.zh-CN.md)

Expose a local DeepSeek Harness (dsh) Web UI through a public relay, using the dsh token itself as the only credential.

```
browser --HTTPS--> relay --outbound WebSocket--> dsh-forward plugin --> dsh web (127.0.0.1:3080)
```

- Stateless relay: in-memory `token -> tunnel` map, zero config, nothing persisted.
- One token, one dsh: different tokens route to different dsh instances on the same relay.
- Byte-for-byte forwarding of the original dsh page -- HTML, JS, `/api/*`, SSE, uploads and WebSocket.
- Same URL shape as local dsh: `http://<relay>/?token=<dsh_token>`.
- The legacy / iOS 14 UI also has a direct GET-token entry: `https://<relay>/legacy/?token=<dsh_token>` (the relay routes `/legacy` and `/legacy/` carrying a token to the matching tunnel; the legacy login page then performs the root token exchange and sets the Cookie).

## Layout

```
package.json       installable dsh bundle (plugin entry + relay metadata)
index.js           bundle entry: re-exports the plugin from plugin/lib
client.js          plugin settings page (registers the Forward domain form)
cordis.patch.yml   bundle layer: inserts the dsh-forward plugin row
locale/            plugin display metadata (English, Chinese)
icon.svg           plugin icon
plugin/            plugin source (lib/, bin/) and legacy plugin README
server/            relay server (Node.js, ws)
scripts/           install.sh (legacy convenience wrapper)
test/              end-to-end and bundle tests (node --test)
```

The repository root **is** the installable package. `plugin/` stays as the readable source directory and is included in the package; `server/` is deployed separately and is not part of the plugin package.

## Install the plugin

Install the latest version straight from GitHub (the default `master` branch); no npm registry or npm account is needed:

```bash
dsh plugin --profile web add github:shaowenchen/dsh-forward
```

To pin a specific commit, append `#<commit>`:

```bash
dsh plugin --profile web add github:shaowenchen/dsh-forward#2432fc5
```

Restart dsh afterwards. A future release may optionally be installed from a tarball path or URL with `dsh plugin --profile web add <tarball path or URL>`.

### Local updates

Local `link:`/`file:` installs are deprecated and not supported for this plugin. To apply a local change, commit and push it to `github.com/shaowenchen/dsh-forward` first, then update the profile from GitHub:

```bash
git push
dsh plugin --profile web update dsh-forward
# or reinstall from GitHub:
dsh plugin --profile web add github:shaowenchen/dsh-forward
```

Editing the local checkout alone does not update the installed profile.

## Configuration

Configure the relay domain. Open **Plugins > Forward > Settings** in the dsh Web UI and enter the relay domain or URL in the **Relay domain** field (a bare domain such as `relay.example.com` uses `https://`), or override the bundle's row in the profile's `cordis.patch.yml`:

```yaml
- id: dsh-forward
  name: dsh-forward
  config:
    dsh-forward-server: https://relay.example.com
```

The settings page writes the `dsh-forward-server` field; the remaining options (for example `token`) stay in the row configuration.

The bundle's own layer inserts the row with `dsh-forward-server: ''`, which leaves the plugin inactive with a warning until a relay is set. A patch row with an `id` replaces that row's entire `config`, so restate any other keys you need (for example `token`) alongside `dsh-forward-server`. Restart dsh after editing the profile patch; the plugin then discovers the local dsh token and web address, dials the relay outbound, registers the tunnel, and reconnects/re-registers on its own.

See [`plugin/README.md`](plugin/README.md) for the full list of plugin options.

## Usage

Open `https://relay.example.com/?token=<dsh token>` in a browser. The relay forwards the original dsh page -- HTML, JS, `/api/*`, SSE, uploads and WebSocket -- using the same URL shape as local dsh.

## Upgrade

```bash
dsh plugin --profile web update dsh-forward
# or re-run the install command:
dsh plugin --profile web add github:shaowenchen/dsh-forward
```

`dsh plugin --profile web update dsh-forward` refreshes the GitHub-installed package from its spec. A commit-pinned install (`#<commit>`) stays on that commit until you run `add` again.

Always push local changes to GitHub before running `update`; local `link:`/`file:` installs are deprecated and do not take effect through this workflow.

## Uninstall

```bash
dsh plugin --profile web remove dsh-forward
```

If the profile's `cordis.patch.yml` contains a hand-written `dsh-forward` insert block, remove it too; leaving it makes the row refer to a package that is no longer installed. Then restart dsh.

### Upgrading from the old `file:` install

Older versions were installed by copying `plugin/` to `~/.dsh/plugins/dsh-forward` and running `dsh plugin --profile web add file:~/.dsh/plugins/dsh-forward`. To move to the standard bundle:

1. `dsh plugin --profile web remove dsh-forward`
2. `dsh plugin --profile web add github:shaowenchen/dsh-forward`
3. Remove the old hand-written `dsh-forward` insert block from the profile's `cordis.patch.yml` if present; the bundle now supplies that row itself.
4. `rm -rf ~/.dsh/plugins/dsh-forward` if the old copy is still around.

The configuration key `dsh-forward-server` is unchanged, so the old relay URL can be copied into the bundle row's `config`.

## Run the relay

The image is built by CI and published to Docker Hub, so a host only needs to pull and run it:

```bash
docker run -p 8080:8080 shaowenchen/dsh-forward:latest
```

To build the image yourself instead:

```bash
docker build -t dsh-forward .
docker run -p 8080:8080 dsh-forward
```

Or run without Docker:

```bash
npm install --prefix server
node server/index.js            # 127.0.0.1:8080
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8080` | listen port |
| `HOST` | `0.0.0.0` when `PORT` is set, else `127.0.0.1` | listen address |
| `PUBLIC_URL` | inferred | public origin for cookies/redirects |
| `BROWSER_HEARTBEAT_INTERVAL_MS` | `25000` | Keepalive ping interval for browser WebSockets; `0` disables |
| `LOG_LEVEL` | `info` | log level |

`GET /healthz` returns `{"status":"ok","version":"...","commit":"...","tunnels":N}`.

Put a TLS-terminating reverse proxy in front if needed; keep `Host` and `Upgrade` headers.

## Security

- Full tokens are never logged; the relay stores nothing on disk.
- Requests without a valid token or session cookie are rejected with `401`.
- dsh stays on loopback; the plugin only dials outbound.

## Development and tests

```bash
npm install
npm test
```

`npm test` runs the relay end-to-end tests and the bundle tests (entry exports, Config schema, plugin lifecycle, manifest checks). See [`plugin/README.md`](plugin/README.md) for plugin options and the standalone entry point.

## License

MIT
