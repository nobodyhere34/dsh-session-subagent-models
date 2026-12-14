/*
 * Behaviour test for the Host half of @dsh-external/dsh-session-subagent-models.
 *
 * Boots the real compiled plugin against structural context stubs for each Host
 * generation: the live setting read (0.2.3+), the session-projection cell
 * (earlier 0.2.x), and a Host that exposes neither seam. Also drives the HTTP API,
 * the model tool, and the inherited-route gate.
 */
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const failures = []
let checks = 0

function check(name, condition, detail) {
  checks += 1
  if (condition) return
  failures.push(detail === undefined ? name : name + ' — ' + detail)
}

const HOST_ROUTES = [{ provider: 'host-provider', model: 'host-model' }]
const storePath = join(mkdtempSync(join(tmpdir(), 'ssm-host-')), 'overrides.json')
const plugin = await import(pathToFileURL(new URL('../lib/index.js', import.meta.url).pathname).href)

/* ------------------------------------------------------------------ harness */

let registeredRoute
let registeredTool
const listeners = new Map()

function makeContext(services) {
  registeredRoute = undefined
  registeredTool = undefined
  listeners.clear()
  return {
    get: (name) => services[name],
    on: (event, handler) => {
      listeners.set(event, handler)
      return () => listeners.delete(event)
    },
    effect: (factory) => factory(),
    inject: (deps, callback) => {
      if (deps.every((name) => services[name] !== undefined)) callback(createScoped(services))
      return { then: () => undefined, dispose: async () => undefined }
    },
    tools: { register: (definition) => { registeredTool = definition; return () => undefined } },
    logger: { warn: () => undefined },
  }
}

/** A child fiber sees the same services in this stub. */
function createScoped(services) {
  return makeScoped(services)
}
function makeScoped(services) {
  return {
    get: (name) => services[name],
    effect: (factory) => factory(),
    on: (event, handler) => {
      listeners.set(event, handler)
      return () => undefined
    },
  }
}

function boot(services, options = {}) {
  const ctx = makeContext(services)
  plugin.apply(ctx, {
    storePath: options.storePath ?? storePath,
    allowModelTool: true,
    enforceExplicitSelection: options.enforceExplicitSelection ?? true,
  })
  return ctx
}

function request({ method = 'GET', path, headers = {}, body, peer = '192.168.1.40' }) {
  const payload = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  return {
    method,
    url: '/dsh-session-subagent-models/api' + path,
    headers,
    socket: { remoteAddress: peer },
    async *[Symbol.asyncIterator]() {
      for (const chunk of payload) yield chunk
    },
  }
}

function response() {
  return {
    statusCode: 200,
    headers: {},
    chunks: [],
    setHeader(name, value) { this.headers[name] = value },
    end(text) { if (text !== undefined) this.chunks.push(text) },
    get json() { return JSON.parse(this.chunks.join('')) },
  }
}

async function call(spec) {
  const res = response()
  await registeredRoute.handler(request(spec), res)
  return res
}

const ORIGIN = { host: '127.0.0.1:3099', origin: 'http://127.0.0.1:3099' }

function liveServices() {
  const selection = {
    allowedRoutes: () => HOST_ROUTES.map((route) => ({ ...route })),
    defaultRoute: () => ({ provider: 'host-provider', model: 'host-default' }),
  }
  const services = {
    sessions: { get: (id) => (id === 'live-session' ? { id } : undefined) },
    agents: { currentInitiator: () => initiatingAgent },
    subagentModelSelection: selection,
    subagents: {},
    llm: { listProviders: () => [], listModels: async () => [] },
    webServer: { register: (route) => { registeredRoute = route; return () => undefined } },
  }
  return { services, selection }
}

let initiatingAgent

/* ---------------------------------------------- generation A: live setting read */

{
  const { services, selection } = liveServices()
  boot(services)

  check('live: plugin registers its API route', registeredRoute !== undefined && registeredRoute.path === '/dsh-session-subagent-models/api')
  check('live: API route requires an authenticated peer', registeredRoute !== undefined && registeredRoute.auth === 'required')
  check('live: plugin registers the model tool', registeredTool !== undefined && registeredTool.name === 'session_subagent_models')

  check('live: outside a turn the Host setting answers reads',
    JSON.stringify(selection.allowedRoutes()) === JSON.stringify(HOST_ROUTES))

  initiatingAgent = { session: { id: 'session-a' } }
  check('live: a Session without a list still reads the Host setting',
    JSON.stringify(selection.allowedRoutes()) === JSON.stringify(HOST_ROUTES))

  const put = await call({ method: 'PUT', path: '/session/session-a', headers: ORIGIN, body: { routes: [{ provider: 'p', model: 'm' }] } })
  check('live: a non-loopback peer may write the list', put.statusCode === 200, String(put.statusCode))
  check('live: the write answers the Session view', put.json.override.length === 1 && put.json.override[0].provider === 'p')
  check('live: the view names the seam', put.json.seam === 'live-setting', String(put.json.seam))
  check('live: host routes are reported', JSON.stringify(put.json.host) === JSON.stringify(HOST_ROUTES))

  check('live: the writing Session now reads its own list',
    JSON.stringify(selection.allowedRoutes()) === JSON.stringify([{ provider: 'p', model: 'm' }]),
    JSON.stringify(selection.allowedRoutes()))

  initiatingAgent = { session: { id: 'session-b' } }
  check('live: another Session keeps reading the Host setting',
    JSON.stringify(selection.allowedRoutes()) === JSON.stringify(HOST_ROUTES))

  initiatingAgent = { session: { id: 'session-a' } }
  check('live: a Host default outside the Session list is dropped', selection.defaultRoute() === undefined)

  initiatingAgent = { session: { id: 'session-b' } }
  check('live: a Session without a list keeps the Host default route',
    JSON.stringify(selection.defaultRoute()) === JSON.stringify({ provider: 'host-provider', model: 'host-default' }))

  const view = await call({ path: '/session/session-a' })
  check('live: the Session view carries the stored list and Host routes',
    view.json.override.length === 1 && view.json.host.length === 1 && view.json.effective[0].provider === 'p')
  check('live: the view reports delegation readiness', view.json.delegation === true && view.json.policyAvailable === true)
  check('live: a Session that is not loaded reports live=false', (await call({ path: '/session/unknown-session' })).json.live === false)

  const crossOrigin = await call({
    method: 'PUT', path: '/session/session-a',
    headers: { host: '127.0.0.1:3099', origin: 'https://attacker.example' },
    body: { routes: [{ provider: 'x', model: 'y' }] },
  })
  check('live: a cross-origin mutation is refused', crossOrigin.statusCode === 403, String(crossOrigin.statusCode))

  const setResult = await registeredTool.execute(
    { action: 'set', routes: [{ provider: 'tool-provider', model: 'tool-model' }] },
    { agent: { session: { id: 'session-c' } } },
  )
  check('live: the tool reports the new list', String(setResult).includes('tool-provider/tool-model'), String(setResult))
  initiatingAgent = { session: { id: 'session-c' } }
  check('live: a list written by the tool reaches delegation',
    JSON.stringify(selection.allowedRoutes()) === JSON.stringify([{ provider: 'tool-provider', model: 'tool-model' }]))

  check('live: the store persists the Session lists',
    JSON.parse(readFileSync(storePath, 'utf8')).length === 2, readFileSync(storePath, 'utf8'))

  const cleared = await call({ method: 'DELETE', path: '/session/session-c', headers: ORIGIN })
  check('live: clearing answers an empty override', cleared.json.override === null)
  check('live: a cleared Session follows the Host setting again',
    JSON.stringify(selection.allowedRoutes()) === JSON.stringify(HOST_ROUTES))

  const gate = listeners.get('tools/pre-execute')
  check('live: the inherited-route gate registers', typeof gate === 'function')
  if (typeof gate === 'function') {
    const definition = { parameters: { properties: { prompt: {}, provider: {}, model: {} } } }
    const denied = await gate({
      name: 'subagent', arguments: { prompt: 'do it' }, definition,
      agent: {
        session: { id: 'session-a', requestHeader: () => ({ config: { provider: 'parent', model: 'parent-model' } }) },
        options: {},
      },
    }, async () => ({ kind: 'allow' }))
    check('live: an argument-free delegation off the list is denied', denied.kind === 'deny', JSON.stringify(denied))
    const allowed = await gate({
      name: 'subagent', arguments: { prompt: 'do it' }, definition,
      agent: {
        session: { id: 'session-b', requestHeader: () => ({ config: { provider: 'parent', model: 'parent-model' } }) },
        options: {},
      },
    }, async () => ({ kind: 'allow' }))
    check('live: a Session without a list is not gated', allowed.kind === 'allow', JSON.stringify(allowed))
  }
}

/* ------------------------------------- generation B: session-projection masking */

{
  const POLICY_KEY = 'subagentModelSelectionPolicy'
  const definition = {
    key: POLICY_KEY,
    stateVersion: 1,
    stateSchema: { parse: (value) => value },
    init: () => null,
    apply: (state) => state,
  }
  // refs = 1 is the shipped writer that snapshots the Host list at agent/created.
  const registration = { def: definition, cells: new WeakMap(), refs: 1 }
  const registrations = new Map([[POLICY_KEY, registration]])

  const sessions = new Map()
  const liveSession = (id, snapshot) => {
    const log = snapshot === undefined ? [] : [{ type: 'subagent/model-selection-policy', data: { allowedModels: snapshot } }]
    const session = { id, seq: log.length, eventAt: (seq) => log[seq] }
    sessions.set(id, session)
    return session
  }
  const snapshot = [{ provider: 'snapshot-provider', model: 'snapshot-model' }]
  liveSession('legacy-session', snapshot)

  // The registry service carries the shared registrations map the plugin reads.
  const projections = {
    registrations,
    async register(candidate) {
      registration.refs += 1
      return {
        stateOf(session) {
          let cell = registration.cells.get(session)
          if (cell === undefined) {
            cell = { state: null, observedSeq: -1, views: [undefined, undefined] }
            registration.cells.set(session, cell)
          }
          for (let seq = cell.observedSeq + 1; seq < session.seq; seq += 1) {
            const event = session.eventAt(seq)
            if (event !== undefined) cell.state = candidate.apply(cell.state, event)
          }
          cell.observedSeq = session.seq - 1
          return cell.state
        },
        async dispose() {},
      }
    },
  }

  const services = {
    sessions: { get: (id) => sessions.get(id) },
    agents: { currentInitiator: () => undefined },
    sessionsProjections: undefined,
    sessionProjections: projections,
    subagents: {},
    webServer: { register: (route) => { registeredRoute = route; return () => undefined } },
  }
  boot(services)

  check('projection: the plugin still serves its API route', registeredRoute !== undefined)
  const before = await call({ path: '/session/legacy-session' })
  check('projection: the view names the seam', before.json.seam === 'session-projection', String(before.json.seam))
  check('projection: the log snapshot is the Host baseline',
    JSON.stringify(before.json.host) === JSON.stringify(snapshot), JSON.stringify(before.json.host))
  check('projection: the writer is detected', before.json.policyAvailable === true)

  const put = await call({
    method: 'PUT', path: '/session/legacy-session', headers: ORIGIN,
    body: { routes: [{ provider: 'masked-provider', model: 'masked-model' }] },
  })
  check('projection: a write is accepted', put.statusCode === 200, String(put.statusCode))
  const session = sessions.get('legacy-session')
  const cell = registration.cells.get(session)
  check('projection: the live cell carries the Session list',
    cell !== undefined && Array.isArray(cell.state) && cell.state[0].provider === 'masked-provider',
    JSON.stringify(cell?.state))
  check('projection: the effective read is the Session list',
    JSON.stringify(put.json.effective) === JSON.stringify([{ provider: 'masked-provider', model: 'masked-model' }]),
    JSON.stringify(put.json.effective))

  const cleared = await call({ method: 'DELETE', path: '/session/legacy-session', headers: ORIGIN })
  // Reading the view after the drop refolds the true log, so the cell may exist
  // again holding the log-derived snapshot; the masked list must be gone.
  const droppedCell = registration.cells.get(session)
  check('projection: clearing drops the masked list',
    (droppedCell === undefined || droppedCell.state === null) || JSON.stringify(droppedCell.state) === JSON.stringify(snapshot),
    JSON.stringify(droppedCell?.state))
  check('projection: the view falls back to the log snapshot',
    JSON.stringify(cleared.json.effective) === JSON.stringify(snapshot), JSON.stringify(cleared.json.effective))
}

/* ------------------------------------------- generation C: no route seam at all */

{
  boot({
    sessions: { get: () => undefined },
    agents: { currentInitiator: () => undefined },
    subagents: {},
    webServer: { register: (route) => { registeredRoute = route; return () => undefined } },
  })
  const view = await call({ path: '/session/whatever' })
  check('unsupported: the view names the missing seam', view.json.seam === 'unsupported', String(view.json.seam))
  check('unsupported: the panel is told overrides cannot work', view.json.policyAvailable === false)
  const put = await call({ method: 'PUT', path: '/session/whatever', headers: ORIGIN, body: { routes: [{ provider: 'p', model: 'm' }] } })
  check('unsupported: a write is refused with an explanation', put.statusCode === 409, String(put.statusCode))
  let message = ''
  try {
    await registeredTool.execute({ action: 'set', routes: [{ provider: 'p', model: 'm' }] }, { agent: { session: { id: 's' } } })
  } catch (error) {
    message = String(error?.message ?? error)
  }
  check('unsupported: the model tool explains the missing seam', message.includes('no subagent route-authorization seam'), message)
}

/* ------------------------------------------------------------------- report */

console.log((checks - failures.length) + '/' + checks + ' checks passed')
if (failures.length > 0) {
  console.log('\nFAILURES')
  for (const failure of failures) console.log(' - ' + failure)
  process.exitCode = 1
}
