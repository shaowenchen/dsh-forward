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

    const EN = {
      'config.title': 'Relay domain',
      'config.description': 'Public domain or URL of the dsh-forward relay, for example relay.example.com or https://relay.example.com. A bare domain uses https://. Leave it empty to turn the tunnel off.',
      'config.placeholder': 'relay.example.com',
      'config.summary': 'Relay domain',
      'config.summaryValue': 'Relay domain: {value}',
      'config.save': 'Save',
      'config.saving': 'Saving…',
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
      'config.save': '保存',
      'config.saving': '保存中…',
      'config.saved': '已保存',
      'config.failed': '保存中继域名失败',
      'config.loading': '正在读取中继配置…',
      'config.readOnly': '当前 profile 为只读，无法在这里修改中继域名。',
      'config.unavailable': '当前 profile 不支持中继配置。',
    }

    const CSS = `
.dsfwd-config-root {
  display: flex;
  flex-direction: column;
  gap: clamp(12px, 2vw, 16px);
  width: 100%;
  max-width: 560px;
  min-width: 0;
  padding: 4px 0 16px;
  box-sizing: border-box;
}
.dsfwd-config-field {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}
.dsfwd-config-label {
  font-size: 13px;
  font-weight: 500;
  line-height: 1.5;
  color: var(--dsw-alias-label-primary, inherit);
  overflow-wrap: anywhere;
}
.dsfwd-config-description {
  margin: 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--dsw-alias-label-secondary, inherit);
  overflow-wrap: anywhere;
  word-break: break-word;
}
.dsfwd-config-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}
.dsfwd-config-input {
  box-sizing: border-box;
  flex: 1 1 240px;
  min-width: 0;
  width: 100%;
  height: 34px;
  padding: 0 10px;
  font-size: 13px;
  line-height: 1.4;
  color: var(--dsw-alias-label-primary, inherit);
  background: var(--dsw-alias-bg-layer-3, transparent);
  border: .5px solid var(--dsw-alias-border-l4, currentColor);
  border-radius: var(--dsw-radius-md, 6px);
  touch-action: manipulation;
}
.dsfwd-config-button {
  height: 34px;
  min-width: 0;
  padding: 0 14px;
  font-size: 13px;
  line-height: 1.2;
  color: var(--dsw-alias-label-primary-foreground, #fff);
  background: var(--dsw-alias-brand-primary, #4d6bfe);
  border: 0;
  border-radius: var(--dsw-radius-md, 6px);
  white-space: nowrap;
  cursor: pointer;
  touch-action: manipulation;
}
.dsfwd-config-button:disabled {
  opacity: .5;
  cursor: default;
}
.dsfwd-config-button:focus-visible,
.dsfwd-config-input:focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary, currentColor));
  outline-offset: 2px;
}
.dsfwd-config-note,
.dsfwd-config-error {
  margin: 0;
  font-size: 12px;
  line-height: 1.6;
  overflow-wrap: anywhere;
}
.dsfwd-config-note {
  color: var(--dsw-alias-label-secondary, inherit);
}
.dsfwd-config-error {
  color: var(--dsw-alias-state-error-primary, inherit);
}
@media (max-width: 1024px) {
  .dsfwd-config-root {
    padding-left: max(clamp(12px, 2vw, 16px), env(safe-area-inset-left, 0px));
    padding-right: max(clamp(12px, 2vw, 16px), env(safe-area-inset-right, 0px));
    padding-bottom: calc(16px + env(safe-area-inset-bottom, 0px));
  }
  .dsfwd-config-label {
    font-size: 14px;
  }
  .dsfwd-config-description,
  .dsfwd-config-note,
  .dsfwd-config-error {
    font-size: 13px;
  }
  .dsfwd-config-input {
    height: 44px;
    padding: 0 12px;
    font-size: 16px;
  }
  .dsfwd-config-button {
    height: 44px;
    padding: 0 18px;
    font-size: 14px;
  }
}
@media (pointer: coarse) {
  .dsfwd-config-input {
    height: 44px;
    padding: 0 12px;
    font-size: 16px;
  }
  .dsfwd-config-button {
    height: 44px;
    padding: 0 18px;
    font-size: 14px;
  }
}
@media (max-width: 520px) {
  .dsfwd-config-root {
    gap: 12px;
  }
  .dsfwd-config-row {
    flex-direction: column;
    align-items: stretch;
    gap: 10px;
  }
  .dsfwd-config-input,
  .dsfwd-config-button {
    flex: 1 1 auto;
    width: 100%;
  }
  .dsfwd-config-button {
    padding: 0 16px;
  }
}
`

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
        return h('p', { className: 'dsfwd-config-note' }, tt('config.unavailable'))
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

      return h('div', { className: 'dsfwd-config-root' },
        h('style', null, CSS),
        h('div', { className: 'dsfwd-config-field' },
          h('label', { htmlFor: id, className: 'dsfwd-config-label' }, tt('config.title')),
          h('p', { id: `${id}-description`, className: 'dsfwd-config-description' }, tt('config.description')),
          h('div', { className: 'dsfwd-config-row' },
            h('input', {
              id,
              type: 'text',
              className: 'dsfwd-config-input',
              value: draft,
              placeholder: tt('config.placeholder'),
              disabled,
              spellCheck: false,
              autoComplete: 'off',
              autoCapitalize: 'none',
              autoCorrect: 'off',
              inputMode: 'url',
              enterKeyHint: 'done',
              'aria-describedby': `${id}-description`,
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
              className: 'dsfwd-config-button',
              disabled: disabled || unchanged,
              onClick: save,
            }, tt(busy ? 'config.saving' : 'config.save'))),
          loading
            ? h('p', { className: 'dsfwd-config-note' }, tt('config.loading'))
            : writable ? null : h('p', { className: 'dsfwd-config-note' }, tt('config.readOnly')),
          status ? h('p', {
            role: 'status',
            className: status === 'error' ? 'dsfwd-config-error' : 'dsfwd-config-note',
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
