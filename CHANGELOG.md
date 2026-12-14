# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `test/smoke.mjs`: end-to-end smoke test against a fake cordis context with a
  real loopback HTTP server (24 assertions).

### Security

- Imported `env`/`headers` and TOML tables reject the reserved keys
  `__jsExpr`, `__proto__`, `constructor`, and `prototype`; `__jsExpr` is DSH's
  code-expression marker, so accepting it as an imported header value would let
  a pasted configuration execute code.
- Mutations require `Content-Type: application/json`; the loopback check and the
  4 MiB body cap are unchanged.
- Writing a row that a lower configuration layer provides is refused with 409
  (the page never offered it, but the API had no equivalent rule).

### Fixed

- Bridge tools resolve to the server with the longest configured
  `mcp__<name>__` prefix; the previous last-`__` split mis-attributed names that
  contain `__` and could bypass a binding.
- Toggle results other than `applied` are reported instead of being treated as
  success.
- Editing or importing over an existing server no longer inserts a duplicate
  row, and ambiguous duplicate names are refused.
- Guard messages carry both languages (the guard has no request context).
- The settings page: save/bind notices read the fields the host actually
  returns; the language select re-renders from state; "auto" follows
  `locale.getSnapshot().active` (the previous `getLocale().id` read made the
  mirror a silent no-op); the legacy nav-row observer retires after 20 s or
  after its first tag.
- `restart` accepts the server name as well as the row id, matching what the
  browser half sends.
- A request body that is not valid JSON now reports "请求体不是合法的 JSON。"
  instead of a misleading "unknown endpoint" error.
- Request bodies with a UTF-8 BOM are accepted.

## [0.1.0] - 2026-12-14

### Added

- Settings → MCP Manager page for DeepSeek Harness 0.3.0-rc.1, ported from
  [appthin/dsh-mcp-manager-plus](https://github.com/appthin/dsh-mcp-manager-plus)
  and adapted to the 0.3 loader patch layer and services.
- Server rows for both `@deepseek-ai/dsh-mcp-manager/server` (managed) and the
  legacy `@deepseek-ai/dsh-mcp-client` rows; live state from `mcpManager`,
  tools resolved from the registry.
- Enable/disable through `pluginManager`, durable edits through
  `configEditor`, per-server restart through `mcpManager.restart`, removal of
  user-patch rows only.
- Project bindings: a bound server's tools are hidden from, and denied to,
  agents running outside the bound directories (global guard + agent scope).
- Import of Claude/VS Code/Cursor/LM Studio/Windsurf MCP JSON, Codex and
  Continue TOML.
- Bilingual zh/en page, dictionary and locale metadata, settings section
  registration with icon.

<!-- Once the GitHub repository exists, add compare links for the versions above.
     See RELEASING.md, step "One-time repository setup". -->
