# dsh-mcp-manager

[![DSH](https://img.shields.io/badge/DeepSeek%20Harness-0.3.x-4d6bfe)](https://github.com/deepseek-ai)
[![License](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-blue)](package.json)
[![Tests](https://img.shields.io/badge/tests-smoke%20green-brightgreen)](test/smoke.mjs)

面向 **DeepSeek Harness 0.3** 的 MCP 服务器管理插件：在 **设置 → MCP 管理** 里
查看、启用/停用、编辑、重启、导入 MCP 服务器，并按项目限制服务器工具的可见范围。

界面与交互参考 [appthin/dsh-mcp-manager-plus](https://github.com/appthin/dsh-mcp-manager-plus)（原项目面向
0.3 之前的 `mcp-client` 行）；本插件保留同样的卡片式列表与对话框，同时改用 0.3 的
Loader 补丁层和 `configEditor` / `mcpManager` / `pluginManager` / `tools` 服务，
不再手写 YAML，也不再依赖进程内插件的内部字段。

## 截图

页面布局与参考项目一致（服务器卡片、状态徽标、动作按钮、导入/绑定对话框）：

- 参考项目的界面截图：<https://github.com/appthin/dsh-mcp-manager-plus#截图>
- 本仓库的截图目录预留给发布时补充：`docs/screenshots/`（见
  [RELEASING.md](RELEASING.md)）

## 功能

- **设置页**：与参考实现相同的卡片式列表——服务器名、传输方式、命令/URL、
  工具数量、连接状态徽标、来源标记（用户 / bundle）、绑定标记。
- **服务器卡片**：
  - 启用/停用：经 `pluginManager.setPluginEnabled()` 切换行，立即生效；
  - 编辑：名称、传输方式（STDIO / Streamable HTTP）、命令、参数、环境变量、
    工作目录、URL、请求头，校验规则与 0.3 的 MCP 行插件一致；
  - 重启：0.3 托管行（`@deepseek-ai/dsh-mcp-manager/server`）可经
    `mcpManager.restart()` 单独重连，旧 `mcp-client` 行只能重新启用；
  - 移除：只允许移除用户补丁层 `insert` 出来的行，bundle 行只能停用；
  - 实时状态：连接中 / 已连接（工具数）/ 重连中（第 N 次）/ 失败（原因）/
    等待凭据 / 等待授权，直接取自 `mcpManager.list()`。
- **新增服务器**：名称校验（`[A-Za-z0-9_-]{1,32}`）、重名拒绝、行 id 自动生成为
  `mcp-server-<name>`。
- **导入**：Claude Desktop `mcpServers`、VS Code `servers`、Cursor
  `mcpServers`、Codex `config.toml`、Continue `config.yaml` 等格式，解析器与参考
  实现一致；导入结果逐条汇报成功与失败原因。
- **旧行兼容**：`@deepseek-ai/dsh-mcp-client` 旧行仍会列出，可停用、可编辑配置，
  状态只读（只显示已挂载），重启按钮不可用。
- **项目绑定**：把某个服务器的工具限制在若干项目目录内。绑定目录之外的 Agent
  在工具列表里看不到这些工具，调用也会被 guard 拒绝。
- 中文 / English 双语、深浅色主题、与设置页其他页面一致的图标与空状态。

## 安装

```bash
# 本地目录（开发调试用 link 方式，改动即时生效）
dsh plugin --profile desktop add C:\path\to\dsh-mcp-manager

# 发布到 npm 之后也可以直接按包名安装
dsh plugin --profile desktop add dsh-mcp-manager
```

安装后刷新 Web 页面，**设置** 侧边栏会出现「MCP 管理」。

手动安装时把整个目录放到 `~/.dsh/profiles/<profile>/node_modules/dsh-mcp-manager`，
并在 profile 的 `package.json` 里把 `dsh-mcp-manager` 加入 `dsh.profile.bundles`。

验证：

1. 打开 **设置 → MCP 管理**，确认现有 `mcp-client` 行和托管行都出现在列表里；
2. 新增一个 STDIO 服务器（例如 `node -e "setInterval(()=>{},1000)"`），状态应从
   「连接中」变为「已连接」并显示工具数；
3. 停用再启用，刷新页面确认状态与配置都还在。

## 服务器行

| 行插件 | 来源 | 可编辑 | 可停用 | 可重启 | 可移除 |
| --- | --- | --- | --- | --- | --- |
| `@deepseek-ai/dsh-mcp-manager/server`（用户补丁层） | `user` | 是 | 是 | 是 | 是 |
| `@deepseek-ai/dsh-mcp-manager/server`（bundle 提供） | `bundle` | 否（由 bundle 维护） | 是 | 是 | 否 |
| `@deepseek-ai/dsh-mcp-client`（旧行） | 补丁层 / bundle | 是 | 是 | 否 | 仅补丁层行 |

> 用户行的编辑与移除都只改写用户补丁层；bundle 提供的行由它自己的 bundle
> 维护，列表里只能停用或重启。

## 导入格式

| 来源 | 形状 | 传输方式 |
| --- | --- | --- |
| Claude Desktop / Cursor / Windsurf / LM Studio | `mcpServers`（对象） | `command` → STDIO，`url` → Streamable HTTP |
| VS Code | `servers` | `command` / `url` |
| Codex | `config.toml` 的 `[mcp_servers.<name>]` | `command` / `url` |
| Continue | `config.yaml` 的 `mcpServers` 列表 | 同上 |

导入时服务器名会做与手填相同的校验，重名服务器逐条跳过并汇报。

## 配置写在哪里

- 行配置一律经 **`configEditor`（Loader 补丁层）** 写入 profile 的
  `cordis.patch.yml`；插件不解析、不改写 YAML 文件本身。
- 项目绑定写在 `<profile>/plugin-data/dsh-mcp-manager/bindings.json`，格式：
  `{"version":1,"servers":{"<server>":{"paths":["C:\\work\\app"]}}}`。绑定不写进
  补丁层，避免每次绑定编辑都重新挂载所有 MCP 连接。

## 项目绑定与安全约定

- 绑定生效两层：全局 `tools.guard` 拒绝绑定目录之外的调用；每个 Agent 的
  `tools.restrict` 让受限工具从 schema 列表里消失。目录判定用规范化后的
  前缀比较（Windows 上大小写不敏感）。
- 工具名归属按**已配置的最长 `mcp__<name>__` 前缀**解析：服务器名本身可以含
  `__`，只有对照真实配置才能唯一确定，歧义时宁可不归因、也不错误放行。
- 会话目录无法确定时**失败开放**：不隐藏、不拒绝，避免把用户锁在自己的服务器之外。
- 管理 API 只监听回环地址；除本机之外来源一律 403。插件没有任何出站网络请求。
- 写操作要求 `Content-Type: application/json`（拒绝跨站表单提交）；请求体上限 4 MiB。
- `__jsExpr`、`__proto__`、`constructor`、`prototype` 是保留名，不能出现在
  env、headers、服务器名或粘贴的 TOML 表名中；导入的 JSON/TOML 也做同样的过滤，
  防止把 DSH 的代码表达式或原型链写进配置。
- 页面只能新增/改写/删除它自己插入的行；下层（bundle）行只能停用或重启，
  接口对伪造的编辑请求同样返回 409。
- 旧 `mcp-client` 行没有运行时的连接状态读取入口，列表只反映已挂载/失败，不做猜测。

## 兼容性

- DeepSeek Harness `0.3.0-rc.1`（`dsh.compatibility.dsh` 声明在 `package.json`）。
- 只依赖 0.3 的公开服务契约；不使用 `@deepseek-ai/dsh-*` 包内部的路径或私有字段。
- 浏览器半是无构建的 `dsh-client-bundle`（`window.__ModuleLoader__.load`），
  只需要 `react`。

## 开发

```bash
npm run check     # node --check 三个源文件
npm test          # 假 ctx + 真实回环 HTTP 的冒烟测试（24 条断言）
npm pack --dry-run
```

| 文件 | 说明 |
| --- | --- |
| `lib/index.js` | Host 半：注册 `/mcp-manager` API（servers / refresh / save / toggle / remove / restart / bind / import），组装清单、执行绑定 guard |
| `lib/client.js` | Client 半：设置页 `settings.section` 界面（手写 CommonJS bundle，无构建步骤） |
| `lib/import.js` | 各家 MCP 配置解析 |
| `cordis.patch.yml` | bundle 补丁：插入 `mcp-manager-ui` 行 |
| `locale/*.json` | 设置页标题与描述（zh / en） |
| `test/smoke.mjs` | 冒烟测试 |
| `RELEASING.md` | 发布流程（版本、打包、GitHub release、npm 发布） |

改动 `lib/index.js` 后需要重新加载插件（停用再启用 bundle，或重启 harness）；
改动 `lib/client.js` 后刷新页面即可。

## 致谢与许可

界面与交互移植自 [appthin/dsh-mcp-manager-plus](https://github.com/appthin/dsh-mcp-manager-plus)（MIT），
并按 DeepSeek Harness 0.3 的服务契约重写了宿主侧逻辑。

[MIT](LICENSE) © 2026 dsh-mcp-manager contributors
