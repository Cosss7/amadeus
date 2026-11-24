# 控制面

控制面是 `amadeusd` 内的协作模块，持有协作记录、项目配置和工作决策。本页说明公共存储和 HTTP 约定。系统边界见 [架构入口](architecture.md)，进程内执行消息见 [执行协议](execution-protocol.md)。

## 按任务阅读

| 维护任务 | 阅读入口 |
|---|---|
| 修改注册配置、命名约束或引擎可用性 | [Agent 注册](agent-registration.md) |
| 修改 Thread 创建、发帖、提及或参与者绑定 | [Thread、Post 与参与者](control-plane/thread-posts.md) |
| 修改本机项目目录、执行身份或就绪状态 | [本机项目目录与执行端](control-plane/project-node-binding.md) |
| 修改准备请求、结果确认、重试或状态显示 | [控制面工作区准备](control-plane/workspace.md) |
| 修改 Work 领取、派发、最终回复、停止或对账 | [控制面工作派发与结算](control-plane/execution.md) |

## 数据与事务

协作数据库默认位于 `.amadeus/projects.db`。进程持有文件锁，SQLite 使用 WAL、外键和 busy timeout，并用单连接顺序处理事务。新库写入 `application_id=AMLD` 和 `user_version=1`，打开数据库时核对这两个标记。开发期间数据库结构变化后使用新库。索引用的关联字段与完整 JSON body 同事务保存。 [控制面存储](../../services/amadeusd/internal/collaboration/project/store.go) · [开发期数据库版本](../../.agents/notes/implemented/architecture/2026-11-23-pre-release-database-version.md)

## HTTP API

Web 服务监听环回 IP，核对请求的 Host，并拒绝跨站写请求。协作请求使用服务提供的本机身份，该身份也用于记录作者及执行归属。接收 JSON 正文的接口要求 `Content-Type: application/json`，允许附带参数。正文读取时限为 5 秒，大小上限为 1 MiB，包含对象前后的空白。媒体类型无效、正文超限和正文读取超时分别对应 `415`、`413` 和 `408`。

JSON 正文必须恰好包含一个对象。接口字段名区分大小写，未知字段、重复键、无效 UTF-8 和 `null` 均返回 `400`。必填字段由各路由声明，选填字段通过省略表达。创建本地项目需要提供已有目录的绝对路径，`location.nodeId` 使用本机执行 ID。提供 `mention` 时需要指定 `kind` 和 `id`。Agent 的 `options` 按对应引擎的规则检查。错误格式为 `{error:{code,message}}`，区分参数或归属错误、名称或状态冲突、记录不存在及内部错误。[HTTP 路由与解码](../../services/amadeusd/internal/collaboration/api.go) · [本机请求边界](../../services/amadeusd/internal/collaboration/local.go) · [Web 本机入口](web.md#本机入口)
