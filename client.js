/**
 * dsh-forward — browser half.
 *
 * Registers the Forward settings form on the Plugins page. The Relay domain
 * field edits the host row's dsh-forward-server config; the host plugin
 * normalizes a bare domain to https:// and reconnects the tunnel itself.
 */
window.__ModuleLoader__.load({
  id: 'dsh-forward',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useId, useState, useSyncExternalStore } = React

    const NS = 'dshForward'
    const ENTRY_ID = 'dsh-forward'
    const ROW_KEY = 'dsh-forward#dsh-forward'
    const FIELD = 'dsh-forward-server'
    const SAVE_LABEL = 'Save relay domain'
    const SAVING_LABEL = 'Saving relay domain'

    const EN = {
      'config.title': 'Relay domain',
      'config.description': 'Public domain or URL of the dsh-forward relay, for example relay.example.com or https://relay.example.com. A bare domain uses https://. Leave it empty to turn the tunnel off.',
      'config.placeholder': 'relay.example.com',
      'config.summary': 'Relay domain',
      'config.summaryValue': 'Relay domain: {value}',
      'config.saved': 'Saved',
      'config.failed': 'Failed to save the relay domain',
      'config.loading': 'Loading relay configuration…',
      'config.readOnly': 'This profile is read-only; the relay domain cannot be changed here.',
      'config.unavailable': 'Relay configuration is unavailable in this profile.',
    }

    const ZH = {
      'config.title': '中继域名',
      'config.description': 'dsh-forward 中继的公开域名或地址，例如 relay.example.com 或 https://relay.example.com；只填域名时默认使用 https://，留空则关闭隧道。',
      'config.placeholder': 'relay.example.com',
      'config.summary': '中继域名',
      'config.summaryValue': '中继域名：{value}',
      'config.saved': '已保存',
      'config.failed': '保存中继域名失败',
      'config.loading': '正在读取中继配置…',
      'config.readOnly': '当前 profile 为只读，无法在这里修改中继域名。',
      'config.unavailable': '当前 profile 不支持中继配置。',
    }

    const styles = {
      root: { display: 'flex', flexDirection: 'column', gap: '16px', maxWidth: '560px', padding: '4px 0 16px' },
      field: { display: 'flex', flexDirection: 'column', gap: '8px' },
      label: { fontSize: '13px', fontWeight: 500, color: 'var(--dsw-alias-label-primary, inherit)' },
      description: { margin: 0, fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-secondary, inherit)' },
      row: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
      input: {
        boxSizing: 'border-box',
        flex: '1 1 240px',
        minWidth: 0,
        height: '34px',
        padding: '0 10px',
        fontSize: '13px',
        color: 'var(--dsw-alias-label-primary, inherit)',
        background: 'var(--dsw-alias-bg-layer-3, transparent)',
        border: '.5px solid var(--dsw-alias-border-l4, currentColor)',
        borderRadius: 'var(--dsw-radius-md, 6px)',
      },
      note: { margin: 0, fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-secondary, inherit)' },
      error: { margin: 0, fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-state-error-primary, inherit)' },
    }

    const CSS = `
.dsfwd-icon-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-md, 6px);
  color: var(--dsw-alias-brand-primary, currentColor);
  background: transparent;
  cursor: pointer;
  transition: background-color .12s ease, color .12s ease;
}
.dsfwd-icon-button:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, transparent);
  color: var(--dsw-alias-label-primary, currentColor);
}
.dsfwd-icon-button:active:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-active, transparent);
}
.dsfwd-icon-button:focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary, currentColor));
  outline-offset: 2px;
}
.dsfwd-icon-button:disabled {
  opacity: .45;
  cursor: default;
}
.dsfwd-icon {
  display: block;
  width: 18px;
  height: 18px;
  pointer-events: none;
}
.dsfwd-spin {
  animation: dsfwd-spin 1s linear infinite;
}
@keyframes dsfwd-spin {
  to { transform: rotate(360deg); }
}
@media (prefers-reduced-motion: reduce) {
  .dsfwd-spin { animation: none; }
}
`

    function SaveIcon({ busy }) {
      const common = {
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        focusable: false,
      }
      if (busy) {
        return h('svg', { ...common, className: 'dsfwd-icon dsfwd-spin' },
          h('path', { d: 'M12 3a9 9 0 1 0 9 9' }))
      }
      return h('svg', { ...common, className: 'dsfwd-icon' },
        h('path', { d: 'M5 12.5l4.2 4.2L19 7' }))
    }

    function DomainForm({ form, tt, view }) {
      const state = form && form.state
      const value = state && state.value && typeof state.value === 'object' ? state.value : {}
      const saved = typeof value[FIELD] === 'string' ? value[FIELD] : ''
      const [draft, setDraft] = useState(saved)
      const [busy, setBusy] = useState(false)
      const [status, setStatus] = useState(null)
      const id = useId()

      useEffect(() => {
        setDraft(saved)
      }, [saved])

      if (view === 'summary') {
        return saved ? tt('config.summaryValue', { value: saved }) : tt('config.summary')
      }
      if (!form) {
        return h('p', { style: styles.note }, tt('config.unavailable'))
      }

      const writable = Boolean(state && state.writable)
      const loading = Boolean(state && state.status === 'loading')
      const unchanged = draft.trim() === saved
      const disabled = !writable || busy
      const save = () => {
        if (disabled || unchanged) return
        setBusy(true)
        setStatus(null)
        Promise.resolve()
          .then(() => form.mutate([{ op: 'set', path: [FIELD], value: draft.trim() }], state && state.revision))
          .then((ok) => setStatus(ok ? 'saved' : 'error'))
          .catch(() => setStatus('error'))
          .finally(() => setBusy(false))
      }

      return h('div', { style: styles.root },
        h('style', null, CSS),
        h('div', { style: styles.field },
          h('label', { htmlFor: id, style: styles.label }, tt('config.title')),
          h('p', { id: `${id}-description`, style: styles.description }, tt('config.description')),
          h('div', { style: styles.row },
            h('input', {
              id,
              type: 'text',
              value: draft,
              placeholder: tt('config.placeholder'),
              disabled,
              spellCheck: false,
              autoComplete: 'off',
              'aria-describedby': `${id}-description`,
              style: styles.input,
              onChange: (event) => {
                setDraft(event.target.value)
                setStatus(null)
              },
              onKeyDown: (event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  save()
                }
              },
            }),
            h('button', {
              type: 'button',
              className: 'dsfwd-icon-button',
              disabled,
              'aria-disabled': disabled || unchanged || undefined,
              style: unchanged && !disabled ? { opacity: 0.45, cursor: 'default' } : undefined,
              title: busy ? SAVING_LABEL : SAVE_LABEL,
              'aria-label': busy ? SAVING_LABEL : SAVE_LABEL,
              'aria-busy': busy || undefined,
              onClick: save,
            }, h(SaveIcon, { busy }))),
          loading
            ? h('p', { style: styles.note }, tt('config.loading'))
            : writable ? null : h('p', { style: styles.note }, tt('config.readOnly')),
          status ? h('p', {
            role: 'status',
            style: status === 'error' ? styles.error : styles.note,
          }, tt(status === 'error' ? 'config.failed' : 'config.saved')) : null))
    }

    function ConfigPage(props) {
      const { controller, tt, view } = props
      const subscribe = useCallback((listener) => controller.subscribe(listener), [controller])
      const getSnapshot = useCallback(() => controller.getSnapshot(), [controller])
      const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
      const form = { state, mutate: (ops, revision) => controller.mutate(ops, revision) }
      return h(DomainForm, { form, tt, view })
    }

    return {
      name: 'dsh-forward',
      inject: ['slots', 'locale', 'configForms'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { en: EN, zh: ZH }), 'dsh-forward: labels')
        const tt = ctx.locale.bind(NS)
        const controller = ctx.configForms.get(ENTRY_ID)

        ctx.effect(() => ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: ENTRY_ID,
          locale: NS,
        }, (props) => h(ConfigPage, { ...props, tt, controller }))), 'dsh-forward: bundle settings')

        ctx.effect(() => ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: ROW_KEY,
          locale: NS,
        }, (props) => h(ConfigPage, { ...props, tt, controller }))), 'dsh-forward: row settings')
      },
    }
  },
})
