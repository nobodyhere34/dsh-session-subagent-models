/*
 * @dsh-external/dsh-session-subagent-models — client half (hand-authored ModuleLoader CJS bundle).
 *
 * Two registrations share one module-level store:
 *  - `conversation.input.left` (session scope) renders the trigger in the composer tool row;
 *  - `shell.overlay` (root scope) renders the editor above every panel boundary, so
 *    the popover escapes the composer's clipping and stacking context.
 *
 * The panel is the only place a session's allowed subagent routes are edited: it writes
 * through the plugin's HTTP API, which installs a per-session mask over the shipped
 * `subagentModelSelectionPolicy` projection. Nothing here touches global settings.
 *
 * Type rides the reader's content-font axis (`--dsh-content-font-size`) and every colour,
 * radius and hairline comes from a theme token; the dock pill copies the shape of the
 * composer's own statistic pills so the tool row reads as one family.
 */
window.__ModuleLoader__.load({
  id: '@dsh-external/dsh-session-subagent-models',
  factory: (require) => {
    const module = { exports: {} }
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useMemo, useRef, useSyncExternalStore } = React

    const API_ROOT = '/dsh-session-subagent-models/api'
    const SEP = '\u0000'
    const PANEL_WIDTH = 400
    const PANEL_MAX_HEIGHT = 520
    const STYLE_ID = 'dsh-session-subagent-models-style'
    const UNKNOWN_GROUP = 'session-subagent-models:unknown'

    /* ---------------------------------------------------------------- store */

    const store = {
      open: false,
      sessionId: null,
      anchorEl: null,
      nonce: 0,
      listeners: new Set(),
      subscribe(fn) {
        store.listeners.add(fn)
        return () => store.listeners.delete(fn)
      },
      snapshot() {
        return store.nonce
      },
      patch(next) {
        Object.assign(store, next)
        store.nonce += 1
        for (const fn of [...store.listeners]) fn()
      },
    }

    /** Last known policy per session, so the dock pill states itself without an open panel. */
    const sessionCache = new Map()
    let catalogCache = null

    /* ------------------------------------------------------------------ api */

    async function api(path, init) {
      const response = await fetch(`${API_ROOT}${path}`, init)
      let body = null
      try {
        body = await response.json()
      } catch {
        body = null
      }
      if (!response.ok) throw new Error((body && body.error) || `HTTP ${response.status}`)
      return body
    }

    const keyOf = (route) => `${route.provider}${SEP}${route.model}`
    const partsOf = (key) => {
      const at = key.indexOf(SEP)
      return { provider: key.slice(0, at), model: key.slice(at + 1) }
    }

    /** The catalogue changes while the page lives (providers connect, models retire): always refetch. */
    function loadCatalog() {
      return api('/catalog').then((body) => {
        catalogCache = Array.isArray(body && body.providers) ? body.providers : []
        return catalogCache
      })
    }

    function refreshSession(sessionId) {
      return api(`/session/${encodeURIComponent(sessionId)}`).then((info) => {
        sessionCache.set(sessionId, info)
        return info
      })
    }

    /* ---------------------------------------------------------------- styles */

    const CSS = `
/* Type scale: one upstream reading, every level expressed in em. Deriving sizes with
   calc() over a var() that itself holds min()/max() does not resolve, so the steps are
   relative and inherit the axis for free. */
.ssm-root {
  /* The content axis is an integer px value set on body by the theme presenter; the
     derived secondary reading is itself a min()/max() expression. Re-deriving sizes
     with calc() over that expression is fragile, so each level takes the axis value
     directly and steps down in whole pixels. */
  --ssm-fs: var(--dsh-content-font-size-secondary, 13px);
  /* The body reading is the axis minus 1–2px; the steps below it stay two and three
     pixels under that, floored so a small axis keeps them legible. */
  --ssm-fs-sm: max(12px, calc(var(--dsh-content-font-size, 14px) - 3px));
  --ssm-fs-xs: max(11px, calc(var(--dsh-content-font-size, 14px) - 4px));
  --ssm-line: 1.55;
}

/* Trigger chip: the composer tool row's own chip geometry (28px, radius-sm, secondary
   ink), so it sits beside the permission and model selects as a sibling control. */
.ssm-pill {
  display: inline-flex; align-items: center; gap: 4px;
  box-sizing: border-box; max-width: 100%; height: 28px; padding: 0 4px 0 8px;
  border: none; border-radius: var(--dsw-radius-sm); background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit; font-size: var(--dsh-content-font-size-secondary, 13px); line-height: 20px;
  font-variant-numeric: tabular-nums; white-space: nowrap; cursor: pointer;
  transition: background 120ms ease, color 120ms ease;
}
.ssm-pill svg { width: 14px; height: 14px; flex: none; }
.ssm-pill[data-override='true'] .ssm-pill-count { color: var(--dsw-alias-label-primary); }
.ssm-pill[aria-expanded='true'] { background: var(--dsw-alias-interactive-bg-hover); }
@media (hover: hover) {
  .ssm-pill:hover { background: var(--dsw-alias-interactive-bg-hover); }
}
.ssm-pill:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
}
.ssm-pill-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.ssm-pill-sep { color: var(--dsw-alias-separator-primary); }
.ssm-pill-count { font-weight: 500; }
/* The row is an inline-size container; below its threshold the sibling chips drop
   their labels, so this one does too and leaves the icon plus count. */
@container (max-width: 560px) {
  .ssm-pill { padding: 0 6px; gap: 3px; }
  .ssm-pill-label, .ssm-pill-sep { display: none; }
}

/* Editor */
.ssm-panel {
  position: fixed; z-index: 2147483000; display: flex; flex-direction: column;
  width: clamp(320px, 32em, 520px); max-width: calc(100vw - 24px);
  max-height: min(${PANEL_MAX_HEIGHT}px, 72vh);
  border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-lg);
  background: var(--dsw-menu-surface-fill, var(--dsw-alias-bg-overlay));
  -webkit-backdrop-filter: var(--dsw-menu-backdrop-filter, blur(20px));
  backdrop-filter: var(--dsw-menu-backdrop-filter, blur(20px));
  color: var(--dsw-alias-label-primary);
  font-family: var(--dsw-font-family, inherit);
  font-size: var(--ssm-fs); line-height: var(--ssm-line);
  text-align: left; overflow: hidden;
  box-shadow: 0 16px 40px rgba(0, 0, 0, 0.14), 0 3px 10px rgba(0, 0, 0, 0.06);
  animation: ssm-in 140ms cubic-bezier(0.2, 0.7, 0.3, 1);
}
@keyframes ssm-in { from { opacity: 0; transform: translateY(4px) scale(0.99); } to { opacity: 1; transform: none; } }
@media (prefers-reduced-motion: reduce) { .ssm-panel { animation: none; } }
body[data-ds-dark-theme] .ssm-panel {
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.5), 0 2px 8px rgba(0, 0, 0, 0.3);
}

.ssm-head { display: flex; align-items: center; gap: 8px; padding: 11px 8px 8px 14px; }
.ssm-head-text { display: flex; flex-direction: column; gap: 3px; min-width: 0; flex: 1; }
.ssm-title-row { display: flex; align-items: center; gap: 8px; min-width: 0; flex-wrap: wrap; }
.ssm-title { margin: 0; font-size: inherit; font-weight: 500; }
.ssm-badges { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.ssm-badge {
  display: inline-flex; align-items: center; height: 1.45em; padding: 0 0.45em;
  border: 0.5px solid var(--dsw-alias-border-l1); border-radius: 999px;
  background: transparent; color: var(--dsw-alias-label-tertiary);
  font-size: var(--ssm-fs-xs); line-height: 1; white-space: nowrap;
}
.ssm-badge[data-tone='accent'] { border-color: var(--dsw-alias-border-l2); color: var(--dsw-alias-label-secondary); }
.ssm-badge[data-tone='delta'],
.ssm-badge[data-tone='warn'] { border-color: var(--dsw-alias-state-warn-primary); color: var(--dsw-alias-state-warn-label); }
.ssm-x {
  flex: none; width: 1.9em; height: 1.9em; display: inline-flex; align-items: center; justify-content: center;
  padding: 0; border: 0; border-radius: var(--dsw-radius-sm); background: transparent;
  color: var(--dsw-alias-label-tertiary); cursor: pointer; transition: background 120ms ease, color 120ms ease;
}
.ssm-x:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }

.ssm-active {
  display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 0 14px 12px;
  max-height: 6.2em;
  overflow-y: auto; overscroll-behavior: contain; scrollbar-width: none;
}
.ssm-active::-webkit-scrollbar { display: none; }
.ssm-chip {
  display: inline-flex; align-items: center; gap: 3px; max-width: 260px; flex: none;
  padding: 0 2px 0 8px; box-sizing: border-box;
  border: 0.5px solid var(--dsw-alias-border-l1); border-radius: 999px;
  background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary);
  font-size: var(--ssm-fs-xs); line-height: 1.7; height: 1.7em;
  white-space: nowrap; overflow: hidden;
}
.ssm-chip-model { overflow: hidden; text-overflow: ellipsis; }
.ssm-chip-x {
  flex: none; width: 1.25em; height: 1.25em;
  display: inline-flex; align-items: center; justify-content: center;
  padding: 0; border: 0; border-radius: 999px; background: transparent;
  color: var(--dsw-alias-label-secondary); cursor: pointer;
}
.ssm-chip-x:hover { background: var(--dsw-alias-interactive-bg-hover-accent); color: var(--dsw-alias-label-primary); }
.ssm-active-empty { margin: 0; font-size: var(--ssm-fs-xs); line-height: 1.5; color: var(--dsw-alias-label-tertiary); }

.ssm-search-row { display: flex; align-items: center; gap: 8px; padding: 0 14px 9px; }
.ssm-search-box { position: relative; flex: 1; min-width: 0; display: flex; align-items: center; }
.ssm-search-icon {
  position: absolute; left: 9px; top: 50%; transform: translateY(-50%);
  color: var(--dsw-alias-label-tertiary); pointer-events: none; display: flex;
}
.ssm-search {
  flex: 1; min-width: 0; height: 2.35em; padding: 0 10px 0 27px; box-sizing: border-box;
  border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary);
  font: inherit; font-size: var(--ssm-fs-sm);
  outline: none; transition: border-color 120ms ease;
}
.ssm-search::placeholder { color: var(--dsw-alias-label-tertiary); }
.ssm-search:focus { border-color: var(--dsw-alias-border-l4); }
.ssm-filter {
  flex: none; height: 2.35em; padding: 0 0.7em; box-sizing: border-box;
  border: 0.5px solid transparent; border-radius: var(--dsw-radius-md);
  background: transparent; color: var(--dsw-alias-label-tertiary);
  font: inherit; font-size: var(--ssm-fs-xs); white-space: nowrap; cursor: pointer;
  transition: background 120ms ease, color 120ms ease, border-color 120ms ease;
}
.ssm-filter:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); }
.ssm-filter[data-on='true'] {
  border-color: var(--dsw-alias-border-l3); color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-interactive-bg-hover);
}

.ssm-list-wrap {
  position: relative; flex: 1; min-height: 0; display: flex;
  border-top: 0.5px solid var(--dsw-alias-border-l1);
}
.ssm-list-wrap::before, .ssm-list-wrap::after {
  content: ''; position: absolute; left: 0; right: 0; height: 16px; z-index: 2;
  pointer-events: none; opacity: 0; transition: opacity 140ms ease;
}
.ssm-list-wrap::before {
  top: 0;
  background: linear-gradient(to bottom, var(--dsw-menu-surface-fill, var(--dsw-alias-bg-overlay)), transparent);
}
.ssm-list-wrap::after {
  bottom: 0;
  background: linear-gradient(to top, var(--dsw-menu-surface-fill, var(--dsw-alias-bg-overlay)), transparent);
}
.ssm-list-wrap[data-top='true']::before { opacity: 1; }
.ssm-list-wrap[data-bottom='true']::after { opacity: 1; }

.ssm-list {
  flex: 1; min-width: 0; overflow-y: auto; overscroll-behavior: contain; padding: 0 6px 6px;
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}
.ssm-empty { margin: 0; padding: 18px 10px 22px; text-align: center; color: var(--dsw-alias-label-tertiary); }

.ssm-group { margin-top: 2px; }
.ssm-group + .ssm-group { border-top: 0.5px solid var(--dsw-alias-border-l1); margin-top: 6px; padding-top: 4px; }
.ssm-group-head {
  position: sticky; top: 0; z-index: 1; display: flex; align-items: center; gap: 7px;
  min-height: 2em; padding: 0 8px;
  background: var(--dsw-menu-surface-fill, var(--dsw-alias-bg-overlay));
  -webkit-backdrop-filter: blur(16px); backdrop-filter: blur(16px);
}
.ssm-group-name {
  font-size: var(--ssm-fs-xs); font-weight: 500; letter-spacing: 0.02em;
  color: var(--dsw-alias-label-secondary);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 55%;
}
.ssm-group-id {
  font-size: var(--ssm-fs-xs); color: var(--dsw-alias-label-tertiary); line-height: 1;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0;
  padding-left: 7px; border-left: 0.5px solid var(--dsw-alias-border-l2);
}
.ssm-group-count {
  margin-left: auto; font-size: var(--ssm-fs-xs); font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-tertiary);
}
.ssm-group-act {
  flex: none; padding: 2px 5px; border: 0; border-radius: var(--dsw-radius-xs); background: transparent;
  color: var(--dsw-alias-label-tertiary); font: inherit; font-size: var(--ssm-fs-xs);
  cursor: pointer; white-space: nowrap; transition: background 120ms ease, color 120ms ease;
}
.ssm-group-act:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); }

.ssm-row {
  display: flex; align-items: center; gap: 8px; width: 100%; min-height: 2.45em;
  box-sizing: border-box;
  padding: 4px 8px; border: 0; border-radius: var(--dsw-radius-sm); background: transparent;
  color: var(--dsw-alias-label-secondary); text-align: left;
  font: inherit; font-size: var(--ssm-fs); cursor: pointer;
  transition: background 100ms ease, color 100ms ease;
}
.ssm-row:hover { background: var(--dsw-alias-interactive-bg-hover); }
.ssm-row[data-on='true'] { color: var(--dsw-alias-label-primary); }
.ssm-row[data-active='true'] { background: var(--dsw-alias-interactive-bg-hover); }
.ssm-box {
  flex: none; width: 15px; height: 15px; box-sizing: border-box; border-radius: 4px;
  border: 1px solid var(--dsw-alias-border-l3); background: var(--dsw-alias-bg-layer-1);
  display: inline-flex; align-items: center; justify-content: center;
  transition: background 100ms ease, border-color 100ms ease;
}
.ssm-row:hover .ssm-box,
.ssm-row[data-active='true'] .ssm-box { border-color: var(--dsw-alias-border-l4); }
.ssm-row[data-on='true'] .ssm-box { background: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); }
.ssm-model { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ssm-tag {
  flex: none; color: var(--dsw-alias-label-tertiary); font-size: var(--ssm-fs-xs); line-height: 1;
  white-space: nowrap; max-width: 42%; overflow: hidden; text-overflow: ellipsis;
}
.ssm-tag[data-kind='mark'] { padding: 3px 5px; border-radius: 4px; border: 0.5px solid var(--dsw-alias-border-l1); }
.ssm-row[data-on='true'] .ssm-tag { color: var(--dsw-alias-label-secondary); }

.ssm-status { margin: 0; padding: 0 14px 9px; font-size: var(--ssm-fs-xs); line-height: 1.5; }
.ssm-status[data-kind='error'] { color: var(--dsw-alias-state-error-primary); }
.ssm-status[data-kind='ok'] { color: var(--dsw-alias-state-success-primary); }

.ssm-foot {
  display: flex; align-items: center; gap: 8px; padding: 8px 10px 8px 14px;
  border-top: 0.5px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1);
}
.ssm-note {
  flex: 1; min-width: 0; color: var(--dsw-alias-label-tertiary);
  font-size: var(--ssm-fs-xs); font-variant-numeric: tabular-nums;
}
.ssm-btn {
  flex: none; min-height: 2.15em; padding: 0.2em 0.75em; box-sizing: border-box;
  border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md);
  background: transparent; color: var(--dsw-alias-label-secondary);
  font: inherit; font-size: var(--ssm-fs-sm); line-height: 1.35; white-space: nowrap; cursor: pointer;
  transition: background 120ms ease, color 120ms ease, opacity 120ms ease;
}
.ssm-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.ssm-btn:disabled { opacity: 0.45; cursor: default; }
.ssm-primary {
  flex: none; min-height: 2.15em; padding: 0.2em 0.9em; box-sizing: border-box; border: 0;
  border-radius: var(--dsw-radius-md); background: var(--dsw-alias-button-primary-fill);
  color: var(--dsw-alias-label-primary-foreground);
  font: inherit; font-size: var(--ssm-fs-sm); font-weight: 500; line-height: 1.35;
  white-space: nowrap; cursor: pointer; transition: opacity 120ms ease;
}
.ssm-primary:hover:not(:disabled) { opacity: 0.9; }
.ssm-primary:disabled {
  background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-tertiary);
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l1); cursor: default;
}
.ssm-danger { color: var(--dsw-alias-state-error-primary); border-color: transparent; }
.ssm-danger:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover-danger); color: var(--dsw-alias-state-error-primary); }
`

    function ensureStyles() {
      if (typeof document === 'undefined' || document.getElementById(STYLE_ID) !== null) return
      const element = document.createElement('style')
      element.id = STYLE_ID
      element.textContent = CSS
      document.head.appendChild(element)
    }

    /* ----------------------------------------------------------------- glyph */

    /* A branch is what a child agent is; drawn to the composer's icon metrics. */
    const BranchMark = () => h('svg', { viewBox: '0 0 14 14', fill: 'none', 'aria-hidden': 'true' },
      h('circle', { cx: 3.6, cy: 3.4, r: 1.3, stroke: 'currentColor', strokeWidth: 1.25 }),
      h('circle', { cx: 3.6, cy: 10.6, r: 1.3, stroke: 'currentColor', strokeWidth: 1.25 }),
      h('circle', { cx: 10.4, cy: 8, r: 1.3, stroke: 'currentColor', strokeWidth: 1.25 }),
      h('path', { d: 'M3.6 4.9 V9.1', stroke: 'currentColor', strokeWidth: 1.25, strokeLinecap: 'round' }),
      h('path', {
        d: 'M3.6 7 C3.6 8.35 4.7 8 5.9 8 H8.9',
        stroke: 'currentColor', strokeWidth: 1.25, strokeLinecap: 'round',
      }))

    const Check = () => h('svg', { width: 11, height: 11, viewBox: '0 0 14 14', fill: 'none', 'aria-hidden': 'true' },
      h('path', {
        d: 'M2.8 7.3 L5.7 10.1 L11.2 4.1',
        stroke: 'var(--dsw-alias-label-primary-foreground)',
        strokeWidth: 1.9, strokeLinecap: 'round', strokeLinejoin: 'round',
      }))

    const Magnifier = () => h('svg', { width: 12, height: 12, viewBox: '0 0 14 14', fill: 'none', 'aria-hidden': 'true' },
      h('circle', { cx: 6.2, cy: 6.2, r: 3.9, stroke: 'currentColor', strokeWidth: 1.3 }),
      h('path', { d: 'M9.2 9.2 L12 12', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round' }))

    const Cross = ({ size = 12 }) => h('svg', { width: size, height: size, viewBox: '0 0 14 14', fill: 'none', 'aria-hidden': 'true' },
      h('path', {
        d: 'M3.6 3.6 L10.4 10.4 M10.4 3.6 L3.6 10.4',
        stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round',
      }))

    /* -------------------------------------------------------------- dock pill */

    function Chip(props) {
      const sessionId = props.sessionId
      const ref = useRef(null)
      useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot)

      useEffect(() => {
        if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
        let cancelled = false
        refreshSession(sessionId)
          .then(() => { if (!cancelled) store.patch({}) })
          .catch(() => { /* the pill keeps its resting reading; the panel reports failures */ })
        return () => { cancelled = true }
      }, [sessionId, store.open])

      if (typeof sessionId !== 'string' || sessionId.length === 0) return null

      const info = sessionCache.get(sessionId)
      const hasInfo = info !== undefined && info !== null
      const overridden = hasInfo && info.override !== null && info.override !== undefined
      const count = hasInfo && Array.isArray(info.effective) ? info.effective.length : null
      const isOpen = store.open && store.sessionId === sessionId

      return h('button', {
        ref,
        type: 'button',
        className: 'ssm-pill',
        'data-override': overridden ? 'true' : 'false',
        'aria-haspopup': 'dialog',
        'aria-expanded': isOpen ? 'true' : 'false',
        title: '编辑本会话可用的子智能体模型',
        onClick: () => {
          if (isOpen) store.patch({ open: false })
          else store.patch({ open: true, sessionId, anchorEl: ref.current })
        },
      },
        h(BranchMark, null),
        h('span', { className: 'ssm-pill-label' }, '子智能体模型'),
        count === null ? null : h('span', { className: 'ssm-pill-sep', 'aria-hidden': 'true' }, '·'),
        count === null ? null : h('span', { className: 'ssm-pill-count' }, String(count)),
      )
    }

    /* ----------------------------------------------------------------- panel */

    function Panel() {
      useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot)
      const panelRef = useRef(null)
      const searchRef = useRef(null)
      const listRef = useRef(null)
      const [geometry, setGeometry] = useState(null)
      const [providers, setProviders] = useState(null)
      const [info, setInfo] = useState(null)
      const [selected, setSelected] = useState(() => new Set())
      const [baseline, setBaseline] = useState(() => new Set())
      const [query, setQuery] = useState('')
      const [onlySelected, setOnlySelected] = useState(false)
      const [status, setStatus] = useState({ kind: 'idle', text: '' })
      const [busy, setBusy] = useState(false)
      const [active, setActive] = useState(-1)
      const [edges, setEdges] = useState({ top: false, bottom: false })
      const sessionId = store.sessionId
      const open = store.open

      /* geometry: anchor under the pill, flip above when the space below is short */
      useEffect(() => {
        if (!open) return undefined
        const place = () => {
          const anchor = store.anchorEl
          if (anchor === null || !anchor.isConnected) {
            setGeometry({ left: 24, top: 96 })
            return
          }
          const rect = anchor.getBoundingClientRect()
          const panel = panelRef.current
          const height = panel === null ? 320 : Math.min(panel.offsetHeight || 320, window.innerHeight - 24)
          const width = panel === null ? PANEL_WIDTH : (panel.offsetWidth || PANEL_WIDTH)
          const gap = 12
          const roomBelow = window.innerHeight - rect.bottom - gap - 12
          const preferBelow = roomBelow >= height || roomBelow >= rect.top - gap - 12
          const top = preferBelow
            ? Math.min(rect.bottom + gap, Math.max(12, window.innerHeight - height - 12))
            : Math.max(12, rect.top - gap - height)
          const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12))
          setGeometry({ left, top })
        }
        place()
        window.addEventListener('resize', place)
        window.addEventListener('scroll', place, true)
        return () => {
          window.removeEventListener('resize', place)
          window.removeEventListener('scroll', place, true)
        }
      }, [open, providers, info])

      /* dismissal */
      useEffect(() => {
        if (!open) return undefined
        const close = () => store.patch({ open: false })
        const onPointerDown = (event) => {
          const panel = panelRef.current
          const anchor = store.anchorEl
          if (panel !== null && panel.contains(event.target)) return
          if (anchor !== null && anchor.contains(event.target)) return
          close()
        }
        const onKeyDown = (event) => {
          if (event.key !== 'Escape') return
          event.stopPropagation()
          close()
        }
        document.addEventListener('pointerdown', onPointerDown, true)
        document.addEventListener('keydown', onKeyDown, true)
        return () => {
          document.removeEventListener('pointerdown', onPointerDown, true)
          document.removeEventListener('keydown', onKeyDown, true)
        }
      }, [open])

      /* load catalogue + policy whenever the panel opens */
      useEffect(() => {
        if (!open || typeof sessionId !== 'string') return undefined
        let cancelled = false
        setStatus({ kind: 'idle', text: '' })
        setQuery('')
        setOnlySelected(false)
        setActive(-1)
        if (searchRef.current !== null) searchRef.current.focus({ preventScroll: true })
        // Render a previously fetched catalogue immediately, then refresh it.
        if (catalogCache !== null) setProviders(catalogCache)
        loadCatalog()
          .then((list) => { if (!cancelled) setProviders(list) })
          .catch((error) => {
            if (cancelled) return
            setStatus({ kind: 'error', text: `目录加载失败：${error.message}` })
          })
        refreshSession(sessionId)
          .then((fresh) => {
            if (cancelled) return
            setInfo(fresh)
            setSelected(new Set((fresh.effective || []).map(keyOf)))
            setBaseline(new Set((fresh.host || []).map(keyOf)))
          })
          .catch((error) => {
            if (cancelled) return
            setStatus({ kind: 'error', text: `会话策略读取失败：${error.message}` })
          })
        return () => { cancelled = true }
      }, [open, sessionId])

      const index = useMemo(() => {
        const byKey = new Map()
        for (const provider of providers || []) {
          for (const model of provider.models || []) {
            const key = keyOf({ provider: provider.id, model: model.id })
            byKey.set(key, { key, provider: provider.id, model: model.id, name: model.name })
          }
        }
        return byKey
      }, [providers])

      const groups = useMemo(() => {
        const needle = query.trim().toLowerCase()
        const matches = (provider, model, name) =>
          needle === '' || `${provider} ${model} ${name || ''}`.toLowerCase().includes(needle)
        const out = []
        const seen = new Set()
        for (const provider of providers || []) {
          const models = []
          for (const model of provider.models || []) {
            const key = keyOf({ provider: provider.id, model: model.id })
            seen.add(key)
            if (!matches(provider.id, model.id, model.name)) continue
            if (onlySelected && !selected.has(key)) continue
            models.push({ key, provider: provider.id, model: model.id, name: model.name })
          }
          if (models.length === 0) continue
          out.push({ id: provider.id, name: provider.name, models })
        }
        const extras = []
        for (const key of selected) {
          if (seen.has(key)) continue
          const parts = partsOf(key)
          if (!matches(parts.provider, parts.model, '')) continue
          extras.push({ key, provider: parts.provider, model: parts.model })
        }
        if (extras.length > 0) out.push({ id: UNKNOWN_GROUP, name: '未在目录中', models: extras })
        return out
      }, [providers, query, onlySelected, selected])

      /* One keyboard cursor over the visible rows, so ↑/↓ walk the filtered list. */
      const rows = useMemo(() => groups.flatMap((group) =>
        group.models.map((entry) => ({ ...entry, unknown: group.id === UNKNOWN_GROUP }))), [groups])

      const selectedRoutes = useMemo(
        () => [...selected].map((key) => ({ key, ...partsOf(key), known: index.get(key) })),
        [selected, index],
      )
      const added = selectedRoutes.filter((route) => !baseline.has(route.key)).length
      const removed = [...baseline].filter((key) => !selected.has(key)).length
      const hasOverride = info !== null && info.override !== null && info.override !== undefined
      const policyAvailable = info === null ? true : info.policyAvailable !== false
      /* Which Host seam the server drives (`session-projection` on earlier 0.2.x). */
      const seam = info !== null && typeof info.seam === 'string' ? info.seam : 'live-setting'
      const hostTag = seam === 'session-projection' ? '快照' : '全局'
      /* The Host setting now applies to every Session live; the panel's baseline is that list. */
      const unwatched = info !== null && info.delegation === false
      const dirty = info === null
        ? false
        : hasOverride
          ? !sameSet(selected, new Set((info.override || []).map(keyOf)))
          : added > 0 || removed > 0

      /* Keep the keyboard cursor visible and the edge fades honest. */
      useEffect(() => {
        if (active < 0) return
        const row = document.getElementById(`ssm-row-${active}`)
        if (row !== null) row.scrollIntoView({ block: 'nearest' })
      }, [active])

      useEffect(() => {
        if (!open) return undefined
        const measure = () => {
          const list = listRef.current
          if (list === null) return
          setEdges({
            top: list.scrollTop > 2,
            bottom: list.scrollTop + list.clientHeight < list.scrollHeight - 2,
          })
        }
        measure()
        const list = listRef.current
        if (list === null) return undefined
        list.addEventListener('scroll', measure, { passive: true })
        window.addEventListener('resize', measure)
        return () => {
          list.removeEventListener('scroll', measure)
          window.removeEventListener('resize', measure)
        }
      }, [open, rows.length, providers])

      if (!open) return null

      const toggle = (key) => {
        setStatus({ kind: 'idle', text: '' })
        setSelected((previous) => {
          const next = new Set(previous)
          if (next.has(key)) next.delete(key)
          else next.add(key)
          return next
        })
      }

      const toggleGroup = (group) => {
        const keys = group.models.map((entry) => entry.key)
        const allOn = keys.length > 0 && keys.every((key) => selected.has(key))
        setStatus({ kind: 'idle', text: '' })
        setSelected((previous) => {
          const next = new Set(previous)
          for (const key of keys) {
            if (allOn) next.delete(key)
            else next.add(key)
          }
          return next
        })
      }

      const save = async () => {
        if (selected.size === 0 || busy) return
        setBusy(true)
        setStatus({ kind: 'idle', text: '' })
        try {
          const routes = [...selected].map(partsOf)
          const fresh = await api(`/session/${encodeURIComponent(sessionId)}`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ routes }),
          })
          setInfo(fresh)
          sessionCache.set(sessionId, fresh)
          setStatus({ kind: 'ok', text: `已保存，本会话现有 ${routes.length} 个可用模型` })
          store.patch({})
        } catch (error) {
          setStatus({ kind: 'error', text: `保存失败：${error.message}` })
        } finally {
          setBusy(false)
        }
      }

      /** Discard unsaved edits by returning the draft to the Host route list. */
      const resetToSnapshot = () => {
        setSelected(new Set(baseline))
        setStatus({ kind: 'ok', text: '已放弃未保存的修改' })
      }

      const revert = async () => {
        if (busy) return
        setBusy(true)
        setStatus({ kind: 'idle', text: '' })
        try {
          const fresh = await api(`/session/${encodeURIComponent(sessionId)}`, { method: 'DELETE' })
          setInfo(fresh)
          sessionCache.set(sessionId, fresh)
          setSelected(new Set((fresh.effective || []).map(keyOf)))
          setBaseline(new Set((fresh.host || []).map(keyOf)))
          setStatus({ kind: 'ok', text: '已恢复为跟随全局设置' })
          store.patch({})
        } catch (error) {
          setStatus({ kind: 'error', text: `恢复失败：${error.message}` })
        } finally {
          setBusy(false)
        }
      }

      const onSearchKeyDown = (event) => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault()
          if (rows.length === 0) return
          setActive((current) => {
            if (event.key === 'ArrowDown') return current < 0 ? 0 : Math.min(rows.length - 1, current + 1)
            return current < 0 ? rows.length - 1 : Math.max(0, current - 1)
          })
          return
        }
        if (event.key === 'Home' || event.key === 'End') {
          if (rows.length === 0) return
          event.preventDefault()
          setActive(event.key === 'Home' ? 0 : rows.length - 1)
          return
        }
        if (event.key !== 'Enter') return
        if (active >= 0 && active < rows.length) {
          event.preventDefault()
          toggle(rows[active].key)
          return
        }
        if (dirty && !busy && selected.size > 0) save()
      }

      const source = info === null
        ? { text: '读取中', tone: 'plain' }
        : hasOverride
          ? { text: '会话覆盖', tone: 'accent' }
          : (info.host || []).length > 0
            ? seam === 'session-projection'
              ? { text: '创建时快照', tone: 'plain' }
              : { text: '全局设置', tone: 'plain' }
            : { text: '仅继承父 Agent 模型', tone: 'plain' }

      let rowIndex = -1
      return h('div', {
        ref: panelRef,
        className: 'ssm-panel ssm-root',
        role: 'dialog',
        'aria-label': '本会话可用的子智能体模型',
        style: {
          left: geometry === null ? 24 : geometry.left,
          top: geometry === null ? 96 : geometry.top,
          visibility: geometry === null ? 'hidden' : 'visible',
        },
      },
        h('div', { className: 'ssm-head' },
          h('div', { className: 'ssm-head-text' },
            h('div', { className: 'ssm-title-row' },
              h('p', { className: 'ssm-title' }, '子智能体模型'),
              h('div', { className: 'ssm-badges' },
                h('span', { className: 'ssm-badge', 'data-tone': source.tone }, source.text),
                info !== null && dirty && (added > 0 || removed > 0)
                  ? h('span', { className: 'ssm-badge', 'data-tone': 'delta' },
                      [added > 0 ? `+${added}` : null, removed > 0 ? `−${removed}` : null].filter(Boolean).join(' '),
                      ' 未保存')
                  : null,
                info !== null && info.live === false
                  ? h('span', { className: 'ssm-badge', 'data-tone': 'warn' }, '会话未加载')
                  : null,
                policyAvailable ? null : h('span', {
                  className: 'ssm-badge',
                  'data-tone': 'warn',
                  title: seam === 'unsupported'
                    ? '当前 DSH 版本没有子智能体路由授权接缝，会话路由列表不会生效'
                    : '宿主的子智能体模型选择机制未就绪，会话路由列表不会生效',
                }, seam === 'unsupported' ? '宿主版本不支持' : '模型选择未启用'),
                unwatched ? h('span', {
                  className: 'ssm-badge',
                  'data-tone': 'warn',
                  title: '当前部署没有装载子智能体能力，改动要等 delegation 启用后才影响行为',
                }, '暂无子智能体工具') : null,
              ),
            ),
          ),
          h('button', {
            type: 'button',
            className: 'ssm-x',
            title: '关闭',
            'aria-label': '关闭',
            onClick: () => store.patch({ open: false }),
          }, h(Cross, { size: 12 })),
        ),

        h('div', { className: 'ssm-active' },
          selectedRoutes.length === 0
            ? h('p', { className: 'ssm-active-empty' }, '尚未选择：子智能体只能使用父 Agent 的模型')
            : selectedRoutes.map((route) => h('span', { key: route.key, className: 'ssm-chip' },
                h('span', { className: 'ssm-chip-model', title: `${route.provider}/${route.model}` }, route.model),
                h('button', {
                  type: 'button',
                  className: 'ssm-chip-x',
                  title: `移除 ${route.provider}/${route.model}`,
                  'aria-label': `移除 ${route.provider}/${route.model}`,
                  onClick: () => toggle(route.key),
                }, h(Cross, { size: 9 })),
              )),
        ),

        h('div', { className: 'ssm-search-row' },
          h('div', { className: 'ssm-search-box' },
            h('span', { className: 'ssm-search-icon' }, h(Magnifier, null)),
            h('input', {
              ref: searchRef,
              className: 'ssm-search',
              type: 'text',
              value: query,
              placeholder: '搜索提供方或模型',
              spellCheck: false,
              role: 'combobox',
              'aria-expanded': 'true',
              'aria-controls': 'ssm-list',
              'aria-activedescendant': active >= 0 ? `ssm-row-${active}` : undefined,
              onChange: (event) => { setQuery(event.target.value); setActive(-1) },
              onKeyDown: onSearchKeyDown,
            }),
          ),
          h('button', {
            type: 'button',
            className: 'ssm-filter',
            'data-on': onlySelected ? 'true' : 'false',
            'aria-pressed': onlySelected ? 'true' : 'false',
            onClick: () => setOnlySelected((value) => !value),
          }, '只看已选'),
        ),

        h('div', {
          className: 'ssm-list-wrap',
          'data-top': edges.top ? 'true' : 'false',
          'data-bottom': edges.bottom ? 'true' : 'false',
        },
          h('div', { className: 'ssm-list', id: 'ssm-list', ref: listRef },
            providers === null
              ? h('p', { className: 'ssm-empty' }, '加载模型目录…')
              : groups.length === 0
                ? h('p', { className: 'ssm-empty' }, query !== '' ? `没有匹配 “${query}” 的模型` : '没有可选模型')
                : groups.map((group) => {
                    const keys = group.models.map((entry) => entry.key)
                    const on = keys.filter((key) => selected.has(key)).length
                    const allOn = keys.length > 0 && on === keys.length
                    const unknown = group.id === UNKNOWN_GROUP
                    return h('div', { key: group.id, className: 'ssm-group' },
                      h('div', { className: 'ssm-group-head' },
                        h('span', { className: 'ssm-group-name' }, group.name || group.id),
                        unknown || group.name === group.id
                          ? null
                          : h('span', { className: 'ssm-group-id' }, group.id),
                        h('span', { className: 'ssm-group-count' }, `${on}/${keys.length}`),
                        h('button', {
                          type: 'button',
                          className: 'ssm-group-act',
                          onClick: () => toggleGroup(group),
                        }, allOn ? '清空' : '全选'),
                      ),
                      group.models.map((entry) => {
                        rowIndex += 1
                        const position = rowIndex
                        const isOn = selected.has(entry.key)
                        const tag = baseline.has(entry.key)
                          ? hostTag
                          : unknown
                            ? entry.provider
                            : (entry.name && entry.name !== entry.model ? entry.name : null)
                        return h('button', {
                          key: entry.key,
                          id: `ssm-row-${position}`,
                          type: 'button',
                          className: 'ssm-row',
                          'data-on': isOn ? 'true' : 'false',
                          'data-active': position === active ? 'true' : 'false',
                          role: 'option',
                          'aria-selected': isOn ? 'true' : 'false',
                          tabIndex: -1,
                          title: `${entry.provider}/${entry.model}`,
                          onMouseMove: () => { if (position !== active) setActive(position) },
                          onClick: () => toggle(entry.key),
                        },
                          h('span', { className: 'ssm-box' }, isOn ? h(Check, null) : null),
                          h('span', { className: 'ssm-model' }, entry.model),
                          tag === null ? null : h('span', {
                            className: 'ssm-tag',
                            'data-kind': tag === '全局' || tag === '快照' ? 'mark' : 'prose',
                          }, tag),
                        )
                      }),
                    )
                  }),
          ),
        ),

        policyAvailable ? null : h('p', { className: 'ssm-status', 'data-kind': 'error' },
          seam === 'unsupported'
            ? '子智能体模型选择未启用：当前 DSH 版本没有子智能体路由授权接缝，此时保存不会生效'
            : '子智能体模型选择未启用：宿主的模型选择机制未就绪，此时保存不会生效'),

        status.kind === 'error' || status.kind === 'ok'
          ? h('p', { className: 'ssm-status', 'data-kind': status.kind }, status.text)
          : null,

        h('div', { className: 'ssm-foot' },
          h('span', { className: 'ssm-note' },
            selected.size === 0 ? '至少保留 1 个模型' : `已选 ${selected.size} 个 · 仅本会话`),
          hasOverride || dirty
            ? h('button', {
                type: 'button',
                className: 'ssm-btn ssm-danger',
                disabled: busy,
                onClick: () => { if (hasOverride) revert(); else resetToSnapshot() },
              }, hasOverride ? '跟随全局' : '放弃修改')
            : null,
          h('button', {
            type: 'button',
            className: 'ssm-primary',
            disabled: !dirty || busy || selected.size === 0 || !policyAvailable,
            onClick: save,
          }, busy ? '保存中' : '保存'),
        ),
      )
    }

    function sameSet(a, b) {
      if (a.size !== b.size) return false
      for (const value of a) if (!b.has(value)) return false
      return true
    }

    /* ----------------------------------------------------------------- apply */

    function apply(ctx) {
      ensureStyles()
      const slots = ctx.get('slots')
      if (slots === undefined) return
      slots.inject('conversation.input.left', () => slots.register({
        name: 'conversation.input.left',
        id: 'session-subagent-models',
        order: 50,
        inject: (sessionId) => ({ sessionId }),
      }, Chip))
      slots.inject('shell.overlay', () => slots.register({
        name: 'shell.overlay',
        id: 'session-subagent-models-panel',
      }, Panel))
    }

    // Style the surface at module load, so a host that mounts a component directly
    // (preview harnesses, tests) renders the same panel as the slot path does.
    ensureStyles()

    module.exports.Chip = Chip
    module.exports.Panel = Panel
    module.exports.apply = apply
    module.exports.inject = ['slots']
    return module.exports
  },
})
