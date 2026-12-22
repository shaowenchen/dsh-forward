# dsh-forward

Expose a local DeepSeek Harness (dsh) Web UI through a public relay, using the dsh token itself as the only credential.

```
browser --HTTPS--> relay --outbound WebSocket--> dsh-forward plugin --> dsh web (127.0.0.1:3080)
```

- Stateless relay: in-memory `token -> tunnel` map, zero config, nothing persisted.
- One token, one dsh: different tokens route to different dsh instances on the same relay.
- Byte-for-byte forwarding of the original dsh page -- HTML, JS, `/api/*`, SSE, uploads and WebSocket.
- Same URL shape as local dsh: `http://<relay>/?token=<dsh_token>`.

## Layout

```
package.json       installable dsh bundle (plugin entry + relay metadata)
index.js           bundle entry: re-exports the plugin from plugin/lib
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

Two supported ways; no npm registry or npm account is needed.

### Option A — install straight from GitHub

```bash
dsh plugin --profile web add github:shaowenchen/dsh-forward
```

This installs the `master` branch. Pin a tag or commit for a reproducible install (pushed `v*` tags trigger the Release workflow):

```bash
dsh plugin --profile web add github:shaowenchen/dsh-forward#v0.3.0
dsh plugin --profile web add github:shaowenchen/dsh-forward#2432fc5
```

### Option B — install a GitHub Release tarball

Every `v*` tag runs `.github/workflows/release.yml`, which packs the repository root with `npm pack` and attaches `dsh-forward-<version>.tgz` to the [Releases](https://github.com/shaowenchen/dsh-forward/releases). Download the tarball, or pass its URL, and install it:

```bash
dsh plugin --profile web add ./dsh-forward-0.3.0.tgz
# or directly from the release:
dsh plugin --profile web add https://github.com/shaowenchen/dsh-forward/releases/download/v0.3.0/dsh-forward-0.3.0.tgz
```

For local development, `npm pack` in the repository root produces the same tarball; install it with `dsh plugin --profile web add ./dsh-forward-<version>.tgz` or link the checkout with `dsh plugin --profile web add ./`.

Then configure the relay URL. Either open **Plugins > dsh-forward** in the dsh Web UI and fill in the relay address (the legacy `dsh-forward-server` key and the optional `token` field are exposed there), or override the bundle's row in the profile's `cordis.patch.yml`:

```yaml
- id: dsh-forward
  name: dsh-forward
  config:
    dsh-forward-server: https://relay.example.com
```

The bundle's own layer inserts the row with `dsh-forward-server: ''`, which leaves the plugin inactive with a warning until a relay is set. A patch row with an `id` replaces that row's entire `config`, so restate any other keys you need (for example `token`) alongside `dsh-forward-server`. Restart dsh after editing the profile patch; the plugin then discovers the local dsh token and web address, dials the relay outbound, registers the tunnel, and reconnects/re-registers on its own.

Open `https://relay.example.com/?token=<dsh token>`.

## Upgrade

Re-run the `add` command with the new spec (the tag, or the new release tarball):

```bash
dsh plugin --profile web add github:shaowenchen/dsh-forward
dsh plugin --profile web add ./dsh-forward-<new-version>.tgz
```

`dsh plugin --profile web update dsh-forward` refreshes a GitHub-installed package from its spec. A tag-pinned install (`#v0.3.0`) stays on that tag until you `add` a new one.

## Uninstall

```bash
dsh plugin --profile web remove dsh-forward
```

If the profile's `cordis.patch.yml` contains a hand-written `dsh-forward` insert block, remove it too; leaving it makes the row refer to a package that is no longer installed. Then restart dsh.

### Upgrading from the old `file:` install

Older versions were installed by copying `plugin/` to `~/.dsh/plugins/dsh-forward` and running `dsh plugin --profile web add file:~/.dsh/plugins/dsh-forward`. To move to the standard bundle:

1. `dsh plugin --profile web remove dsh-forward`
2. `dsh plugin --profile web add github:shaowenchen/dsh-forward` (or the release tarball form above)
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
| `LOG_LEVEL` | `info` | log level |

`GET /healthz` returns `{"status":"ok","version":"...","commit":"...","tunnels":N}`.

Put a TLS-terminating reverse proxy in front if needed; keep `Host` and `Upgrade` headers.

## Security

- Full tokens are never logged; the relay stores nothing on disk.
- Requests without a valid token or session cookie are rejected with `401`.
- dsh stays on loopback; the plugin only dials outbound.

## Tests

```bash
npm test
```

`npm test` runs the relay end-to-end tests and the bundle tests (entry exports, Config schema, plugin lifecycle, manifest checks). See [`plugin/README.md`](plugin/README.md) for plugin options and the standalone entry point.
