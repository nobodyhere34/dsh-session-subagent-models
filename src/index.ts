/**
 * @dsh-external/dsh-session-subagent-models — per-session editable subagent model allowlists.
 *
 * The shipped policy is a per-Session snapshot: `subagent-model-selection-settings` appends
 * `subagent/model-selection-policy` at `agent/created`, and the projection fold is first-write-wins,
 * so later global-settings edits never reach an already-created Session.
 * This plugin masks the live projection cell per Session:
 * every consumer that reads the shared `subagentModelSelectionPolicy` handle
 * (`subagent`, `subagent_fork`, `list_subagent_models`) sees the session's override immediately,
 * before or between sends. Overrides persist to a JSON store (keyed by Session id) and are
 * re-applied whenever a Session object (re)appears; the durable Session log and the global
 * settings are never modified.
 */
import type { Context } from 'cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import type { IncomingMessage, ServerResponse } from 'node:http'
import z from 'schemastery'

/** One authorized child LLM route. */
interface Route {
  readonly provider: string
  readonly model: string
}

/** Live projection cell shape (structural copy of session-projection internals). */
interface UnitCell {
  state: unknown
  observedSeq: number
  views: [unknown, unknown]
}

/** Shared per-key registration (structural copy of session-projection internals). */
interface Registration {
  def: { key: string; stateVersion: number }
  cells: WeakMap<object, UnitCell>
  refs: number
}

interface ProjectionRegistryInternals {
  registrations: Map<string, Registration>
}

interface ProjectionHandleLike {
  stateOf(session: object): unknown
  dispose(): Promise<void>
}

interface LiveSession {
  readonly id: string
  readonly seq: number
  eventAt(seq: number): { readonly type: string; readonly data?: unknown } | undefined
}

interface SessionsServiceLike {
  get(id: string): LiveSession | undefined
}

interface LlmProviderLike {
  readonly id: string
  readonly name: string
}

interface LlmModelLike {
  readonly id: string
  readonly name: string
  readonly description?: string
}

interface LlmServiceLike {
  listProviders(): readonly LlmProviderLike[]
  listModels(providerId: string): Promise<readonly LlmModelLike[]>
}

interface WebServerServiceLike {
  register(route: {
    kind: 'exact' | 'prefix'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  }): () => void
}

/**
 * Whether one delegation call bypasses the Session allowlist by naming no child route.
 * The shipped executor validates only explicit selection, so an argument-free call keeps
 * the parent route; a tool instance without `provider`/`model` parameters never expected
 * the model to choose, and a non-delegation tool (no `prompt`) is out of scope.
 * @param definition - the admitted tool definition for the calling scope.
 * @param args - parsed model arguments for the pending call.
 * @returns true when the call would inherit the parent route on an allowlisted Session.
 */
export function inheritsParentRoute(
  definition: { readonly parameters?: unknown } | undefined,
  args: unknown,
): boolean {
  const schema = definition?.parameters as { properties?: Record<string, unknown> } | undefined
  const properties = schema?.properties
  if (properties === undefined) return false
  if (properties.prompt === undefined) return false
  const selects = properties.provider !== undefined || properties.model !== undefined
  if (!selects) return false
  const call = args as { provider?: unknown; model?: unknown } | undefined
  return call?.provider === undefined && call?.model === undefined
}

/** Text the model reads as the tool error for an inherited-route delegation. */
function explicitSelectionRequired(provider: string, model: string, routes: number): string {
  return `the child model was not selected: this Session restricts subagents to ${routes} authorized `
    + `route(s) while omitting \`provider\`/\`model\` inherits the parent route ${provider}/${model}, `
    + `which is not on the list. Call list_subagent_models to read the authorized routes, then call `
    + `this tool again with an exact \`provider\` and \`model\` pair from that list.`
}

type AppContext = Context & {
  sessionProjections: {
    register(definition: unknown): Promise<ProjectionHandleLike>
  }
}

export const name = '@dsh-external/dsh-session-subagent-models'
export const inject = ['sessionProjections', 'tools', 'sessions', 'llm', 'webServer']

export interface Config {
  /** JSON override store path; empty selects `<DSH_HOME|~/.dsh>/session-subagent-models/overrides.json`. */
  storePath: string
  /** Whether the model-facing tool may set/clear overrides (list always works). */
  allowModelTool: boolean
  /**
   * Reject a delegation that names no child route while the Session carries a model-selection
   * policy. The shipped executor leaves an argument-free call on inherited routing outside the
   * policy, so the allowlist binds only routes the model picks explicitly; with this gate on, a
   * Session that has a policy cannot silently spawn on the parent route.
   */
  enforceExplicitSelection: boolean
}

export const Config = z.object({
  storePath: z.string().default(''),
  allowModelTool: z.boolean().default(true),
  enforceExplicitSelection: z.boolean().default(true),
})

const POLICY_KEY = 'subagentModelSelectionPolicy'
const API_ROOT = '/dsh-session-subagent-models/api'
const MAX_ROUTES = 64
const MAX_STORE_ENTRIES = 500
const BASELINE_SCAN_LIMIT = 200
const BODY_LIMIT = 64 * 1024

/** Structural stand-in for the shipped first-write-wins fold; it only ever wins when no consumer registered first. */
const sharedProjectionDefinition = {
  key: POLICY_KEY,
  stateVersion: 1,
  stateSchema: { parse: (value: unknown) => value },
  init: () => null,
  apply: (state: unknown, event: { type: string; data?: { allowedModels?: unknown } }) => {
    if (state !== null || event.type !== 'subagent/model-selection-policy') return state
    const models = event.data?.allowedModels
    return Array.isArray(models) && models.length > 0 ? models : state
  },
}

function routeKey(route: Route): string {
  return `${route.provider}\u0000${route.model}`
}

/** Validate a replacement route list; throws with a model/UI-readable message. */
function assertRoutes(input: unknown): Route[] {
  if (!Array.isArray(input) || input.length === 0) {
    throw new Error('routes must be a non-empty array of { provider, model }')
  }
  if (input.length > MAX_ROUTES) throw new Error(`routes must not exceed ${MAX_ROUTES} entries`)
  const seen = new Set<string>()
  const routes: Route[] = []
  for (const candidate of input) {
    if (typeof candidate !== 'object' || candidate === null) throw new Error('each route must be an object')
    const record = candidate as Record<string, unknown>
    const provider = record.provider
    const model = record.model
    if (typeof provider !== 'string' || provider.length === 0) throw new Error('route.provider must be a non-empty string')
    if (typeof model !== 'string' || model.length === 0) throw new Error('route.model must be a non-empty string')
    const route: Route = { provider, model }
    const key = routeKey(route)
    if (seen.has(key)) throw new Error(`duplicate route ${provider}/${model}`)
    seen.add(key)
    routes.push(route)
  }
  return routes
}

export function apply(ctx: AppContext, config: Config): void {
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  const storePath = config.storePath || join(dshHome, 'session-subagent-models', 'overrides.json')

  const overrides = new Map<string, Route[]>()
  const loadStore = (): void => {
    try {
      const parsed: unknown = JSON.parse(readFileSync(storePath, 'utf8'))
      if (!Array.isArray(parsed)) return
      for (const entry of parsed) {
        if (typeof entry !== 'object' || entry === null) continue
        const record = entry as { sessionId?: unknown; routes?: unknown }
        if (typeof record.sessionId !== 'string' || record.sessionId.length === 0) continue
        try {
          overrides.set(record.sessionId, assertRoutes(record.routes))
        } catch {
          /* one malformed entry does not block the rest */
        }
      }
    } catch {
      /* missing or unreadable store starts empty */
    }
  }
  const saveStore = (): void => {
    const rows = [...overrides.entries()].map(([sessionId, routes]) => ({ sessionId, routes }))
    const tmp = `${storePath}.tmp`
    mkdirSync(dirname(storePath), { recursive: true })
    writeFileSync(tmp, JSON.stringify(rows, null, 2), 'utf8')
    renameSync(tmp, storePath)
  }
  loadStore()

  const registry = ctx.sessionProjections as unknown as ProjectionRegistryInternals
  const sessions = ctx.get('sessions') as SessionsServiceLike | undefined
  const llm = ctx.get('llm') as LlmServiceLike | undefined

  let handle: ProjectionHandleLike | undefined

  const registrationOf = (): Registration | undefined => registry.registrations.get(POLICY_KEY)

  /**
   * Tools that read the per-Session policy when they spawn. Their absence means no
   * consumer exists, so an override would be stored without changing any behaviour.
   */
  const POLICY_CONSUMERS = ['subagent', 'subagent_fork', 'list_subagent_models'] as const

  /**
   * Whether the shipped settings plugin is live alongside this one. The projection key is
   * refcounted: this plugin always holds one reference, so anything above one is the
   * writer that snapshots the global allowlist at `agent/created`.
   */
  const policyWriterPresent = (): boolean => {
    const registration = registrationOf()
    return registration !== undefined && registration.refs > 1
  }

  /** Consumers currently registered, by tool name. */
  const presentConsumers = (): string[] => {
    const tools = ctx.get('tools') as { get(name: string): unknown } | undefined
    if (tools === undefined) return []
    return POLICY_CONSUMERS.filter((name) => tools.get(name) !== undefined)
  }

  /** Materialize the live cell through the real fold, then install the override state on it. */
  const applyToSession = (session: LiveSession): void => {
    const routes = overrides.get(session.id)
    if (routes === undefined) return
    const registration = registrationOf()
    if (registration === undefined) return
    let cell = registration.cells.get(session)
    if (cell === undefined) {
      if (handle === undefined) return
      handle.stateOf(session)
      cell = registration.cells.get(session)
      if (cell === undefined) return
    }
    if (cell.state !== routes) cell.state = routes
  }

  const sessionById = (id: string): LiveSession | undefined => {
    const live = sessions?.get(id)
    if (live !== undefined) return live
    return undefined
  }

  /** True log-derived policy (ignores the live mask), for UI display. */
  const baselineOf = (session: LiveSession): Route[] | undefined => {
    const limit = Math.min(session.seq, BASELINE_SCAN_LIMIT)
    for (let seq = 0; seq < limit; seq++) {
      const event = session.eventAt(seq)
      if (event?.type === 'subagent/model-selection-policy') {
        const models = (event.data as { allowedModels?: Route[] } | undefined)?.allowedModels
        if (Array.isArray(models) && models.length > 0) return models
      }
    }
    return undefined
  }

  const effectiveOf = (session: LiveSession): Route[] | null => {
    if (handle === undefined) return overrides.get(session.id) ?? null
    const state = handle.stateOf(session)
    return Array.isArray(state) ? (state as Route[]) : null
  }

  /** Payload describing one Session: stored override, log snapshot, live reading, and capabilities. */
  const sessionInfo = (sessionId: string): Record<string, unknown> => {
    const session = sessionById(sessionId)
    return {
      sessionId,
      override: overrides.get(sessionId) ?? null,
      snapshot: session !== undefined ? baselineOf(session) ?? null : null,
      effective: session !== undefined ? effectiveOf(session) : overrides.get(sessionId) ?? null,
      live: session !== undefined,
      policyAvailable: policyWriterPresent(),
      consumers: presentConsumers(),
    }
  }

  const setOverride = (sessionId: string, routes: Route[]): void => {
    overrides.set(sessionId, routes)
    while (overrides.size > MAX_STORE_ENTRIES) {
      const oldest = overrides.keys().next()
      if (oldest.done === true) break
      overrides.delete(oldest.value)
    }
    saveStore()
    const session = sessionById(sessionId)
    if (session !== undefined) applyToSession(session)
  }

  const clearOverride = (sessionId: string): void => {
    overrides.delete(sessionId)
    saveStore()
    // Drop the masked cell so reads refold the true log immediately.
    registrationOf()?.cells.delete(sessionById(sessionId) as object)
  }

  ctx.effect(() => {
    let disposed = false
    void ctx.sessionProjections.register(sharedProjectionDefinition).then((registered) => {
      if (disposed) {
        void registered.dispose()
        return
      }
      handle = registered
      // Re-apply every stored override now that the fold handle is live.
      for (const sessionId of overrides.keys()) {
        const session = sessionById(sessionId)
        if (session !== undefined) applyToSession(session)
      }
    })
    return () => {
      disposed = true
      const current = handle
      handle = undefined
      void current?.dispose()
    }
  }, 'shared projection handle')
  ctx.effect(() => ctx.on('session/created', (session: LiveSession) => {
    applyToSession(session)
  }), 'reapply override on session load')
  ctx.effect(() => ctx.on('session/event', (session: LiveSession) => {
    if (overrides.has(session.id)) applyToSession(session)
  }), 'reapply override after late hydration')

  /**
   * Explicit-selection gate. The shipped executor enforces the Session allowlist only on
   * routes the model names, and a delegation with no `provider`/`model` silently spawns on
   * the parent route. On a Session whose (masked) policy is a non-empty allowlist that does
   * not contain the parent route, inheriting is the one path that escapes the list, so the
   * call is denied with instructions to read `list_subagent_models` and re-delegate with an
   * exact route. A delegation instance whose admitted definition exposes no route fields
   * (a `modelSelection: false` tool such as the shipped fork) never promised the model a
   * choice and passes through. Other policy listeners run first (registered earlier in
   * registration order): an inherited-route call that they already denied keeps their reason.
   */
  if (config.enforceExplicitSelection) ctx.effect(() => ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = await next()
    if (decision.kind !== 'allow') return decision
    const agent = exec.agent
    if (agent === undefined) return decision
    const policy = effectiveOf(agent.session)
    if (policy === null || policy.length === 0) return decision
    const live = agent.session.requestHeader()?.config
    const provider = live?.provider ?? agent.options.provider
    const model = live?.model ?? agent.options.model
    if (provider === undefined || model === undefined) return decision
    if (policy.some(route => route.provider === provider && route.model === model)) return decision
    const definition = exec.toolSet === undefined
      ? ctx.tools.get(exec.name, agent)
      : exec.toolSet.view(agent).get(exec.name)
    if (!inheritsParentRoute(definition, exec.arguments)) return decision
    return { kind: 'deny', reason: explicitSelectionRequired(provider, model, policy.length) }
  }), 'delegations select a child route explicitly')

  ctx.tools.register(defineTool({
    name: 'session_subagent_models',
    description:
      'Read or edit THIS Session\'s authorized subagent model routes. The shipped policy is a snapshot taken at session creation and never follows later global-setting edits; '
      + 'this tool overrides it live for the current Session (subagent, subagent_fork, and list_subagent_models immediately observe the change). '
      + '`list`: current routes, their source, and the selectable catalog; `set`: replace this Session\'s allowed routes (full list); `clear`: revert to the creation snapshot. '
      + 'Changes are Session-scoped: global settings and the durable log are untouched.',
    parameters: {
      action: {
        type: 'string',
        enum: ['list', 'set', 'clear'],
        required: true,
        description: 'list = read current state and catalog; set = replace with the full routes list; clear = remove this Session\'s override.',
      },
      routes: {
        type: 'array',
        description: 'For set: the complete replacement list of exact { provider, model } routes authorized for this Session.',
        items: {
          type: 'object',
          properties: {
            provider: { type: 'string', description: 'Registered LLM provider id.' },
            model: { type: 'string', description: 'Provider-owned exact model id.' },
          },
          additionalProperties: false,
        },
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, result) => [{ type: 'text', text: result }],
    },
    async execute(args, exec) {
      const session = exec.agent?.session
      if (session === undefined) throw new Error('session_subagent_models requires a calling agent')
      const sessionId = session.id as string
      if (args.action === 'set') {
        if (!config.allowModelTool) throw new Error('model-facing edits are disabled (allowModelTool=false); use the composer chip UI')
        if (!policyWriterPresent()) {
          throw new Error('subagent model selection is not enabled in this deployment: the plugin that writes the per-Session policy is not running, so an override would have no effect')
        }
        const routes = assertRoutes(args.routes)
        setOverride(sessionId, routes)
        return `Session override set (${routes.length} routes): ${routes.map(route => `${route.provider}/${route.model}`).join(', ')}. Effective live for subagent / subagent_fork / list_subagent_models.`
      }
      if (args.action === 'clear') {
        if (!config.allowModelTool) throw new Error('model-facing edits are disabled (allowModelTool=false); use the composer chip UI')
        clearOverride(sessionId)
        return `Session override cleared; selection follows the creation snapshot again. Effective: ${formatRoutes(effectiveOf(session))}.`
      }
      const override = overrides.get(sessionId)
      const baseline = baselineOf(session as unknown as LiveSession)
      const consumers = presentConsumers()
      const lines = [
        `session: ${sessionId}`,
        `source: ${override !== undefined ? 'session override (live)' : baseline !== undefined ? 'creation snapshot' : 'no policy — explicit selection restricted to the parent route'}`,
        `effective: ${formatRoutes(effectiveOf(session))}`,
        `policy writer: ${policyWriterPresent() ? 'running' : 'NOT RUNNING — overrides cannot take effect'}`,
        `consumers: ${consumers.length > 0 ? consumers.join(', ') : 'none registered — nothing reads this policy right now'}`,
      ]
      if (llm !== undefined) {
        const catalog: string[] = []
        for (const provider of llm.listProviders()) {
          try {
            const models = await llm.listModels(provider.id)
            catalog.push(`${provider.id}: ${models.map(model => model.id).join(', ')}`)
          } catch (error) {
            catalog.push(`${provider.id}: (catalog unavailable: ${error instanceof Error ? error.message : String(error)})`)
          }
        }
        lines.push('catalog:', ...catalog)
      }
      return lines.join('\n')
    },
  }))

  const webServer = ctx.get('webServer') as WebServerServiceLike | undefined
  if (webServer !== undefined) {
    ctx.effect(() => webServer.register({
      kind: 'prefix',
      path: API_ROOT,
      handler: (req, res) => handleApi(req, res),
    }), 'api route')
  }

  async function handleApi(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const peer = req.socket.remoteAddress
    if (peer !== undefined && !isLoopback(peer)) {
      sendJson(res, 403, { error: 'Session subagent-model overrides are available only over a loopback connection.' })
      return
    }
    const method = req.method ?? 'GET'
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const segments = url.pathname.slice(API_ROOT.length).split('/').filter(part => part.length > 0)
    const [first, second] = segments

    if (first === 'catalog') {
      if (method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed.' })
      const providers: ProviderRow[] = (llm?.listProviders() ?? []).map(provider => ({ id: provider.id, name: provider.name, models: [] }))
      if (llm !== undefined) {
        await Promise.all(providers.map(async provider => {
          try {
            provider.models = (await llm.listModels(provider.id)).map(model => ({ id: model.id, name: model.name }))
          } catch {
            provider.models = []
            provider.unavailable = true
          }
        }))
      }
      sendJson(res, 200, { providers })
      return
    }

    if (first === 'session' && second !== undefined) {
      const sessionId = second
      if (method === 'GET') {
        sendJson(res, 200, sessionInfo(sessionId))
        return
      }
      if (!isSameOriginMutation(req)) {
        sendJson(res, 403, { error: 'Override updates require a same-origin browser request.' })
        return
      }
      if (method === 'PUT') {
        if (!policyWriterPresent()) {
          sendJson(res, 409, {
            error: '子智能体模型选择未启用：负责写入会话策略的插件不在运行，此时覆盖不会生效',
            policyAvailable: false,
          })
          return
        }
        try {
          const body = await readJsonBody(req)
          const routes = assertRoutes((body as { routes?: unknown }).routes)
          setOverride(sessionId, routes)
          sendJson(res, 200, sessionInfo(sessionId))
        } catch (error) {
          sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
        return
      }
      if (method === 'DELETE') {
        clearOverride(sessionId)
        sendJson(res, 200, sessionInfo(sessionId))
        return
      }
      sendJson(res, 405, { error: 'Method not allowed.' })
      return
    }

    if (first === 'overrides' && method === 'GET') {
      sendJson(res, 200, { entries: [...overrides.entries()].map(([sessionId, routes]) => ({ sessionId, routes })) })
      return
    }
    sendJson(res, 404, { error: 'Not found.' })
  }
}

interface ProviderRow extends LlmProviderLike {
  models: LlmModelLike[]
  unavailable?: boolean
}

function formatRoutes(routes: Route[] | null): string {
  return routes === null ? '(parent route only)' : routes.map(route => `${route.provider}/${route.model}`).join(', ')
}

function isLoopback(address: string): boolean {
  const stripped = address.replace(/^::ffff:/, '')
  return stripped === '::1' || /^127(\.\d{1,3}){3}$/.test(stripped)
}

function isSameOriginMutation(req: IncomingMessage): boolean {
  const host = req.headers.host
  const origin = req.headers.origin
  if (typeof host !== 'string') return false
  if (typeof origin === 'string') {
    try {
      return new URL(origin).host === host
    } catch {
      return false
    }
  }
  return req.headers['sec-fetch-site'] === 'same-origin' || req.headers['sec-fetch-site'] === undefined
}

function sendJson(res: ServerResponse, statusCode: number, value: unknown): void {
  const body = JSON.stringify(value)
  res.statusCode = statusCode
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(body)
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  req.setEncoding('utf8')
  let text = ''
  for await (const chunk of req) {
    text += String(chunk)
    if (Buffer.byteLength(text) > BODY_LIMIT) throw new Error('request body exceeds 64 KiB')
  }
  if (text.length === 0) throw new Error('request body is required')
  return JSON.parse(text)
}
