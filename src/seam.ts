/**
 * Host-version seams for per-Session child route lists.
 *
 * Two Host generations authorize child routes differently:
 *
 * - `live-setting` (0.2.3 and later): `subagentModelSelection` answers from the
 *   Host setting on every delegation, so a Session list is applied by wrapping the
 *   service instance and answering from the calling Session's initiator.
 * - `session-projection` (earlier 0.2.x): the setting was snapshotted into a
 *   `subagent/model-selection-policy` event at `agent/created` and folded
 *   first-write-wins into the `subagentModelSelectionPolicy` projection cell, so a
 *   Session list is applied by masking that cell.
 *
 * `createSeam` picks the first generation the Host exposes and reports
 * `undefined` when neither exists, which the plugin surfaces instead of silently
 * doing nothing.
 */
import type { Context } from 'cordis'

/** One authorized child LLM route. */
export interface Route {
  readonly provider: string
  readonly model: string
}

/** Live Session surface both seams read. */
export interface LiveSession {
  readonly id: string
  readonly seq: number
  eventAt(seq: number): { readonly type: string; readonly data?: unknown } | undefined
}

/** Agent surface read to identify the Session whose tool call is running. */
interface AgentLike {
  readonly session: LiveSession
}

interface AgentsServiceLike {
  currentInitiator(): AgentLike | undefined
}

interface SessionsServiceLike {
  get(id: string): LiveSession | undefined
}

/** Route authorization surface owned by the Host model-selection setting. */
export interface SubagentModelSelectionLike {
  allowedRoutes(): readonly Route[] | undefined
  defaultRoute(): Route | undefined
}

/** Projection cell shape (structural copy of session-projection internals). */
interface UnitCell {
  state: unknown
  observedSeq: number
  views: [unknown, unknown]
}

/** Shared per-key projection registration (structural copy of the same internals). */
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

interface ProjectionServiceLike {
  register(definition: unknown): Promise<ProjectionHandleLike>
}

/** Generation of the Host route-authorization seam this plugin is driving. */
export type SeamKind = 'live-setting' | 'session-projection'

/** One seam implementation the plugin reads and writes overrides through. */
export interface RouteSeam {
  /** Which Host generation this seam drives. */
  readonly kind: SeamKind
  /** Whether overrides currently take effect (a writer/consumer exists). */
  available(): boolean
  /** Routes the Host itself authorizes for the Session, for the panel baseline. */
  hostRoutes(sessionId: string): Route[] | undefined
  /** Routes a delegation in this Session currently reads. */
  effectiveRoutes(sessionId: string): Route[] | undefined
  /** Push a stored override into the Host read path. */
  sync(sessionId: string): void
  /** Remove an override from the Host read path. */
  drop(sessionId: string): void
}

function routeKey(route: Route): string {
  return `${route.provider}\u0000${route.model}`
}

function copyRoutes(routes: readonly Route[] | undefined): Route[] | undefined {
  return routes === undefined ? undefined : routes.map(route => ({ provider: route.provider, model: route.model }))
}

const POLICY_KEY = 'subagentModelSelectionPolicy'
const BASELINE_SCAN_LIMIT = 200

/**
 * Apply a Session list by wrapping the Host setting's live reads. The shipped
 * consumers read the policy synchronously inside a tool call, so the initiator
 * identifies the Session that must observe its own list; reads outside an Agent
 * turn (the panel, diagnostics) keep the Host setting.
 * @param ctx - plugin context owning the wrap. Defaults to installing the wrap now
 *   when the service is already mounted.
 * @param overrides - stored Session route lists.
 * @param callerSessionId - resolves the Session of the running tool call.
 * @returns the seam; `available()` is false until the service is mounted.
 */
export function createLiveSettingSeam(
  ctx: Context,
  overrides: ReadonlyMap<string, Route[]>,
  callerSessionId: () => string | undefined,
): RouteSeam {
  let service: SubagentModelSelectionLike | undefined
  let originalAllowedRoutes: SubagentModelSelectionLike['allowedRoutes'] | undefined
  let originalDefaultRoute: SubagentModelSelectionLike['defaultRoute'] | undefined

  const install = (target: SubagentModelSelectionLike, scope: Context): void => {
    if (service !== undefined) return
    service = target
    originalAllowedRoutes = target.allowedRoutes
    originalDefaultRoute = target.defaultRoute
    target.allowedRoutes = function allowedRoutes(this: SubagentModelSelectionLike): readonly Route[] | undefined {
      const sessionId = callerSessionId()
      const routes = sessionId === undefined ? undefined : overrides.get(sessionId)
      if (routes === undefined) return originalAllowedRoutes!.call(target)
      return copyRoutes(routes)
    }
    target.defaultRoute = function defaultRoute(this: SubagentModelSelectionLike): Route | undefined {
      const sessionId = callerSessionId()
      const routes = sessionId === undefined ? undefined : overrides.get(sessionId)
      if (routes === undefined) return originalDefaultRoute!.call(target)
      const hostDefault = originalDefaultRoute!.call(target)
      if (hostDefault === undefined) return undefined
      return routes.some(route => routeKey(route) === routeKey(hostDefault))
        ? { provider: hostDefault.provider, model: hostDefault.model }
        : undefined
    }
    scope.effect(() => () => {
      if (originalAllowedRoutes !== undefined) target.allowedRoutes = originalAllowedRoutes
      if (originalDefaultRoute !== undefined) target.defaultRoute = originalDefaultRoute
    }, 'restore the Host model-selection reads')
  }

  const mounted = ctx.get('subagentModelSelection') as SubagentModelSelectionLike | undefined
  if (mounted !== undefined) install(mounted, ctx)
  // A later-mounted service is adopted when it appears, so load order decides nothing.
  void ctx.inject(['subagentModelSelection'], (scope) => {
    const late = scope.get('subagentModelSelection') as SubagentModelSelectionLike
    install(late, scope)
  })

  const hostRoutes = (): Route[] | undefined => {
    if (service === undefined) return undefined
    try {
      return copyRoutes(originalAllowedRoutes!.call(service))
    } catch {
      return undefined
    }
  }

  return {
    kind: 'live-setting',
    available: () => service !== undefined,
    hostRoutes: () => hostRoutes(),
    effectiveRoutes: (sessionId) => overrides.get(sessionId) ?? hostRoutes(),
    sync: () => {
      /* live reads consult the override map on every call */
    },
    drop: () => {
      /* the same map is the read path */
    },
  }
}

/**
 * Apply a Session list by masking the `subagentModelSelectionPolicy` projection
 * cell that earlier 0.2.x Hosts fold from `subagent/model-selection-policy`.
 * @param ctx - plugin context.
 * @param overrides - stored Session route lists.
 * @param sessions - Session service used for the log-derived baseline.
 * @returns the seam; `available()` is false until the shipped writer registers.
 */
export function createProjectionSeam(
  ctx: Context,
  overrides: ReadonlyMap<string, Route[]>,
  sessions: SessionsServiceLike | undefined,
): RouteSeam {
  const projectionService = ctx.get('sessionProjections') as ProjectionServiceLike | undefined
  const registry = projectionService as unknown as ProjectionRegistryInternals | undefined
  let handle: ProjectionHandleLike | undefined

  const registrationOf = (): Registration | undefined => registry?.registrations?.get(POLICY_KEY)

  /** The shipped writer snapshots the Host list at `agent/created`; this plugin holds one reference too. */
  const writerPresent = (): boolean => {
    const registration = registrationOf()
    return registration !== undefined && registration.refs > 1
  }

  const baselineOf = (session: LiveSession): Route[] | undefined => {
    const limit = Math.min(session.seq, BASELINE_SCAN_LIMIT)
    for (let seq = 0; seq < limit; seq++) {
      const event = session.eventAt(seq)
      if (event?.type !== 'subagent/model-selection-policy') continue
      const models = (event.data as { allowedModels?: Route[] } | undefined)?.allowedModels
      if (Array.isArray(models) && models.length > 0) return copyRoutes(models)
    }
    return undefined
  }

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

  /** Structural stand-in for the shipped first-write-wins fold. */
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

  if (projectionService !== undefined) {
    ctx.effect(() => {
      let disposed = false
      void projectionService.register(sharedProjectionDefinition).then((registered) => {
        if (disposed) {
          void registered.dispose()
          return
        }
        handle = registered
        for (const sessionId of overrides.keys()) {
          const session = sessions?.get(sessionId)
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
  }

  return {
    kind: 'session-projection',
    available: writerPresent,
    hostRoutes: (sessionId) => {
      const session = sessions?.get(sessionId)
      return session === undefined ? undefined : baselineOf(session)
    },
    effectiveRoutes: (sessionId) => {
      const session = sessions?.get(sessionId)
      if (session === undefined || handle === undefined) return overrides.get(sessionId)
      const state = handle.stateOf(session)
      return Array.isArray(state) ? copyRoutes(state as Route[]) : baselineOf(session)
    },
    sync: (sessionId) => {
      const session = sessions?.get(sessionId)
      if (session !== undefined) applyToSession(session)
    },
    drop: (sessionId) => {
      const session = sessions?.get(sessionId)
      if (session === undefined) return
      registrationOf()?.cells.delete(session as unknown as object)
    },
  }
}

/**
 * Pick the seam this Host exposes.
 * @param ctx - plugin context.
 * @param overrides - stored Session route lists.
 * @param options - Session lookup and the caller-Session resolver.
 * @returns the live-setting seam, the projection seam, or undefined when this
 *   Host version exposes no route-authorization seam at all.
 */
export function createSeam(
  ctx: Context,
  overrides: ReadonlyMap<string, Route[]>,
  options: { sessions: SessionsServiceLike | undefined; callerSessionId: () => string | undefined },
): RouteSeam | undefined {
  const live = ctx.get('subagentModelSelection')
  if (live !== undefined) return createLiveSettingSeam(ctx, overrides, options.callerSessionId)
  if (ctx.get('sessionProjections') !== undefined) return createProjectionSeam(ctx, overrides, options.sessions)
  return undefined
}
