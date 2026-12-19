# dsh-forward plugin

Cordis/dsh plugin that connects the local dsh web UI to a dsh-forward relay.

## Quick install

```bash
curl -fsSL https://raw.githubusercontent.com/shaowenchen/dsh-forward/master/scripts/install.sh \
  | sh -s -- --server https://relay.example.com
```

Options: `--server <relay>` (required), `--profile <name>` (default `web`), `--proxy <prefix>` (when GitHub is unreachable). The script downloads the plugin to `~/.dsh/plugins/dsh-forward`, adds it to the profile and writes the `dsh-forward-server` option into `cordis.patch.yml`. Safe to re-run.

## Manual install

```bash
dsh plugin --profile web add file:/absolute/path/to/dsh-forward/plugin
```

Add to `cordis.patch.yml`:

```yaml
- insert:
    - id: dsh-forward
      name: dsh-forward
      config:
        dsh-forward-server: https://relay.example.com
```

Restart dsh. On startup the plugin reads the local dsh token and web address automatically, dials the relay outbound, registers the tunnel, and reconnects/re-registers on its own. Open `https://relay.example.com/?token=<dsh token>`.

## Uninstall

```bash
dsh plugin --profile web remove dsh-forward
rm -rf ~/.dsh/plugins/dsh-forward
```

Remove the `- insert:` block for `dsh-forward` from `cordis.patch.yml`, then restart dsh.

## Standalone entry (testing only)

```bash
node plugin/bin/dsh-remote.js --relay http://127.0.0.1:8080 --upstream http://127.0.0.1:3080 --token <dsh_token>
```
