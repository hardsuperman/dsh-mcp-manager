/**
 * Smoke test for the host half, run outside DSH with in-memory service fakes.
 * Run with `node test/smoke.mjs` from the package root.
 */
import { createServer } from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_PROFILE_DIR = mkdtempSync(join(tmpdir(), 'dsh-mcp-manager-'))

// Binding paths must be absolute on every platform, so derive them from the
// platform temp directory instead of hard-coding a Windows path.
const PROJ = join(tmpdir(), 'dsh-mcp-manager-smoke-project')
const OUTSIDE = join(tmpdir(), 'dsh-mcp-manager-smoke-outside')
const PROJ_SUB = join(PROJ, 'sub')

const { apply } = await import('../lib/index.js')

let rowSeq = 0
const rows = []

function makeEntry(id, name, config, disabled = false) {
  return { id, options: { id, name, config }, disabled, fiber: { phase: 2 } }
}

function fakeContext() {
  const effects = []
  const listeners = new Map()
  const entry = makeEntry('mcp-web', '@deepseek-ai/dsh-mcp-client', {
    serverName: 'yakit',
    transport: 'streamable-http',
    url: 'http://127.0.0.1:11432/mcp',
    headers: {},
  }, true)
  const existing = makeEntry('mcp-server-echo', '@deepseek-ai/dsh-mcp-manager/server', {
    serverName: 'echo',
    transport: 'stdio',
    command: 'node',
    args: ['echo.js'],
    env: { FOO: 'bar' },
    cwd: '',
    url: '',
    headers: {},
  })
  const state = {
    rows: [entry, existing],
    inserted: new Set(['mcp-web', 'mcp-server-echo']),
    enabled: new Map([['mcp-web', false], ['mcp-server-echo', true]]),
    toggleApplication: 'applied',
  }
  const ctx = {
    get(service) {
      if (service === 'tools') {
        return {
          getAll: () => [
            { name: 'mcp__echo__say' },
            { name: 'mcp__yakit__scan' },
            { name: 'bash' },
          ],
          guard: (fn) => {
            ctx._guards.push(fn)
            return () => {}
          },
        }
      }
      if (service === 'workingDirectory') {
        return {
          get: (session) => session?.header?.cwd ?? process.env.DSH_PROFILE_DIR,
          defaultDirectory: process.env.DSH_PROFILE_DIR,
        }
      }
      if (service === 'agents') return { list: () => [] }
      return undefined
    },
    on(event, fn) {
      listeners.set(event, fn)
      return () => listeners.delete(event)
    },
    effect(fn) {
      effects.push(fn())
    },
    _guards: [],
    _listeners: listeners,
    _effects: effects,
    configEditor: {
      entries: () => state.rows,
      configuration: () => state.rows.map((row) => ({ entry: row, inherited: {}, override: row.options.config, inserted: state.inserted.has(row.id) })),
      async insert(row) {
        if (state.rows.some((candidate) => candidate.id === row.id)) throw new Error(`duplicate id ${row.id}`)
        state.rows.push(makeEntry(row.id, row.name, row.config))
        state.inserted.add(row.id)
        state.enabled.set(row.id, true)
      },
      async editRow(target, change) {
        const next = change(target.options.config ?? {}, {})
        target.options.config = next
      },
      async remove(target) {
        const index = state.rows.indexOf(target)
        if (index < 0) throw new Error('missing row')
        state.rows.splice(index, 1)
        state.inserted.delete(target.id)
      },
    },
    mcpManager: {
      list: () => [
        { name: 'echo', configured: true, status: { state: 'connected', toolCount: 1, connectedAt: Date.now() } },
        { name: 'yakit', configured: true, status: { state: 'disabled' } },
      ],
      async restart(name) {
        ctx._restarted = name
      },
    },
    pluginManager: {
      async listPlugins() {
        return state.rows.map((row) => ({ entryId: row.id, moduleName: row.options.name, enabled: state.enabled.get(row.id) !== false, fiberPhase: row.disabled ? null : 'active' }))
      },
      async setPluginEnabled(id, enabled) {
        const row = state.rows.find((candidate) => candidate.id === id)
        if (row === undefined) throw new Error(`unknown row ${id}`)
        row.disabled = !enabled
        state.enabled.set(id, enabled)
        return { changed: true, application: state.toggleApplication, stage: 'enable', target: id }
      },
    },
    webServer: {
      register(route) {
        ctx._route = route
        return () => {}
      },
    },
  }
  rowSeq = 0
  rows.length = 0
  rows.push(...state.rows)
  ctx._state = state
  return ctx
}

const ctx = fakeContext()
apply(ctx)

const server = createServer((req, res) => {
  ctx._route.handler(req, res)
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}/mcp-manager`

async function call(route, body, method = body === undefined ? 'GET' : 'POST') {
  const response = await fetch(`${base}/${route}?lang=en`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const payload = await response.json()
  if (!response.ok) throw new Error(`${route}: ${payload.error}`)
  return payload
}

function check(name, condition, detail) {
  if (!condition) {
    console.error(`FAIL ${name}`, detail ?? '')
    process.exitCode = 1
  } else {
    console.log(`ok   ${name}`)
  }
}

const inventory = await call('servers')
check('inventory lists both rows', inventory.servers.length === 2, inventory.servers.map((s) => s.serverName))
const echo = inventory.servers.find((s) => s.serverName === 'echo')
check('managed row is connected', echo.live.phase === 'active' && echo.live.toolCount === 1)
check('managed row tools resolved', echo.live.tools.length === 0 && echo.toolCount === undefined, echo.live)
check('legacy row is disabled', inventory.servers.find((s) => s.serverName === 'yakit').enabled === false)
check('binding defaults empty', echo.binding.paths.length === 0)

const saved = await call('save', {
  serverName: 'echo',
  originalName: 'echo',
  transport: 'stdio',
  command: 'node',
  args: ['echo.js', '--x'],
  env: {},
  cwd: '',
  url: '',
  headers: {},
})
check('edit keeps one echo row', saved.state.servers.filter((s) => s.serverName === 'echo').length === 1)
check('edit applied args', saved.state.servers.find((s) => s.serverName === 'echo').args.join(',') === 'echo.js,--x')

const created = await call('save', {
  serverName: 'new-one',
  transport: 'streamable-http',
  command: '',
  args: [],
  env: {},
  cwd: '',
  url: 'http://127.0.0.1:9/mcp',
  headers: { Authorization: 'Bearer t' },
})
check('create adds a row', created.state.servers.some((s) => s.serverName === 'new-one'))
check('create id prefixed', created.state.servers.find((s) => s.serverName === 'new-one').id === 'mcp-server-new-one')

await call('toggle', { id: 'mcp-web', enabled: true, source: 'user' })
let state = await call('refresh', {})
check('toggle enables legacy row', state.servers.find((s) => s.serverName === 'yakit').enabled === true)

await call('restart', { serverName: 'echo' })
check('restart targets manager row by name', ctx._restarted === 'echo', ctx._restarted)

let rejected = null
try {
  await call('remove', { id: 'mcp-web' })
} catch (error) {
  rejected = String(error.message)
}
check('legacy inserted row is removable', rejected === null, rejected)

const bind = await call('bind', { serverName: 'echo', paths: [PROJ] })
check('bind returns paths', Array.isArray(bind.paths) && bind.state.servers.find((s) => s.serverName === 'echo').binding.paths[0] === PROJ)

const imported = await call('import', {
  json: JSON.stringify({ mcpServers: { pasted: { command: 'node', args: ['x.js'] } } }),
})
check('import creates a server', imported.state.servers.some((s) => s.serverName === 'pasted'), imported.failed)

const guard = ctx._guards[0]
const denial = guard({ name: 'mcp__echo__say', agent: { session: { header: { cwd: OUTSIDE } } } })
check('guard denies outside binding', typeof denial === 'string', denial)
const allowed = guard({ name: 'mcp__echo__say', agent: { session: { header: { cwd: PROJ_SUB } } } })
check('guard allows inside binding', allowed === undefined, allowed)

let duplicate = null
try {
  await call('save', { serverName: 'echo', transport: 'stdio', command: 'node', args: [], env: [], cwd: '', url: '', headers: [] })
} catch (error) {
  duplicate = String(error.message)
}
check('duplicate name rejected', duplicate !== null && duplicate.includes('already exists'), duplicate)

// --- hardening: reserved keys, prototype-safe TOML, bundle rows, service refusals, content type
let reservedEnv = null
try {
  await call('save', {
    serverName: 'reserved-env',
    transport: 'stdio',
    command: 'node',
    args: [],
    env: ['__jsExpr=process.exit(1)'],
    cwd: '',
    url: '',
    headers: [],
  })
} catch (error) {
  reservedEnv = String(error.message)
}
check('__jsExpr env key rejected', reservedEnv !== null && reservedEnv.includes('reserved'), reservedEnv)

let protoToml = null
try {
  await call('import', { json: '[mcp_servers.__proto__]\ncommand = "node"\n' })
} catch (error) {
  protoToml = String(error.message)
}
check('TOML prototype table rejected', protoToml !== null, protoToml)

const over = await call('import', {
  json: JSON.stringify({ mcpServers: { pasted: { command: 'node', args: ['y.js'] } } }),
  originalName: 'pasted',
})
check('import over a name edits it', over.state.servers.filter((s) => s.serverName === 'pasted').length === 1, over.failed)
check('import over a name applies args', over.state.servers.find((s) => s.serverName === 'pasted').args.join(',') === 'y.js')

// A row owned by a lower layer: the host must refuse to Edit it even though a
// crafted request names it.
ctx._state.rows.push(makeEntry('mcp-server-bundle', '@deepseek-ai/dsh-mcp-manager/server', { serverName: 'bundle-x', transport: 'stdio', command: 'node', args: [], env: {}, cwd: '', url: '', headers: {} }))
ctx._state.inserted.delete('mcp-server-bundle')
let overridden = null
try {
  await call('save', {
    serverName: 'bundle-x',
    originalName: 'bundle-x',
    transport: 'stdio',
    command: 'node',
    args: [],
    env: {},
    cwd: '',
    url: '',
    headers: {},
  })
} catch (error) {
  overridden = String(error.message)
}
check('editing a bundle row refused', overridden !== null && overridden.includes('lower configuration layer'), overridden)

ctx._state.toggleApplication = 'overridden'
let refused = null
try {
  await call('toggle', { id: 'mcp-server-echo', enabled: false })
} catch (error) {
  refused = String(error.message)
}
check('toggle refusal surfaced', refused !== null && refused.includes('overridden'), refused)
ctx._state.toggleApplication = 'applied'

const raw = await fetch(`${base}/servers?lang=en`, { method: 'POST', body: '{}' })
check('POST without JSON content type refused', raw.status === 415, raw.status)

await new Promise((resolve) => server.close(resolve))
console.log(process.exitCode === 1 ? 'SMOKE FAILED' : 'SMOKE OK')
