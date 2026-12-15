/**
 * Host-half self-check. Dependency-free: the two readers are asserted against hostile and absent
 * inputs, and `apply` runs against a hand-built cordis context stub so the no-throw contract and
 * the owner fence are measured rather than assumed.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const results = []
const check = (label, actual, expected) => {
  results.push({ label, ok: JSON.stringify(actual) === JSON.stringify(expected), actual, expected })
}

const packageDir = fileURLToPath(new URL('..', import.meta.url))
const m = await import('../lib/index.js')

// ── provider status ─────────────────────────────────────────────────────────────────────

const usable = { available: () => true }
const unusable = { available: () => false }
const explosive = { available: () => { throw new Error('nope') } }

check('providers: an absent seam reports nothing', m.providerStatus(undefined, 'search'), [])
check('providers: a non-Map registry reports nothing', m.providerStatus({ searchProviders: [] }, 'search'), [])
check('providers: search ids come back sorted with their availability',
  m.providerStatus({ searchProviders: new Map([['searxng', usable], ['deepseek-official', unusable]]) }, 'search'),
  [{ id: 'deepseek-official', available: false }, { id: 'searxng', available: true }])
check('providers: the fetch registry is read separately',
  m.providerStatus({ searchProviders: new Map([['searxng', usable]]), fetchProviders: new Map([['jina', usable]]) }, 'fetch'),
  [{ id: 'jina', available: true }])
// `available()` belongs to another plugin; a throw must be reported as that provider being
// unusable rather than escaping into the hub's answer.
check('providers: a throwing available() is reported, not propagated',
  m.providerStatus({ searchProviders: new Map([['boom', explosive]]) }, 'search'),
  [{ id: 'boom', available: false }])
check('providers: a provider with no probe says so with null, not false',
  m.providerStatus({ searchProviders: new Map([['opaque', {}]]) }, 'search'),
  [{ id: 'opaque', available: null }])

// ── preset status ───────────────────────────────────────────────────────────────────────

check('presets: an absent registry is "unknown", which is not "empty"', await m.presetStatus(undefined), { known: false, ids: [] })
check('presets: a throwing registry is "unknown"', await m.presetStatus({ list: () => { throw new Error('x') } }), { known: false, ids: [] })
check('presets: an async rejection is "unknown"', await m.presetStatus({ list: async () => { throw new Error('x') } }), { known: false, ids: [] })
check('presets: a non-array answer is "unknown"', await m.presetStatus({ list: () => 'nope' }), { known: false, ids: [] })
check('presets: string entries are accepted',
  await m.presetStatus({ list: () => ['ptc', 'standard'] }), { known: true, ids: ['ptc', 'standard'] })
check('presets: a Promise answer is awaited',
  await m.presetStatus({ list: async () => ['ptc', 'standard'] }), { known: true, ids: ['ptc', 'standard'] })
check('presets: object entries are read by id and sorted',
  await m.presetStatus({ list: () => [{ id: 'ptc-bash' }, { id: 'minimal' }, { id: 'ptc' }] }),
  { known: true, ids: ['minimal', 'ptc', 'ptc-bash'] })
check('presets: blank ids are dropped',
  await m.presetStatus({ list: () => ['ptc', '', { id: 7 }] }), { known: true, ids: ['ptc'] })

// ── the assembled board ─────────────────────────────────────────────────────────────────

const board = await m.buildStatus({
  web: { searchProviders: new Map([['searxng', usable]]), fetchProviders: new Map([['jina', usable]]) },
  agentPresets: { list: () => [{ id: 'ptc' }] },
})
check('board: search and fetch are reported', [board.search, board.fetch],
  [[{ id: 'searxng', available: true }], [{ id: 'jina', available: true }]])
check('board: a missing ptc-bash preset is visible', [board.presets.known, board.ptcBashPreset], [true, false])
check('board: a declared ptc-bash preset is reported',
  (await m.buildStatus({ agentPresets: { list: () => [{ id: 'ptc-bash' }] } })).ptcBashPreset, true)
check('board: an async preset registry is awaited',
  (await m.buildStatus({ agentPresets: { list: async () => [{ id: 'ptc-bash' }] } })).ptcBashPreset, true)
// The distinction the page renders differently: no registry at all must not read as
// "the registry is fine and simply does not list ptc-bash".
const emptyBoard = await m.buildStatus({})
check('board: an unreadable registry never claims the preset is missing',
  [emptyBoard.presets.known, emptyBoard.ptcBashPreset], [false, false])

// ── apply must not throw, and must fence ────────────────────────────────────────────────

function fakeContext() {
  const registered = { routes: [], injections: [] }
  const ctx = {
    effect: (fn) => {
      const disposer = fn()
      return typeof disposer === 'function' ? disposer : () => {}
    },
    inject: (deps, callback) => {
      registered.injections.push(deps[0])
      callback({
        effect: ctx.effect,
        web: { searchProviders: new Map([['searxng', usable]]), fetchProviders: new Map() },
        agentPresets: { list: async () => [{ id: 'ptc' }] },
      })
    },
    webServer: {
      register: (route) => {
        registered.routes.push(route)
        return () => {}
      },
    },
  }
  return { ctx, registered }
}

const applied = fakeContext()
let applyError = null
try {
  m.apply(applied.ctx, {})
} catch (error) {
  applyError = error
}
check('apply: does not throw on a well-formed context', applyError, null)
check('apply: takes the two status sources as soft injections', applied.registered.injections, ['web', 'agentPresets'])
check('apply: owns exactly one exact route',
  applied.registered.routes.map((route) => `${route.kind} ${route.path}`), ['exact /plugin-suite/status'])
check('apply: the route requires framework authentication', applied.registered.routes[0].auth, 'required')
check('module: inject declares only webServer', m.inject, ['webServer'])

// The framework authenticates the request before calling the handler and passes the admitted
// peer as the third argument; the owner fence is driven through that value.
const owner = { principal: { kind: 'owner' } }
async function invoke({ method = 'GET', peer = owner, omitPeer = false } = {}) {
  const answer = { status: undefined, headers: undefined, body: undefined }
  const res = {
    writeHead: (status, headers) => { answer.status = status; answer.headers = headers },
    end: (body) => { answer.body = body },
  }
  const args = omitPeer ? [{ method }, res] : [{ method }, res, peer]
  await applied.registered.routes[0].handler(...args)
  return answer
}

const ok = await invoke()
check('route: an owner GET answers 200', ok.status, 200)
check('route: the answer is JSON', ok.headers['content-type'], 'application/json; charset=utf-8')
check('route: the answer is never cached', ok.headers['cache-control'], 'no-store')
check('route: the answer carries the status board', JSON.parse(ok.body).value.search, [{ id: 'searxng', available: true }])
check('route: the awaited preset registry is reflected in the board',
  JSON.parse(ok.body).value.presets, { known: true, ids: ['ptc'] })
check('route: a non-GET is refused with Allow', await (async () => {
  const refused = await invoke({ method: 'POST' })
  return [refused.status, refused.headers.allow]
})(), [405, 'GET'])
check('route: a non-owner peer is refused with 403',
  (await invoke({ peer: { principal: { kind: 'guest' } } })).status, 403)
check('route: a missing peer is refused with 403', (await invoke({ omitPeer: true })).status, 403)
check('route: a peer without a principal is refused with 403', (await invoke({ peer: {} })).status, 403)
const refusedOwner = await invoke({ peer: { principal: { kind: 'guest' } } })
check('route: a refusal leaks no status board', String(refusedOwner.body).includes('searxng'), false)
check('route: a refusal is never cached', refusedOwner.headers['cache-control'], 'no-store')

// A route that cannot register must degrade, not throw.
const realConsoleError = console.error
console.error = () => {}
const broken = fakeContext()
broken.ctx.webServer = { register: () => { throw new Error('duplicate path') } }
broken.ctx.inject = () => { throw new Error('no such service') }
let brokenError = null
try {
  m.apply(broken.ctx, {})
} catch (error) {
  brokenError = error
}
check('apply: degrades instead of throwing when every surface is unavailable', brokenError, null)
console.error = realConsoleError

// ── packaging contract ──────────────────────────────────────────────────────────────────

const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'))
check('manifest: the bundle id is the package name', manifest.name, 'dsh-plugin-suite')
check('manifest: the loader patch is declared', manifest.dsh.bundle.patch, './cordis.patch.yml')
check('manifest: the browser half is exported', manifest.exports['./client'], './lib/client.js')
check('manifest: the version tracks the 0.3 line', manifest.version, '0.3.0')
// dsh 0.3 gates a plugin row on engines.dsh first, falling back to the peer range; both name
// the runtime line this package is built against.
check('manifest: the dsh engine is pinned to the 0.3 release candidate', manifest.engines.dsh, '^0.3.0-rc.2')
check('manifest: the runtime peer is pinned to the 0.3 release candidate', manifest.peerDependencies['@deepseek-ai/dsh'], '^0.3.0-rc.2')
check('manifest: display metadata ships with the plugin',
  [manifest.icon, manifest.exports['./locale/*.json'], manifest.files.includes('locale')],
  ['./icon.svg', './locale/*.json', true])

const patchText = readFileSync(join(packageDir, 'cordis.patch.yml'), 'utf8')
check('patch: inserts exactly the plugin row',
  /- insert:\s*\n\s*- id: plugin-suite\s*\n\s*name: 'dsh-plugin-suite'/.test(patchText), true)
check('patch: widens no shipped row', patchText.includes('- id: connection'), false)

const failed = results.filter((entry) => !entry.ok)
for (const entry of failed) {
  console.log('FAIL  ' + entry.label)
  console.log('      actual:   ' + JSON.stringify(entry.actual))
  console.log('      expected: ' + JSON.stringify(entry.expected))
}
console.log(`host: ${results.length - failed.length}/${results.length} assertions passed`)
process.exitCode = failed.length === 0 ? 0 : 1
