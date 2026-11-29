/**
 * Smoke harness for the browser half: loads the Module Loader bundle with a
 * stubbed `react` and a minimal DOM, then exercises the real code paths: the
 * menu row, its two-layer dialog, the POST, the hover button, and the panel.
 *
 * Run with the bundled node:
 *   $env:ELECTRON_RUN_AS_NODE=1; & 'D:\deepseek\DeepSeek Harness.exe' test\client-smoke.mjs
 */
import { readFile } from 'node:fs/promises'

let failures = 0

/**
 * @param {string} name
 * @param {() => Promise<void>|void} fn
 */
async function check(name, fn) {
  try {
    await fn()
    console.log(`  ok   ${name}`)
  } catch (error) {
    failures += 1
    console.log(`  FAIL ${name}: ${error instanceof Error ? error.stack : String(error)}`)
  }
}

/**
 * @param {unknown} actual
 * @param {unknown} expected
 * @param {string} what
 */
function equal(actual, expected, what) {
  if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

/** @param {string} value @param {string} expected @param {string} what */
function includes(value, expected, what) {
  if (!String(value).includes(expected)) throw new Error(`${what}: expected to include ${JSON.stringify(expected)}, got ${JSON.stringify(value)}`)
}

/** @param {unknown} value @param {string} what */
function truthy(value, what) {
  if (!value) throw new Error(`${what}: expected a truthy value, got ${JSON.stringify(value)}`)
}

/** A DOM node stub with just the surface the plugin touches. */
class Node {
  constructor(tag) {
    this.tagName = String(tag ?? '').toUpperCase()
    this.style = {}
    this.children = []
    this.attributes = {}
    this.listeners = {}
    this.textContent = ''
    this.disabled = false
    this.removed = false
    this.focused = false
    this.parent = undefined
  }

  setAttribute(key, value) { this.attributes[key] = value }

  append(...kids) {
    for (const kid of kids) {
      if (kid !== null && typeof kid === 'object') kid.parent = this
      this.children.push(kid)
    }
  }

  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn) }

  removeEventListener(type, fn) {
    const list = this.listeners[type] ?? []
    const at = list.indexOf(fn)
    if (at !== -1) list.splice(at, 1)
  }

  remove() {
    this.removed = true
    const siblings = this.parent?.children
    if (Array.isArray(siblings)) {
      const at = siblings.indexOf(this)
      if (at !== -1) siblings.splice(at, 1)
    }
  }

  focus() { this.focused = true }

  dispatch(type, event = {}) {
    for (const fn of [...(this.listeners[type] ?? [])]) {
      fn({ target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...event })
    }
  }

  /** Supports only the `[attr="value"]` selector the dialogs use. */
  querySelector(selector) {
    const match = /^(\w+)?\[([\w-]+)="([^"]*)"\]$/.exec(selector)
    if (match === null) return null
    const [, tag, key, value] = match
    return find(this, (node) => (tag === undefined || node.tagName === tag.toUpperCase())
      && node.attributes?.[key] === value) ?? null
  }
}

/** Depth-first search over DOM nodes. */
function find(node, predicate) {
  if (node === undefined || node === null || typeof node !== 'object') return undefined
  if (predicate(node)) return node
  for (const child of node.children ?? []) {
    const hit = find(child, predicate)
    if (hit !== undefined) return hit
  }
  return undefined
}

/** Collect every text fragment below a DOM node. */
function textOf(node) {
  if (node === undefined || node === null) return ''
  if (typeof node === 'string') return node
  if (node.nodeType === 3) return node.textContent
  return `${node.textContent ?? ''}${(node.children ?? []).map(textOf).join('')}`
}

/** Every button below a DOM node. */
function buttonsOf(node) {
  const out = []
  const walk = (cursor) => {
    if (cursor === undefined || cursor === null || typeof cursor !== 'object') return
    if (cursor.tagName === 'BUTTON') out.push(cursor)
    for (const child of cursor.children ?? []) walk(child)
  }
  walk(node)
  return out
}

/** The button whose text equals `label`. */
function buttonByLabel(node, label) {
  const hit = buttonsOf(node).find((button) => textOf(button).trim() === label)
  if (hit === undefined) {
    throw new Error(`no button labelled ${JSON.stringify(label)}; have ${JSON.stringify(buttonsOf(node).map((b) => textOf(b).trim()))}`)
  }
  return hit
}

/** Let the promise chain settle. */
function tick(ms = 20) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')

/** Minimal React stand-in: createElement plus inert hooks. */
const React = {
  createElement: (type, props, ...children) => ({
    type,
    props: props ?? {},
    children: children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false),
  }),
  Fragment: Symbol('Fragment'),
  useMemo: (fn) => fn(),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useCallback: (fn) => fn,
  useEffect: () => {},
}

let registration = null
globalThis.Node = Node
globalThis.window = {
  __ModuleLoader__: {
    load: ({ id, factory }) => {
      registration = {
        id,
        exports: factory((specifier) => {
          if (specifier === 'react') return React
          throw new Error(`unexpected require("${specifier}")`)
        }),
      }
    },
  },
  getComputedStyle: () => ({ backgroundColor: 'rgb(32, 32, 32)' }),
  dispatchEvent: () => {},
}
Object.defineProperty(globalThis, 'navigator', { value: { language: 'zh-CN' }, configurable: true })
globalThis.CustomEvent = class CustomEvent { constructor(type) { this.type = type } }

const body = new Node('body')
const head = new Node('head')
globalThis.document = {
  body,
  head,
  documentElement: new Node('html'),
  baseURI: 'http://127.0.0.1:60080/',
  createElement: (tag) => new Node(tag),
  createTextNode: (value) => {
    const node = new Node('#text')
    node.nodeType = 3
    node.textContent = String(value)
    return node
  },
  getElementById: (id) => find(head, (node) => node.id === id) ?? find(body, (node) => node.id === id) ?? null,
  addEventListener: () => {},
  removeEventListener: () => {},
}

const requests = []
globalThis.fetch = async (url, init) => {
  requests.push({ url, init })
  return { ok: true, status: 200, json: async () => ({ ok: true, value: { sessionId: 'session-1' } }) }
}

await import(`data:text/javascript,${encodeURIComponent(source)}`)

/** The slot key a registration answers to. */
function slotKey(options) {
  return `${options.name}:${options.id ?? options.key}`
}

/** Mount the plugin and hand back its registrations plus a fake context. */
function mount(uiWorkspace) {
  const calls = []
  let refreshed = 0
  const ctx = {
    slots: {
      inject: (slot, factory) => { calls.push({ slot, factory }) },
      register: (options, component) => { calls.push({ register: options, component }) },
    },
    get: (name) => {
      if (name === 'sessions') return { refresh: () => { refreshed += 1 } }
      if (name === 'uiWorkspace') return uiWorkspace
      return undefined
    },
  }
  registration.exports.apply(ctx)
  // The shipped slots are declared asynchronously, so the plugin registers from
  // inside the inject factories; run them the way the host would.
  for (const call of [...calls]) {
    if (call.factory !== undefined) call.factory()
  }
  const registered = calls.filter((call) => call.register !== undefined)
  const registrations = registered.map((call) => call.register)
  lastMounted = {
    calls,
    registrations,
    refreshed: () => refreshed,
    components: Object.fromEntries(registered.map((call) => [slotKey(call.register), call.component])),
  }
  return lastMounted
}

/** The registrations of the most recent {@link mount}. */
let lastMounted = undefined

/** The sidebar's hover delete button of the most recent {@link mount}. */
function rowAction() {
  return lastMounted.components['sidebar.workspaces.session.row.action:session-manager.row']
}

/** Clear nodes the dialogs append to `document`. */
function resetDocument() {
  body.children.length = 0
  head.children.length = 0
}

await check('the bundle registers itself under the package id', () => {
  equal(registration?.id, 'dsh-session-manager', 'module id')
})

await check('apply exports both hooks and registers four slots', () => {
  equal(typeof registration.exports.apply, 'function', 'apply')
  equal(registration.exports.inject.includes('slots'), true, 'inject slots')
  const mounted = mount()
  const found = mounted.registrations.map(slotKey)
  equal(found.length, 4, `four registrations, got ${JSON.stringify(found)}`)
  includes(found.join(','), 'sidebar.workspaces.session.menu.item:session-manager.menu', 'menu row')
  includes(found.join(','), 'sidebar.workspaces.session.row.action:session-manager.row', 'hover button')
  includes(found.join(','), 'main:session-manager', 'panel body')
  includes(found.join(','), 'sidebar.panellist:session-manager', 'panel row')
  const orders = mounted.registrations.map((options) => options.order)
  equal(orders.includes(550), true, 'menu order 550')
  equal(orders.includes(300), true, 'row order 300')
  equal(orders.includes(60), true, 'panel order 60')
})

await check('the menu row says 删除会话 and closes the menu when clicked', async () => {
  resetDocument()
  const mounted = mount()
  const MenuItem = mounted.components['sidebar.workspaces.session.menu.item:session-manager.menu']
  let closed = 0
  const element = MenuItem({
    sessionId: 'session-1',
    displayTitle: 'Greeting',
    useMenuOpenState: () => [true, (value) => { if (value === false) closed += 1 }],
  })
  equal(textOf(element).trim(), '删除会话…', 'label')
  element.props.onClick()
  equal(closed, 1, 'menu closed')
  equal(find(body, (node) => node.attributes?.role === 'dialog') !== undefined, true, 'dialog opened')
  buttonByLabel(body, '取消').dispatch('click')
  await tick()
})

await check('the menu row leads with the red trash glyph', async () => {
  const mounted = mount()
  const MenuItem = mounted.components['sidebar.workspaces.session.menu.item:session-manager.menu']
  const element = MenuItem({
    sessionId: 'session-1',
    displayTitle: 'Greeting',
    useMenuOpenState: () => [true, () => {}],
  })
  equal(element.children.length, 2, 'glyph and label')
  const [glyph, label] = element.children
  equal(glyph.type, 'span', 'glyph wrapper')
  equal(glyph.props.style.color, '#e5484d', 'glyph colour')
  equal(glyph.children[0].type?.name, 'TrashGlyph', 'glyph shape')
  equal(textOf(label).trim(), '删除会话…', 'label text')
})

await check('the hover button carries the trash action label and opens the dialog', async () => {
  resetDocument()
  const mounted = mount()
  const RowAction = mounted.components['sidebar.workspaces.session.row.action:session-manager.row']
  const element = RowAction({ sessionId: 'session-1', displayTitle: 'Greeting' })
  equal(element.props.className, 'dsh-session-manager-row-action', 'class')
  equal(element.props['aria-label'], '删除会话', 'aria label')
  element.props.onClick({ preventDefault() {}, stopPropagation() {} })
  equal(find(body, (node) => node.attributes?.role === 'dialog') !== undefined, true, 'dialog opened')
  buttonByLabel(body, '取消').dispatch('click')
  await tick()
})

await check('the chooser offers both destinations and cancel', async () => {
  resetDocument()
  const mounted = mount()
  const RowAction = mounted.components['sidebar.workspaces.session.row.action:session-manager.row']
  RowAction({ sessionId: 'session-6', displayTitle: 'Pick' }).props.onClick({ preventDefault() {}, stopPropagation() {} })
  const dialog = find(body, (node) => node.attributes?.role === 'dialog')
  const labels = buttonsOf(dialog).map((button) => textOf(button).trim())
  equal(JSON.stringify(labels), JSON.stringify(['取消', '回收站', '删除']), 'chooser buttons')
  buttonByLabel(dialog, '取消').dispatch('click')
  await tick()
  equal(find(body, (node) => node.attributes?.['data-dsm-overlay'] === '1'), undefined, 'dismissed')
})

await check('choosing 回收站 asks once more and POSTs the trash mode', async () => {
  resetDocument()
  const mounted = mount()
  const RowAction = mounted.components['sidebar.workspaces.session.row.action:session-manager.row']
  const before = requests.length
  RowAction({ sessionId: 'session-7', displayTitle: 'Hello' }).props.onClick({ preventDefault() {}, stopPropagation() {} })
  buttonByLabel(find(body, (node) => node.attributes?.role === 'dialog'), '回收站').dispatch('click')
  await tick()
  const layered = find(body, (node) => node.attributes?.role === 'alertdialog')
  equal(layered !== undefined, true, 'second layer shown')
  includes(textOf(layered), '移入回收站', 'trash wording')
  equal(textOf(layered).includes('null'), false, 'no stray null in the second layer')
  equal(requests.length, before, 'no request before the second confirmation')
  buttonByLabel(layered, '是，移入回收站').dispatch('click')
  await tick()
  equal(requests.length - before, 1, 'one request')
  equal(requests.at(-1).url, 'http://127.0.0.1:60080/dsh-session-delete/delete', 'url')
  const body7 = JSON.parse(requests.at(-1).init.body)
  equal(body7.sessionId, 'session-7', 'body session')
  equal(body7.mode, 'trash', 'body mode')
  equal(requests.at(-1).init.signal !== undefined, true, 'the request carries an abort signal')
  equal(requests.at(-1).init.headers['content-type'], 'application/json', 'json content type')
  equal(mounted.refreshed(), 1, 'list refreshed')
  equal(find(body, (node) => node.attributes?.['data-dsm-overlay'] === '1'), undefined, 'dialogs closed')
})

await check('choosing 删除 POSTs the purge mode after its own confirmation', async () => {
  resetDocument()
  const mounted = mount()
  const RowAction = mounted.components['sidebar.workspaces.session.row.action:session-manager.row']
  const before = requests.length
  RowAction({ sessionId: 'session-8', displayTitle: 'Gone' }).props.onClick({ preventDefault() {}, stopPropagation() {} })
  buttonByLabel(find(body, (node) => node.attributes?.role === 'dialog'), '删除').dispatch('click')
  await tick()
  const layered = find(body, (node) => node.attributes?.role === 'alertdialog')
  includes(textOf(layered), '永久删除', 'purge wording')
  buttonByLabel(layered, '是，永久删除').dispatch('click')
  await tick()
  equal(requests.length - before, 1, 'one request')
  equal(JSON.parse(requests.at(-1).init.body).mode, 'purge', 'body mode')
})

await check('the second layer can be declined', async () => {
  resetDocument()
  const mounted = mount()
  const RowAction = mounted.components['sidebar.workspaces.session.row.action:session-manager.row']
  const before = requests.length
  RowAction({ sessionId: 'session-9', displayTitle: 'Nope' }).props.onClick({ preventDefault() {}, stopPropagation() {} })
  buttonByLabel(find(body, (node) => node.attributes?.role === 'dialog'), '删除').dispatch('click')
  await tick()
  buttonByLabel(find(body, (node) => node.attributes?.role === 'alertdialog'), '否').dispatch('click')
  await tick()
  equal(requests.length, before, 'no request')
  equal(find(body, (node) => node.attributes?.role === 'alertdialog'), undefined, 'second layer closed')
  // Declining closes the flow: the first layer handed over to the second one.
  equal(find(body, (node) => node.attributes?.['data-dsm-overlay'] === '1'), undefined, 'no dialog left open')
})

await check('deleting the Session on screen clears the main view', async () => {
  resetDocument()
  let cleared = 0
  mount({
    selection: { getSnapshot: () => ({ sessionId: 'session-11' }) },
    clearMain: () => { cleared += 1 },
  })
  const RowAction = rowAction()
  RowAction({ sessionId: 'session-11', displayTitle: 'Open' }).props.onClick({ preventDefault() {}, stopPropagation() {} })
  buttonByLabel(find(body, (node) => node.attributes?.role === 'dialog'), '删除').dispatch('click')
  await tick()
  buttonByLabel(find(body, (node) => node.attributes?.role === 'alertdialog'), '是，永久删除').dispatch('click')
  await tick()
  equal(cleared, 1, 'main view cleared')
})

await check('deleting another Session leaves the main view untouched', async () => {
  resetDocument()
  let cleared = 0
  mount({
    selection: { getSnapshot: () => ({ sessionId: 'session-11' }) },
    clearMain: () => { cleared += 1 },
  })
  const RowAction = rowAction()
  RowAction({ sessionId: 'session-12', displayTitle: 'Other' }).props.onClick({ preventDefault() {}, stopPropagation() {} })
  buttonByLabel(find(body, (node) => node.attributes?.role === 'dialog'), '回收站').dispatch('click')
  await tick()
  buttonByLabel(find(body, (node) => node.attributes?.role === 'alertdialog'), '是，移入回收站').dispatch('click')
  await tick()
  equal(cleared, 0, 'main view untouched')
})

await check('an unreadable main view is left alone, and the view reference still answers', () => {
  const { openSessionId, leaveDeletedSession } = registration.exports.internals
  mount(undefined)
  equal(openSessionId(), undefined, 'no uiWorkspace means no id')
  leaveDeletedSession(['session-1'])
  mount({ mainReference: { sessionId: 'session-13' } })
  equal(openSessionId(), 'session-13', 'the view reference answers')
  let cleared = 0
  mount({ mainReference: { sessionId: 'session-13' }, clearMain: () => { cleared += 1 } })
  leaveDeletedSession(['session-13'])
  equal(cleared, 1, 'cleared through the view reference')
})

await check('the Sessions tab renders rows and the batch bar', () => {
  const SessionsTab = registration.exports.internals.SessionsTab
  equal(typeof SessionsTab, 'function', 'sessions tab component')
  const tree = SessionsTab({
    data: {
      sessions: [
        {
          sessionId: 'session-1',
          title: 'Greeting',
          lastUsedAt: 1_700_000_000_000,
          workspacePath: 'D:\\mulu',
          running: true,
        },
      ],
      trash: [],
    },
    reload: () => {},
  })
  const text = JSON.stringify(tree)
  includes(text, '全选', 'select all')
  includes(text, '移入回收站', 'batch action')
  // React elements are lazy: render the row itself to read its text.
  const row = find(tree, (node) => node.props?.entry !== undefined)
  truthy(row !== undefined, 'one row element')
  const rowText = JSON.stringify(row.type(row.props))
  includes(rowText, 'Greeting', 'row title')
  includes(rowText, '运行中', 'running tag')
})

await check('the Recycle-bin tab renders entries and its batch actions', () => {
  const TrashTab = registration.exports.internals.TrashTab
  equal(typeof TrashTab, 'function', 'trash tab component')
  const tree = TrashTab({
    data: {
      sessions: [],
      trash: [{ sessionId: 'session-2', title: 'Old', deletedAt: 1_700_000_000_000, sizeBytes: 2048 }],
    },
    reload: () => {},
  })
  const text = JSON.stringify(tree)
  includes(text, '恢复', 'restore')
  includes(text, '彻底删除', 'purge')
  includes(text, '清空回收站', 'empty bin')
  includes(text, 'Old', 'entry title')
  includes(text, '全选', 'select all')
  includes(text, '恢复所选', 'batch restore')
  includes(text, '彻底删除所选', 'batch purge')
  const boxes = []
  const walk = (node) => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item)
      return
    }
    if (node === null || typeof node !== 'object') return
    if (node.props?.type === 'checkbox') boxes.push(node)
    walk(node.children)
  }
  walk(tree)
  equal(boxes.length, 2, 'a select-all box and one row box')
  truthy(boxes.every((box) => box.props.checked === false), 'both boxes start unchecked')
  truthy(boxes[1].props['aria-label'].includes('Old'), 'the row box names its entry')
})

await check('the panel shell exposes both tabs and a refresh button', () => {
  const Panel = registration.exports.internals.ManagerPanel
  equal(typeof Panel, 'function', 'panel component')
  const text = JSON.stringify(Panel({}))
  includes(text, '会话管理器', 'title')
  includes(text, '回收站', 'trash tab')
  includes(text, '刷新', 'refresh')
})

await check('the sidebar icon renders an svg at the requested size', () => {
  const Icon = registration.exports.internals.ManagerIcon
  const svg = Icon({ size: 18 })
  equal(svg.type, 'svg', 'svg element')
  equal(svg.props.width, 18, 'width')
  equal(svg.props['aria-hidden'], 'true', 'hidden from AT')
})

if (failures > 0) {
  console.log(`\n${failures} check(s) failed`)
  process.exitCode = 1
} else {
  console.log('\nall client checks passed')
}
