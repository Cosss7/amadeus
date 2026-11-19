# 控制面项目服务

修改控制面公共存储、HTTP 约定或工作区准备记录时读本文。总体边界见 [架构入口](architecture.md)，跨机器消息见 [执行协议](execution-protocol.md)。

## 职责与业务记录

控制面维护用户注册 Agent、项目、Thread/Post、参与者、会话绑定、工作队列、Run、执行事实、工作区准备和节点登记。协作记录、发帖事务及相关 HTTP 入口见 [Thread、Post 与参与者](control-plane/thread-posts.md)。Work 的领取、派发、状态变化和结算见 [控制面工作派发与结算](control-plane/execution.md)。

用户级配置的状态和生命周期见 [Agent 注册](agent-registration.md)。执行位置、身份登记和项目授权见 [项目与执行节点绑定](control-plane/project-node-binding.md)。

## 数据与事务

SQLite 启用 WAL、外键及 busy timeout，单连接顺序处理事务。数据库以 application_id=AMAD、user_version=10 标识当前格式；仅接受空库或当前格式，不提供旧数据导入或结构升级。

表为 `registered_agent`、`project`、`node_identity`、`thread`、`post`、`participant`、`session`、`work`、`work_stop`、`workspace`、`workspace_attempt`、`execution_run`、`execution_fact`、`execution_message` 和 `agent_post_operation`。注册记录由 `(owner_id,name)` 唯一约束保证不被同名创建覆盖。关联字段与完整 JSON body 同事务保存，节点登记不写入用户注册配置。

控制面与 amadeusd 执行日志分别标识归属，不能交换使用。启动与路径见 [使用说明](../../README.md)。

## 独立工作区准备

每条 Thread 以自身 ID 关联稳定工作区，包括没有提及的 Thread。控制面在 `workspace` 保存工作区及其当前准备状态，在 `workspace_attempt` 保存每次准备命令及结果。[创建 Thread](control-plane/thread-posts.md#创建-thread) 时，工作区进入 queued，并登记首次尝试。实际 Git 资源的创建和核实由节点负责。[节点工作区与交付](amadeusd/workspace.md#资源与准备命令)

当前认证节点登记了匹配的项目仓库授权后才可领取请求。控制面在发送前持久标记该尝试已派发，并将工作区改为 preparing。首个结果须匹配已派发的当前尝试，接受后在同一事务保存结果并将工作区更新为 ready 或 failed，提交后才回 ack。旧尝试的已存结果仅在内容和消息 ID 相同时接受重放，原确认不改变当前准备状态。[离线项目与授权交接](control-plane/project-node-binding.md#离线项目与工作区准备) · [工作区准备协议](execution-protocol.md#工作区准备) · [控制面工作区事务](../../services/control-plane/internal/project/workspace.go)

重试提交携带用户看到的失败 commandId。只有该命令仍是当前失败尝试时，才生成新命令并回到 queued。重放旧重试请求返回当前状态，工作区身份保持为 Thread ID。Thread 详情返回当前准备状态，Web 在首 Post 下显示等待或失败，失败时提供重试按钮。ready 后移除准备提示，允许工作进入 [派发检查](control-plane/execution.md#领取与派发)。

## HTTP API

| 入口 | 行为 |
|---|---|
| `GET /api/engines` | 支持的引擎、默认注册名、基础可用性和原因 |
| `GET /api/agents` | 当前用户的注册配置 |
| `GET /api/agents/{id}` | 指定注册配置 |
| `POST /api/agents` | `{name,engineId,model?,options?}` 新增独立注册 |
| `POST /api/threads/{id}/workspace/retry` | `{commandId}` 重试该次失败准备，返回当前 workspace；重复提交复用后续请求 |
| `POST /api/threads/{id}/works/{workId}/cancel` | `{}` 事务取消仍为 queued 且无占用的单项 Work，重复取消返回原状态；已领取返回冲突 |
| `POST /api/threads/{id}/works/{workId}/stop` | `{}` 持久停止当前 Work，返回含 stopId/canStop 的当前 Work；跨 Thread 拒绝，重复操作复用原停止身份 |

写请求拒绝未知字段、非对象及多个 JSON 值，正文上限 1 MiB。错误使用 `{error:{code,message}}`，区分参数错误、名称冲突、记录不存在及内部错误。旧看板、卡片、计划、审批、Task Thread、报告和交付 API 不再提供。
