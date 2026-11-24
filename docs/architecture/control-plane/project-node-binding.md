# 本机项目目录与执行端

控制面保存项目、目录准备进度和本机执行状态。执行管理核对项目实际路径并保存本机证据。[控制面公共约定](../control-plane.md) · [执行端项目目录准备](../amadeusd/workspace.md#项目目录准备)

## 状态归属

| 状态 | 所有者与存放位置 |
|---|---|
| 项目名称与创建身份 | 协作数据库的 `project` 记录 |
| 项目当前目录尝试、命令、状态、实际路径和结果消息 | 协作数据库的 `project_directory` 和 `project_directory_attempt` |
| 本机用户、执行身份和最近一次登记的信息 | 协作数据库的 `local_identity` 和 `node_identity` |
| 当前执行连接、连接代次和引擎可用性 | 控制面内存中的节点目录 |
| 项目真实路径和目录准备记录 | 执行账本 |
| 允许目录 | 本机配置的 `execution.roots` 和执行管理内存 |

## 保存项目

创建本地项目时，用户填写名称和已有本机目录的绝对路径。Web 从 `/api/state` 读取本机执行 ID 并随请求提交。控制面在保存项目的同一事务中登记首次目录准备。Web 可查看准备失败原因、修正目录，或使用当前失败命令重试。[项目写入](../../../services/amadeusd/internal/collaboration/project/service.go) · [Web 项目和 Agent 目录](../web.md#项目和-agent-目录)

## 连接登记与就绪

启动时，`amadeusd` 在协作库中初始化本机用户 `local-user` 和执行身份 `local-node`。进程内执行链路的第一条消息登记本机执行身份、引擎探测结果和容量。控制面校验登记后恢复待对账执行，建立当前连接并标为 ready。此状态独立于项目目录就绪和各引擎可用性。[本机身份](../../../services/amadeusd/internal/collaboration/local.go) · [执行链路](../../../services/amadeusd/internal/collaboration/execution.go) · [消息目录](../execution-protocol.md#3-消息目录) · [执行端探测与登记](../amadeusd/engines.md#探测与登记)

链路关闭时控制面将仍无终态的已派发工作标记为待核实。服务重启时沿用持久身份，并由执行端报告仍可核实的事实。[断连与对账](execution.md#断连与对账)

## 项目目录准备

控制面在发送 `project.prepare` 前持久标记为 preparing，再按原项目、执行身份和命令核对 `project.prepared`。结果及其消息身份保存后才发送确认。重放原结果可补发确认。[目录准备协议](../execution-protocol.md#项目目录准备) · [项目目录事务](../../../services/amadeusd/internal/collaboration/project/project_locations.go)

重试提交当前失败的 commandId。同一项目、执行身份和失败命令只创建一次后继尝试。修改配置可建立新尝试，先前已准备的工作区继续使用冻结的目录。目录就绪后才能发送 Thread 的工作区准备命令。[执行端目录核对](../amadeusd/workspace.md#项目目录准备) · [控制面工作区准备](workspace.md#请求与结果)

## 接口

| 入口 | 行为 |
|---|---|
| `GET /api/projects` | 读取本机项目 |
| `POST /api/projects` | 以 `{name,location:{nodeId,path,useExistingRepository:true}}` 创建使用已有目录的项目 |
| `GET /api/projects/{id}/locations` | 读取项目目录设置与状态 |
| `PUT /api/projects/{id}/locations/{nodeId}` | 以 `{path,useExistingRepository:true}` 保存本机目录，重复设置返回当前尝试 |
| `POST /api/projects/{id}/locations/{nodeId}/retry` | 以 `{commandId}` 重试失败的目录准备 |
| `GET /api/state` | 读取项目和执行状态，`defaultNodeId` 提供本机执行 ID |

协作请求由服务注入本机身份。运行中的目录允许范围可以热更新。[本机 HTTP 调用约定](../control-plane.md#http-api) · [CLI 同步本机授权](../cli.md#同步本机授权)
