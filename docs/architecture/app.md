# 本机 HTTP 与存储

`amadeusd` 为本机 Web 提供 HTTP 接口，保存项目配置、协作记录和工作状态。HTTP 处理、项目存储和派发逻辑位于 `internal/app`。应用侧通过进程内链路向 Runtime 派发工作，再根据持久执行事实更新协作状态。 [按任务阅读](architecture.md#按任务阅读) · [Runtime 内部结构](amadeusd/README.md#内部结构) · [执行协议](execution-protocol.md)

## 数据与事务

`database` 指定本机 SQLite 文件，默认位于 `.amadeus/projects.db`。服务负责打开和关闭数据库并持有文件锁，应用侧和 Runtime 借用同一个数据库连接。连接启用外键和 busy timeout，文件库使用 WAL。新库写入 `application_id=AMDB` 和 `user_version=1`，打开时核对两个标记。若已有开发库仍保存旧版执行事实正文，启动会提示指定新的数据库路径。 [数据库路径配置](amadeusd/configuration.md#节点配置与授权) · [旧开发库配置调整](../../README.md#本机配置与数据) · [数据库生命周期](../../services/amadeusd/internal/localdb/database.go) · [开发期数据库版本](../../.agents/notes/implemented/architecture/2026-11-23-pre-release-database-version.md)

两侧各自管理协作表和执行账本。索引用的关联字段与完整 JSON body 同事务保存。应用侧在接收普通执行事实的事务中移除对应的待传记录。最终结果先由 Runtime 持久化，应用侧在保存发布决定、相关 Post 与 Work 的事务中清除待处理记录。 [协作表](../../services/amadeusd/internal/app/project/store.go) · [接收执行事实](app/execution.md#接收执行事实) · [执行账本](amadeusd/execution.md#持久执行与连接恢复)

## HTTP API

Web 服务按 `addr` 监听环回 IP，核对请求的 Host，并拒绝跨站写请求。协作请求使用服务提供的本机身份，该身份也用于记录作者及执行归属。 [回环地址配置](amadeusd/configuration.md#节点配置与授权) · [本机请求边界](../../services/amadeusd/internal/app/local.go) · [Web 本机入口](web.md#本机入口)

`GET /health` 返回 HTTP 服务状态、版本和进程 PID。CLI 用该 PID 确认响应来自本次启动的子进程。执行端就绪状态由 `/api/state` 单独报告。[CLI 启动与实例归属](cli.md#启动与实例归属) · [执行端就绪](app/project-node-binding.md#连接登记与就绪)

接收 JSON 正文的接口要求 `Content-Type: application/json`，允许附带参数。正文读取时限为 5 秒，大小上限为 1 MiB，包含对象前后的空白。媒体类型无效、正文超限和正文读取超时分别对应 `415`、`413` 和 `408`。正文必须恰好包含一个 JSON 对象，字段名区分大小写，未知字段、重复键、无效 UTF-8 和 `null` 均返回 `400`。必填字段由各路由声明，选填字段通过省略表达。 [HTTP 路由与解码](../../services/amadeusd/internal/app/api.go)

业务路由按各自约定校验项目目录、提及目标和引擎选项，业务错误使用 `{error:{code,message}}` 表达参数或归属错误、名称或状态冲突、记录不存在及内部错误。 [项目创建和目录确认](app/project-node-binding.md#保存项目) · [提及目标校验](app/thread-posts.md#thread-参与者与会话) · [Agent 注册约束](agent-registration.md#归属与状态)

### 变更通知

`GET /api/events` 提供同源 SSE。服务注册订阅后立即发送响应。`change` 事件包含需要重读的范围，`state` 对应 `/api/state`，`threads` 对应 Thread 列表，`threadIds` 对应这些 Thread 的详情。同一事件可以包含多个范围。客户端在建立连接和重连后用对应的 GET 读取当前快照。 [Web 的订阅与重读](web.md#本机入口)

协作事务提交成功后才发布其产生的变更。正式 Post 和待答问题会影响列表与详情。Work、工作区和关联的项目目录也可以独立影响详情。项目目录、注册 Agent 和本机执行端就绪状态会影响全局状态。通知可以合并，断线后的恢复以当前快照为准。这样浏览器可以跳过中间工作状态，同时读到由服务端统一组装的 Post、Work 和可用操作。 [Thread 读取](app/thread-posts.md#读取与-http-入口)
