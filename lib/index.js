/**
 * dsh-plugin-suite — host half.
 *
 * This package owns no capability. It exists so the self-made plugins in this workspace have one
 * place to be looked at: their configuration panels are contributed by the plugins themselves (see
 * the browser half), and the parts that cannot be seen from inside a plugin — which web providers
 * this composition actually registered and whether each one reports itself usable, and which agent
 * presets are declared — are read here and served on one read-only route.
 *
 * Everything on that route is a READ. Nothing here writes configuration, and nothing here decides
 * policy: a plugin's configuration keeps belonging to that plugin's own row, which is what keeps a
 * broken hub from becoming a broken workspace.
 *
 * `web` and `agentPresets` are deliberately SOFT dependencies (`ctx.inject`). A hub that refused to
 * load without them could never report the one thing it is for — that a capability is missing.
 *
 * @module dsh-plugin-suite
 */
export const name = 'dsh-plugin-suite'

/**
 * `webServer` owns the status route. Access control is declared on the route itself (`auth:
 * 'required'`), so `connection` is not injected here. The two status sources are not listed here
 * on purpose — see the module doc.
 */
export const inject = ['webServer']

/** The one path this half serves. */
export const ROUTE_PATH = '/plugin-suite/status'

/**
 * Read one provider registry without trusting it.
 *
 * `available()` is the seam's own cheap local probe, so calling it is exactly what a consumer
 * would do — but it belongs to another plugin, so a throw is reported as "unusable" for that
 * provider rather than propagated into the hub's answer.
 *
 * @param web - the web seam, or `undefined` when this composition mounts none.
 * @param kind - which registry to read.
 * @returns one entry per registered provider, sorted by id.
 */
export function providerStatus(web, kind) {
  try {
    const registry = kind === 'search' ? web?.searchProviders : web?.fetchProviders
    if (!(registry instanceof Map)) return []
    return [...registry.entries()]
      .map(([id, provider]) => {
        let available = null
        try {
          available = typeof provider?.available === 'function' ? provider.available() === true : null
        } catch {
          available = false
        }
        return { id: String(id), available }
      })
      .sort((left, right) => left.id.localeCompare(right.id))
  } catch {
    return []
  }
}

/**
 * Read the declared preset ids.
 *
 * `known: false` is the honest answer when this composition mounts no preset registry at all —
 * which is a different fact from "the registry exists and does not list `ptc-bash`", and the page
 * renders them differently.
 *
 * `list()` is awaited so both the synchronous and the asynchronous registry implementations are
 * read correctly (dsh 0.3 returns a Promise).
 *
 * @param agentPresets - the preset registry service, or `undefined`.
 * @returns whether the registry was readable, and the ids it declared.
 */
export async function presetStatus(agentPresets) {
  try {
    const declared = typeof agentPresets?.list === 'function' ? await agentPresets.list() : undefined
    if (!Array.isArray(declared)) return { known: false, ids: [] }
    const ids = declared
      .map((entry) => (typeof entry === 'string' ? entry : entry?.id))
      .filter((id) => typeof id === 'string' && id.length > 0)
      .sort()
    return { known: true, ids }
  } catch {
    return { known: false, ids: [] }
  }
}

/**
 * Assemble the whole answer.
 *
 * @param sources - the optional services, each `undefined` when this composition mounts none.
 * @returns the read-only status board.
 */
export async function buildStatus(sources) {
  const presets = await presetStatus(sources?.agentPresets)
  return {
    search: providerStatus(sources?.web, 'search'),
    fetch: providerStatus(sources?.web, 'fetch'),
    presets,
    ptcBashPreset: presets.known && presets.ids.includes('ptc-bash'),
  }
}

/** Write one JSON answer; `cache-control: no-store` keeps the board out of any cache. */
function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

/**
 * Owner check first (the route is registered with `auth: 'required'`, so the framework has already
 * authenticated the request and its refusals never reach here), then method, then the answer.
 */
async function handle(sources, req, res, peer) {
  if (peer?.principal?.kind !== 'owner') {
    sendJson(res, 403, { code: 'forbidden', message: 'owner access required' })
    return
  }
  if (req.method !== 'GET') {
    res.writeHead(405, { allow: 'GET', 'cache-control': 'no-store' })
    res.end()
    return
  }
  sendJson(res, 200, { ok: true, value: await buildStatus(sources) })
}

/** Mount the optional status sources and the one route. Nothing here may throw. */
export function apply(ctx) {
  const sources = { web: undefined, agentPresets: undefined }

  // Both are soft: the hub must stay mounted in a composition that lacks one of them, because
  // reporting that absence is the point.
  for (const [key, service] of [['web', 'web'], ['agentPresets', 'agentPresets']]) {
    try {
      ctx.inject([service], (sourceCtx) => {
        try {
          sourceCtx.effect(() => {
            sources[key] = sourceCtx[service]
            return () => {
              sources[key] = undefined
            }
          }, `plugin-suite: ${key} status`)
        } catch (error) {
          console.error(`[plugin-suite] ${key} status unavailable: ${messageOf(error)}`)
        }
      })
    } catch (error) {
      console.error(`[plugin-suite] ${service} injection failed: ${messageOf(error)}`)
    }
  }

  // A route that cannot register (a duplicate path) degrades to "no status board" rather than a
  // row that throws, which would take its own plugin tree entry down with it.
  try {
    ctx.effect(
      () => ctx.webServer.register({
        kind: 'exact',
        path: ROUTE_PATH,
        auth: 'required',
        handler: (req, res, peer) => handle(sources, req, res, peer),
      }),
      'plugin-suite: status route',
    )
  } catch (error) {
    console.error(`[plugin-suite] status route unavailable: ${messageOf(error)}`)
  }
}

/** @returns an error's message without assuming it is an `Error`. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
