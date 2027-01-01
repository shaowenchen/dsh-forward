// Client bundle smoke test: the factory registers the Forward settings forms
// and ships matching English/Chinese dictionaries without a browser.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

function loadClient() {
  let factory
  const window = {
    __ModuleLoader__: {
      load(options) {
        assert.equal(options.id, 'dsh-forward')
        factory = options.factory
      },
    },
  }
  vm.runInNewContext(source, { window, console })
  assert.equal(typeof factory, 'function')
  const React = {
    createElement: () => null,
    useCallback: (fn) => fn,
    useEffect: () => {},
    useId: () => 'id',
    useState: (value) => [value, () => {}],
    useSyncExternalStore: () => ({}),
  }
  return factory((name) => {
    if (name === 'react') return React
    throw new Error(`unexpected client require: ${name}`)
  })
}

test('client bundle registers Forward row and bundle settings forms', () => {
  const plugin = loadClient()
  assert.equal(plugin.name, 'dsh-forward')
  assert.deepEqual(Array.from(plugin.inject), ['slots', 'locale', 'configForms'])

  const registrations = []
  const disposes = []
  let locale = null
  const ctx = {
    locale: {
      register(namespace, dictionaries) {
        locale = { namespace, dictionaries }
        return () => {}
      },
      bind() {
        return (key, params) => {
          const template = key
          if (!params) return template
          return template.replace(/\{(\w+)\}/g, (_, name) => params[name] ?? '')
        }
      },
    },
    configForms: {
      get(name) {
        assert.equal(name, 'dsh-forward')
        return {
          subscribe: () => () => {},
          getSnapshot: () => ({ status: 'ready', value: {}, writable: true, revision: 0 }),
          mutate: async () => true,
        }
      },
    },
    slots: {
      inject(_name, callback) {
        const dispose = callback()
        if (typeof dispose === 'function') disposes.push(dispose)
        return () => {}
      },
      register(options, component) {
        registrations.push({ options, component })
        return () => {}
      },
    },
    effect(callback) {
      const dispose = callback()
      return typeof dispose === 'function' ? dispose : undefined
    },
  }

  plugin.apply(ctx)

  assert.equal(locale.namespace, 'dshForward')
  assert.deepEqual(Object.keys(locale.dictionaries.en).sort(), Object.keys(locale.dictionaries.zh).sort())
  // Clickable action labels: one English word or 2-4 Chinese characters.
  for (const key of ['config.save', 'config.saving']) {
    assert.match(locale.dictionaries.en[key], /^\S+$/, `${key} English label must be one word`)
    const chinese = locale.dictionaries.zh[key].replace(/[.…]+$/, '')
    assert.ok(chinese.length >= 2 && chinese.length <= 4, `${key} Chinese label must be 2-4 characters`)
  }
  const slots = registrations.map(entry => entry.options)
  assert.deepEqual(slots.map(option => option.name).sort(), ['plugins.bundle.config', 'plugins.row.config'])
  assert.equal(slots.find(option => option.name === 'plugins.bundle.config').key, 'dsh-forward')
  assert.equal(slots.find(option => option.name === 'plugins.row.config').key, 'dsh-forward#dsh-forward')
  for (const entry of registrations) assert.equal(typeof entry.component, 'function')
})
