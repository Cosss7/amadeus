# Agent 身份与会话

| 概念 | 所属范围 | 再次提及时的含义 |
| --- | --- | --- |
| RegisteredAgent | 本机实例的 Worker 注册 | 按注册的驱动与配置创建一个新的 Worker 会话。 |
| ThreadAgent | 一条 Thread 中有唯一名字的 Worker | 将工作交回这个参与者，沿用它的逻辑 Session。 |
| RouterAgent（Christina） | 本机实例的项目协调 Agent | 在触发 Thread 所属 Project 中建立或接续当前的 Router Session。 |

逻辑 Session 表示可以接续的一段工作会话。两个 ThreadAgent 可以来自同一份注册，各自拥有独立 Session。同一 Thread 的 Worker 共用该 Thread 的工作区。Christina 的身份保持稳定，署名为 Christina，同一项目内的工作接续项目会话，其他项目使用各自的会话。[Worker 参与者与会话](../../../services/amadeusd/internal/app/project/thread_agents.go) · [Router 会话](../../../services/amadeusd/internal/app/project/router_agent.go)

## 注册与本机准备

本机实例保存一份适用于各项目的 Christina 执行配置，并可保存多份 Worker 注册。Worker 的注册名在本实例内唯一。新注册的 Worker 及新建或变更的 Christina 配置，须选择本次启动时探测通过、支持相应角色的驱动，再按该角色的规则选择模型和选项。驱动失去本机可用性后，已有配置仍可查看，并显示对应诊断。工作在执行器报告对应驱动可用后才具备派发条件。[本机探测与注册](../../reference/drivers.md) · [Worker 注册校验](../../../services/amadeusd/internal/app/project/service.go) · [工作领取](../../../services/amadeusd/internal/app/project/execution.go)

先完成 Christina 的注册，才能创建项目、变更项目目录、管理 Thread、发帖、重试工作区或取消和停止工作。已有项目与讨论可以预先查看，Worker 也可以先注册。[本机写入的准备条件](../../../services/amadeusd/internal/app/api.go)

每个 Router Session 在建立时绑定当时的执行配置。更改 Christina 的配置，要等各项目的 Router Work 都已结算并释放资源，包括为 Worker 准备首轮上下文的工作。普通 Worker 的工作可以继续。更改后，下一次工作在对应项目建立新的当前 Session，既有 Post、Work 和 Session 保留原有归属。重送当前已保存的配置仍可取得原配置，后续工作继续接续当前 Session。该重送在原驱动当前不可用时也成立。[Router 配置与会话](../../../services/amadeusd/internal/app/project/router_agent.go) · [独立注册与更换的场景](../../prd/implemented/2026-12-02-christina-execution-registration.md)

## 协作权限

协作模型按原 Run 确定 Agent 的角色、项目和触发 Thread。Router 和 Worker 都可以读取同项目的 Thread。Worker 可向自己的 Thread 发帖。Christina 可以在项目内创建、更新、关闭、重开 Thread，向开放的 Thread 发帖，以及编辑已发 Post 的正文。Agent 经这些协作工具发帖时，协作模型决定作者和目标。[讨论读取权限](../../../services/amadeusd/internal/app/project/thread_tool.go) · [Worker 发帖权限](../../../services/amadeusd/internal/app/project/agent_post.go) · [Router 操作权限](../../../services/amadeusd/internal/app/project/router_thread_tools.go)

Christina 发布首帖或回复时，可以显式选择一个提及目标。项目列表提供可交办的 RegisteredAgent，打开 Thread 可以取得该 Thread 的 ThreadAgent。选择 RegisteredAgent 建立新 Worker，选择目标 Thread 中的 ThreadAgent 接续原会话。发布和交办一起提交。[提及对象的读取](../../../services/amadeusd/internal/app/project/thread_tool.go) · [Christina 发帖与交办](../../../services/amadeusd/internal/app/project/router_thread_tools.go) · [执行期间的协作操作](../execution-handoff.md#执行期间的协作操作)

用户或 Worker 提及注册名后，Christina 在项目 Session 中为新 Worker 准备首轮上下文。准备工作可以读取讨论和提交选择，最终文本由协作服务收录为执行结果。Christina 自己发帖交办给新 Worker 时，可以直接附上选择。[首轮上下文准备](../../../services/amadeusd/internal/app/project/worker_preparation.go)
