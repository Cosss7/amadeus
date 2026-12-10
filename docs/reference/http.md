# 本机 HTTP 接口

前后端共享由 `effect/http-api` 定义的唯一契约 `AmadeusApi`（[api.ts](../../packages/contract/src/api.ts)）、领域 DTO（[models.ts](../../packages/contract/src/models.ts)）与结构化 `Schema.TaggedError`（[errors.ts](../../packages/contract/src/errors.ts)）。服务端通过 `HttpApiBuilder`（[http.ts](../../packages/server/src/http.ts)）提供接口并托管 `.build/web` 静态资源。

服务仅绑定回环地址（`127.0.0.1`、`localhost` 或 `[::1]`），路由启用大小写敏感、静态段字面匹配并禁用 `;` 参数截断。全局中间件依次校验回环主机及监听端口、拒绝非法百分号路径编码（`400 invalid_argument`）、按解码归一化路径对全部 `/api/*`（含 `/api/events` SSE 及大小写/百分号编码/`;` 变体）与非内部工具写请求执行 `Origin` / `Sec-Fetch-Site` 跨源保护、在停机门禁开启时对外部请求返回 `503 ServiceUnavailableError`（`code: 'shutting_down'`，`Connection: close`）同时放行规范 `/internal/tools/*` 供在途 Run 收尾、对非规范 `/api` 与 `/internal` 前缀直接返回 JSON `404 not_found`（绝不回退 SPA）、校验浏览器写请求非简单头（`Content-Type: application/json` 或 `X-Amadeus-Request: 1`）、仅在请求侧严格拒绝多余字段（`400 invalid_argument`，响应侧保持宽容编解码）、执行 1 MiB `/api/*`（内部工具 2 MiB、单帖正文 512 KiB）体积上限（含分块传输统一返回 JSON `413 payload_too_large`），并对内部工具执行 Bearer Token 鉴权。用户发帖由协作服务记录固定本机人类作者 `local-user`（「你」）。[HTTP 实现](../../packages/server/src/http.ts) · [HTTP 测试](../../packages/server/src/http.test.ts) · [发帖与作者](../domain/collaboration/threads.md)

## 配置与提交

客户端通过 `PUT /api/router-agent` 保存本实例的 Christina 执行配置（`driverId` 及可选 `model`、`options`）。状态快照（`GET /api/state`）通过 `routerAgent.config` 返回已保存的配置，通过 `drivers` 返回统一的驱动目录与启动探测结果（供 Worker 注册与 Christina 配置共用）。在 Christina 完成首次配置前，中间件对项目、Thread、发帖、重试、取消和停止等写接口返回 `403 RouterAgentRequiredError`（`code: 'router_agent_required'`）。[本机协作准备条件](../domain/collaboration/agents.md#注册与本机准备)

Worker 注册与 Router 配置的 `options` 支持固定字段 `profile` 和 `reasoningEffort`（非空字符串）。`dsh` 的 Worker 与 Christina 均可选用已发现的 SDK profile，Codex 与 `dsh` 的两个角色均可选择推理强度，具体可用值由驱动目录决定。[共享契约模型](../../packages/contract/src/models.ts) · [驱动配置目录](drivers.md)

创建 Thread（`POST /api/threads`）与发表用户 Post（`POST /api/threads/:id/posts`）使用客户端提交身份 `clientId`，幂等与冲突规则见[发布与重试](../domain/collaboration/threads.md#发布与重试)。写请求返回即确认数据库事务已提交。停止接口（`POST /api/threads/:id/works/:workId/stop`）记录停止意图并触发进程树停止，返回更新后的 `WorkView`。[Thread 操作实现](../../packages/domain/src/threads.ts)

## Thread 管理

客户端创建 Thread 时可携带 `tags`；`PATCH /api/threads/:id` 仅提交需要变更的 `title` 或 `tags`（空数组表示清空标签）。`POST /api/threads/:id/close` 与 `POST /api/threads/:id/reopen` 返回最新 `ThreadView`，关闭门禁与发帖限制见[关闭与重开](../domain/collaboration/threads.md#关闭与重开)。[Thread 接口定义](../../packages/contract/src/api.ts)

## Post 版本

`GET /api/threads/:id` 返回每条 Post 的当前正文、原作者、发布时间，以及已编辑 Post 的 `editedAt` 与 `editedBy`。`GET /api/threads/:id/posts/:postId/revisions` 按发布顺序返回初次版本及全部后续修订记录。[Post 修订](../domain/collaboration/threads.md#post-修订)

## 快照与通知

`GET /health` 返回 `{ ok: true, version, pid }`，仅在启动自愈恢复完成且 HTTP 就绪后响应。读接口提供目录快照（`GET /api/state`）、Thread 列表（`GET /api/threads`）与单条 Thread 详情（`GET /api/threads/:id`，建立工作区绑定后附带 `workspace`）。[本机启动](local-instance.md#实例归属)

实时变更通过 `GET /api/events` SSE 流推送 `event: change` 失效通知（`ViewChangeEvent`: `{ directory, threads, threadIds }`）。协作事务通过 `AmadeusDb.transact` 在 SQLite 事务成功提交后才发布到 `ViewChangeBus`（`PubSub`），回滚事务不会发出通知。客户端收到通知后按需重读对应快照，断线重连后全量重读当前打开的快照以补齐中断期间的变化。[事务与通知总线](../../packages/domain/src/db/transactor.ts) · [浏览器视图刷新](browser.md#视图刷新)
