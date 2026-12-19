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
server/   relay server (Node.js, ws)
plugin/   dsh-forward plugin for local dsh
scripts/  install.sh (quick installer)
test/     end-to-end tests (node --test)
```

## Install the plugin

```bash
curl -fsSL https://raw.githubusercontent.com/shaowenchen/dsh-forward/master/scripts/install.sh \
  | sh -s -- --server https://relay.example.com
```

The installer downloads the plugin, adds it to the dsh profile, and writes the single `dsh-forward-server` option into `cordis.patch.yml`. It is safe to re-run. See [`plugin/README.md`](plugin/README.md) for manual install, options and uninstall.

Restart dsh, then open `https://relay.example.com/?token=<dsh token>`.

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
