# dsh-mcp-manager

[![DSH](https://img.shields.io/badge/DeepSeek%20Harness-0.3.x-4d6bfe)](https://github.com/deepseek-ai)
[![License](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-blue)](package.json)
[![Tests](https://img.shields.io/badge/tests-smoke%20green-brightgreen)](test/smoke.mjs)

An MCP server manager for **DeepSeek Harness 0.3**: open **Settings → MCP Manager**
to list, enable, disable, edit, restart and import MCP servers, and to scope each
server's tools to specific projects.

The UI and interactions follow
[appthin/dsh-mcp-manager-plus](https://github.com/appthin/dsh-mcp-manager-plus),
a plugin for the pre-0.3 standalone `mcp-client` rows. This port keeps the same
card list and dialogs but speaks the 0.3 contracts: the loader patch layer and
the `configEditor`, `mcpManager`, `pluginManager` and `tools` services. It never
rewrites YAML by hand and never reads private fields of the in-process plugins.

## Screenshots

The layout matches the reference project (server cards, status badges, action
buttons, import and binding dialogs):

- Reference screenshots:
  <https://github.com/appthin/dsh-mcp-manager-plus#截图>
- This repository keeps `docs/screenshots/` for captures added at release time
  (see [RELEASING.md](RELEASING.md)).

## Features

- **Settings page**: the same card list as the reference implementation — server
  name, transport, command/URL, tool count, connection badge, source marker
  (user / bundle) and binding marker.
- **Server cards**:
  - enable/disable through `pluginManager.setPluginEnabled()`, effective at once;
  - edit name, transport (STDIO / Streamable HTTP), command, arguments,
    environment, working directory, URL and headers, validated like the 0.3
    server row plugin;
  - restart: 0.3 managed rows (`@deepseek-ai/dsh-mcp-manager/server`) reconnect
    alone through `mcpManager.restart()`; legacy `mcp-client` rows can only be
    re-enabled;
  - remove: only rows the user patch inserted; bundle rows can be disabled only;
  - live state from `mcpManager.list()`: connecting, connected (tool count),
    reconnecting (attempt N), failed (reason), waiting for credentials, waiting
    for authorization.
- **Adding a server**: name validation (`[A-Za-z0-9_-]{1,32}`), duplicate
  rejection, row ids generated as `mcp-server-<name>`.
- **Import**: Claude Desktop `mcpServers`, VS Code `servers`, Cursor
  `mcpServers`, Codex `config.toml`, Continue `config.yaml`, and the other
  formats the reference parser accepts; per-server success/failure reporting.
- **Legacy rows**: `@deepseek-ai/dsh-mcp-client` rows stay listed; they can be
  disabled and edited, their state is read-only (mounted or failed) and restart
  is unavailable.
- **Project bindings**: restrict one server's tools to a set of project
  directories. Agents running outside those directories neither see the tools in
  their schema nor get to call them.
- Bilingual (Chinese / English) UI, light and dark theme, and a settings icon
  consistent with the rest of the harness.

## Install

```bash
# local checkout (link install, edits are picked up on reload)
dsh plugin --profile desktop add C:\path\to\dsh-mcp-manager

# once published to npm
dsh plugin --profile desktop add dsh-mcp-manager
```

Refresh the web page; **Settings** now has an "MCP Manager" entry.

Manual install: put the directory in
`~/.dsh/profiles/<profile>/node_modules/dsh-mcp-manager` and add
`dsh-mcp-manager` to `dsh.profile.bundles` in the profile's `package.json`.

Verify:

1. open **Settings → MCP Manager**; existing legacy and managed rows are listed;
2. add a STDIO server such as `node -e "setInterval(()=>{},1000)"`; the badge
   should move from connecting to connected and show a tool count;
3. disable then enable it, refresh the page, and confirm state and config
   survived.

## Server rows

| Row plugin | Source | Editable | Disable | Restart | Remove |
| --- | --- | --- | --- | --- | --- |
| `@deepseek-ai/dsh-mcp-manager/server` (user patch) | `user` | yes | yes | yes | yes |
| `@deepseek-ai/dsh-mcp-manager/server` (bundle) | `bundle` | no (owned by its bundle) | yes | yes | no |
| `@deepseek-ai/dsh-mcp-client` (legacy) | patch / bundle | yes | yes | no | patch rows only |

> Editing and removing user rows only rewrites the user patch layer; rows a
> bundle provides are maintained by that bundle and can only be disabled or
> restarted from the page.

## Import formats

| Source | Shape | Transport |
| --- | --- | --- |
| Claude Desktop / Cursor / Windsurf / LM Studio | `mcpServers` object | `command` → STDIO, `url` → Streamable HTTP |
| VS Code | `servers` | `command` / `url` |
| Codex | `[mcp_servers.<name>]` in `config.toml` | `command` / `url` |
| Continue | `mcpServers` list in `config.yaml` | as above |

Imported names go through the same validation as manual entry; duplicates are
skipped and reported one by one.

## Where configuration lives

- Row config is always written through **`configEditor` (the loader patch
  layer)** into the profile's `cordis.patch.yml`; the plugin never parses or
  rewrites YAML itself.
- Project bindings live in `<profile>/plugin-data/dsh-mcp-manager/bindings.json`:

  ```json
  { "version": 1, "servers": { "<server>": { "paths": ["C:\\work\\app"] } } }
  ```

  They are deliberately not stored in the patch layer: a binding edit must not
  remount every MCP connection.

## Bindings and safety

- Two enforcement layers: a global `tools.guard` denies calls from outside the
  bound directories, and an agent-scoped `tools.restrict` removes the tools from
  that agent's schema. Directories are compared after normalization (prefix
  match, case-insensitive on Windows).
- A bridge tool's server is resolved by the **longest configured
  `mcp__<name>__` prefix**: a server name may itself contain `__`, so only the
  real configuration makes it unambiguous; an ambiguous name is left unattributed
  rather than allowed.
- When a session directory cannot be determined the binding **fails open**: it
  neither hides nor denies, so a bug can never lock a user out of their own
  servers.
- The management API listens on the loopback address only and answers 403 to
  anything else. The plugin makes no outbound network requests.
- Mutations require `Content-Type: application/json` (cross-site form posts are
  refused) and request bodies are capped at 4 MiB.
- `__jsExpr`, `__proto__`, `constructor` and `prototype` are reserved: they are
  rejected in env, headers, server names, and pasted TOML tables, so imported
  JSON/TOML can never smuggle in a DSH code expression or a polluted prototype.
- The page may create, rewrite, and delete only the rows it inserted. Rows that
  come from a lower layer can be disabled or restarted; a crafted edit request
  gets a 409.
- Legacy `mcp-client` rows have no runtime connection-state entry point; the
  list reports mounted/failed and does not guess beyond that.

## Compatibility

- DeepSeek Harness `0.3.0-rc.1` (declared in `dsh.compatibility.dsh`).
- Only 0.3 public service contracts are used; no internal `@deepseek-ai/dsh-*`
  paths or private fields.
- The browser half is a build-free `dsh-client-bundle`
  (`window.__ModuleLoader__.load`) and needs nothing beyond `react`.

## Development

```bash
npm run check     # node --check on the three sources
npm test          # fake ctx + real loopback HTTP smoke test (24 assertions)
npm pack --dry-run
```

| File | Purpose |
| --- | --- |
| `lib/index.js` | Host half: `/mcp-manager` API (servers / refresh / save / toggle / remove / restart / bind / import), inventory and the binding guard |
| `lib/client.js` | Client half: the `settings.section` page (hand-written CommonJS bundle, no build) |
| `lib/import.js` | MCP config parsers |
| `cordis.patch.yml` | Bundle patch: inserts the `mcp-manager-ui` row |
| `locale/*.json` | Page title and description (zh / en) |
| `test/smoke.mjs` | Smoke test |
| `RELEASING.md` | Release process (versioning, pack, GitHub release, npm) |

Host changes need a plugin reload (disable/enable the bundle or restart the
harness); client changes only need a page refresh.

## Acknowledgements and license

The UI is ported from
[appthin/dsh-mcp-manager-plus](https://github.com/appthin/dsh-mcp-manager-plus) (MIT);
the host half was rewritten against the DeepSeek Harness 0.3 service contracts.

[MIT](LICENSE) © 2026 dsh-mcp-manager contributors
