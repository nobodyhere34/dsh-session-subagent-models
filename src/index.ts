/**
 * @dsh-external/dsh-session-subagent-models — per-Session subagent model routes.
 *
 * Current releases read the Host `subagentModelSelection` setting live on every
 * delegation (`subagent`, `subagent_fork`, `list_subagent_models`), and the durable
 * `subagent/model-selection-policy` event is neither appended nor read. A Session
 * override therefore wraps that live read: while a tool call runs under its calling
 * Agent (`agents.currentInitiator()`), the wrapped `allowedRoutes()` answers with the
 * Session's stored routes instead of the Host list. Nothing is written to the Host
 * setting, the durable log, or the global route list.
 *
 * The HTTP API serves the composer panel. Authentication is the web server's own
 * route policy; mutations additionally require a same-origin browser request.
 * Remote or proxied clients (a `--public-url` proxy entry, remote access) are
 * ordinary authenticated clients here — a socket peer is never consulted.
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

/** Live Session surface this plugin reads. */
interface LiveSession {
  readonly id: string
}

/** Sessions service, used only to report whether a Session is loaded. */
interface SessionsServiceLike {
  get(id: string): LiveSession | undefined
}

/** Agent surface read to identify the Session whose tool call is running. */
interface AgentLike {
  readonly session: LiveSession
}

/** Agent service surface: the initiator carries the calling Session. */
interface AgentsServiceLike {
  currentInitiator(): AgentLike | undefined
}

/** Route authorization surface owned by the Host model-selection setting. */
interface SubagentModelSelectionLike {
  allowedRoutes(): readonly Route[] | undefined
  defaultRoute(): Route | undefined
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
    /** Route authentication policy; `required` admits only an authenticated Peer. */
    auth?: 'anonymous' | 'required' | 'deny'
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  }): () => void
}

/**
 * Whether one delegation call bypasses a Session allowlist by naming no child route.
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
    + 'route(s) while omitting `provider`/`model` inherits the parent route ' + provider + '/' + model + ', '
    + 'which is not on the list. Call list_subagent_models to read the authorized routes, then call '
    + 'this tool again with an exact `provider` and `model` pair from that list.'
}

export const name = '@dsh-external/dsh-session-subagent-models'
export const inject = ['tools', 'sessions']

export interface Config {
  /** JSON override store path; empty selects `<DSH_HOME|~/.dsh>/session-subagent-models/overrides.json`. */
  storePath: string
  /** Whether the model-facing tool may set/clear overrides (list always works). */
  allowModelTool: boolean
  /**
   * Reject a delegation that names no child route while the calling Session carries an
   * override that excludes the parent route. The shipped executor validates only explicit
   * selection, so without this gate an argument-free call escapes the Session list.
   */
  enforceExplicitSelection: boolean
}

export const Config = z.object({
  storePath: z.string().default(''),
  allowModelTool: z.boolean().default(true),
  enforceExplicitSelection: z.boolean().default(true),
})

const API_ROOT = '/dsh-session-subagent-models/api'
const MAX_ROUTES = 64
const MAX_STORE_ENTRIES = 500
const BODY_LIMIT = 64 * 1024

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

function formatRoutes(routes: Route[] | null | undefined): string {
  return routes === null || routes === undefined ? '(none)' : routes.map(route => `${route.provider}/${route.model}`).join(', ')
}

export function apply(ctx: Context, config: Config): void {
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

  const sessions = ctx.get('sessions') as SessionsServiceLike | undefined
  const llm = ctx.get('llm') as LlmServiceLike | undefined

  /** The Session whose tool call is currently running, or undefined outside an Agent turn. */
  const callingSessionId = (): string | undefined => {
    const agents = ctx.get('agents') as AgentsServiceLike | undefined
    return agents?.currentInitiator()?.session.id
  }

  /** Whether the Host setting that authorizes child routes is mounted. */
  const selectionService = (): SubagentModelSelectionLike | undefined =>
    ctx.get('subagentModelSelection') as SubagentModelSelectionLike | undefined

  /** Host routes; undefined when the setting is disabled or has no valid route list. */
  const hostRoutes = (): Route[] | undefined => {
    const selection = selectionService()
    if (selection === undefined) return undefined
    try {
      const routes = selection.allowedRoutes()
      return routes === undefined ? undefined : routes.map(route => ({ provider: route.provider, model: route.model }))
    } catch {
      return undefined
    }
  }

  const effectiveOf = (sessionId: string): Route[] | undefined => overrides.get(sessionId) ?? hostRoutes()

  const setOverride = (sessionId: string, routes: Route[]): void => {
    overrides.set(sessionId, routes)
    while (overrides.size > MAX_STORE_ENTRIES) {
      const oldest = overrides.keys().next()
      if (oldest.done === true) break
      overrides.delete(oldest.value)
    }
    saveStore()
  }

  const clearOverride = (sessionId: string): void => {
    overrides.delete(sessionId)
    saveStore()
  }

  /** Payload describing one Session: stored override, Host routes, and effective routes. */
  const sessionInfo = (sessionId: string): Record<string, unknown> => ({
    sessionId,
    override: overrides.get(sessionId) ?? null,
    host: hostRoutes() ?? null,
    effective: effectiveOf(sessionId) ?? null,
    live: sessions?.get(sessionId) !== undefined,
    policyAvailable: selectionService() !== undefined,
    delegation: ctx.get('subagents') !== undefined,
  })

  /*
   * Wrap the Host setting's live reads. The wrap is what makes an override per-Session:
   * the shipped consumers read the policy synchronously inside a tool call, so the
   * initiator identifies the Session that must observe its own list. Calls outside an
   * Agent turn (the panel, tooling, diagnostics) keep reading the Host setting.
   */
  void ctx.inject(['subagentModelSelection'], (selectionCtx) => {
    const selection = selectionCtx.get('subagentModelSelection') as SubagentModelSelectionLike
    const originalAllowedRoutes = selection.allowedRoutes
    const originalDefaultRoute = selection.defaultRoute
    const overrideOfCaller = (): Route[] | undefined => {
      const sessionId = callingSessionId()
      return sessionId === undefined ? undefined : overrides.get(sessionId)
    }
    selection.allowedRoutes = function allowedRoutes(this: SubagentModelSelectionLike): readonly Route[] | undefined {
      const override = overrideOfCaller()
      if (override === undefined) return originalAllowedRoutes.call(selection)
      return override.map(route => ({ provider: route.provider, model: route.model }))
    }
    selection.defaultRoute = function defaultRoute(this: SubagentModelSelectionLike): Route | undefined {
      const override = overrideOfCaller()
      if (override === undefined) return originalDefaultRoute.call(selection)
      const hostDefault = originalDefaultRoute.call(selection)
      if (hostDefault === undefined) return undefined
      return override.some(route => routeKey(route) === routeKey(hostDefault))
        ? { provider: hostDefault.provider, model: hostDefault.model }
        : undefined
    }
    selectionCtx.effect(() => () => {
      selection.allowedRoutes = originalAllowedRoutes
      selection.defaultRoute = originalDefaultRoute
    }, 'restore the Host model-selection reads')
  })

  /**
   * Explicit-selection gate. The shipped executor enforces a Session allowlist only on
   * routes the model names, so an argument-free delegation silently spawns on the parent
   * route. When the calling Session's override excludes that route, the call is denied with
   * instructions to read `list_subagent_models` and re-delegate with an exact route.
   */
  if (config.enforceExplicitSelection) ctx.effect(() => ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = await next()
    if (decision.kind !== 'allow') return decision
    const agent = exec.agent
    if (agent === undefined) return decision
    const override = overrides.get(agent.session.id)
    if (override === undefined || override.length === 0) return decision
    const live = agent.session.requestHeader()?.config
    const provider = live?.provider ?? agent.options.provider
    const model = live?.model ?? agent.options.model
    if (provider === undefined || model === undefined) return decision
    if (override.some(route => route.provider === provider && route.model === model)) return decision
    if (!inheritsParentRoute(exec.definition, exec.arguments)) return decision
    return { kind: 'deny', reason: explicitSelectionRequired(provider, model, override.length) }
  }), 'delegations select a child route explicitly')

  ctx.tools.register(defineTool({
    name: 'session_subagent_models',
    description:
      'Read or edit the subagent model routes THIS Session may delegate to. Delegation reads the Host route setting at each call; '
      + 'this tool adds a Session-scoped list that takes precedence for this Session only (subagent, subagent_fork, and list_subagent_models observe it immediately). '
      + '`list`: this Session\'s routes, the Host routes, and the selectable catalog; `set`: replace this Session\'s routes; `clear`: return to the Host setting. '
      + 'The Host setting and the durable log are never modified.',
    parameters: {
      action: {
        type: 'string',
        enum: ['list', 'set', 'clear'],
        required: true,
        description: 'list = read current state and catalog; set = replace with the full routes list; clear = drop this Session\'s routes.',
      },
      routes: {
        type: 'array',
        description: 'For set: the complete replacement list of exact { provider, model } routes this Session may delegate to.',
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
      const session = exec.agent?.session as LiveSession | undefined
      if (session === undefined) throw new Error('session_subagent_models requires a calling agent')
      const sessionId = session.id
      if (args.action === 'set') {
        if (!config.allowModelTool) throw new Error('model-facing edits are disabled (allowModelTool=false); use the composer chip UI')
        if (selectionService() === undefined) {
          throw new Error('the Host subagent model-selection setting is not mounted, so a Session route list cannot take effect')
        }
        const routes = assertRoutes(args.routes)
        setOverride(sessionId, routes)
        return `Session route list set (${routes.length} routes): ${formatRoutes(routes)}. Effective live for subagent / subagent_fork / list_subagent_models.`
      }
      if (args.action === 'clear') {
        if (!config.allowModelTool) throw new Error('model-facing edits are disabled (allowModelTool=false); use the composer chip UI')
        clearOverride(sessionId)
        return `Session route list cleared; this Session follows the Host setting again (${formatRoutes(hostRoutes() ?? null)}).`
      }
      const override = overrides.get(sessionId)
      const host = hostRoutes()
      const lines = [
        `session: ${sessionId}`,
        `source: ${override !== undefined ? 'Session route list (live)' : host !== undefined ? 'Host setting' : 'no Host policy — explicit selection is limited to the parent route'}`,
        `effective: ${formatRoutes(override ?? host ?? null)}`,
        `host routes: ${formatRoutes(host ?? null)}`,
        `host setting mounted: ${selectionService() !== undefined ? 'yes' : 'no'}`,
        `delegation mounted: ${ctx.get('subagents') !== undefined ? 'yes' : 'no'}`,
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

  ctx.inject(['webServer'], (webCtx) => {
    const webServer = webCtx.get('webServer') as WebServerServiceLike
    webCtx.effect(() => webServer.register({
      kind: 'prefix',
      path: API_ROOT,
      auth: 'required',
      handler: (req, res) => handleApi(req, res),
    }), 'api route')
  })

  async function handleApi(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET'
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const segments = url.pathname.slice(API_ROOT.length).split('/').filter(part => part.length > 0)
    const [first, second] = segments

    if (first === 'catalog') {
      if (method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed.' })
      const providers = (llm?.listProviders() ?? []).map(provider => ({ id: provider.id, name: provider.name, models: [] as LlmModelLike[], unavailable: false }))
      if (llm !== undefined) {
        await Promise.all(providers.map(async provider => {
          try {
            provider.models = (await llm.listModels(provider.id)).map(model => ({ id: model.id, name: model.name, description: model.description }))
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
      const sessionId = decodeURIComponent(second)
      if (method === 'GET') {
        sendJson(res, 200, sessionInfo(sessionId))
        return
      }
      if (!isSameOriginMutation(req)) {
        sendJson(res, 403, { error: 'Override updates require a same-origin browser request.' })
        return
      }
      if (method === 'PUT') {
        if (selectionService() === undefined) {
          sendJson(res, 409, {
            error: '子智能体模型选择未启用：宿主的 subagent-model-selection 设置未装载，此时覆盖不会生效',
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
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.length
    if (total > BODY_LIMIT) throw new Error(`request body exceeds ${BODY_LIMIT} bytes`)
    chunks.push(buffer)
  }
  if (chunks.length === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}
