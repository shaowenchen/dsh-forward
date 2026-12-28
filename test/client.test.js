// Client bundle smoke tests: the factory registers the Forward settings forms,
// and the save control renders as an icon-only button with an English label.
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

  const frames = []
  const nextSlot = (init) => {
    const frame = frames[frames.length - 1]
    const index = frame.index++
    if (!(index in frame.states)) frame.states[index] = init()
    return frame.states[index]
  }
  const React = {
    createElement(type, props, ...children) {
      return {
        type,
        props: {
          ...(props || {}),
          ...(children.length === 1 ? { children: children[0] } : children.length > 1 ? { children } : {}),
        },
      }
    },
    useCallback: (fn) => fn,
    useEffect: () => {},
    useId: () => 'dsfwd-test-id',
    useState: (initial) => [nextSlot(() => initial), () => {}],
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  }
  const renderNode = (node) => {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return node
    if (Array.isArray(node)) return node.map(renderNode)
    if (typeof node.type === 'function') {
      const frame = { index: 0, states: [] }
      frames.push(frame)
      let output
      try {
        output = node.type(node.props)
      } finally {
        frames.pop()
      }
      return renderNode(output)
    }
    const raw = node.props?.children
    const children = raw === undefined ? [] : Array.isArray(raw) ? raw.map(renderNode) : [renderNode(raw)]
    return { type: node.type, props: node.props, children }
  }
  const plugin = factory((name) => {
    if (name === 'react') return React
    throw new Error(`unexpected client require: ${name}`)
  })
  return { plugin, renderComponent: (component, props) => renderNode(React.createElement(component, props)) }
}

function createContext() {
  const registrations = []
  let locale = null
  const ctx = {
    locale: {
      register(namespace, dictionaries) {
        locale = { namespace, dictionaries }
        return () => {}
      },
      bind() {
        return (key, params) => {
          if (!params) return key
          return key.replace(/\{(\w+)\}/g, (_, name) => params[name] ?? '')
        }
      },
    },
    configForms: {
      get(name) {
        assert.equal(name, 'dsh-forward')
        return {
          subscribe: () => () => {},
          getSnapshot: () => ({ status: 'ready', value: { 'dsh-forward-server': 'relay.example.com' }, writable: true, revision: 0 }),
          mutate: async () => true,
        }
      },
    },
    slots: {
      inject(_name, callback) {
        const dispose = callback()
        return () => dispose?.()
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
  return { ctx, registrations, getLocale: () => locale }
}

function findNodes(node, predicate, found = []) {
  if (!node || typeof node !== 'object') return found
  if (Array.isArray(node)) {
    for (const child of node) findNodes(child, predicate, found)
    return found
  }
  if (predicate(node)) found.push(node)
  for (const child of node.children ?? []) findNodes(child, predicate, found)
  return found
}

function textNodes(node, found = []) {
  if (typeof node === 'string' || typeof node === 'number') found.push(String(node))
  else if (Array.isArray(node)) for (const child of node) textNodes(child, found)
  else if (node && typeof node === 'object') for (const child of node.children ?? []) textNodes(child, found)
  return found
}

test('client bundle registers Forward row and bundle settings forms', () => {
  const { plugin, renderComponent } = loadClient()
  assert.equal(plugin.name, 'dsh-forward')
  assert.deepEqual(Array.from(plugin.inject), ['slots', 'locale', 'configForms'])

  const { ctx, registrations, getLocale } = createContext()
  plugin.apply(ctx)

  const locale = getLocale()
  assert.equal(locale.namespace, 'dshForward')
  assert.deepEqual(Object.keys(locale.dictionaries.en).sort(), Object.keys(locale.dictionaries.zh).sort())
  const slots = registrations.map(entry => entry.options)
  assert.deepEqual(slots.map(option => option.name).sort(), ['plugins.bundle.config', 'plugins.row.config'])
  assert.equal(slots.find(option => option.name === 'plugins.bundle.config').key, 'dsh-forward')
  assert.equal(slots.find(option => option.name === 'plugins.row.config').key, 'dsh-forward#dsh-forward')
  for (const entry of registrations) assert.equal(typeof entry.component, 'function')

  const bundleEntry = registrations.find(entry => entry.options.name === 'plugins.bundle.config')
  const tree = renderComponent(bundleEntry.component, { view: 'page' })
  const button = findNodes(tree, node => node.type === 'button')[0]
  assert.ok(button, 'save button renders')
  assert.equal(button.props.className, 'dsfwd-icon-button')
  assert.equal(button.props.title, 'Save relay domain')
  assert.equal(button.props['aria-label'], 'Save relay domain')
  assert.equal(button.props.type, 'button')
  assert.equal(Boolean(button.props.disabled), false, 'save button stays focusable while unchanged')
  assert.equal(button.props['aria-disabled'], true, 'unchanged save is marked inactive')
  assert.deepEqual(textNodes(button), [], 'save button has no visible text')
  assert.equal(findNodes(button, node => node.type === 'svg').length, 1, 'save button uses an inline SVG icon')
})
