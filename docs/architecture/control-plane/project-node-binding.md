# 项目与执行节点绑定

修改个人项目目录、节点身份登记或连接就绪判断时读本文。控制面保存项目成员在自有节点上的目录设置和准备结果，执行节点保存实际目录。[控制面项目服务](../control-plane.md) · [节点目录与工作区准备](../amadeusd/workspace.md#项目目录准备)

## 状态归属

| 状态 | 所有者与存放位置 |
|---|---|
| 项目名称、创建者和可选远程仓库地址 | 控制面的 `project` 记录 |
| 项目成员 | 控制面的 `project_member` 记录 |
| 项目在各节点当前使用的目录尝试 | 控制面的 `project_directory`，键为项目 ID 和节点 ID |
| 每次项目目录准备的命令、状态、实际路径和结果消息 | 控制面的 `project_directory_attempt` |
| 节点身份、所属用户、凭据摘要及最后一次登记内容 | 控制面的 `node_identity` 记录 |
| 当前连接、连接代次和最近心跳 | 控制面内存中的节点目录 |
| 项目真实路径和目录准备记录 | 执行节点的 SQLite 账本 |
| 允许目录和私有凭据 | 执行机器的本机配置 |

## 保存项目

登录用户可只填名称创建项目，也可保存共享的远程仓库地址。项目、创建者的成员关系和可选的首次目录准备同事务提交。创建时可选本人节点、显式绝对路径和复用已有仓库选项。填写远程地址但未指定位置且仅有一个本人节点时，为该节点登记默认目录准备。没有选定节点的项目也可创建和讨论。[项目写入](../../../services/amadeusd/internal/collaboration/project/service.go)

## 项目成员

项目成员可以查询该项目、成员列表和项目内的 Thread。当前仍是成员的项目创建者可以按登录名添加成员。实例管理员可通过[本机命令](../cli.md#管理项目成员)添加或移除任何成员。控制面同事务撤销成员访问与[发起的 Work](execution.md#单项取消与当前工作停止)。成员状态由当前会话及数据库关系决定，已创建的 Thread 和 Post 随项目保留。 [Thread 读取与发帖](thread-posts.md#读取与-http-入口) · [成员服务](../../../services/amadeusd/internal/collaboration/project/project_members.go)

## 节点身份登记

用户通过登录会话创建节点，控制面生成稳定的节点 ID 和随机 token，保存所属用户和 token 的 SHA-256 摘要。创建响应返回一次明文凭据，用户用它配置节点进程。节点目录、详情、状态和引擎能力按所属用户过滤。节点重连沿用原凭据和归属。 [节点配置](../amadeusd/configuration.md#节点配置与授权) · [托管启动](../cli.md#启动与实例归属) · [身份登记](../../../services/amadeusd/internal/collaboration/project/nodes.go)

## 连接登记与就绪

amadeusd 连接 `/ws/amadeusd` 时，用 `Authorization: Bearer ...` 和 `X-Amadeus-Node` 通过身份校验。首条 register 消息必须属于认证节点。控制面保存该节点的引擎探测结果与容量并接管连接。项目目录就绪以已接受的准备结果为准。[节点本机配置](../amadeusd/configuration.md#节点配置与授权) · [执行消息目录](../execution-protocol.md#3-消息目录)

节点 ready 表示节点在线且存在当前执行连接。当前连接的心跳更新在线状态，断开或心跳超时可使节点离线。重启后控制面恢复节点目录及上次登记内容，节点仍须重连才会 ready。新连接接管后，旧连接的心跳和断开回调无法更新新连接的在线状态。已发工作的处理见 [断连与对账](execution.md#断连与对账)。[连接入口](../../../services/amadeusd/internal/collaboration/execution.go) · [节点目录](../../../services/amadeusd/internal/collaboration/state.go)

节点可以在尚无项目目录或可用引擎的情况下完成连接登记并进入 ready。引擎基础可用性来自 ready 节点上报的 Probe。[节点探测与登记](../amadeusd/engines.md#探测与登记) · [Agent 注册和可用性](../agent-registration.md#注册如何进入执行)

## 离线项目与工作区准备

成员可以分别配置本人节点上的目录。控制面按项目成员关系和节点归属检查访问，按当前尝试保存目录状态。节点离线时保留 queued。发送 `project.prepare` 前，控制面持久标记为 preparing，等待认证节点返回 `project.prepared`。结果关联原项目、节点及命令。结果及其消息身份保存后才确认，重投原结果可补发确认。[目录准备协议](../execution-protocol.md#项目目录准备) · [项目目录事务](../../../services/amadeusd/internal/collaboration/project/project_locations.go)

重试提交当前失败 commandId。同一项目、节点和失败命令只创建一次后继尝试。修改配置也可建立新尝试，先前已准备的工作区继续使用冻结的目录。没配置目录时，[首次为 Thread 在某节点发起 Work](workspace.md#状态归属) 会同时登记默认目录准备。目录就绪后，[工作区准备](workspace.md#请求与结果) 才能发送到节点。[节点目录核验](../amadeusd/workspace.md#项目目录准备)

## 接口

| 入口 | 行为 |
|---|---|
| `GET /api/projects` | 按当前成员关系读取项目及共享元数据 |
| `POST /api/projects` | 以 `{name,remoteRepository?,location?:{nodeId,path?,useExistingRepository?}}` 创建项目，并将创建者加入 |
| `GET /api/projects/{id}/locations` | 项目成员查询该项目在自己节点上的目录设置与状态 |
| `PUT /api/projects/{id}/locations/{nodeId}` | 项目成员用 `{path?,useExistingRepository?}` 保存本人节点的目录，重复设置返回当前尝试 |
| `POST /api/projects/{id}/locations/{nodeId}/retry` | 项目成员按 `{commandId}` 重试本人节点上失败的目录准备 |
| `GET /api/projects/{id}/members` | 项目成员读取成员列表 |
| `POST /api/projects/{id}/members` | 创建者提交 `{login}` 添加成员，重复添加返回已有成员 |
| `GET /api/state` | 返回当前用户的项目和节点快照，只有一个本人节点时返回其 `defaultNodeId` |
| `GET /api/nodes`、`GET /api/nodes/{id}` | 查询本人节点及其能力 |
| `POST /api/nodes` | 以 `{name}` 创建个人节点，返回 `{nodeId,name,token}` |
| `GET /ws/amadeusd` | 认证节点的执行连接，首帧登记后传送准备命令、执行命令和回传事实 |

Web 使用[用户会话](accounts.md#会话与请求身份)获取目录，刷新与合并见 [Web 项目和 Agent 目录](../web.md#项目和-agent-目录)。托管节点的本机配置重载见 [CLI 同步本机授权](../cli.md#同步本机授权)。
