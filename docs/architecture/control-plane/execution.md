# 控制面工作派发与结算

修改 Work 的领取、派发、事实接收、最终回复、停止或断线恢复时读本文。控制面决定何时派发，依据节点事实更新协作状态。节点负责本机接纳、会话实例和执行容量。[控制面公共约定](../control-plane.md) · [节点执行生命周期](../amadeusd/execution.md)

## 状态归属

| 持久记录 | 控制面维护的状态 |
|---|---|
| Work | 一次提及触发的工作，包含触发 Post、参与者、逻辑 Session、目标节点、Thread 内顺序及当前状态 |
| Run | 同一 Work 的一次执行尝试，包含冻结的 Dispatch、输入范围、原生实例关联、已观察事实、发布决定和资源占用 |
| Session | 参与者对应的逻辑会话，保存原生句柄、执行位置、会话可能已存在的标记和已确认的 Post 游标 |
| WorkStop | 对原 Run 的持久停止意图、独立 Cancel 命令及其确认进展 |
| 执行事实与消息记录 | 分别按事实身份和传输消息身份记录，用于核验重放及避免重复应用 |

Run 上的 `NodeHeld` 计入该节点的控制面派发配额。数据库保证同一 Thread 最多有一个持有 `ThreadHeld` 的 Run，该占用阻止其他 Work 开工。原生执行或清理尚未确定时可同时保留两者。执行资源已释放而回复仍需修正时，可以释放节点配额并保留 Thread 占用。[记录定义](../../../services/amadeusd/internal/collaboration/project/model.go) · [占用约束](../../../services/amadeusd/internal/collaboration/project/store.go)

## 领取与派发

[发布有效提及](thread-posts.md#thread-参与者与会话) 时，同事务创建 queued Work，并记录绑定注册的节点。领取要求 Thread 无占用，目标节点准备好了工作区，引擎可用且节点仍有派发配额。控制面按 Thread 内工作序号领取，可以跳过仍在离线节点排队的 Work。离线节点上线后，原 Work 可继续领取，仍受 Thread 占用限制。已经运行、修正或等待停止证据的 Work 按原 Run 的占用推进。引擎、模型和选项来自参与者关联的注册。[控制面工作区状态](workspace.md#对协作与派发的影响) · [节点连接与就绪](project-node-binding.md#连接登记与就绪) · [Agent 注册](../agent-registration.md)

`ClaimNextRun` 同事务保存 Run、稳定 Dispatch、节点和 Thread 占用，并将 Work 标为 dispatching。冻结输入包含触发 Post、领取时自 Session 游标之后的正式 Post、实际工作目录、活动发帖说明和可调用目标的类型、ID 与名字。被跳过的 Work 后续开工时可读取已发布的较晚 Work 回复。修正时还包含原发布错误。编码超过 4 MiB 时以 `input_too_large` 记录失败，该次尝试不占用节点或 Thread 配额，完整背景留在控制面。[活动发帖投影](thread-posts.md#agent-发帖)

发送前，`MarkRunDispatched` 核对仍持有节点配额且 Work 无停止意图，再持久标记已发送和 Session 可能已存在。进程在标记后的任意时刻中断，控制面均按原命令可能已抵达节点处理。节点用稳定命令身份和关联执行，独立核对本机授权、工作区和容量。[控制面派发事务](../../../services/amadeusd/internal/collaboration/project/execution.go) · [节点接纳与提交](../amadeusd/execution.md#接纳与提交) · [执行消息目录](../execution-protocol.md#3-消息目录)

## 接收执行事实

`AcceptExecutionFact` 核对认证节点、已发送的命令、完整 Execution 和实例，事务内保存事实、传输消息身份及受影响的业务状态，提交后发送 ack。事件和结果按节点、实例、序号去重，回执按内容去重。迟到的接受或开始事实可补齐原输入证据，保留已观察终态和待对账状态。清理证据按序号和证明强度更新。

Session 在收到真实句柄后绑定执行位置。输入的 accepted 回执、activity.started、completed 结果或有效的 running 对账可以确认输入，把 Post 游标推进到该 Run 冻结的范围。只观察到原生会话存在，例如收到可信的活动发帖请求，不代表原输入已获确认。可能已有原生会话但缺少可恢复句柄时，继续用原名字派发会以 `session_unavailable` 失败。

明确未构造且无实例的拒绝可以释放本次占用，例如容量不足、本机授权拒绝、工作区或工具环境失败及 `engine_not_opened`。只有无实例的 `capacity` 或 `node_shutdown` 自动回到 queued，原工作正在修正时继续等同一错误的修正。释放占用与撤销 Session 的可能存在标记分别核对。只有本次无原生证据、无 Resume、发送前无可能存在标记、当前无句柄、其他尝试没有存在证据且本次仍是最新尝试时，才可撤销标记。[事实与会话检查](../../../services/amadeusd/internal/collaboration/project/execution.go) · [接受与终态的协议语义](../execution-protocol.md#4-接受终态与取消)

## 最终回复与工作结算

completed 的原始 output 经原 Run 的[Agent 发帖规则](thread-posts.md#agent-发帖)校验并发布。原生终态、正式 Post 或拒绝决定、提及派生的 Work 都在事实事务中保存。成功时，Run 保存 `FinalPostID`，重放复用原发布。无完整最终输出时以 `missing_final_reply` 结算失败，事件文本和工具日志各自保留。

发布成功且仍缺少可靠停止证据时，Work 为 awaiting_post 并继续占用。证据落库后释放配额和 Thread 占用，Work 进入 completed，队首下一项可参与领取。引擎失败或取消会投影到 Work，资源清理待证实时继续保留占用。

正文校验拒绝时，发布操作回滚，Run 保存 `PublicationFailure`，Work 保存 `PendingFeedbackFor` 并进入 correcting。可靠停止证据释放节点占用后，下一次领取在原 Work、参与者和 Session 下建立新 Run、Activity 和命令，将 Thread 占用转交给新 Run，并带上当时的增量背景及原发布错误。修正沿用原 Work 的排队顺序。[最终发布与状态更新](../../../services/amadeusd/internal/collaboration/project/publication.go)

## 单项取消与当前工作停止

`CancelQueuedWork` 与领取使用同一事务，只取消仍为 queued 且没有节点或 Thread 占用的 Work。取消保留触发 Post、参与者和 Session。重复取消返回原状态。

用户操作通过 `POST /api/threads/{id}/works/{workId}/cancel` 或 `POST /api/threads/{id}/works/{workId}/stop` 提交空 JSON 对象。两个入口都检查项目成员关系、Work 是否属于当前 Thread 以及当前用户是否为发起人。

[移除项目成员](project-node-binding.md#项目成员)时，控制面在同一事务取消未发送的工作，并对已派发的在途工作保存停止请求。相关 Work 标记访问撤销，原节点可继续回传执行和停止证据。撤销后到达的 Agent 内容无法发布为正式 Post。

`StopWork` 对当前占用的 Work 保存 stopId 和 WorkStop，冻结原 Run、Execution、已知实例和独立 Cancel 命令。重复操作沿用该记录。尚未标记发送的 Run 可在控制面结算。已发送且缺少可靠停止证据时保留占用并进入 stopping。停止清除待修正标记并阻止后续领取或发送。

节点连接优先发送持久的停止请求，重连沿用原命令。控制面根据停止命令核对回执的原 Execution 和实例，事务内保存停止进展。可靠停止证据可先于原 Result 解除该 Run 的节点与 Thread 占用。取消回执不推进原输入的 Post 游标。迟到的真实 completed 仍按原 Run 发布最终 Post，发布成功时可将已停止的 Work 结算为 completed。后续 Run 的占用及投影使用各自的事实。

通过 `SessionNotCreated` 撤销本次派发的可能存在标记前，还要核对句柄、接纳、构造及历史存在证据。详情根据实际占用和停止记录提供 canStop，已发布 Post 和其他排队项保留。[控制面停止事务](../../../services/amadeusd/internal/collaboration/project/stop.go) · [Web 工作反馈](../web.md#工作区与工作反馈) · [执行停止协议](../execution-protocol.md#执行停止) · [节点停止与本机占用](../amadeusd/execution.md#执行停止)

## 断连与对账

当前认证连接断开后，已标记发送且仍无终态的占用 Run 进入待对账。接受证据与连接待对账标记分别保存。接管连接、标记断开、派发和应用快照按同一节点串行。新连接开始派发前，普通的未发送 Run 释放占用，Work 回到 queued，重新领取时刷新背景。未发送的修正保留 Thread 占用及原错误，停止意图优先结算。[控制面连接登记与就绪](project-node-binding.md#连接登记与就绪)

需要核实的已发送 Run 保留原命令、输入及未确认的占用，重连时向原节点查询。只有当前连接发出的有效轮次和未落后的序号可更新非终态。旧轮次仍可带回可校验的原 Result 或补齐真实句柄。缺失观察或 unknown 继续等待核实。每条连接最多保留八个查询身份，最近已应用的轮次保留以接收同轮分帧，窗口满时暂停发起新查询。

对账包装与内嵌事实在同一事务核验并保存，成功后才发送 ack。旧 Run 的迟到事实按原身份处理，Work 当前状态仍以它的最新 Run 为准。[控制面对账事务](../../../services/amadeusd/internal/collaboration/project/reconcile.go) · [连接查询与派发](../../../services/amadeusd/internal/collaboration/execution_runs.go) · [协议的重复与对账规则](../execution-protocol.md#5-重复断连与恢复规则) · [节点日志与连接恢复](../amadeusd/execution.md#持久执行与连接恢复)
