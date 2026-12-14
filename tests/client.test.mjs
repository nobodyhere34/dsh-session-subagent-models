/*
 * Behaviour test for the client half of @dsh-external/dsh-session-subagent-models.
 *
 * Mounts the real hand-authored bundle (src/client.js) in jsdom against a stubbed
 * HTTP API and drives the interactions a user performs: open, search, toggle,
 * select-all, save, revert, dismiss. Run with `npm test`.
 */
import { JSDOM } from 'jsdom'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const CLIENT = fileURLToPath(new URL('../src/client.js', import.meta.url))
const SESSION = 'session-under-test'

const failures = []
let checks = 0

function check(name, condition, detail) {
  checks += 1
  if (condition) return
  failures.push(detail === undefined ? name : `${name} — ${detail}`)
}

/* ---------------------------------------------------------------- environment */

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://127.0.0.1:4173/',
  pretendToBeVisual: true,
})
const { window } = dom

globalThis.window = window
globalThis.document = window.document
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true })
globalThis.HTMLElement = window.HTMLElement
globalThis.Element = window.Element
globalThis.Node = window.Node
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window)
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window)
globalThis.IS_REACT_ACT_ENVIRONMENT = true

// jsdom implements no layout, so scrollIntoView is absent; the panel only uses it to
// keep the keyboard cursor on screen.
window.Element.prototype.scrollIntoView = function scrollIntoView() {}

/* ---------------------------------------------------------------------- api */

const SNAPSHOT = [
  { provider: 'aside-gateway-3d8', model: 'Qwen3.8-Flash-Next-NVFP4' },
  { provider: 'aside-gateway-srd', model: 'DeepSeek-V4-Flash-0731' },
]
const CATALOG = {
  providers: [
    {
      id: 'aside-gateway-srd',
      name: 'Aside SRD',
      models: [
        { id: 'DeepSeek-V4-Flash-0731', name: 'DeepSeek V4 Flash 0731' },
        { id: 'GLM-5.2', name: 'GLM-5.2' },
      ],
    },
    {
      id: 'swift-domestic',
      name: 'Swift 国内',
      models: [
        { id: 'glm-5.3-flashx', name: 'GLM-5.3 FlashX' },
        { id: 'kimi-k3.1-pro', name: 'Kimi K3.1 Pro' },
      ],
    },
    { id: 'deepseek-account', name: 'DeepSeek Account', models: [], unavailable: true },
  ],
}

let override = null
let failCatalog = false
let policyAvailable = true
let delegation = true
let seam = 'live-setting'
const calls = []

const fetchStub = async (url, init) => {
  const target = String(url)
  const method = (init && init.method) || 'GET'
  calls.push({ method, url: target, body: init === undefined ? null : init.body })
  const reply = (body, status = 200) => ({ ok: status < 400, status, json: async () => body })
  if (target.endsWith('/catalog')) {
    return failCatalog ? reply({ error: 'catalog unavailable' }, 503) : reply(CATALOG)
  }
  if (target.includes(`/session/${SESSION}`)) {
    if (method === 'PUT') override = JSON.parse(init.body).routes
    if (method === 'DELETE') override = null
    return reply({
      sessionId: SESSION,
      host: SNAPSHOT,
      override,
      effective: override === null ? SNAPSHOT : override,
      live: true,
      policyAvailable,
      delegation,
      seam,
    })
  }
  return reply({ error: 'not found' }, 404)
}
window.fetch = fetchStub
globalThis.fetch = fetchStub

/* -------------------------------------------------------------------- mount */

const React = (await import('react')).default
const { createRoot } = await import('react-dom/client')
/* React 19 exports act from the react package; react-dom/test-utils only warns. */
const { act } = React

const loaded = []
window.__ModuleLoader__ = { load: (definition) => loaded.push(definition) }
new Function(readFileSync(CLIENT, 'utf8'))()

check('bundle declares its module id', loaded.length === 1 && loaded[0].id === '@dsh-external/dsh-session-subagent-models')

const client = loaded[0].factory((id) => {
  if (id === 'react') return React
  throw new Error(`unexpected require: ${id}`)
})

check('client declares the slots injection', JSON.stringify(client.inject) === '["slots"]')

const registrations = []
client.apply({
  get: (name) => (name === 'slots'
    ? { inject: (_slot, register) => register(), register: (options) => { registrations.push(options); return () => {} } }
    : undefined),
})

check('chip registers in the composer tool row', registrations.some(entry => entry.name === 'conversation.input.left'))
check('panel registers on the frame overlay', registrations.some(entry => entry.name === 'shell.overlay'))
check('chip registration injects the session id', typeof registrations[0].inject === 'function')

const container = window.document.getElementById('root')
const root = createRoot(container)

async function flush() {
  await act(async () => {
    for (let index = 0; index < 6; index += 1) await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
    for (let index = 0; index < 6; index += 1) await Promise.resolve()
  })
}

async function render() {
  await act(async () => {
    root.render(React.createElement(React.Fragment, null,
      React.createElement(client.Chip, { sessionId: SESSION }),
      React.createElement(client.Panel, null),
    ))
  })
  await flush()
}

const $ = (selector) => container.querySelector(selector)
const $$ = (selector) => [...container.querySelectorAll(selector)]
const textOf = (selector) => {
  const node = $(selector)
  return node === null ? null : node.textContent
}
const rowFor = (model) => $$('.ssm-row').find((node) => node.textContent.includes(model)) || null
const isOn = (node) => node !== null && node.getAttribute('data-on') === 'true'

async function click(node) {
  if (node === null) throw new Error('click target missing')
  await act(async () => {
    node.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }))
  })
  await flush()
}

async function typeInto(node, value) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
  await act(async () => {
    setter.call(node, value)
    node.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await flush()
}

await render()

/* ------------------------------------------------------------------- chip */

check('chip renders', $('.ssm-pill') !== null)
check('panel starts closed', $('.ssm-panel') === null)
check('chip reports the effective route count', textOf('.ssm-pill-count') === '2', textOf('.ssm-pill-count'))
check('chip starts without the override mark', $('.ssm-pill').getAttribute('data-override') === 'false')

await click($('.ssm-pill'))

check('panel opens as a dialog', $('.ssm-panel') !== null && $('.ssm-panel').getAttribute('role') === 'dialog')
check('header names the surface', textOf('.ssm-title') === '子智能体模型', textOf('.ssm-title'))
check('badge reports the host-setting source', textOf('.ssm-badge') === '全局设置', textOf('.ssm-badge'))
check('active pills mirror the effective routes', $$('.ssm-chip').length === 2, String($$('.ssm-chip').length))
check('host routes are tagged', $$('.ssm-tag[data-kind="mark"]').length === 2, String($$('.ssm-tag').length))
check('save is disabled while clean', $('.ssm-primary').disabled === true)
check('revert is hidden without an override', $('.ssm-danger') === null)
check('footer states the session scope', textOf('.ssm-note').includes('仅本会话'), textOf('.ssm-note'))

/* ----------------------------------------------------------------- toggling */

await click(rowFor('GLM-5.2'))

check('toggling selects the row', isOn(rowFor('GLM-5.2')))
check('a row announces its selected state', rowFor('GLM-5.2').getAttribute('aria-selected') === 'true')
check('pill list follows the selection', $$('.ssm-chip').length === 3, String($$('.ssm-chip').length))
check('unsaved delta is announced', $$('.ssm-badge').some((node) => node.textContent.includes('+1') && node.textContent.includes('未保存')))
check('save enables when dirty', $('.ssm-primary').disabled === false)

await click(rowFor('GLM-5.2'))
check('toggling again clears the row', !isOn(rowFor('GLM-5.2')))
check('save returns to disabled when clean again', $('.ssm-primary').disabled === true)

// the second pill is the catalogue-backed snapshot route, so its row can be re-selected
await click($$('.ssm-chip-x')[1])
check('removing a pill deselects that route', $$('.ssm-chip').length === 1, String($$('.ssm-chip').length))
check('removal marks the diff', $$('.ssm-badge').some((node) => node.textContent.includes('−1')))

await click(rowFor('DeepSeek-V4-Flash-0731'))
check('re-adding restores the route', $$('.ssm-chip').length === 2, String($$('.ssm-chip').length))

/* -------------------------------------------------------------------- save */

await click(rowFor('GLM-5.2'))
await click($('.ssm-primary'))

const puts = calls.filter((call) => call.method === 'PUT')
check('save issues one PUT', puts.length === 1, String(puts.length))
check('PUT carries exactly the selected routes', (() => {
  if (puts.length !== 1) return false
  const labels = JSON.parse(puts[0].body).routes
    .map((route) => `${route.provider}/${route.model}`)
    .sort()
  return JSON.stringify(labels) === JSON.stringify([
    'aside-gateway-3d8/Qwen3.8-Flash-Next-NVFP4',
    'aside-gateway-srd/DeepSeek-V4-Flash-0731',
    'aside-gateway-srd/GLM-5.2',
  ])
})(), puts.length === 1 ? puts[0].body : 'no PUT')
check('saved state reports the session override', $$('.ssm-badge').some((node) => node.textContent === '会话覆盖'))
check('success is reported in place', textOf('.ssm-status') !== null && textOf('.ssm-status').includes('已保存'), textOf('.ssm-status'))
check('revert appears once an override exists', $('.ssm-danger') !== null)
check('chip marks the override', $('.ssm-pill').getAttribute('data-override') === 'true')
check('save is disabled again after a successful write', $('.ssm-primary').disabled === true)
check('a saved list shows no unsaved delta', $$('.ssm-badge').every((node) => !node.textContent.includes('未保存')))

/* ------------------------------------------------------------------ search */

await typeInto($('.ssm-search'), 'glm')
check('search narrows the list', $$('.ssm-row').length === 2, String($$('.ssm-row').length))
check('search keeps the selected pills', $$('.ssm-chip').length === 3)

await typeInto($('.ssm-search'), 'zzz')
check('empty search result explains itself', textOf('.ssm-empty') !== null && textOf('.ssm-empty').includes('没有匹配'), textOf('.ssm-empty'))
await typeInto($('.ssm-search'), '')

/* --------------------------------------------------------------- keyboard */

await typeInto($('.ssm-search'), '')
const searchInput = $('.ssm-search')
const press = async (key) => {
  await act(async () => {
    searchInput.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  })
  await flush()
}
const activeId = () => searchInput.getAttribute('aria-activedescendant')

check('no keyboard cursor before the first arrow', activeId() === null, String(activeId()))
await press('ArrowDown')
check('ArrowDown places the cursor on the first row', activeId() === 'ssm-row-0', String(activeId()))
check('the cursor is reflected on the row', $$('.ssm-row')[0].getAttribute('data-active') === 'true')
await press('ArrowDown')
check('ArrowDown advances the cursor', activeId() === 'ssm-row-1', String(activeId()))
await press('ArrowUp')
check('ArrowUp retreats the cursor', activeId() === 'ssm-row-0', String(activeId()))
await press('End')
check('End jumps to the last row', activeId() === `ssm-row-${$$('.ssm-row').length - 1}`, String(activeId()))
await press('Home')
check('Home returns to the first row', activeId() === 'ssm-row-0', String(activeId()))

const firstRow = $$('.ssm-row')[0]
const firstWasOn = isOn(firstRow)
await press('Enter')
check('Enter toggles the row under the cursor', isOn($$('.ssm-row')[0]) !== firstWasOn)
await press('Enter')
check('Enter toggles it back', isOn($$('.ssm-row')[0]) === firstWasOn)

await typeInto(searchInput, 'glm')
check('typing clears the keyboard cursor', activeId() === null, String(activeId()))
await typeInto(searchInput, '')

/* ----------------------------------------------------------- only-selected */

await click($('.ssm-filter'))
check('filter marks itself pressed', $('.ssm-filter').getAttribute('data-on') === 'true')
check('only-selected hides unselected rows', $$('.ssm-row').length === 3, String($$('.ssm-row').length))
await click($('.ssm-filter'))
check('filter releases', $('.ssm-filter').getAttribute('data-on') === 'false')

/* --------------------------------------------------------------- group ops */

const groups = $$('.ssm-group')
const domestic = groups.find((group) => group.textContent.includes('swift-domestic'))
await click(domestic.querySelector('.ssm-group-act'))
check('select-all adds a whole provider', domestic.querySelectorAll('.ssm-row[data-on="true"]').length === 2)
await click(domestic.querySelector('.ssm-group-act'))
check('the same control clears the provider', domestic.querySelectorAll('.ssm-row[data-on="true"]').length === 0)

/* ----------------------------------------------------------------- revert */

await click($('.ssm-danger'))
const deletes = calls.filter((call) => call.method === 'DELETE')
check('revert issues one DELETE', deletes.length === 1, String(deletes.length))
check('revert restores the snapshot routes', $$('.ssm-chip').length === 2, String($$('.ssm-chip').length))
check('revert reports success', textOf('.ssm-status').includes('恢复'), textOf('.ssm-status'))
check('revert clears the override badge', $$('.ssm-badge').every((node) => node.textContent !== '会话覆盖'))
check('chip drops its override mark', $('.ssm-pill').getAttribute('data-override') === 'false')

/* ------------------------------------------------- draft reset (no override) */

await click(rowFor('GLM-5.2'))
check('a draft with no override still offers a way out', $('.ssm-danger') !== null)
check('that control reads as discarding the draft', textOf('.ssm-danger') === '放弃修改', textOf('.ssm-danger'))
await click($('.ssm-danger'))
check('discarding restores the snapshot routes', $$('.ssm-chip').length === 2, String($$('.ssm-chip').length))
check('discarding leaves nothing dirty', $('.ssm-primary').disabled === true)
check('discarding issues no request', calls.filter(call => call.method === 'PUT').length === 1)

/* ------------------------------------------------------- capability states */

policyAvailable = false
await click($('.ssm-x'))
await click($('.ssm-pill'))
check('a missing Host setting is announced', $$('.ssm-badge').some((node) => node.textContent === '模型选择未启用'))
check('a missing Host setting blocks saving', $('.ssm-primary').disabled === true)
check('a missing Host setting explains itself', textOf('.ssm-status') !== null && textOf('.ssm-status').includes('不会生效'), textOf('.ssm-status'))

policyAvailable = true
delegation = false
await click($('.ssm-x'))
await click($('.ssm-pill'))
check('a deployment without delegation is announced', $$('.ssm-badge').some((node) => node.textContent === '暂无子智能体工具'))
check('an unwatched policy still allows saving a draft', (await (async () => {
  await click(rowFor('GLM-5.2'))
  const enabled = $('.ssm-primary').disabled === false
  await click($('.ssm-danger'))
  return enabled
})()))

delegation = true
await click($('.ssm-x'))
await click($('.ssm-pill'))

/* ------------------------------------------- Host-generation seam labelling */

seam = 'session-projection'
await click($('.ssm-x'))
await click($('.ssm-pill'))
check('a projection Host labels the baseline as a snapshot', textOf('.ssm-badge') === '创建时快照', textOf('.ssm-badge'))
check('a projection Host tags routes as snapshots', $$('.ssm-tag').some((node) => node.textContent === '快照'))

seam = 'unsupported'
policyAvailable = false
await click($('.ssm-x'))
await click($('.ssm-pill'))
check('an unsupported Host is named', $$('.ssm-badge').some((node) => node.textContent === '宿主版本不支持'))
check('an unsupported Host explains itself', textOf('.ssm-status') !== null && textOf('.ssm-status').includes('没有子智能体路由授权接缝'), textOf('.ssm-status'))

seam = 'live-setting'
policyAvailable = true
await click($('.ssm-x'))
await click($('.ssm-pill'))

/* ------------------------------------------------------------- empty guard */

for (const pill of [...$$('.ssm-chip-x')]) await click(pill)
check('clearing everything disables save', $('.ssm-primary').disabled === true)
check('clearing everything explains the floor', textOf('.ssm-note').includes('至少保留 1 个模型'), textOf('.ssm-note'))
check('empty selection is stated in the panel', textOf('.ssm-active-empty') !== null && textOf('.ssm-active-empty').includes('尚未选择'), textOf('.ssm-active-empty'))

/* ------------------------------------------- catalog failure keeps the panel */

failCatalog = true
await click($('.ssm-x'))
await click($('.ssm-pill'))
check('catalog failure is reported in place', textOf('.ssm-status') !== null && textOf('.ssm-status').includes('目录加载失败'), textOf('.ssm-status'))
check('catalog failure keeps the panel open', $('.ssm-panel') !== null)
failCatalog = false

/* ---------------------------------------------------------------- dismiss */

const outside = window.document.createElement('div')
window.document.body.appendChild(outside)
await act(async () => {
  outside.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true }))
})
await flush()
check('outside pointerdown closes the panel', $('.ssm-panel') === null)
check('chip reflects the closed state', $('.ssm-pill').getAttribute('aria-expanded') === 'false')

await click($('.ssm-pill'))
await act(async () => {
  window.document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
})
await flush()
check('escape closes the panel', $('.ssm-panel') === null)

/* ------------------------------------------------------------------- report */

console.log(`${checks - failures.length}/${checks} checks passed`)
if (failures.length > 0) {
  console.log('\nFAILURES')
  for (const failure of failures) console.log(` - ${failure}`)
  process.exitCode = 1
}
