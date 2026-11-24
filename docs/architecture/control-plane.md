# 控制面

控制面是 `amadeusd` 内的协作模块，持有协作记录、项目配置和工作决策。本页说明公共存储和 HTTP 约定。控制面通过进程内链路向执行管理派发工作，并在保存事实后确认。[架构入口](architecture.md) · [执行管理内部结构](amadeusd/README.md#内部结构) · [执行协议](execution-protocol.md)

## 按任务阅读

| 维护任务 | 阅读入口 |
|---|---|
| 修改注册配置、命名约束或引擎可用性 | [Agent 注册](agent-registration.md) |
| 修改 Thread 创建、发帖、提及或参与者绑定 | [Thread、Post 与参与者](control-plane/thread-posts.md) |
| 修改本机项目目录、执行身份或就绪状态 | [本机项目目录与执行端](control-plane/project-node-binding.md) |
| 修改准备请求、结果确认、重试或状态显示 | [控制面工作区准备](control-plane/workspace.md) |
| 修改 Work 领取、派发、最终回复、停止或对账 | [控制面工作派发与结算](control-plane/execution.md) |

## 数据与事务

`database` 指定协作库，默认位于 `.amadeus/projects.db`。进程持有文件锁，SQLite 使用 WAL、外键和 busy timeout，并用单连接顺序处理事务。新库写入 `application_id=AMLD` 和 `user_version=1`，打开数据库时核对这两个标记。开发期间数据库结构变化后使用新库。索引用的关联字段与完整 JSON body 同事务保存。 [数据库路径配置](amadeusd/configuration.md#节点配置与授权) · [控制面存储](../../services/amadeusd/internal/collaboration/project/store.go) · [开发期数据库版本](../../.agents/notes/implemented/architecture/2026-11-23-pre-release-database-version.md)

## HTTP API

Web 服务按 `addr` 监听环回 IP，核对请求的 Host，并拒绝跨站写请求。协作请求使用服务提供的本机身份，该身份也用于记录作者及执行归属。 [回环地址配置](amadeusd/configuration.md#节点配置与授权) · [本机请求边界](../../services/amadeusd/internal/collaboration/local.go) · [Web 本机入口](web.md#本机入口)

`GET /health` 返回 HTTP 服务状态、版本和进程 PID。CLI 用该 PID 确认响应来自本次启动的子进程。执行端就绪状态由 `/api/state` 单独报告。[CLI 启动与实例归属](cli.md#启动与实例归属) · [执行端就绪](control-plane/project-node-binding.md#连接登记与就绪)

接收 JSON 正文的接口要求 `Content-Type: application/json`，允许附带参数。正文读取时限为 5 秒，大小上限为 1 MiB，包含对象前后的空白。媒体类型无效、正文超限和正文读取超时分别对应 `415`、`413` 和 `408`。正文必须恰好包含一个 JSON 对象，字段名区分大小写，未知字段、重复键、无效 UTF-8 和 `null` 均返回 `400`。必填字段由各路由声明，选填字段通过省略表达。 [HTTP 路由与解码](../../services/amadeusd/internal/collaboration/api.go)

业务路由按各自约定校验项目目录、提及目标和引擎选项，业务错误使用 `{error:{code,message}}` 表达参数或归属错误、名称或状态冲突、记录不存在及内部错误。 [项目创建和目录确认](control-plane/project-node-binding.md#保存项目) · [提及目标校验](control-plane/thread-posts.md#thread-参与者与会话) · [Agent 注册约束](agent-registration.md#归属与状态)
