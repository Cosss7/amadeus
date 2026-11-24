# Runtime

`amadeusd` 的 Runtime 准备项目目录和 Thread 工作区，接纳执行请求，并持久记录可核实的事实。`amadeusd` 根据这些事实更新 Thread、Post、Work 和逻辑 Session。 [架构入口](../architecture.md) · [本机 HTTP 与存储](../app.md)

## 状态归属

协作记录和执行账本位于同一个本机 SQLite 文件。应用侧更新协作表，Runtime 持久保存本机执行事实，双方通过共享数据库的待传队列保证执行事实可在重启后补传。 [本机存储](../app.md#数据与事务) · [工作派发与结算](../app/execution.md)

| 状态 | 存放位置 | 谁决定变化 |
|---|---|---|
| 允许目录、引擎启动配置和容量上限 | 本机配置，生效值在内存 | 本机操作者 |
| 允许目录热更新 | amadeusd 内存 | 服务按启动时的配置来源与覆盖项读取 |
| 服务退出请求 | amadeusd 内存 | 进程退出信号、托管控制管道或服务内部错误触发 |
| 项目目录、工作区、Git 基准提交、准备命令及结果 | 本机文件系统和执行账本 | Runtime 核实真实路径后准备或复用 |
| 命令接纳、原生句柄关联、执行结果、清理证明 | 执行账本 | Runtime 按命令、适配器回报及本机观察推进 |
| 待传执行事实和最终结果通知 | 执行账本的 `outbox` | Runtime 持久登记，应用侧在应用事实的事务中清除 |
| 活动发帖请求及发布决定的副本 | 执行账本 | Runtime 接纳操作，`amadeusd` 决定发布，Runtime 保存匹配结果 |
| 活跃命令占用、运行实例、发帖调用作用域 | Runtime 内存 | Runtime 维护，重启从持久证据重建未决命令占用 |
| 原生会话历史 | 引擎自己的持久目录 | 引擎写入，Runtime 使用真实原生句柄打开历史 |
| 注册配置、Thread 参与者、逻辑 Session 绑定、队列和正式 Post | 本机数据库的协作表 | `amadeusd` 执行业务事务和派发决策 |

`amadeusd` 领取 Work 时，将参与者 ID 放入 `execution.agentId`，将逻辑 Session ID 及已有原生句柄分别放入 `execution.sessionId` 和 `resume`，并从注册记录取出 Engine、Model 和 Options。Runtime 据此创建或恢复引擎实例，并回传观察到的句柄。[Agent 注册](../agent-registration.md) · [Thread 参与者与会话](../app/thread-posts.md#thread-参与者与会话)

## 内部结构

```mermaid
flowchart LR
  CLI["本机启动器"] -->|"启动配置、授权来源与停止"| Daemon
  subgraph Daemon["amadeusd"]
    RT["Runtime"]
    RT --> E["引擎工厂与会话实例"]
    G["本机发帖网关"] --> RT
  end
  RT <--> J[("本机 SQLite 中的执行账本")]
  RT --> W["项目目录与 Thread 工作区"]
  E --> P["引擎与工具进程"]
  P -->|"活动发帖"| G
```

CLI 托管时，配置交给服务入口，由服务打开本机数据库并启动 Web。服务重载允许目录并交给 Runtime，统一处理停止请求。 [CLI 启动](../cli.md#启动与实例归属) · [目录授权](configuration.md#节点配置与授权) · [服务退出](execution.md#服务退出) · [服务入口](../../../services/amadeusd/local_daemon.go)

Runtime 通过进程内链路提供本机执行身份、引擎探测结果和容量。`amadeusd` 收到已提交的项目目录与工作区证据后派发工作。重启时重新建立链路，根据协作表和执行账本恢复未决工作并核对持久事实。 [执行消息目录](../execution-protocol.md#3-消息目录) · [本机执行端就绪](../app/project-node-binding.md#连接登记与就绪) · [执行账本与连接恢复](execution.md#持久执行与连接恢复)

## 按任务阅读

| 维护任务 | 阅读入口 |
|---|---|
| 修改本机授权、启动配置或执行身份检查 | [本机启动配置与目录授权](configuration.md) |
| 修改命令接纳、原生会话创建与恢复、终态保存、停止或容量释放 | [执行生命周期](execution.md) |
| 修改目录准备、Git 路径核实或交付快照内容 | [工作区与交付](workspace.md) |
| 修改活动内的发帖凭据、幂等请求或工具反馈 | [活动发帖工具](agent-post.md) |
| 修改工厂、会话接口、能力或原生停止语义 | [引擎适配契约](../engine-adapter-contract.md) |
| 修改 fake 或 dsh 的配置、启动、原生事件和恢复行为 | [引擎接入](engines.md) |
