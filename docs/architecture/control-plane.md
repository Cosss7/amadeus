# 控制面项目服务

修改配置与协作 API、项目数据和节点登记前读取本文。总体边界见 [架构入口](architecture.md)，跨机器消息见 [执行协议](execution-protocol.md)。

## 职责与业务记录

控制面维护用户注册 Agent、项目、Thread/Post、参与者、会话绑定、工作队列、Run、执行事实、工作区准备和节点登记。协作记录、发帖事务及相关 HTTP 入口见 [Thread、Post 与参与者](control-plane/thread-posts.md)。Work 的领取、派发、状态变化和结算见 [控制面工作派发与结算](control-plane/execution.md)。

用户级配置的状态和生命周期见 [Agent 注册](agent-registration.md)。

项目保存名称、执行机器上的绝对仓库路径与节点 ID。省略节点时使用 CLI 已登记的本机默认值；没有默认值时提示填写。显式离线节点可以保存，控制面不在自己的磁盘检查远程仓库。

## 数据与事务

SQLite 启用 WAL、外键及 busy timeout，单连接顺序处理事务。数据库以 application_id=AMAD、user_version=10 标识当前格式；仅接受空库或当前格式，不提供旧数据导入或结构升级。

表为 `registered_agent`、`project`、`node_identity`、`thread`、`post`、`participant`、`session`、`work`、`work_stop`、`workspace`、`workspace_attempt`、`execution_run`、`execution_fact`、`execution_message` 和 `agent_post_operation`。注册记录由 `(owner_id,name)` 唯一约束保证不被同名创建覆盖。关联字段与完整 JSON body 同事务保存，节点登记不写入用户注册配置。

控制面与 amadeusd 执行日志分别标识归属，不能交换使用。启动与路径见 [使用说明](../../README.md)。

## 独立工作区准备

每条 Thread 以自身 ID 关联稳定工作区，包括没有提及的 Thread。控制面在 `workspace` 保存工作区及其当前准备状态，在 `workspace_attempt` 保存每次准备命令及结果。[创建 Thread](control-plane/thread-posts.md#创建-thread) 时，工作区进入 queued，并登记首次尝试。实际 Git 资源的创建和核实由节点负责。[节点工作区与交付](amadeusd/workspace.md#资源与准备命令)

当前认证节点登记了匹配的项目仓库授权后才可领取请求。控制面在发送前持久标记该尝试已派发，并将工作区改为 preparing。首个结果须匹配已派发的当前尝试，接受后在同一事务保存结果并将工作区更新为 ready 或 failed，提交后才回 ack。旧尝试的已存结果仅在内容和消息 ID 相同时接受重放，原确认不改变当前准备状态。[工作区准备协议](execution-protocol.md#工作区准备) · [控制面工作区事务](../../services/control-plane/internal/project/workspace.go)

重试提交携带用户看到的失败 commandId。只有该命令仍是当前失败尝试时，才生成新命令并回到 queued。重放旧重试请求返回当前状态，工作区身份保持为 Thread ID。Thread 详情返回当前准备状态，Web 在首 Post 下显示等待或失败，失败时提供重试按钮。ready 后移除准备提示，允许工作进入 [派发检查](control-plane/execution.md#领取与派发)。

## 节点身份与执行绑定

节点通过控制面主机的 `POST /api/nodes/enroll` 登记 ID、名称和私有 token；控制面仅保存 token 的 SHA-256 摘要。相同 ID 的不同 token 被拒绝。CLI 传 `local:true` 保存默认本机节点，手动 `-enroll-config` 不设置默认本机身份。

amadeusd 连接 `/ws/amadeusd`，携带 `Authorization: Bearer ...` 与 `X-Amadeus-Node`。首帧上报身份、引擎 Probe 结果和 `projects:[{id,repository}]`。每项项目授权必须与控制面已有项目的节点和仓库标识一致；节点登记不创建项目、不注册或修改 Agent。

CLI 只同步绑定本机且实际路径处于既有 roots 内的项目授权。amadeusd 的真实目录和 roots 检查见 [本机授权](amadeusd/configuration.md)。

连接成功登记后处理同一节点的心跳及对应工作区结果。节点在线和 ready 取决于当前认证连接，控制面重启后恢复登记信息但保持离线，直到节点重连。迟到的旧连接不能下线或续活新连接。[执行断连与对账](control-plane/execution.md#断连与对账)

## HTTP API

| 入口 | 行为 |
|---|---|
| `GET /api/state` | 项目、节点在线状态、引擎基础能力和 localNodeId |
| `GET /api/engines` | 支持的引擎、默认注册名、基础可用性和原因 |
| `GET /api/agents` | 当前用户的注册配置 |
| `GET /api/agents/{id}` | 指定注册配置 |
| `POST /api/agents` | `{name,engineId,model?,options?}` 新增独立注册 |
| `GET /api/projects` | 项目配置列表 |
| `POST /api/projects` | `{name,repository,nodeId?}` 新增项目 |
| `POST /api/threads/{id}/workspace/retry` | `{commandId}` 重试该次失败准备，返回当前 workspace；重复提交复用后续请求 |
| `POST /api/threads/{id}/works/{workId}/cancel` | `{}` 事务取消仍为 queued 且无占用的单项 Work，重复取消返回原状态；已领取返回冲突 |
| `POST /api/threads/{id}/works/{workId}/stop` | `{}` 持久停止当前 Work，返回含 stopId/canStop 的当前 Work；跨 Thread 拒绝，重复操作复用原停止身份 |
| `POST /api/nodes/enroll` | `{nodeId,name,token,local?}` 本机管理入口登记节点 |
| `GET /ws/amadeusd` | 已登记节点的执行协议连接，处理工作区准备、派发和持久执行事实 |

写请求拒绝未知字段、非对象及多个 JSON 值，正文上限 1 MiB。错误使用 `{error:{code,message}}`，区分参数错误、名称冲突、记录不存在及内部错误。旧看板、卡片、计划、审批、Task Thread、报告和交付 API 不再提供。
