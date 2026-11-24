# 本机项目目录与执行端

`amadeusd` 保存项目、目录准备进度和本机执行状态。Runtime 核对项目实际路径并保存本机证据。[本机 HTTP 与存储](../app.md) · [Runtime 项目目录准备](../amadeusd/workspace.md#项目目录准备)

## 状态归属

| 状态 | 所有者与存放位置 |
|---|---|
| 项目名称与创建身份 | 协作表 `project` |
| 项目当前目录尝试、命令、状态、实际路径和结果消息 | 协作表 `project_directory` 和 `project_directory_attempt` |
| 本机用户和执行身份 | 协作表 `local_identity` 和 `node_identity` |
| 当前执行链路和引擎探测结果 | 进程内的 Runtime 登记 |
| 项目真实路径和目录准备记录 | 执行账本 |
| 允许目录 | 本机配置的 `execution.roots` 和 Runtime 内存 |

## 保存项目

创建本地项目时，Web 提交名称和已有本机目录的绝对路径。`amadeusd` 选择本机执行身份并检查路径格式，在同一事务中保存项目并登记首次目录准备。`201` 返回已保存的项目。Runtime 异步核对目录是否存在、真实路径是否在允许范围内及是否为 Git 仓库根目录，Web 从协作目录快照读取准备进度，失败时可修正目录或重试当前失败命令。[本机 HTTP 调用约定](../app.md#http-api) · [Web 项目设置](../web.md#项目和-agent-目录) · [项目写入](../../../services/amadeusd/internal/app/project/service.go)

## 连接登记与就绪

启动时，`amadeusd` 在本机数据库中初始化本机用户 `local-user` 和执行身份 `local-node`。Runtime 在链路首条消息中提供执行身份、引擎探测结果和容量。`amadeusd` 核对本机执行身份并恢复执行记录，再让这条链路进入 `ready`。`/api/state` 在同一读事务中取得本机项目及当前目录准备状态、注册 Agent 和执行身份，从当前链路的内存登记补充 `nodes[].ready` 和引擎可用性。恰有一个本机执行身份时返回该 ID 为 `defaultNodeId`。 [本机身份](../../../services/amadeusd/internal/app/local.go) · [执行链路](../../../services/amadeusd/internal/app/execution.go) · [恢复未决执行](execution.md#断连与对账) · [消息目录](../execution-protocol.md#3-消息目录) · [Runtime 探测与登记](../amadeusd/engines.md#探测与登记) · [Agent 可用性](../agent-registration.md#注册如何进入执行)

CLI 通过 `/health` 确认本次启动的 Web 服务，Web 通过 `/api/state` 取得执行状态和执行身份。[CLI 启动与实例归属](../cli.md#启动与实例归属) · [Web 项目和 Agent 目录](../web.md#项目和-agent-目录)

链路关闭时，`amadeusd` 将已发出且仍占用执行位置、尚无终态的 Run 标记为待核实。服务下次启动时沿用持久身份，由 Runtime 报告仍可核实的事实。[断连与对账](execution.md#断连与对账)

## 项目目录准备

`amadeusd` 在发送 `project.prepare` 前持久标记为 preparing，再按原项目、执行身份和命令核对 `project.prepared`。结果、消息身份和待传记录的移除同事务提交。重放原结果时按原消息身份核对并清除对应待传记录。[目录准备协议](../execution-protocol.md#项目目录准备) · [项目目录事务](../../../services/amadeusd/internal/app/project/project_locations.go)

重试提交当前失败的 commandId。同一项目、执行身份和失败命令只创建一次后继尝试，重放返回当前尝试。修改目录配置会建立新尝试，仍为 queued 且尚未写入仓库路径的工作区改等新目录。已经准备的工作区继续使用原目录。目录就绪后，`amadeusd` 才能向 Runtime 发送关联的工作区准备命令。[Runtime 项目目录核对](../amadeusd/workspace.md#项目目录准备) · [Thread 工作区准备状态](workspace.md#请求与结果)

`amadeusd` 将用户配置的路径交给 Runtime。Runtime 按生效的 `execution.roots` 核对真实路径。首次发起 Work 时，Thread 工作区关联已选的目录准备命令。允许目录热重载会更新后续目录准备和执行接纳的校验范围。[节点配置与授权](../amadeusd/configuration.md#节点配置与授权)

## 接口

| 入口 | 行为 |
|---|---|
| `GET /api/projects` | 读取本机项目 |
| `POST /api/projects` | 以 `{name,path}` 创建项目并排队准备目录，返回 `201` 和项目记录 |
| `GET /api/projects/{id}/directory` | 读取当前本机目录和准备状态 |
| `PUT /api/projects/{id}/directory` | 以 `{path}` 保存本机目录，重复设置返回当前尝试 |
| `POST /api/projects/{id}/directory/retry` | 以 `{commandId}` 重试失败的目录准备 |
| `GET /api/state` | 读取项目及其 `directory`、注册 Agent、引擎可用性和执行状态。`defaultNodeId` 提供本机执行 ID，`nodes[].ready` 表示执行端登记完成 |

协作请求由服务注入本机身份。目录读取、保存、重试以及项目快照使用同一模型，包括配置路径、当前命令 ID、准备状态、就绪时的实际路径或失败信息。运行中的目录允许范围可以热更新。[本机 HTTP 调用约定](../app.md#http-api) · [CLI 同步本机授权](../cli.md#同步本机授权)
