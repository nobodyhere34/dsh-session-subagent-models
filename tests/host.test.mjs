/*
 * Behaviour test for the Host half of @dsh-external/dsh-session-subagent-models.
 *
 * Boots the real compiled plugin against a structural context stub and drives the
 * behaviours a deployment observes: the Host setting read stays authoritative for
 * Sessions without a route list, a stored Session list answers delegation reads made
 * under that Session's initiator, the HTTP API admits non-loopback authenticated
 * clients, and mutations keep the same-origin fence.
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

/* ------------------------------------------------------------------ services */

let initiatingAgent

const selection = {
  allowedRoutes: () => HOST_ROUTES.map(route => ({ ...route })),
  defaultRoute: () => ({ provider: 'host-provider', model: 'host-default' }),
}

const services = {
  sessions: { get: (id) => (id === 'live-session' ? { id } : undefined) },
  agents: { currentInitiator: () => initiatingAgent },
  subagentModelSelection: selection,
  subagents: {},
  llm: { listProviders: () => [], listModels: async () => [] },
  webServer: {
    register: (route) => { registeredRoute = route; return () => { registeredRoute = undefined } },
  },
}

let registeredRoute
let registeredTool
const listeners = new Map()
const disposers = []

const ctx = {
  get: (name) => services[name],
  on: (event, handler, _options) => {
    listeners.set(event, handler)
    return () => listeners.delete(event)
  },
  effect: (factory) => {
    const dispose = factory()
    if (typeof dispose === 'function') disposers.push(dispose)
    return dispose
  },
  inject: (_deps, callback) => {
    callback(ctx)
    return { then: () => undefined, dispose: async () => undefined }
  },
  tools: { register: (definition) => { registeredTool = definition; return () => undefined } },
  logger: { warn: () => undefined },
}

const plugin = await import(pathToFileURL(new URL('../lib/index.js', import.meta.url).pathname).href)
plugin.apply(ctx, { storePath, allowModelTool: true, enforceExplicitSelection: true })

check('plugin registers its API route', registeredRoute !== undefined && registeredRoute.path === '/dsh-session-subagent-models/api')
check('API route requires an authenticated peer', registeredRoute !== undefined && registeredRoute.auth === 'required')
check('plugin registers the model tool', registeredTool !== undefined && registeredTool.name === 'session_subagent_models')

/* ---------------------------------------------------------------- http stubs */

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

/* --------------------------------------------------------- host read wrapping */

initiatingAgent = undefined
check('outside a turn the Host setting answers reads',
  JSON.stringify(selection.allowedRoutes()) === JSON.stringify(HOST_ROUTES))

initiatingAgent = { session: { id: 'session-a' } }
check('a Session without a list still reads the Host setting',
  JSON.stringify(selection.allowedRoutes()) === JSON.stringify(HOST_ROUTES))

const put = await call({
  method: 'PUT',
  path: '/session/session-a',
  headers: ORIGIN,
  body: { routes: [{ provider: 'p', model: 'm' }] },
})
check('a non-loopback peer may write the list', put.statusCode === 200, String(put.statusCode))
check('the write answers the Session view', put.json.override.length === 1 && put.json.override[0].provider === 'p')

check('the writing Session now reads its own list',
  JSON.stringify(selection.allowedRoutes()) === JSON.stringify([{ provider: 'p', model: 'm' }]),
  JSON.stringify(selection.allowedRoutes()))

initiatingAgent = { session: { id: 'session-b' } }
check('another Session keeps reading the Host setting',
  JSON.stringify(selection.allowedRoutes()) === JSON.stringify(HOST_ROUTES))

initiatingAgent = undefined
check('the panel read reports Host routes, not a Session list',
  JSON.stringify(selection.allowedRoutes()) === JSON.stringify(HOST_ROUTES))

initiatingAgent = { session: { id: 'session-a' } }
check('a Host default outside the Session list is dropped',
  selection.defaultRoute() === undefined, JSON.stringify(selection.defaultRoute()))

initiatingAgent = { session: { id: 'session-b' } }
check('a Session without a list keeps the Host default route',
  JSON.stringify(selection.defaultRoute()) === JSON.stringify({ provider: 'host-provider', model: 'host-default' }))

/* ------------------------------------------------------------------ http reads */

const view = await call({ path: '/session/session-a' })
check('the Session view carries the stored list and Host routes',
  view.json.override.length === 1 && view.json.host.length === 1 && view.json.effective[0].provider === 'p')
check('the view reports delegation readiness', view.json.delegation === true && view.json.policyAvailable === true)
check('a Session that is not loaded reports live=false',
  (await call({ path: '/session/unknown-session' })).json.live === false)

const crossOrigin = await call({
  method: 'PUT',
  path: '/session/session-a',
  headers: { host: '127.0.0.1:3099', origin: 'https://attacker.example' },
  body: { routes: [{ provider: 'x', model: 'y' }] },
})
check('a cross-origin mutation is refused', crossOrigin.statusCode === 403, String(crossOrigin.statusCode))

/* ----------------------------------------------------------------- model tool */

const setResult = await registeredTool.execute(
  { action: 'set', routes: [{ provider: 'tool-provider', model: 'tool-model' }] },
  { agent: { session: { id: 'session-c' } } },
)
check('the tool reports the new list', String(setResult).includes('tool-provider/tool-model'), String(setResult))

initiatingAgent = { session: { id: 'session-c' } }
check('a list written by the tool reaches delegation',
  JSON.stringify(selection.allowedRoutes()) === JSON.stringify([{ provider: 'tool-provider', model: 'tool-model' }]))

check('the store persists both Session lists',
  JSON.parse(readFileSync(storePath, 'utf8')).length === 2, readFileSync(storePath, 'utf8'))

const cleared = await call({ method: 'DELETE', path: '/session/session-c', headers: ORIGIN })
check('clearing answers an empty override', cleared.json.override === null)
check('a cleared Session follows the Host setting again',
  JSON.stringify(selection.allowedRoutes()) === JSON.stringify(HOST_ROUTES))

/* --------------------------------------------------------- inherited-route gate */

const gate = listeners.get('tools/pre-execute')
check('the inherited-route gate registers', typeof gate === 'function')
if (typeof gate === 'function') {
  const definition = { parameters: { properties: { prompt: {}, provider: {}, model: {} } } }
  const denied = await gate({
    name: 'subagent',
    arguments: { prompt: 'do it' },
    definition,
    agent: {
      session: { id: 'session-a', requestHeader: () => ({ config: { provider: 'parent', model: 'parent-model' } }) },
      options: {},
    },
  }, async () => ({ kind: 'allow' }))
  check('an argument-free delegation off the list is denied', denied.kind === 'deny', JSON.stringify(denied))
  const allowed = await gate({
    name: 'subagent',
    arguments: { prompt: 'do it' },
    definition,
    agent: {
      session: { id: 'session-b', requestHeader: () => ({ config: { provider: 'parent', model: 'parent-model' } }) },
      options: {},
    },
  }, async () => ({ kind: 'allow' }))
  check('a Session without a list is not gated', allowed.kind === 'allow', JSON.stringify(allowed))
}

/* ------------------------------------------------------------------- report */

console.log((checks - failures.length) + '/' + checks + ' checks passed')
if (failures.length > 0) {
  console.log('\nFAILURES')
  for (const failure of failures) console.log(' - ' + failure)
  process.exitCode = 1
}
