/*
 * Visual preview for the session-subagent-models panel.
 *
 * Builds a standalone page that mounts the real client bundle inside a mock
 * composer strip with a stubbed API, so the chip and the editor can be inspected
 * (and screenshotted) in both themes without launching the Harness GUI.
 *
 *   bash dev/preview-build.sh && python3 -m http.server 4173 --directory dev/out
 *   http://127.0.0.1:4173/index.html?theme=dark&scene=override
 */
import React from 'react'
import { createRoot } from 'react-dom/client'

const h = React.createElement
const params = new URLSearchParams(location.search)
const SCENE = params.get('scene') || 'snapshot'
const THEME = params.get('theme') || 'light'

/* ------------------------------------------------------- module loader shim */

const loaded = []
window.__ModuleLoader__ = { load: (definition) => loaded.push(definition) }

const source = await import('./client-module.js')
source.boot()

const entry = loaded[0]
const client = entry.factory((id) => {
  if (id === 'react') return React
  throw new Error(`unexpected require: ${id}`)
})

/* ------------------------------------------------------------------ fixtures */

const FULL_CATALOG = {
  providers: [
    { id: 'swift-domestic', name: 'Swift 国内', models: [
      { id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash' },
      { id: 'glm-5.3-flashx', name: 'GLM-5.3 FlashX' },
      { id: 'kimi-k3.1-pro', name: 'Kimi K3.1 Pro' },
    ] },
    { id: 'swift-anthropic', name: 'Swift Anthropic', models: [
      { id: 'claude-opus-5', name: 'Claude Opus 5' },
      { id: 'claude-sonnet-5', name: 'Claude Sonnet 5' },
      { id: 'claude-fable-5.1', name: 'Claude Fable 5.1' },
    ] },
    { id: 'swift-openai', name: 'Swift OpenAI', models: [
      { id: 'gpt-6-astra', name: 'GPT-6 Astra' },
      { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol' },
    ] },
    { id: 'aside-gateway-3d6', name: 'Aside 3D6', models: [
      { id: 'Qwen3.6-27B', name: 'Qwen3.6 27B' },
    ] },
    { id: 'aside-gateway-srd', name: 'Aside SRD', models: [
      { id: 'DeepSeek-V4-Flash-0731', name: 'DeepSeek V4 Flash 0731' },
      { id: 'GLM-5.2', name: 'GLM-5.2' },
      { id: 'Qwen3.8-27B', name: 'Qwen3.8 27B' },
    ] },
    { id: 'deepseek-account', name: 'DeepSeek Account', models: [], unavailable: true },
  ],
}

const SMALL_CATALOG = {
  providers: [
    { id: 'aside-gateway-srd', name: 'Aside SRD', models: [
      { id: 'DeepSeek-V4-Flash-0731', name: 'DeepSeek V4 Flash 0731' },
      { id: 'GLM-5.2', name: 'GLM-5.2' },
      { id: 'Qwen3.8-27B', name: 'Qwen3.8 27B' },
    ] },
    { id: 'swift-domestic', name: 'Swift 国内', models: [
      { id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash' },
      { id: 'glm-5.3-flashx', name: 'GLM-5.3 FlashX' },
    ] },
  ],
}

const CATALOG = SCENE === 'compact' ? SMALL_CATALOG : FULL_CATALOG
const SNAPSHOT = [
  { provider: 'aside-gateway-3d8', model: 'Qwen3.8-Flash-Next-NVFP4' },
  { provider: 'aside-gateway-srd', model: 'DeepSeek-V4-Flash-0731' },
]
const SESSION = 'session-preview'

let override = null
if (SCENE === 'override') {
  override = [
    { provider: 'aside-gateway-srd', model: 'DeepSeek-V4-Flash-0731' },
    { provider: 'swift-domestic', model: 'glm-5.3-flashx' },
  ]
}
if (SCENE === 'empty') override = []

const sessionInfo = () => ({
  sessionId: SESSION,
  host: SNAPSHOT,
  override,
  effective: override === null ? SNAPSHOT : override,
  live: true,
  policyAvailable: SCENE !== 'unavailable',
  delegation: SCENE !== 'unwatched',
  // `snapshot` stands for an earlier 0.2.x Host that folded a creation snapshot.
  seam: SCENE === 'snapshot' ? 'session-projection' : SCENE === 'unavailable' ? 'unsupported' : 'live-setting',
})

const fetchStub = async (url, init) => {
  const target = String(url)
  const method = (init && init.method) || 'GET'
  const reply = (body, status = 200) => ({ ok: status < 400, status, json: async () => body })
  if (target.endsWith('/catalog')) return reply(CATALOG)
  if (target.includes(`/session/${SESSION}`)) {
    if (method === 'PUT') override = JSON.parse(init.body).routes
    if (method === 'DELETE') override = null
    return reply(sessionInfo())
  }
  return reply({ error: 'not found' }, 404)
}
window.fetch = fetchStub
globalThis.fetch = fetchStub

/* --------------------------------------------------------------- mock frame */

const style = {
  app: {
    display: 'flex', flexDirection: 'column', height: '100vh',
    background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-primary)',
    fontFamily: 'var(--dsw-font-family, system-ui)', fontSize: '14px',
  },
  head: {
    display: 'flex', alignItems: 'center', gap: '8px', height: '44px', padding: '0 18px',
    borderBottom: '0.5px solid var(--dsw-alias-border-l2)',
    color: 'var(--dsw-alias-label-secondary)', fontSize: '13px',
  },
  crumb: { color: 'var(--dsw-alias-label-tertiary)' },
  thread: {
    flex: 1, minHeight: 0, padding: '28px 24px', overflow: 'auto',
    display: 'flex', flexDirection: 'column', gap: '12px', alignItems: 'flex-end',
    fontSize: 'var(--dsh-content-font-size, 14px)',
  },
  userBubble: {
    maxWidth: '560px', padding: '10px 14px', borderRadius: '14px',
    background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)',
    fontSize: 'var(--dsh-content-font-size, 14px)', lineHeight: 1.6,
  },
  assistant: {
    alignSelf: 'flex-start', maxWidth: '620px', color: 'var(--dsw-alias-label-secondary)',
    fontSize: '13px', lineHeight: 1.7,
  },
  composerWrap: { padding: '0 24px 20px' },
  composer: {
    display: 'flex', flexDirection: 'column',
    border: '0.5px solid var(--dsw-alias-border-l2)', borderRadius: '16px',
    background: 'var(--dsw-alias-bg-layer-1)', padding: '10px 8px 0',
  },
  textarea: {
    padding: '0 4px 14px', color: 'var(--dsw-alias-label-tertiary)',
    fontSize: 'var(--dsh-content-font-size, 14px)', lineHeight: 1.6,
  },
  /* Mirrors InputBar.module.css .row / .tools / .trailing so the chip is judged in place. */
  row: {
    display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between',
    gap: '12px', padding: '2px 0 6px', minWidth: 0,
  },
  tools: { display: 'flex', alignItems: 'center', gap: '12px', minWidth: 0 },
  trailing: { display: 'flex', alignItems: 'center', gap: '12px', flex: 'none', marginLeft: 'auto' },
  iconBtn: {
    width: '28px', height: '28px', display: 'flex', alignItems: 'center', justifyContent: 'center',
    borderRadius: 'var(--dsw-radius-sm)', color: 'var(--dsw-alias-label-secondary)',
    background: 'var(--dsw-alias-interactive-bg-hover)', fontSize: '16px', flex: 'none',
  },
  selectChip: {
    display: 'flex', alignItems: 'center', height: '28px', padding: '0 8px',
    borderRadius: 'var(--dsw-radius-sm)', color: 'var(--dsw-alias-label-secondary)',
    fontSize: 'var(--dsh-content-font-size-secondary, 13px)', lineHeight: '20px', whiteSpace: 'nowrap',
  },
  send: {
    width: '28px', height: '28px', borderRadius: '999px', flex: 'none',
    background: 'var(--dsw-alias-button-primary-fill)', color: 'var(--dsw-alias-label-primary-foreground)',
    display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '13px',
  },
}

function App() {
  return h('div', { style: style.app },
    h('div', { style: style.head },
      h('span', null, 'dsh'),
      h('span', { style: style.crumb }, '/'),
      h('span', null, '会话'),
      h('span', { id: 'probe', style: { ...style.crumb, marginLeft: 'auto', fontFamily: 'monospace' } }, 'measuring…'),
    ),
    h('div', { style: style.thread },
      h('div', { style: style.userBubble }, '子智能体能不能只用我挑的那几个模型？'),
      h('div', { style: style.assistant }, '可以。输入框左侧的「子模型」只改这一个会话，全局设置不动。'),
    ),
    h('div', { style: style.composerWrap },
      h('div', { style: style.composer },
        h('div', { style: style.textarea }, '给 [DSH] 发送消息…'),
        h('div', { style: style.row },
          h('div', { style: style.tools },
            h('div', { style: style.iconBtn }, '+'),
            h('div', { style: style.selectChip }, '完全权限'),
            h(client.Chip, { sessionId: SESSION }),
          ),
          h('div', { style: style.trailing },
            h('div', { style: style.selectChip }, 'deepseek-v4.1-flash-1017 Max'),
            h('div', { style: style.send }, '↑'),
          ),
        ),
      ),
    ),
    h(client.Panel, null),
  )
}

if (THEME === 'dark') window.document.body.setAttribute('data-ds-dark-theme', '')
// Exactly what ui-layout's ThemePresenter writes: one inline variable on body.
// The secondary size, its delta and the markdown ladder all derive from it in CSS.
const FONT = params.get('font')
if (FONT !== null) {
  window.document.body.style.setProperty('--dsh-content-font-size', `${FONT}px`)
}

createRoot(window.document.getElementById('root')).render(h(App))

// Publish the measured result in the page, so a screenshot states the number.
setTimeout(() => {
  const panel = window.document.querySelector('.ssm-panel')
  const row = window.document.querySelector('.ssm-row')
  const badge = window.document.querySelector('.ssm-badge')
  const probe = window.document.getElementById('probe')
  if (probe === null) return
  const read = (node) => (node === null ? '-' : getComputedStyle(node).fontSize)
  const vars = (node) => {
    if (node === null) return '-'
    const cs = getComputedStyle(node)
    return ['--ssm-fs', '--ssm-fs-xs', '--ssm-fs-sm'].map((n) => `${n}=${cs.getPropertyValue(n).trim() || '∅'}`).join(' ')
  }
  probe.textContent = `font=${FONT ?? 'default'} | panel=${read(panel)} row=${read(row)} badge=${read(badge)} | ${vars(badge)}`
}, 700)

requestAnimationFrame(() => {
  setTimeout(() => {
    const chip = window.document.querySelector('[aria-haspopup="dialog"]')
    if (chip !== null) chip.click()
  }, 120)
})
