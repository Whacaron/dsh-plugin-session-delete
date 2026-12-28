# Session delete (`dsh-plugin-session-delete`)

给 DeepSeek Harness **0.3.x（>= 0.3.0-rc.4）与 0.4.x（已在 0.4.0-rc.1 验证）** 的会话右键菜单加一项 **删除会话**，位于 **归档会话** 正下方。清单声明 `engines.dsh: ">=0.3.0-rc.4 <0.5.0"`，同一个包可被两个世代的 Harness 加载。

归档会话正下方的 **删除会话**（已脱敏的右键菜单特写，不含会话标题或对话内容）：

![归档会话下面的删除会话](docs/menu.webp)

## 使用

1. 在侧栏任意一个会话行上点右键。
2. 点 **删除会话**（红色，垃圾桶图标，在「归档会话」下面）。
3. 确认框会说明将永久删除的内容（不可撤销）。**按住红色「长按删除」按钮**：按钮上的浅色进度条会在 2 秒内以非线性缓动填满，填满即自动执行删除。中途松开、移开指针、窗口失去焦点或按 Esc 都会取消；键盘可按住 Space 或 Enter。
4. 成功后出现「会话已删除」提示，该行从侧栏消失。

> 空白的新会话行没有右键菜单；请先给它一个标题或发一条消息。

按住约 0.8 秒时的按钮（非线性进度约 26%）：

![长按删除按钮上的进度条](docs/hold-progress.png)

## 会删除什么

**dsh >= 0.4（推荐路径）**：插件直接调用宿主官方的 `ctx.workspaceRegistry.deleteSession(sessionId)`。由 Harness 负责停止占用方、获取持久化删除锁、移除产物文件、清理工作区/归档/置顶登记并发出 `workspace/session-deleted` 事件；删除集合包含目标会话、它的 `subagent` 子会话以及 `side` 旁支后代。插件在此之外只额外清理下面的投影缓存记录（0.4 的投影缓存不会因删除事件自动失效）。

**dsh 0.3.x（回退路径）**：该版本没有官方删除 API，插件按下面的清单自行清理。

| 位置 | 内容 |
|---|---|
| `<sessions root>/<project>/<sessionId>/` | 该会话自己的 JSONL 产物目录：`session.v4.jsonl.zstd` 及目录内的锁文件等 |
| `session_projcache` 领域 | 该会话的投影缓存记录（`storages/session_projcache/sessions/<id>.json`） |
| `workspace.json` | 从所属工作区的 `sessionIds` 中摘除；同时从归档集合和置顶集合中清掉 |

在 0.3.x 回退路径下，如果被删会话拥有 `origin: 'subagent'` 的子会话，它们会被一并删除（确认框有说明）；普通 fork、`side`、`rewind` 子会话是独立会话，不会被连带删除。在 0.4.x 官方路径下，级联范围以 Harness 的 `collectDeletionSet` 为准（root + subagent + side 后代）。

### 安全规则

- **不碰活会话（UI 层）。** 正在运行的会话在菜单里直接禁用，正常点击路径无法删除打开中的对话。0.3.x 的 Host 还会再次硬校验 live Agent / Session 注册表，命中即拒绝并显示「仍在使用中」；0.4.x 的 Host 走官方删除 API，由 Harness 自己发送 `workspace/session-stop`、等待占用释放并加持久化删除锁，释放超时或锁被其他进程持有时返回 `busy`（409），插件不会强杀 Agent 或绕过锁。
- **先核对，后落盘。** 只有在持久化快照与后端 `location` 都核对过、且所有目标目录都确实存在时才开始操作。
- **路径校验。** 会话 id 必须匹配 `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`；只删后端给出的、文件名为 `session.vN.jsonl[.zstd]` 且目录名严格等于会话 id 的目录。
- **只支持逐会话的 JSONL 存储。** 其他后端或布局会拒绝并保持原样。
- **不删除附件对象、工作树或其他外部文件**；只清理会话日志、投影缓存与工作区登记。

## 实现概要

```
dsh-plugin-session-delete/
├── package.json          bundle 清单（dsh.bundle.patch + dsh.client）
├── cordis.patch.yml      插入宿主行 session-delete
├── index.js              宿主半：注册 POST /dsh-session-delete/delete
├── engine.js             与框架无关的删除引擎
├── client.js             浏览器半（lazy-CJS 插件包，只依赖 react 基础模块）
├── locale/{en,zh}.json   插件市场标题/描述
├── icon.svg              插件图标
├── docs/menu.webp        脱敏后的右键菜单特写
├── docs/hold-progress.png 长按进度条截图
└── test/                 node:test 测试
```

- **右键菜单**走 `ctx.contextMenus.register({ target: 'session', order: 700 })`（0.3 与 0.4 的签名一致），返回的 action 带 `afterContent: true`、`separatorBefore: true`、`danger: true` —— 所以排在 `order: 600` 的内置 Archive 之后（同一 footer 组），并且用内置的 `contextMenu.icon` slot 注册了垃圾桶图标。0.4 中 `slots` 服务由独立的 `@deepseek-ai/dsh-client-ui-slots` 提供，已在 `dsh.client.inject` 中显式声明（该包在 0.3.0-rc.4 同样存在）。
- **确认框**注册在 `shell.overlay`，只用 React 自写样式（主题 token `--dsw-alias-*`），没有 import 任何 Harness Client 包（`dsh-client-ui-primitives` 等）。删除没有勾选框，也没有单独的长按说明段落：确认按钮文字为「长按删除」，`requestAnimationFrame` 驱动按钮内的浅色进度条。进度不是线性的，而是按 `easeInOutCubic` 缓动：起步轻、中段快、收尾柔和，2 秒时才到 100%。松开 / pointercancel / pointerleave / 窗口 blur / 取消都会清零并取消，满 2 秒才调用删除；支持 Space / Enter 按住。
- **Host 路由**是 `ctx.webServer` 的 exact 路由，`auth: 'required'`（默认策略），仅本应用已认证的页面能调用。
- **双世代删除引擎**（[engine.js](engine.js)）：启动时探测 `ctx.workspaceRegistry.deleteSession` 是否为函数——存在（dsh >= 0.4）就走 `deleteSessionViaRegistry`，把官方的 `WorkspaceUnknownSessionError` / `WorkspaceSessionDeleteOriginError` / `WorkspaceSessionDeleteUnsupportedError` / `WorkspaceSessionReleaseTimeoutError` / `SessionAlreadyOwnedError` / `WorkspaceSessionDeleteFailedError` 按稳定 `name` 映射回本插件的 `not-found` / `subagent` / `unsupported-storage` / `busy` / `failed` 错误码，并对返回的全部被删 id  best-effort 清理投影缓存；不存在（dsh 0.3.x）时走 `deleteSession`：从 `ctx.sessionPersistence.list()` 的 snapshot 取 `header`（`origin`、`parentSession`）与 `location`（后端给出的产物路径），查询 `ctx.agents.list()` / `ctx.sessions.list()` 的 live 集合，通过 `workspaceRegistry` 的 `Workspace.detachSession`、`unarchiveSession`、`unpinSession` 和 `storageDomain.get('session_projcache').table('sessions').delete(id)` 清理登记与缓存，最后 `rm -rf` 各会话目录（子智能体会话在前，目标在后）。两条路径返回同构的报告（`removedSessionIds`、`clearedProjectionCache` 等），官方路径额外带 `mode: 'workspace-registry'`。
- 删除成功后浏览器半调用 `ctx.sessions.refresh()` 重新拉取会话列表。

## 测试

```powershell
node test/engine.test.js
node test/host.test.js
node test/client.test.js
```

共 34 个测试（`node --test test/engine.test.js test/client.test.js test/host.test.js`）：

- `engine.test.js`（18）：删除计划、子会话级联范围、id/路径校验、不支持存储/缺失目录/忙碌时无副作用、缓存失败仍继续、目录删除顺序；以及 0.4 官方 API 适配路径（成功报告、空返回兜底、非法 id 预检、缓存失败容忍、6 种官方错误名映射与未知错误透传）。
- `host.test.js`（10）：路由注册与鉴权策略、真实临时目录的删除、错误码（400/404/409/405）、请求体限制；0.4 `workspaceRegistry.deleteSession` 接线（`mode: 'workspace-registry'`、不再走带外 `rm`/工作区摘除、忙碌/未找到的状态码映射）；以及 `package.json` 兼容性清单断言（engines 范围、client 平台、patch 声明）。
- `client.test.js`（6）：右键贡献的 target/order、菜单 action 的样式字段与禁用态、locale 注册、长按 2 秒与按钮内进度条的契约检查。

## 安装 / 卸载

### 从 GitHub 安装（推荐）

仓库地址：<https://github.com/Whacaron/dsh-plugin-session-delete>。插件本身零运行时依赖，`dsh plugin` 会把后续参数原样转发给 profile 目录里的 pnpm，因此可直接使用 GitHub 来源：

```bash
# 安装固定版本（推荐，可复现）
dsh plugin --profile web add github:Whacaron/dsh-plugin-session-delete#v0.3.0

# 或始终跟随 main 分支最新提交
dsh plugin --profile web add github:Whacaron/dsh-plugin-session-delete
```

也可以不经过 git，直接安装 GitHub Release 上的 tgz 包（pnpm 支持 HTTPS tarball 地址）：

```bash
dsh plugin --profile web add \
  https://github.com/Whacaron/dsh-plugin-session-delete/releases/download/v0.3.0/dsh-plugin-session-delete-0.3.0.tgz
```

> 桌面版/其他 profile 把 `--profile web` 换成实际 profile 名（如 `tui`）；若使用默认 profile，按本机 `dsh plugin --help` 的写法省略即可。安装后在 **插件 / Plugins** 页确认 `Session delete` 已启用；若提示 `restart-required` 或右键没有出现菜单，重启一次 DeepSeek Harness。

### 在其他计算机安装本地发布包

发布包位于 `dist/dsh-plugin-session-delete-0.3.0.tgz`，也已作为附件挂在 [GitHub Release v0.3.0](https://github.com/Whacaron/dsh-plugin-session-delete/releases/tag/v0.3.0)（同目录 `SHA256SUMS.txt` 可校验）。只需把这个 `.tgz` 复制到目标计算机。

1. 确认目标计算机的 DeepSeek Harness 满足 `>=0.3.0-rc.4 <0.5.0`（已在 0.3.0-rc.4 与 0.4.0-rc.1 上验证；0.4 会自动启用官方 `workspaceRegistry.deleteSession` 路径）。
2. 在侧栏 **插件 / Plugins** 页选择添加本地插件，给它 `.tgz` 的绝对路径并启用；或者对 agent 说：

   ```text
   plugin_manager: install_bundle
   target: "C:\Users\你\Downloads\dsh-plugin-session-delete-0.3.0.tgz"
   ```

3. 安装结果如果是 `application: applied` 就立即生效；若提示 `restart-required` 或页面没出现菜单，重启一次 DeepSeek Harness。

如果目标版本的插件页只接受**目录**：先把 `.tgz` 解压（Windows 可用 `tar -xzf dsh-plugin-session-delete-0.3.0.tgz`），然后选择解出的 `package` 目录安装。

核对下载的包（v0.3.0 的 SHA256 为 `3edaeb4b286497adf15111a42c37c92df2a2be1a7c8e69553b1824d54c08a8e5`，以包内 `SHA256SUMS.txt` 为准）：

```powershell
(Get-FileHash -Algorithm SHA256 .\dsh-plugin-session-delete-0.3.0.tgz).Hash.ToLower()
# 输出应与压缩包旁边 SHA256SUMS.txt 里的哈希一致
```

```bash
sha256sum -c SHA256SUMS.txt   # Linux/macOS，需与 tgz 位于同一目录
```

本机目前是通过 `plugin_manager.install_bundle` 从工作区目录以开发链接（junction）安装的，便于继续修改；发布包是用同一份内容通过 `npm pack --pack-destination dist` 生成的。两个安装方式只需选一个，不要在同一 profile 同时装两份。

卸载：在 **插件 / Plugins** 页移除 `Session delete`（或在插件行关闭它），或调 `plugin_manager` 的 `remove_bundle`。也可在 profile 的 `cordis.patch.yml` 里禁用 `session-delete` 行。卸载插件不会恢复已删除的会话。

## 已知限制

- **活会话受保护**：菜单对运行中的会话直接禁用。0.3.x Host 还会硬拒绝仍被加载的冷/热会话，需要重启 DSH 后、尚未打开它之前再删；0.4.x Host 改由官方删除流程协调停止与锁，仅在停止超时或锁被占用时返回「使用中」。插件不会绕过 Harness 强删。
- **级联范围随世代不同**：0.3.x 回退路径只级联 `origin: 'subagent'` 的子会话，不删 fork/side/rewind 会话或附件文件；0.4.x 官方路径以 Harness 的删除集合为准（包含 subagent 与 side 后代）。
- **不做撤销 / 回收站**：确认后不可恢复。这是产品设计，不是遗漏。
- **只支持每会话 JSONL 目录的后端**（当前桌面默认的 `session-persistence-jsonl`，其 `capabilities().delete` 在 0.4 为真）；其他存储会拒绝并提示。
- **只做了中/英文本地化**（菜单、确认框）；其他语言回退到中文。
- 0.x 版本仍可能有 API 变动；`engines.dsh` 已限定为 `>=0.3.0-rc.4 <0.5.0`，在 0.4.0-rc.1 上完成兼容性验证。若后续 0.4.x/0.5 调整 `workspaceRegistry.deleteSession` 或客户端 slot/菜单契约，需要再次更新适配层。
