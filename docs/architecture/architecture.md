# Amadeus 架构

Amadeus 围绕 Thread 保存协作背景。`amadeusd` 提供本机 Web，管理项目、Thread、Post 和 Agent 注册，由进程内的 Runtime 管理工作区和执行。CLI 启动服务并协调退出，服务重载允许目录。

## 系统边界

```mermaid
flowchart LR
  Web["浏览器"]
  CLI["本机 CLI"]
  subgraph Daemon["amadeusd"]
    App["项目协作与派发"]
    RT["Runtime"]
    App <-->|"Go 消息与本机观察"| RT
  end
  Web <-->|"本机 HTTP"| App
  CLI -->|"启动、配置与停止"| Daemon
  App <--> DB[("本机 SQLite")]
  RT <--> DB
  RT --> Files["项目目录与 Thread 工作区"]
  RT <--> Engine["引擎及其原生历史"]
```

`amadeusd` 持有注册 Agent、项目、Thread/Post、参与者、逻辑 Session 和 Work。用户从已有本机目录建立项目。`amadeusd` 核对用户发帖时提交的显式提及目标，并解析 Agent 正文中的实际提及。有效提及随 Post 保存并排队，首次发起 Work 的事务还登记 Thread 工作区。Work 开工时，`amadeusd` 冻结本轮背景，通过进程内链路向 Runtime 发送含稳定命令、Run 和 Activity 身份的请求。Runtime 核对本机允许目录和工作区，用 Git worktree 或独立的 Thread 目录启动或恢复引擎会话。 [Thread 发帖与提及](app/thread-posts.md#thread-参与者与会话) · [Runtime](amadeusd/README.md)

引擎提供原生句柄和执行观察。Runtime 将执行事实登记到本机 SQLite 的待传队列。应用侧保存普通事实和更新业务状态时，在同一事务中移除对应的待传记录。Runtime 将最终结果和待处理记录一起写入本机 SQLite。应用侧收到通知后读取原结果，在保存发布决定的事务中清除待处理记录。释放派发配额与 Thread 占用时，应用侧核对停止证据。Runtime 持久保存可靠停止证据后释放本机执行容量。 [本机存储](app.md#数据与事务) · [结果通知](execution-protocol.md#最终结果通知) · [派发与结算](app/execution.md)

## 按任务阅读

| 维护任务 | 阅读入口 |
|---|---|
| 修改注册 Agent 的配置、名称或可用性 | [Agent 注册](agent-registration.md) |
| 修改 Thread 创建、Post 发布、提及或参与者绑定 | [Thread、Post 与参与者](app/thread-posts.md) |
| 修改本机项目目录、执行身份或连接就绪 | [本机项目目录与执行端](app/project-node-binding.md) |
| 修改工作区准备请求、结果或重试 | [Thread 工作区准备状态](app/workspace.md) |
| 修改本机 HTTP 或共享数据库约定 | [本机 HTTP 与存储](app.md) |
| 修改 Work 领取、派发、最终回复、停止或对账 | [工作派发与结算](app/execution.md) |
| 修改 Web 草稿、迟到响应、详情刷新或界面工作反馈 | [Web 协作状态](web.md) |
| 修改本机启动、实例记录、配置交接或停止确认 | [本机 CLI 与实例管理](cli.md) |
| 修改本机授权、工作区、运行实例、发帖工具或执行恢复 | [Runtime](amadeusd/README.md) |
| 修改进程内消息、身份关联、落盘或重启对账 | [执行协议](execution-protocol.md) |
| 修改 Runtime 与引擎之间的能力、会话操作或停止语义 | [引擎适配契约](engine-adapter-contract.md) |

从任务涉及的状态所有者开始阅读。跨越组件时沿相关的契约链接继续，例如修改 Git 工作区准备读 Runtime 的工作区文档，只有准备消息或结果含义变化时才继续读执行协议。

## 技术文档编写规则

本页提供系统边界和按任务阅读的入口。细节放在对应的主题文档中。按状态归属和生命周期划分主题，一个模块可以有多篇文档。切分后，读者应能用一篇主题文档理解该范围内的状态与行为，并沿链接找到跨边界交互的另一侧。

每篇主题文档应回答三个问题。

1. **它拥有什么状态？** 说明由谁持有和更新，哪些状态需要持久保存，哪些信息来自外部。
2. **什么输入或内部事件能改变状态？** 说明命令、消息、调用结果或内部事件在什么条件下触发变化，以及状态如何推进。
3. **变化会对外产生什么？** 说明它发出什么消息、调用谁、改动什么外部资源，以及这些动作向外界提供什么保证。

发送方写清产出条件、对外动作和能提供的证据。接收方在自己的文档中写清如何核对输入、何时更新状态及如何作出后续决定。跨边界共享的消息或调用语义在契约文档中统一定义，由双方链接引用。例如，Runtime 文档说明何时回传工作区准备结果，执行协议定义结果如何关联到准备命令，工作区准备状态文档说明 `amadeusd` 何时用结果更新当前尝试。

**有直接交互的模块，其技术文档必须双向链接。** 一侧介绍调用、消息、共享资源或状态交接时，链接到另一侧说明对应行为的文档或章节，另一侧也必须链接回来。链接放在说明交互的位置，并写明沿链接可以了解什么。新增或变更交互、移动或拆分文档时，同步检查并更新两侧链接。工作区准备的两个入口见 [Runtime 工作区与交付](amadeusd/workspace.md) 和 [Thread 工作区准备状态](app/workspace.md)。

## 其他阅读入口

产品目标与用户故事见 [产品愿景](../vision.md)。当前本地协作范围见 [单机 PRD](../prd/implemented/2026-11-24-local-first-deployment.md)，启动与配置见 [使用说明](../../README.md)。早期协作核心的实现范围见 [Thread 核心重构](../prd/implemented/2026-11-16-thread-core-refactor.md)。
