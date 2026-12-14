/**
 * Host half of dsh-mcp-manager: the management API behind the
 * "MCP 管理" settings page.
 *
 * The browser half (`lib/client.js`) renders the page and calls this plugin
 * over a loopback HTTP API. This half owns the truth: it reads the profile's
 * configuration through `configEditor` (never by parsing or rewriting YAML
 * itself), asks the running `mcpManager` for live connection state, and
 * delegates every mutation to the service that owns it:
 *
 * - rows are read from `configEditor.configuration()`;
 * - a save is a `configEditor.insert()` or `configEditor.editRow()`, and the
 *   loader reconciles the running tree from that write;
 * - a remove is `configEditor.remove()`, which only accepts rows the profile
 *   patch itself inserted;
 * - an enable/disable is `pluginManager.setPluginEnabled()`;
 * - a restart is `ctx.mcpManager.restart()`, which reconnects one managed
 *   server without touching the file.
 *
 * Project bindings are the one piece of state this plugin owns. They are
 * deliberately NOT written into the profile patch layer: that layer composes
 * the running tree, so a binding edit would remount every MCP connection. They
 * live in ordinary plugin data beside the patch file instead, and they take
 * effect in the running process the moment they are written.
 *
 * @module dsh-mcp-manager
 */

import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'

import { parseMcpConfig } from './import.js'

/** Stable identity of this plugin. */
export const name = 'dsh-mcp-manager'

/**
 * Services this plugin cannot work without. `workingDirectory` is resolved
 * lazily so a deployment without it still serves the page (bindings then fail
 * open rather than lock a session out of its own servers).
 */
export const inject = ['webServer', 'configEditor', 'mcpManager', 'pluginManager', 'tools']

/** Route prefix for this plugin's API. */
const API_PREFIX = '/mcp-manager'

/** Directory name of this plugin's data under the profile. */
const PLUGIN_ID = 'dsh-mcp-manager'

/** Module name of the 0.3 row plugin that runs one managed MCP server. */
const MANAGER_ROW = '@deepseek-ai/dsh-mcp-manager/server'

/** Module name of the standalone client plugin older profiles still use. */
const LEGACY_ROW = '@deepseek-ai/dsh-mcp-client'

/** Prefix the MCP bridge gives its tools. */
const MCP_TOOL_PREFIX = 'mcp__'

/** File name of the durable project-binding table. */
const BINDINGS_FILE = 'bindings.json'

/** How long a binding read may be reused, in ms. */
const BINDINGS_TTL_MS = 1000

/** How long an inventory read may be reused, in ms. */
const CACHE_TTL_MS = 700

/** Row id prefix for rows this plugin creates. */
const ROW_ID_PREFIX = 'mcp-server-'

/** Largest request body the management API accepts. Import payloads are small
 *  enough that a few megabytes is already generous. */
const MAX_BODY_BYTES = 4 * 1024 * 1024

/** A server namespace: the bridge's tool names embed it between `mcp__` and `__`. */
const SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,32}$/u

/** Host-side messages, keyed for the two locales the page supports. */
const DICT = {
  zh: {
    invalidName: '服务器名只能包含字母、数字、下划线和短横线，长度为 1–32。',
    nameTaken: '名为「{name}」的服务器已经存在。',
    rowAmbiguous: '有多行使用同一个服务器名「{name}」，无法确定要改哪一行。',
    reservedKey: '「{name}」是保留名，不能作为环境变量、请求头或服务器名。',
    overriddenRow: '这一行来自下层配置，页面不能直接改写；请停用或重启它，或修改提供它的 bundle。',
    toggleRefused: '配置层没有接受这次开关（{reason}）。',
    restartDisabled: '请先启用这一行，再单独重启。',
    rowMissing: '要修改的服务器已经不存在，请刷新后重试。',
    jsonContentType: '写操作需要 Content-Type: application/json。',
    invalidCommand: 'STDIO 服务器需要一个启动命令。',
    invalidArgs: '参数必须是字符串列表。',
    invalidEnv: '环境变量必须是 NAME=VALUE 形式的列表。',
    invalidHeaders: '请求头必须是 NAME=VALUE 形式的列表。',
    invalidCwd: '工作目录必须是绝对路径。',
    invalidUrl: '远程服务器需要一个 http(s) 地址。',
    saved: '已保存服务器「{name}」。',
    removed: '已移除服务器「{name}」。',
    toggleOn: '已启用服务器「{name}」。',
    toggleOff: '已停用服务器「{name}」。',
    restartUnavailable: '旧版 mcp-client 行无法单独重启，请重新启用该行。',
    restartDone: '已重启服务器「{name}」。',
    removeOnlyInserted: '「{name}」由 bundle 提供，不能移除；可以停用它。',
    bindSaved: '已保存项目绑定：「{name}」。',
    bindInvalid: '项目路径必须是绝对路径：{path}',
    importEmpty: '没有提供可导入的配置文本。',
    importParsed: '已从 {source} 格式导入 {n} 个服务器。',
    importPartial: '导入了 {ok} 个，{failed} 个失败：{names}',
    loopbackOnly: '只能通过本机回环地址调用该接口。',
    unknownRoute: '未知接口 {route}',
    badBody: '请求体不是合法的 JSON。',
    bodyTooLarge: '请求体过大（上限 {limit}）。',
  },
  en: {
    invalidName: 'A server name may contain only letters, digits, underscore and dash (1–32).',
    nameTaken: 'A server named "{name}" already exists.',
    rowAmbiguous: 'More than one row uses the server name "{name}", so the page cannot tell which one to change.',
    reservedKey: '"{name}" is reserved and cannot be used as an environment variable, header or server name.',
    overriddenRow: 'This row comes from a lower configuration layer; the page cannot rewrite it. Disable or restart it instead, or change the bundle that provides it.',
    toggleRefused: 'The configuration layer did not accept this switch ({reason}).',
    restartDisabled: 'Enable this row before restarting it.',
    rowMissing: 'The server to edit no longer exists. Refresh and try again.',
    jsonContentType: 'Write requests need Content-Type: application/json.',
    invalidCommand: 'A STDIO server needs a launch command.',
    invalidArgs: 'Arguments must be a list of strings.',
    invalidEnv: 'Environment must be a list of NAME=VALUE lines.',
    invalidHeaders: 'Headers must be a list of NAME=VALUE lines.',
    invalidCwd: 'The working directory must be an absolute path.',
    invalidUrl: 'A remote server needs an http(s) URL.',
    saved: 'Saved server "{name}".',
    removed: 'Removed server "{name}".',
    toggleOn: 'Enabled server "{name}".',
    toggleOff: 'Disabled server "{name}".',
    restartUnavailable: 'A legacy mcp-client row cannot be restarted on its own; re-enable the row instead.',
    restartDone: 'Restarted server "{name}".',
    removeOnlyInserted: '"{name}" comes from a bundle and cannot be removed; disable it instead.',
    bindSaved: 'Saved project binding for "{name}".',
    bindInvalid: 'A project path must be absolute: {path}',
    importEmpty: 'No configuration text to import.',
    importParsed: 'Imported {n} server(s) from {source}.',
    importPartial: 'Imported {ok}, {failed} failed: {names}',
    loopbackOnly: 'This endpoint is only reachable from the loopback address.',
    unknownRoute: 'Unknown endpoint {route}',
    badBody: 'The request body is not valid JSON.',
    bodyTooLarge: 'The request body is too large (limit {limit}).',
  },
}

/**
 * Look up a host message in the request's language.
 * @param lang - `'zh'` or `'en'`.
 * @param key - a DICT key.
 * @param vars - `{name}` substitutions.
 * @returns the localized message.
 */
function tr(lang, key, vars) {
  const table = DICT[lang] ?? DICT.zh
  let text = table[key] ?? key
  for (const [name, value] of Object.entries(vars ?? {})) {
    text = text.split(`{${name}}`).join(String(value))
  }
  return text
}

/**
 * Probe whether a request reached the loopback interface.
 * @param req - the node request.
 * @returns true for loopback peers.
 */
function isLoopback(req) {
  const address = req.socket?.remoteAddress ?? ''
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/**
 * The page's effective language, carried as `?lang=`.
 * @param url - the parsed request URL.
 * @returns `'zh'` or `'en'`.
 */
function requestLang(url) {
  return url.searchParams.get('lang') === 'en' ? 'en' : 'zh'
}

/**
 * Keys a config map must never contain. DSH's loader treats a `__jsExpr` tag as
 * JavaScript to evaluate, so a pasted MCP config could become code execution;
 * the others are prototype-walking keys. A row or import carrying one of these
 * is refused outright rather than silently filtered.
 */
const RESERVED_KEYS = new Set(['__jsExpr', '__proto__', 'constructor', 'prototype'])

/**
 * Whether a name is reserved for config maps and server namespaces.
 * @param name - a submitted key.
 * @returns true when the name must be refused.
 */
function isReservedName(name) {
  return RESERVED_KEYS.has(String(name).trim())
}

/**
 * Send a JSON response.
 * @param res - the node response.
 * @param status - HTTP status.
 * @param body - the JSON-serializable body.
 */
function sendJson(res, status, body) {
  if (res.headersSent) return
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

/**
 * Read and decode a JSON request body.
 * @param req - the node request.
 * @param lang - the request language for the failure message.
 * @returns the decoded value.
 */
function readJsonBody(req, lang) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let failed = false
    const fail = (error) => {
      if (failed) return
      failed = true
      reject(error)
    }
    req.on('data', (chunk) => {
      if (failed) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        fail(new Error(tr(lang, 'bodyTooLarge', { limit: `${Math.round(MAX_BODY_BYTES / (1024 * 1024))} MiB` })))
        return
      }
      chunks.push(chunk)
    })
    req.on('error', (error) => fail(error))
    req.on('end', () => {
      if (failed) return
      const text = Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/u, '')
      if (text.trim() === '') {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(text))
      } catch {
        fail(new Error(tr(lang, 'badBody')))
      }
    })
  })
}

/** The profile directory that owns the running configuration. */
function profileDirOf() {
  const fromEnv = process.env.DSH_PROFILE_DIR
  if (fromEnv !== undefined && fromEnv.trim() !== '') return fromEnv
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'profiles', process.env.DSH_PROFILE ?? 'desktop')
}

/**
 * The absolute path of the profile patch this plugin's rows live in. The
 * config-editor's document path is authoritative (it may live in a custom
 * home or an extra overlay); the conventional profile path is the fallback.
 * @param ctx - host context, when available.
 * @returns an absolute path.
 */
function patchPathOf(ctx) {
  try {
    const documentPath = ctx?.configEditor?.documentPath
    if (typeof documentPath === 'string' && documentPath !== '') return documentPath
  } catch {
    // fall through to the conventional location
  }
  return join(profileDirOf(), 'cordis.patch.yml')
}

/**
 * Where the durable project-binding table lives.
 * @returns an absolute path.
 */
function resolveBindingsPath() {
  const override = process.env.DSH_MCP_MANAGER_BINDINGS
  if (override !== undefined && override.trim() !== '') return override
  return join(profileDirOf(), 'plugin-data', PLUGIN_ID, BINDINGS_FILE)
}

/**
 * The comparison key for a directory: separators normalized, trailing
 * separators dropped, and case-folded on Windows, whose filesystem is
 * case-insensitive. A leading `~` expands to the home directory.
 * @param value - a path.
 * @returns the key, or `''` for an empty path.
 */
function pathKey(value) {
  let text = String(value ?? '').trim()
  if (text === '') return ''
  if (text === '~' || text.startsWith('~/') || text.startsWith('~\\')) {
    text = join(homedir(), text.slice(1))
  }
  const trimmed = text.replace(/[\\/]+$/u, '').replace(/\\/gu, '/')
  if (trimmed === '') return '/'
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
}

/**
 * Whether a session directory is the bound project itself or lives inside it.
 * @param candidate - the session's effective directory.
 * @param root - a bound project path.
 * @returns true when the directory is covered by the binding.
 */
function isWithin(candidate, root) {
  const a = pathKey(candidate)
  const b = pathKey(root)
  if (a === '' || b === '') return false
  if (a === b) return true
  return a.startsWith(b.endsWith('/') ? b : `${b}/`)
}

/**
 * Accept a submitted project path. A relative path is refused rather than
 * quietly stored: it could never match a session directory, so the binding
 * would look configured while doing nothing.
 * @param value - the submitted path.
 * @returns the trimmed path, or null when it is not absolute.
 */
function normalizeBindingPath(value) {
  const text = String(value ?? '').trim()
  if (text === '') return null
  if (text === '~' || text.startsWith('~/') || text.startsWith('~\\')) return text
  return isAbsolute(text) ? text : null
}

/**
 * Normalize a parsed binding table. Both the canonical shape
 * (`{ version, servers: { name: { paths: [...] } } }`) and a hand-written
 * shorthand (`{ name: ["C:\\dir"] }`) are accepted, and anything unusable is
 * dropped rather than throwing.
 * @param parsed - the decoded JSON value.
 * @returns `{ version: 1, servers }`.
 */
function normalizeBindings(parsed) {
  const servers = {}
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { version: 1, servers }
  }
  const source = parsed.servers !== null && typeof parsed.servers === 'object' ? parsed.servers : parsed
  for (const [name, entry] of Object.entries(source)) {
    if (!SERVER_NAME_RE.test(name) || isReservedName(name)) continue
    const raw = Array.isArray(entry) ? entry : entry !== null && typeof entry === 'object' && Array.isArray(entry.paths) ? entry.paths : undefined
    if (raw === undefined) continue
    const paths = []
    for (const item of raw) {
      const accepted = typeof item === 'string' ? normalizeBindingPath(item) : null
      if (accepted === null) continue
      if (paths.some((existing) => pathKey(existing) === pathKey(accepted))) continue
      paths.push(accepted)
    }
    if (paths.length > 0) servers[name] = { paths }
  }
  return { version: 1, servers }
}

/** Last binding snapshot; invalidated on write and refreshed when the file changes. */
let bindingsCache = null

/**
 * Read the binding table, tolerating a missing or damaged file.
 * A damaged table reads as "no bindings" — the pre-feature behaviour — so a
 * bad edit can never make a user's MCP servers unusable everywhere.
 * @returns `{ version: 1, servers }`.
 */
function readBindings() {
  const path = resolveBindingsPath()
  const now = Date.now()
  let stamp = -1
  try {
    stamp = statSync(path).mtimeMs
  } catch {
    stamp = -1
  }
  if (bindingsCache !== null && bindingsCache.path === path && bindingsCache.stamp === stamp && now - bindingsCache.at < BINDINGS_TTL_MS) {
    return bindingsCache.value
  }
  let value = { version: 1, servers: {} }
  if (stamp !== -1) {
    try {
      value = normalizeBindings(JSON.parse(readFileSync(path, 'utf8')))
    } catch {
      value = { version: 1, servers: {} }
    }
  }
  bindingsCache = { path, stamp, at: now, value }
  return value
}

/**
 * Replace the binding table atomically, with sorted keys so the file diffs
 * cleanly.
 * @param servers - the `servers` map to persist.
 * @returns the absolute path written.
 */
function writeBindings(servers) {
  const path = resolveBindingsPath()
  const sorted = {}
  for (const name of Object.keys(servers).sort()) sorted[name] = servers[name]
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(temp, `${JSON.stringify({ version: 1, servers: sorted }, null, 2)}\n`)
  renameSync(temp, path)
  bindingsCache = null
  return path
}

/**
 * The active binding for one server.
 * @param table - a table from {@link readBindings}.
 * @param serverName - the server namespace.
 * @returns the binding, or null when the server is global.
 */
function bindingOf(table, serverName) {
  const entry = table.servers[serverName]
  if (entry === undefined || !Array.isArray(entry.paths) || entry.paths.length === 0) return null
  return entry
}

/**
 * Known MCP server names, cached briefly so the tool guard does not list the
 * profile on every call.
 */
let knownNamesCache = { at: 0, names: null }

/**
 * The server names the configured rows declare.
 * @param ctx - host context.
 * @returns a list of names.
 */
function knownServerNames(ctx) {
  const now = Date.now()
  if (knownNamesCache.names !== null && now - knownNamesCache.at < CACHE_TTL_MS) return knownNamesCache.names
  let names = []
  try {
    names = mcpRows(ctx)
      .map((row) => row.serverName)
      .filter((name) => SERVER_NAME_RE.test(name))
  } catch {
    names = []
  }
  knownNamesCache = { at: now, names }
  return names
}

/**
 * The server namespace a bridge tool belongs to.
 *
 * A `serverName` may itself contain `_`, and neither the bridge nor a tool name
 * escapes `__`, so the separator is only unambiguous against the names actually
 * configured: the longest `mcp__<name>__` prefix wins. Without a configured
 * match, the name containing no `__` resolves; an ambiguous leftover resolves to
 * nothing rather than to the wrong server (so a binding cannot be bypassed by a
 * tool name that merely looks similar).
 * @param toolName - a tool name.
 * @param ctx - host context, when available.
 * @returns the server name, or undefined when this is not a resolvable MCP tool.
 */
function serverOfToolName(toolName, ctx) {
  if (typeof toolName !== 'string' || !toolName.startsWith(MCP_TOOL_PREFIX)) return undefined
  const rest = toolName.slice(MCP_TOOL_PREFIX.length)
  const names = ctx === undefined ? [] : knownServerNames(ctx)
  let best
  for (const name of names) {
    if (rest.startsWith(`${name}__`) && (best === undefined || name.length > best.length)) best = name
  }
  if (best !== undefined) return best
  const first = rest.indexOf('__')
  if (first <= 0) return undefined
  if (first !== rest.lastIndexOf('__')) return undefined
  return rest.slice(0, first)
}

/** Every registered tool definition visible to the root scope, best effort. */
function allTools(ctx) {
  try {
    const list = ctx.get('tools').getAll()
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}

/**
 * The directory a session runs in.
 *
 * `workingDirectory` is the live owner of the effective directory and is
 * preferred; the session header's original `cwd` is the fallback, and the
 * deployment default is the last resort. An undeterminable directory leaves the
 * caller unenforced, so an unknown directory never locks a user out of their
 * own servers.
 * @param ctx - host context.
 * @param agent - the agent on whose behalf a call runs.
 * @returns an absolute directory, or undefined when none can be read.
 */
function cwdOfAgent(ctx, agent) {
  const session = agent !== null && typeof agent === 'object' ? agent.session : undefined
  let wd
  try {
    wd = ctx.get('workingDirectory')
  } catch {
    wd = undefined
  }
  if (wd !== undefined && session !== undefined && typeof wd.get === 'function') {
    try {
      const dir = wd.get(session)
      if (typeof dir === 'string' && dir !== '') return dir
    } catch {
      // Fall through to the session header.
    }
  }
  const header = session?.header
  if (header !== null && typeof header === 'object' && typeof header.cwd === 'string' && header.cwd !== '') {
    return header.cwd
  }
  if (wd !== undefined && typeof wd.defaultDirectory === 'string' && wd.defaultDirectory !== '') {
    return wd.defaultDirectory
  }
  return undefined
}

/**
 * The denial a guard returns: the model learns why, and where to change it.
 * The guard runs outside any request, so it cannot know the page language; the
 * message carries both languages rather than guessing one.
 * @param toolName - the denied tool.
 * @param serverName - its server namespace.
 * @param cwd - the session directory.
 * @param paths - the bound project paths.
 * @returns the denial text.
 */
function bindingDenial(toolName, serverName, cwd, paths) {
  const en = `Tool "${toolName}" belongs to the MCP server "${serverName}", which is bound to the project(s) ${paths.join(', ')}. This session runs in "${cwd}", which is outside that binding; open the project there, or clear the binding in Settings → MCP Manager.`
  const zh = `工具「${toolName}」属于 MCP 服务器「${serverName}」，该服务器已绑定到项目 ${paths.join(', ')}。当前会话目录是「${cwd}」，不在绑定范围内；请在该项目中打开会话，或在「设置 → MCP 管理」中清除绑定。`
  return `${zh}\n\n${en}`
}

/** The agent-scoped restriction last applied to each live agent. */
const agentBindings = new WeakMap()

/**
 * Bring one agent's tool visibility in line with the binding table.
 *
 * A restricted server's tools are hidden from that agent with an agent-scoped
 * `tools.restrict()` — the only context in which that call is legal. The work is
 * skipped when nothing changed, so calling it on every step is cheap. Nothing
 * here may throw: a failure inside an `agent/pre-step` listener would fail the
 * step.
 * @param ctx - host context.
 * @param agent - the agent to bring up to date.
 */
function syncAgentBindings(ctx, agent) {
  try {
    if (agent === null || typeof agent !== 'object') return
    const agentCtx = agent.ctx
    if (agentCtx === undefined || agentCtx === null) return
    let scoped
    try {
      scoped = agentCtx.tools
    } catch {
      scoped = undefined
    }
    if (scoped === undefined && typeof agentCtx.get === 'function') {
      try {
        scoped = agentCtx.get('tools')
      } catch {
        scoped = undefined
      }
    }
    if (scoped === undefined || typeof scoped.restrict !== 'function') return

    const cwd = cwdOfAgent(ctx, agent)
    const known = cwd !== undefined && cwd !== ''
    const table = readBindings()
    const deny = []
    for (const serverName of Object.keys(table.servers)) {
      const binding = bindingOf(table, serverName)
      if (binding === null) continue
      // Fail open, exactly like the per-call guard: when this session's
      // directory cannot be determined we hide nothing, rather than locking a
      // user out of a project the plugin failed to recognize.
      if (!known) continue
      if (binding.paths.some((root) => isWithin(cwd, root))) continue
      const prefix = `${MCP_TOOL_PREFIX}${serverName}__`
      for (const tool of allTools(ctx)) {
        if (typeof tool?.name === 'string' && tool.name.startsWith(prefix)) deny.push(tool.name)
      }
    }
    deny.sort()

    const state = agentBindings.get(agent)
    const signature = deny.join('\n')
    if (state !== undefined && state.signature === signature) return
    if (state !== undefined) {
      for (const dispose of state.disposers) {
        try {
          dispose()
        } catch {
          // A disposer that fails must not stop the new restriction.
        }
      }
    }
    const disposers = []
    if (deny.length > 0) {
      try {
        disposers.push(scoped.restrict({ deny }))
      } catch {
        // An empty filter, an unknown name, or a registration that vanished
        // between the listing and the call: the per-call guard still enforces
        // the binding, so losing the schema filter is not a hole.
      }
    }
    agentBindings.set(agent, { signature, disposers })
  } catch {
    // Never let enforcement break a step.
  }
}

/** Bring every live agent up to date, after a binding edit. */
function syncAllAgents(ctx) {
  let agents
  try {
    agents = ctx.get('agents')
  } catch {
    return
  }
  if (agents === undefined || typeof agents.list !== 'function') return
  let list
  try {
    list = agents.list()
  } catch {
    return
  }
  if (!Array.isArray(list)) return
  for (const agent of list) syncAgentBindings(ctx, agent)
}

/**
 * Install project-binding enforcement.
 *
 * Two independent layers, because they cover different things:
 * - a global monotonic `tools.guard`, denying a bound server's tool call from a
 *   session outside its projects. This is the hard rule, and it also covers
 *   sessions that already existed, a directory changed mid-session, and the
 *   moment before a scope restriction is re-applied;
 * - agent-scoped `tools.restrict`, applied at `agent/created` and re-checked at
 *   every `agent/pre-step`, which keeps the tools out of the model's schema list
 *   in the first place.
 * @param ctx - host context.
 */
function applyProjectBindings(ctx) {
  let tools
  try {
    tools = ctx.get('tools')
  } catch {
    tools = undefined
  }
  if (tools !== undefined && typeof tools.guard === 'function') {
    ctx.effect(
      () =>
        tools.guard((exec) => {
          const serverName = serverOfToolName(exec?.name, ctx)
          if (serverName === undefined) return undefined
          const binding = bindingOf(readBindings(), serverName)
          if (binding === null) return undefined
          const cwd = cwdOfAgent(ctx, exec.agent)
          if (cwd === undefined || cwd === '') return undefined
          if (binding.paths.some((root) => isWithin(cwd, root))) return undefined
          return bindingDenial(exec.name, serverName, cwd, binding.paths)
        }),
      `${PLUGIN_ID}: project binding guard`,
    )
  }
  if (typeof ctx.on !== 'function') return
  ctx.effect(() => {
    const offCreated = ctx.on('agent/created', (payload) => {
      syncAgentBindings(ctx, payload?.agent ?? payload)
    })
    const offStep = ctx.on('agent/pre-step', (payload, next) => {
      syncAgentBindings(ctx, payload?.agent ?? payload)
      return typeof next === 'function' ? next() : undefined
    })
    return () => {
      if (typeof offCreated === 'function') offCreated()
      if (typeof offStep === 'function') offStep()
    }
  }, `${PLUGIN_ID}: project binding scope`)
}

/** The MCP rows the profile currently composes: managed rows plus legacy client rows. */
function mcpRows(ctx) {
  const rows = []
  for (const item of ctx.configEditor.configuration()) {
    const entry = item?.entry
    const moduleName = entry?.options?.name
    if (moduleName !== MANAGER_ROW && moduleName !== LEGACY_ROW) continue
    const config = entry.options.config !== null && typeof entry.options.config === 'object' ? entry.options.config : {}
    const serverName = typeof config.serverName === 'string' && config.serverName.trim() !== '' ? config.serverName.trim() : entry.id
    rows.push({ entry, moduleName, config, serverName, inserted: item.inserted === true })
  }
  return rows
}

/**
 * The live view of one managed server, normalized to the page's vocabulary.
 * @param view - the manager's view, when present.
 * @param disabled - whether the row is switched off in the loader.
 * @returns the `live` object the page renders.
 */
function managerLive(view, disabled) {
  const toolCount = view?.status?.state === 'connected' ? view.status.toolCount : 0
  if (disabled) {
    return { phase: 'disabled', mounted: false, connection: { state: 'closed' }, tools: [], toolCount: 0 }
  }
  const status = view?.status
  switch (status?.state) {
    case 'connected':
      return { phase: 'active', mounted: true, connection: { state: 'connected', connectedAt: status.connectedAt, toolCount: status.toolCount }, tools: [], toolCount }
    case 'connecting':
      return { phase: 'loading', mounted: true, connection: { state: 'connecting', attempt: status.attempt }, tools: [], toolCount: 0 }
    case 'reconnecting':
      return {
        phase: 'loading',
        mounted: true,
        connection: { state: 'reconnecting', attempt: status.attempt, maxAttempts: status.maxAttempts, nextRetryAtMs: status.nextRetryAtMs, lastError: status.lastError },
        tools: [],
        toolCount: 0,
      }
    case 'waiting-credentials':
      return { phase: 'loading', mounted: true, connection: { state: 'waiting-credentials', lastError: status.lastError }, tools: [], toolCount: 0 }
    case 'waiting-authorization':
      return { phase: 'loading', mounted: true, connection: { state: 'waiting-credentials', lastError: status.lastError }, tools: [], toolCount: 0 }
    case 'closed':
      return {
        phase: 'failed',
        mounted: true,
        connection: { state: 'failed', reason: 'cleanup', lastError: status.result?.cleanupError },
        tools: [],
        toolCount: 0,
      }
    case 'failed':
      return {
        phase: 'failed',
        mounted: true,
        connection: { state: 'failed', reason: status.reason, lastError: status.lastError ?? status.result?.cleanupError },
        tools: [],
        toolCount: 0,
      }
    case 'disabled':
      return { phase: 'disabled', mounted: false, connection: { state: 'closed' }, tools: [], toolCount: 0 }
    default:
      return { phase: 'pending', mounted: true, connection: { state: 'unknown' }, tools: [], toolCount: 0 }
  }
}

/**
 * The live view of one legacy mcp-client row, read from the plugin inventory.
 * The manager does not manage these rows, so only the fiber phase is known.
 * @param phase - `pluginManager.listPlugins()` fiber phase.
 * @param disabled - whether the row is switched off.
 * @returns the `live` object the page renders.
 */
function legacyLive(phase, disabled) {
  if (disabled || phase === null || phase === undefined) {
    return { phase: disabled ? 'disabled' : 'pending', mounted: false, connection: { state: 'closed' }, tools: [], toolCount: 0 }
  }
  switch (phase) {
    case 'active':
      return { phase: 'active', mounted: true, connection: { state: 'unknown' }, tools: [], toolCount: 0 }
    case 'failed':
      return { phase: 'failed', mounted: true, connection: { state: 'failed', reason: 'load' }, tools: [], toolCount: 0 }
    case 'unloading':
      return { phase: 'unloading', mounted: true, connection: { state: 'unknown' }, tools: [], toolCount: 0 }
    default:
      return { phase: 'loading', mounted: true, connection: { state: 'unknown' }, tools: [], toolCount: 0 }
  }
}

/**
 * Whether a composed, effective config names a transport the bridge accepts.
 * @param value - the raw `transport` value.
 * @returns `'streamable-http'` or `'stdio'`.
 */
function normalizeTransport(value) {
  return value === 'streamable-http' || value === 'streamable' || value === 'sse' || value === 'http' || value === 'remote' ? 'streamable-http' : 'stdio'
}

/**
 * Build the inventory payload the page reads.
 * @param ctx - host context.
 * @returns the page's state object.
 */
async function buildInventory(ctx) {
  const table = readBindings()
  let managerViews = []
  try {
    managerViews = ctx.mcpManager.list()
    if (!Array.isArray(managerViews)) managerViews = []
  } catch {
    managerViews = []
  }
  const views = new Map(managerViews.map((view) => [view.name, view]))
  let pluginInfos = []
  try {
    const list = await ctx.pluginManager.listPlugins()
    if (Array.isArray(list)) pluginInfos = list
  } catch {
    pluginInfos = []
  }
  const pluginsById = new Map(pluginInfos.map((info) => [String(info.entryId), info]))
  const toolNames = []
  for (const tool of allTools(ctx)) {
    if (typeof tool?.name === 'string' && tool.name.startsWith(MCP_TOOL_PREFIX)) toolNames.push(tool.name)
  }
  const servers = []
  const issues = []
  for (const row of mcpRows(ctx)) {
    const { entry, moduleName, config, serverName } = row
    if (!SERVER_NAME_RE.test(serverName)) {
      issues.push(`row ${entry.id}: serverName "${serverName}" is not a valid namespace`)
      continue
    }
    const transport = normalizeTransport(config.transport)
    const prefix = `${MCP_TOOL_PREFIX}${serverName}__`
    const tools = toolNames
      .filter((toolName) => toolName.startsWith(prefix))
      .map((toolName) => ({ name: toolName.slice(prefix.length), fullName: toolName }))
      .sort((a, b) => a.name.localeCompare(b.name))
    const info = pluginsById.get(String(entry.id))
    const live = moduleName === MANAGER_ROW ? managerLive(views.get(serverName), entry.disabled) : legacyLive(info?.fiberPhase, entry.disabled)
    if (moduleName === LEGACY_ROW) {
      live.tools = tools
      live.toolCount = tools.length
    }
    const binding = bindingOf(table, serverName)
    servers.push({
      id: String(entry.id),
      serverName,
      displayName: serverName,
      source: row.inserted ? 'user' : 'bundle',
      origin: row.inserted ? 'patch' : 'bundle',
      moduleName,
      editable: row.inserted,
      removable: row.inserted,
      enabled: typeof info?.enabled === 'boolean' ? info.enabled : !entry.disabled,
      transport: moduleName === MANAGER_ROW ? transport : normalizeTransport(config.transport ?? (config.url ? 'streamable-http' : 'stdio')),
      command: typeof config.command === 'string' ? config.command : '',
      args: Array.isArray(config.args) ? config.args : [],
      cwd: typeof config.cwd === 'string' ? config.cwd : '',
      env: config.env !== null && typeof config.env === 'object' && !Array.isArray(config.env) ? config.env : {},
      url: typeof config.url === 'string' ? config.url : '',
      headers: config.headers !== null && typeof config.headers === 'object' && !Array.isArray(config.headers) ? config.headers : {},
      binding: binding === null ? { paths: [] } : { paths: binding.paths },
      live,
    })
  }
  servers.sort((a, b) => {
    const order = { user: 0, bundle: 1, builtin: 2 }
    const delta = (order[a.source] ?? 3) - (order[b.source] ?? 3)
    return delta !== 0 ? delta : a.serverName.localeCompare(b.serverName)
  })
  const patchPath = patchPathOf(ctx)
  return {
    patchPath,
    bindingsPath: resolveBindingsPath(),
    profileDir: profileDirOf(),
    writable: true,
    servers,
    issues,
  }
}

/**
 * Split a list-shaped form value into strings, rejecting anything else.
 * @param value - a submitted args list.
 * @param lang - request language.
 * @returns a list of strings.
 */
function stringList(value, lang) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(tr(lang, 'invalidArgs'))
  }
  return value
}

/**
 * Read a `NAME=VALUE` map out of either an object or a submitted list.
 * @param value - the submitted env or headers.
 * @param lang - request language.
 * @param key - the message key naming the field.
 * @returns a plain `Record<string, string>`.
 */
function stringMap(value, lang, key) {
  const out = {}
  const put = (name, text) => {
    const trimmed = String(name).trim()
    if (trimmed === '') throw new Error(tr(lang, key))
    if (isReservedName(trimmed)) throw new Error(tr(lang, 'reservedKey', { name: trimmed }))
    out[trimmed] = String(text ?? '')
  }
  if (value === undefined || value === null) return out
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item !== 'string') throw new Error(tr(lang, key))
      const index = item.indexOf('=')
      if (index <= 0) {
        if (item.trim() === '') continue
        throw new Error(tr(lang, key))
      }
      put(item.slice(0, index), item.slice(index + 1))
    }
    return out
  }
  if (typeof value === 'object') {
    for (const [name, text] of Object.entries(value)) {
      if (typeof text !== 'string' && typeof text !== 'number') throw new Error(tr(lang, key))
      put(name, text)
    }
    return out
  }
  throw new Error(tr(lang, key))
}

/**
 * A row id for a new managed server that no composed row uses yet.
 * @param ctx - host context.
 * @param serverName - the new server's namespace.
 * @returns a free id.
 */
function uniqueRowId(ctx, serverName) {
  const taken = new Set(ctx.configEditor.entries().map((entry) => String(entry.id)))
  let candidate = `${ROW_ID_PREFIX}${serverName}`
  let counter = 2
  while (taken.has(candidate)) {
    candidate = `${ROW_ID_PREFIX}${serverName}-${counter}`
    counter += 1
  }
  return candidate
}

/**
 * Create or update one managed MCP server.
 * @param ctx - host context.
 * @param body - the decoded request body.
 * @param lang - request language.
 * @returns `{ message, name, created }`.
 */
async function saveServer(ctx, body, lang) {
  const serverName = String(body.serverName ?? '').trim()
  if (!SERVER_NAME_RE.test(serverName)) throw new Error(tr(lang, 'invalidName'))
  if (isReservedName(serverName)) throw new Error(tr(lang, 'reservedKey', { name: serverName }))
  const transport = body.transport === 'streamable-http' ? 'streamable-http' : 'stdio'
  const isHttp = transport === 'streamable-http'
  const original = typeof body.originalName === 'string' && body.originalName.trim() !== '' ? body.originalName.trim() : null
  const rows = mcpRows(ctx)
  if (rows.some((row) => row.serverName === serverName && row.serverName !== original)) {
    throw new Error(tr(lang, 'nameTaken', { name: serverName }))
  }
  const command = isHttp ? '' : String(body.command ?? '').trim()
  if (!isHttp && command === '') throw new Error(tr(lang, 'invalidCommand'))
  const args = isHttp ? [] : stringList(body.args, lang)
  const cwd = isHttp ? '' : String(body.cwd ?? '').trim()
  if (cwd !== '' && !isAbsolute(cwd)) throw new Error(tr(lang, 'invalidCwd'))
  const url = isHttp ? String(body.url ?? '').trim() : ''
  if (isHttp && !/^https?:\/\//iu.test(url)) throw new Error(tr(lang, 'invalidUrl'))
  const env = isHttp ? {} : stringMap(body.env, lang, 'invalidEnv')
  const headers = isHttp ? stringMap(body.headers, lang, 'invalidHeaders') : {}
  const config = { serverName, transport, command, args, env, cwd, url, headers }

  if (original !== null) {
    const targets = rows.filter((row) => row.serverName === original)
    if (targets.length === 0) throw new Error(tr(lang, 'rowMissing'))
    if (targets.length > 1) throw new Error(tr(lang, 'rowAmbiguous', { name: original }))
    const target = targets[0]
    // The page only offers editing for rows it inserted; the API keeps the same
    // rule so a crafted request cannot rewrite a bundle-provided row (whose
    // layer is not ours) and call it a success.
    if (!target.inserted) throw overriddenError(lang)
    try {
      await ctx.configEditor.editRow(target.entry, (current) => ({ ...current, ...config }))
    } catch (error) {
      throw mapServiceError(error, lang)
    }
    return { message: tr(lang, 'saved', { name: serverName }), name: serverName, created: false }
  }
  const id = uniqueRowId(ctx, serverName)
  try {
    await ctx.configEditor.insert({ id, name: MANAGER_ROW, config })
  } catch (error) {
    throw mapServiceError(error, lang)
  }
  return { message: tr(lang, 'saved', { name: serverName }), name: serverName, created: true }
}

/**
 * The refusal for a row the page may not rewrite, marked as a conflict so the
 * client can tell it apart from a bad request.
 * @param lang - request language.
 * @returns the error to throw.
 */
function overriddenError(lang) {
  const error = new Error(tr(lang, 'overriddenRow'))
  error.status = 409
  return error
}

/**
 * Translate a configuration-layer failure into the page's language and an
 * HTTP status the client can distinguish from a malformed request.
 * @param error - the service error.
 * @param lang - request language.
 * @returns the error to throw.
 */
function mapServiceError(error, lang) {
  const message = String(error?.message ?? error)
  if (/derived from a lower layer|overridden|read-only|read only/iu.test(message)) {
    return overriddenError(lang)
  }
  const mapped = new Error(message)
  mapped.status = 500
  return mapped
}

/**
 * Switch one MCP row on or off through the plugin manager.
 * @param ctx - host context.
 * @param body - the decoded request body.
 * @param lang - request language.
 * @returns `{ message, name }`.
 */
async function toggleServer(ctx, body, lang) {
  const id = String(body.id ?? '').trim()
  const row = mcpRows(ctx).find((candidate) => String(candidate.entry.id) === id)
  if (row === undefined) throw new Error(tr(lang, 'rowMissing'))
  const enabled = body.enabled === true
  let result
  try {
    result = await ctx.pluginManager.setPluginEnabled(id, enabled)
  } catch (error) {
    throw mapServiceError(error, lang)
  }
  // `overridden` (a lower layer pins the value), `read-only`, and
  // `restart-required` all leave the effective state unchanged; reporting
  // success there would make the switch look broken.
  if (result !== undefined && result?.application !== undefined && result.application !== 'applied') {
    throw new Error(tr(lang, 'toggleRefused', { reason: String(result.application) }))
  }
  return { message: tr(lang, enabled ? 'toggleOn' : 'toggleOff', { name: row.serverName }), name: row.serverName }
}

/**
 * Remove one managed row from the profile patch.
 * @param ctx - host context.
 * @param body - the decoded request body.
 * @param lang - request language.
 * @returns `{ message, name }`.
 */
async function removeServer(ctx, body, lang) {
  const id = String(body.id ?? '').trim()
  const row = mcpRows(ctx).find((candidate) => String(candidate.entry.id) === id)
  if (row === undefined) throw new Error(tr(lang, 'rowMissing'))
  if (!row.inserted) throw new Error(tr(lang, 'removeOnlyInserted', { name: row.serverName }))
  await ctx.configEditor.remove(row.entry)
  return { message: tr(lang, 'removed', { name: row.serverName }), name: row.serverName }
}

/**
 * Reconnect one managed server without touching the file.
 * @param ctx - host context.
 * @param body - the decoded request body.
 * @param lang - request language.
 * @returns `{ message, name }`.
 */
async function restartServer(ctx, body, lang) {
  const id = String(body.id ?? '').trim()
  const name = String(body.serverName ?? '').trim()
  const rows = mcpRows(ctx)
  const row =
    rows.find((candidate) => String(candidate.entry.id) === id) ??
    rows.find((candidate) => candidate.serverName === name)
  if (row === undefined) throw new Error(tr(lang, 'rowMissing'))
  if (row.moduleName !== MANAGER_ROW) throw new Error(tr(lang, 'restartUnavailable'))
  if (row.entry.disabled) throw new Error(tr(lang, 'restartDisabled'))
  try {
    await ctx.mcpManager.restart(row.serverName)
  } catch (error) {
    throw mapServiceError(error, lang)
  }
  return { message: tr(lang, 'restartDone', { name: row.serverName }), name: row.serverName }
}

/**
 * Replace one server's project binding.
 * @param ctx - host context.
 * @param body - the decoded request body.
 * @param lang - request language.
 * @returns `{ message, name, paths }`.
 */
async function bindServer(ctx, body, lang) {
  const serverName = String(body.serverName ?? '').trim()
  if (!SERVER_NAME_RE.test(serverName)) throw new Error(tr(lang, 'invalidName'))
  if (isReservedName(serverName)) throw new Error(tr(lang, 'reservedKey', { name: serverName }))
  const submitted = Array.isArray(body.paths) ? body.paths : []
  const paths = []
  for (const item of submitted) {
    if (typeof item !== 'string' || item.trim() === '') continue
    const accepted = normalizeBindingPath(item)
    if (accepted === null) throw new Error(tr(lang, 'bindInvalid', { path: item }))
    if (paths.some((existing) => pathKey(existing) === pathKey(accepted))) continue
    paths.push(accepted)
  }
  const table = readBindings()
  const servers = { ...table.servers }
  if (paths.length === 0) delete servers[serverName]
  else servers[serverName] = { paths }
  writeBindings(servers)
  syncAllAgents(ctx)
  return { message: tr(lang, 'bindSaved', { name: serverName }), name: serverName, paths }
}

/**
 * Import pasted configuration from another MCP client.
 * @param ctx - host context.
 * @param body - the decoded request body.
 * @param lang - request language.
 * @returns `{ message, imported, failed }`.
 */
async function importServers(ctx, body, lang) {
  const text = String(body.json ?? '')
  if (text.trim() === '') throw new Error(tr(lang, 'importEmpty'))
  const parsed = parseMcpConfig(text)
  const original = typeof body.originalName === 'string' && body.originalName.trim() !== '' ? body.originalName.trim() : null
  const rows = mcpRows(ctx)
  const imported = []
  const failed = []
  for (const server of parsed.servers) {
    const serverName = String(server.serverName ?? '').trim()
    try {
      if (!SERVER_NAME_RE.test(serverName)) throw new Error(tr(lang, 'invalidName'))
      if (isReservedName(serverName)) throw new Error(tr(lang, 'reservedKey', { name: serverName }))
      if (rows.some((row) => row.serverName === serverName && row.serverName !== original)) {
        throw new Error(tr(lang, 'nameTaken', { name: serverName }))
      }
      const transport = server.transport === 'streamable-http' ? 'streamable-http' : 'stdio'
      const config = {
        serverName,
        transport,
        command: transport === 'stdio' ? String(server.command ?? '') : '',
        args: Array.isArray(server.args) ? server.args.map(String) : [],
        env: transport === 'stdio' ? stringMap(server.env, lang, 'invalidEnv') : {},
        cwd: transport === 'stdio' ? String(server.cwd ?? '') : '',
        url: transport === 'streamable-http' ? String(server.url ?? '') : '',
        headers: transport === 'streamable-http' ? stringMap(server.headers, lang, 'invalidHeaders') : {},
      }
      if (transport === 'stdio' && config.command === '') throw new Error(tr(lang, 'invalidCommand'))
      if (config.cwd !== '' && !isAbsolute(config.cwd)) throw new Error(tr(lang, 'invalidCwd'))
      if (transport === 'streamable-http' && !/^https?:\/\//iu.test(config.url)) throw new Error(tr(lang, 'invalidUrl'))
      // Importing over an existing name edits that row instead of inserting a
      // duplicate the manager would refuse to register (or shadow).
      const existing = original === null ? undefined : rows.filter((row) => row.serverName === original)[0]
      if (existing !== undefined && existing.serverName === serverName) {
        if (!existing.inserted) throw overriddenError(lang)
        try {
          await ctx.configEditor.editRow(existing.entry, (current) => ({ ...current, ...config }))
        } catch (error) {
          throw mapServiceError(error, lang)
        }
      } else {
        const id = uniqueRowId(ctx, serverName)
        try {
          await ctx.configEditor.insert({ id, name: MANAGER_ROW, config })
        } catch (error) {
          throw mapServiceError(error, lang)
        }
        rows.push({ entry: { id }, serverName })
      }
      imported.push(serverName)
    } catch (error) {
      failed.push({ name: serverName, error: String(error?.message ?? error) })
    }
  }
  const message =
    failed.length === 0
      ? tr(lang, 'importParsed', { n: imported.length, source: parsed.source ?? 'MCP' })
      : tr(lang, 'importPartial', { ok: imported.length, failed: failed.length, names: failed.map((item) => item.name).join(', ') })
  return { message, imported, failed }
}

/**
 * Register the management API on the harness web server.
 * @param ctx - host context carrying the services this plugin injects.
 */
export function apply(ctx) {
  /** Last inventory snapshot, so a burst of page loads costs one listing each. */
  let cache = null
  /** The listing in flight, so concurrent first loads share one enumeration. */
  let inflight = null

  const listServers = async () => {
    const now = Date.now()
    const profileDir = profileDirOf()
    if (cache !== null && now - cache.at < CACHE_TTL_MS && cache.profileDir === profileDir) return cache.value
    if (inflight !== null) return inflight
    inflight = (async () => {
      try {
        const value = await buildInventory(ctx)
        cache = { at: Date.now(), profileDir, value }
        return value
      } finally {
        inflight = null
      }
    })()
    return inflight
  }

  const handler = async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const lang = requestLang(url)
    if (!isLoopback(req)) {
      sendJson(res, 403, { error: tr(lang, 'loopbackOnly') })
      return
    }
    const route = url.pathname.slice(API_PREFIX.length)
    const language = lang
    try {
      // Every mutation route reads a JSON body; a cross-site form post cannot
      // carry this content type without a CORS preflight the browser will not
      // pass, and `isLoopback` above already pins the host.
      if (req.method === 'POST' && !/^application\/json\b/iu.test(String(req.headers['content-type'] ?? ''))) {
        sendJson(res, 415, { error: tr(language, 'jsonContentType') })
        return
      }
      if (route === '/servers' && req.method === 'GET') {
        sendJson(res, 200, await listServers())
        return
      }
      if (route === '/refresh' && req.method === 'POST') {
        cache = null
        sendJson(res, 200, await listServers())
        return
      }
      if (route === '/save' && req.method === 'POST') {
        const result = await saveServer(ctx, await readJsonBody(req, language), language)
        cache = null
        sendJson(res, 200, { ok: true, ...result, state: await listServers() })
        return
      }
      if (route === '/toggle' && req.method === 'POST') {
        const result = await toggleServer(ctx, await readJsonBody(req, language), language)
        cache = null
        sendJson(res, 200, { ok: true, ...result, state: await listServers() })
        return
      }
      if (route === '/remove' && req.method === 'POST') {
        const result = await removeServer(ctx, await readJsonBody(req, language), language)
        cache = null
        sendJson(res, 200, { ok: true, ...result, state: await listServers() })
        return
      }
      if (route === '/restart' && req.method === 'POST') {
        const result = await restartServer(ctx, await readJsonBody(req, language), language)
        cache = null
        sendJson(res, 200, { ok: true, ...result, state: await listServers() })
        return
      }
      if (route === '/bind' && req.method === 'POST') {
        const result = await bindServer(ctx, await readJsonBody(req, language), language)
        cache = null
        sendJson(res, 200, { ok: true, ...result, state: await listServers() })
        return
      }
      if (route === '/import' && req.method === 'POST') {
        const result = await importServers(ctx, await readJsonBody(req, language), language)
        cache = null
        sendJson(res, 200, { ok: true, ...result, state: await listServers() })
        return
      }
      sendJson(res, 404, { error: tr(language, 'unknownRoute', { route }) })
    } catch (error) {
      const status = Number.isInteger(error?.status) && error.status >= 400 && error.status < 600 ? error.status : 400
      if (!res.headersSent) sendJson(res, status, { error: String(error?.message ?? error) })
      else if (!res.writableEnded) res.end()
    }
  }

  ctx.effect(
    () =>
      {
        try {
          return ctx.webServer.register({
            kind: 'prefix',
            path: API_PREFIX,
            handler,
          })
        } catch (error) {
          // Another plugin already owns the prefix: keep the rest of the plugin
          // alive (bindings and the page's other services) and say so loudly.
          console.warn(`[${PLUGIN_ID}] could not register ${API_PREFIX}: ${error?.message ?? error}`)
          return () => {}
        }
      },
    `${PLUGIN_ID}: management API`,
  )

  applyProjectBindings(ctx)
}

export default { name, inject, apply }
