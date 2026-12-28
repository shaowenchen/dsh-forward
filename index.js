// Package-root entry for the dsh-forward bundle. Cordis resolves the plugin
// row `name: dsh-forward` here. The implementation and subpath modules live
// under plugin/lib; re-export them so the published package stays one module
// graph while plugin/ remains the reviewable source directory.
export {
  Config,
  apply,
  inject,
  name,
  TunnelClient,
  discoverTokenFromWebApp,
  normalizeRelayUrl,
} from './plugin/lib/index.js'
