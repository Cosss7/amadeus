# 项目与执行节点绑定

修改项目的执行位置、节点身份登记、连接就绪判断或项目仓库授权时读本文。控制面保存目标位置，执行机器提供本机授权，当前节点连接把两侧信息关联起来。公共存储与 HTTP 约定见 [控制面项目服务](../control-plane.md)。

## 状态归属

| 状态 | 所有者与存放位置 |
|---|---|
| 项目名称、创建者和可选远程仓库地址 | 控制面的 `project` 记录 |
| 项目成员 | 控制面的 `project_member` 记录 |
| 现行执行配置的目标节点和本地仓库路径 | 控制面的 `project_execution_location` 记录 |
| 节点身份、凭据摘要、默认本机节点标记及最后一次登记内容 | 控制面的 `node_identity` 记录 |
| 当前连接、连接代次和最近心跳 | 控制面内存中的节点目录 |
| 项目仓库授权、允许的 roots 和私有凭据 | 执行机器的本机配置。启用 autoProjects 时由 CLI 同步项目授权 |

## 保存项目

登录用户可只填名称创建项目，也可保存共享的远程仓库地址。创建者与首条成员关系随项目一起提交。现行执行配置为可选，通过单独的记录保存目标节点及本地仓库绝对路径。指定路径时控制面校验格式，节点核实实际路径及 Git 可用性。显式指定的节点可离线。提供路径但省略节点时使用已登记的默认本机节点。仅有名称或远程地址的项目可用于讨论。[项目写入](../../../services/control-plane/internal/project/service.go)

## 项目成员

项目成员可以查询该项目、成员列表和项目内的 Thread。当前仍是成员的项目创建者可以按登录名添加成员。实例管理员可通过[本机命令](../cli.md#管理项目成员)添加或移除任何成员。控制面同事务撤销成员访问与[发起的 Work](execution.md#单项取消与当前工作停止)。成员状态由当前会话及数据库关系决定，已创建的 Thread 和 Post 随项目保留。 [Thread 读取与发帖](thread-posts.md#读取与-http-入口) · [成员服务](../../../services/control-plane/internal/project/project_members.go)

## 节点身份登记

`POST /api/nodes/enroll` 接受控制面主机上来自 loopback 的登记请求，保存节点 ID、名称和私有 token 的 SHA-256 摘要。同一 ID 使用原 token 可重复登记，换用不同 token 会冲突。CLI 传 `local:true` 设定唯一的默认本机节点。手动运行控制面的 `-enroll-config` 只登记身份，默认本机节点由原设置决定。[CLI 启动时的登记](../cli.md#启动与实例归属) · [身份登记](../../../services/control-plane/internal/project/nodes.go) · [HTTP 管理入口](../../../services/control-plane/api.go) · [手动登记入口](../../../services/control-plane/main.go)

## 连接登记与就绪

amadeusd 连接 `/ws/amadeusd` 时，用 `Authorization: Bearer ...` 和 `X-Amadeus-Node` 通过身份校验。首条 register 消息必须属于认证节点，并上报引擎 Probe、容量和本机项目授权。控制面逐项核对已有项目的目标 nodeId 与仓库标识。匹配后保存登记内容，接管该节点连接。授权内容来自 [节点本机配置](../amadeusd/configuration.md#节点配置与授权)，消息字段见 [执行消息目录](../execution-protocol.md#3-消息目录)。

节点 ready 表示节点在线且存在当前执行连接。当前连接的心跳更新在线状态，断开或心跳超时可使节点离线。重启后控制面恢复节点目录及上次登记内容，节点仍须重连才会 ready。新连接接管后，旧连接的心跳和断开回调无法更新新连接的在线状态。已发工作的处理见 [断连与对账](execution.md#断连与对账)。[连接入口](../../../services/control-plane/execution.go) · [节点目录](../../../services/control-plane/state.go)

节点可以在没有项目授权或可用引擎的情况下完成连接登记并进入 ready。项目授权按当前连接上报的清单核对，引擎基础可用性来自 ready 节点上报的 Probe。用户注册保存独立的引擎配置。[节点探测与登记](../amadeusd/engines.md#探测与登记) · [Agent 注册和可用性](../agent-registration.md#注册如何进入执行)

## 离线项目与工作区准备

1. 项目创建者可以先配置离线节点及本地仓库。[创建 Thread](thread-posts.md#创建-thread) 时，如果提交者有项目执行配置，首条工作区准备请求随 Thread 入库，状态为 queued。
2. 节点上线但尚未上报该项目的仓库授权时，控制面继续保留该请求。CLI 可以自动同步本机授权，独立部署也可以由机器所有者更新本机授权。节点加载变更后使用新清单重新登记。[CLI 同步本机授权](../cli.md#同步本机授权) · [节点配置与授权](../amadeusd/configuration.md#节点配置与授权)
3. 只有当前在线连接上报匹配项目 ID 和仓库标识的授权，控制面才选取待处理的准备请求，写入派发标记后发送。节点收到请求时再按本机配置和真实目录核验。准备过程独立于引擎。准备结果进入 [控制面工作区状态](workspace.md#请求与结果)，工作仍需满足 [领取条件](execution.md#领取与派发) 才能执行。

## 接口

| 入口 | 行为 |
|---|---|
| `GET /api/projects` | 按当前成员关系读取项目目录，本地执行配置仅向创建者返回 |
| `POST /api/projects` | 以 `{name,remoteRepository?,repository?,nodeId?}` 创建项目，并将创建者加入 |
| `GET /api/projects/{id}/members` | 项目成员读取成员列表 |
| `POST /api/projects/{id}/members` | 创建者提交 `{login}` 添加成员，重复添加返回已有成员 |
| `GET /api/state` | 返回当前用户的项目、过滤后的节点快照和默认本机节点 localNodeId |
| `GET /api/nodes/projects` | 使用与执行连接相同的节点凭据，返回绑定到该节点的项目 ID 和仓库路径 |
| `POST /api/nodes/enroll` | 以 `{nodeId,name,token,local?}` 登记节点身份 |
| `GET /ws/amadeusd` | 认证节点的执行连接，首帧登记后传送准备命令、执行命令和回传事实 |

Web 使用[用户会话](accounts.md#会话与请求身份)获取目录，刷新与合并见[项目和 Agent 目录](../web.md#项目和-agent-目录)。节点候选的使用方式见 [CLI 同步本机授权](../cli.md#同步本机授权)。
