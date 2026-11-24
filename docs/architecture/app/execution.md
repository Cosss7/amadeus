# 工作派发与结算

`amadeusd` 决定何时派发，根据 Runtime 提交的事实更新协作状态。Runtime 负责本机接纳、会话实例和执行容量。[本机 HTTP 与存储](../app.md) · [Runtime 执行生命周期](../amadeusd/execution.md)

## 状态归属

| 持久记录 | 维护的状态 |
|---|---|
| Work | 一次提及触发的工作，包含触发 Post、参与者、逻辑 Session、目标节点、Thread 内顺序及当前状态 |
| Run | 同一 Work 的一次执行尝试，包含冻结的 Dispatch、输入范围、原生实例关联、已观察事实、发布决定和资源占用 |
| Session | 参与者对应的逻辑会话，保存原生句柄、执行位置、会话可能已存在的标记和已确认的 Post 游标 |
| WorkStop | 对原 Run 的持久停止意图、独立 Cancel 命令及其确认进展 |
| 执行事实与消息记录 | 事实身份与内容的 SHA-256 摘要，以及传输消息身份，用于核验重放及避免重复应用 |

Run 上的 `NodeHeld` 计入该节点的派发配额。数据库保证同一 Thread 最多有一个持有 `ThreadHeld` 的 Run，该占用阻止其他 Work 开工。原生执行或清理尚未确定时可同时保留两者。执行资源已释放而回复仍需修正时，可以释放节点配额并保留 Thread 占用。[记录定义](../../../services/amadeusd/internal/app/project/model.go) · [占用约束](../../../services/amadeusd/internal/app/project/store.go)

## 领取与派发

发布有效提及时，同事务创建 queued Work，并记录注册所绑定的执行身份。`amadeusd` 按 Thread 内工作序号领取。开工要求工作区就绪、引擎可用、仍有派发配额且 Thread 无其他占用。已经运行、修正或等待停止证据的 Work 按原 Run 的占用推进。引擎、模型和选项来自参与者关联的注册。[提及与 Work 创建](thread-posts.md#thread-参与者与会话) · [工作区准备状态](workspace.md#对协作与派发的影响) · [执行端就绪](project-node-binding.md#连接登记与就绪) · [注册配置如何进入执行](../agent-registration.md#注册如何进入执行)

`ClaimNextRun` 同事务保存 Run、稳定 Dispatch、节点和 Thread 占用，并将 Work 标为 dispatching。冻结输入包含触发 Post、领取时自 Session 游标之后的正式 Post、实际工作目录、活动发帖说明和可调用目标的类型、ID 与名字。修正时还包含原发布错误。`amadeusd` 检查完整 Dispatch 消息的编码大小。超过 4 MiB 时以 `input_too_large` 记录失败，该次尝试不占用节点或 Thread 配额，完整背景仍保存在 Thread 中。 [活动发帖投影](thread-posts.md#agent-发帖) · [消息编码预算](../execution-protocol.md#2-消息封装)

发送前，`MarkRunDispatched` 核对仍持有节点配额且 Work 无停止意图，再持久标记已发送和 Session 可能已存在。Runtime 按稳定命令身份和关联执行处理，独立核对本机授权、工作区和容量。Runtime 在构造会话和提交输入前写入命令账本。下次启动可据此判断某次发送是否停在接纳前。[派发事务](../../../services/amadeusd/internal/app/project/execution.go) · [Runtime 接纳与提交](../amadeusd/execution.md#接纳与提交) · [执行消息目录](../execution-protocol.md#3-消息目录)

## 接收执行事实

`amadeusd` 核对本机执行身份、已发送的命令、完整 Execution 和实例，并在同一事务中保存事实、消息身份及受影响的业务状态，移除回执和事件对应的待传记录。收到 `LocalResultReady` 时，`AcceptPendingResult` 从共享库读取 Runtime 已持久保存的最终结果，在应用结果的事务中移除该待处理记录。接收事务因存储错误回滚时，服务开始关闭并保留待传记录，重启后沿用原身份重试。 [普通事实事务](../../../services/amadeusd/internal/app/project/outbox.go) · [待处理结果](../../../services/amadeusd/internal/app/project/pending_result.go) · [结果通知契约](../execution-protocol.md#最终结果通知) · [执行账本和回传](../amadeusd/execution.md#持久执行与连接恢复) · [发布恢复验收](../../../tests/integration/fact-persistence.e2e.test.ts)

事件和结果按节点、实例、序号去重，回执按内容去重。迟到的接受或开始事实可补齐原输入证据，保留已观察终态和待对账状态。实例释放证明可以通过无序号的取消回执升级已有的活动停止证明。证据强度相同时按序号更新，迟到的较弱证据不覆盖已确认的释放。

Session 在收到真实句柄后绑定执行位置。输入的 accepted 回执、activity.started、completed 结果或有效的 running 对账可以确认输入，把 Post 游标推进到该 Run 冻结的范围。只观察到原生会话存在，例如收到可信的活动发帖请求，不代表原输入已获确认。可能已有原生会话但缺少可恢复句柄时，继续用原名字派发会以 `session_unavailable` 失败。

明确未构造且无实例的拒绝可以释放本次占用，例如容量不足、本机授权拒绝、工作区或工具环境失败及 `engine_not_opened`。只有无实例的 `capacity` 或 `node_shutdown` 自动回到 queued，原工作正在修正时继续等同一错误的修正。释放占用与撤销 Session 的可能存在标记分别核对。只有本次无原生证据、无 Resume、发送前无可能存在标记、当前无句柄、其他尝试没有存在证据且本次仍是最新尝试时，才可撤销标记。[事实与会话检查](../../../services/amadeusd/internal/app/project/execution.go) · [接受与终态的协议语义](../execution-protocol.md#4-接受终态与取消)

## 最终回复与工作结算

completed 的原始 output 经原 Run 的[Agent 发帖规则](thread-posts.md#agent-发帖)校验并发布。应用侧在同一事务中保存 Run 上的结果和发布决定，并清除结果通知关联的待处理记录。发布成功时，同一事务还保存正式 Post 及提及派生的 Work，Run 记录 `FinalPostID`，重放复用原发布。无完整最终输出时以 `missing_final_reply` 结算失败，事件文本和工具日志各自保留。 [结果通知契约](../execution-protocol.md#最终结果通知) · [Runtime 的终态与停止证据](../amadeusd/execution.md#终态停止与容量释放)

发布成功且仍缺少释放证据时，Work 为 awaiting_post 并继续占用。带工作区的 Run 须确认原生会话已不可用且根进程已退出或不适用，才释放节点配额和 Thread 占用。引擎失败或取消仍可先保存原终态；实例释放证明落库后，队首下一项可参与领取。 [活动停止与实例释放](../execution-protocol.md#执行停止)

正文校验拒绝时，发布操作回滚，Run 保存 `PublicationFailure`，Work 保存 `PendingFeedbackFor` 并进入 correcting。可靠停止证据释放节点占用后，下一次领取在原 Work、参与者和 Session 下建立新 Run、Activity 和命令，将 Thread 占用转交给新 Run，并带上当时的增量背景及原发布错误。修正沿用原 Work 的排队顺序。[最终发布与状态更新](../../../services/amadeusd/internal/app/project/publication.go)

## 单项取消与当前工作停止

`CancelQueuedWork` 和 `ClaimNextRun` 各自开启事务，SQLite 单连接串行处理。取消事务只修改仍为 queued 且没有节点或 Thread 占用的 Work。取消先提交时，后续领取会跳过该 Work。领取先提交时，取消会返回状态冲突。取消保留触发 Post、参与者和 Session，重复取消返回原状态。[取消事务](../../../services/amadeusd/internal/app/project/interruption.go) · [领取事务](../../../services/amadeusd/internal/app/project/execution.go)

用户操作通过 `POST /api/threads/{id}/works/{workId}/cancel` 或 `POST /api/threads/{id}/works/{workId}/stop` 提交空 JSON 对象。两个入口都检查 Work 是否属于当前 Thread，以及本机用户是否为发起人。

`StopWork` 对当前占用的 Work 保存 stopId 和 WorkStop，冻结原 Run、Execution、已知实例和独立 Cancel 命令。重复操作沿用该记录。尚未标记发送的 Run 可直接结算。运行期间，已发送且缺少可靠停止证据时保留占用并进入 stopping。启动恢复证明原命令未接纳时，也可直接结算已保存的停止意图。停止清除待修正标记并阻止后续领取或发送。

进程内链路优先发送持久的停止请求，重启时沿用原命令。`amadeusd` 根据停止命令核对回执的原 Execution 和实例，事务内保存停止进展。符合该 Run 释放条件的证明可先于原 Result 解除占用。带工作区且只证实本轮停止时，用户请求的停止仍待确认。取消回执不推进原输入的 Post 游标。

对有停止意图的 Run，应用执行事实时在同一事务中根据停止证据结算一次停止状态。若已有最终结果，先处理最终回复再结算。迟到的真实 completed 在最终回复发布成功后可以将已停止的 Work 结算为 completed。后续 Run 的占用及投影使用各自的事实。 [执行事实事务](../../../services/amadeusd/internal/app/project/execution.go) · [Runtime 停止证据](../amadeusd/execution.md#执行停止)

通过 `SessionNotCreated` 撤销本次派发的可能存在标记前，还要核对句柄、接纳、构造及历史存在证据。详情根据实际占用和停止记录提供 canStop，已发布 Post 和其他排队项保留。[停止事务](../../../services/amadeusd/internal/app/project/stop.go) · [Web 工作反馈](../web.md#工作区与工作反馈) · [执行停止协议](../execution-protocol.md#执行停止) · [Runtime 停止与本机占用](../amadeusd/execution.md#执行停止)

## 服务退出

服务退出先取消派发循环。已开始的派发数据库操作可以完成，新一轮派发和消息发送受取消信号约束。链路仍可用时，应用侧在 Runtime 收尾期间继续接收事实并处理待发布结果。服务等待链路两端退出后关闭共享数据库。 [派发循环](../../../services/amadeusd/internal/app/execution.go) · [Runtime 收尾](../amadeusd/execution.md#服务退出)

## 断连与对账

进程内链路任一端先于服务退出时，`amadeusd` 开始关闭。派发循环退出后，应用侧将已发出、仍占用节点且无终态的 Run 标为待对账。接受证据与待对账标记分别保存。 [本机执行端登记与就绪](project-node-binding.md#连接登记与就绪)

下次启动时，上一进程已释放数据库锁，当前派发尚未开始。应用侧在共享库按原 CommandID 检查 Runtime 命令。命令账本无对应记录且没有已观察的接纳、执行或停止事实时，原 Run 按未接纳处理，并在同一事务核对及撤销仅由它引入的 Session 可能存在标记。若已提交停止意图，结算原 Work。否则，普通 Work 返回 queued，修正 Work 保留 Thread 占用及原错误。重新领取时生成新 Run 和命令并刷新背景。旧 Run 保留冻结输入供核查。 [启动恢复事务](../../../services/amadeusd/internal/app/project/reconcile.go) · [原生命令的入账边界](../amadeusd/execution.md#接纳与提交) · [服务关闭实现](../../../services/amadeusd/local_daemon.go)

同一启动事务将仍占用节点、已发出且没有终态的 Run 标为待核实。它们保留原命令、输入及未确认的占用。派发循环需要对账时，把仍占用节点的已发出命令 ID 一次传给 Runtime，并在读取结束后处理这批观察。查询期间，链路继续接收并保存执行事实。缺失观察或 `unknown` 继续等待核实。

应用侧事务重读 Run 和 Work。只有未落后的序号可更新非终态，已保存的原停止意图继续决定 Work 的停止状态。较早的观察仍可补齐真实句柄，原 Result 继续按执行事实去重和发布。旧 Run 的迟到事实按原身份处理，Work 当前状态仍以它的最新 Run 为准。 [对账事务](../../../services/amadeusd/internal/app/project/reconcile.go) · [本机查询与派发](../../../services/amadeusd/internal/app/execution_runs.go) · [协议的重复与对账规则](../execution-protocol.md#5-重复断连与恢复规则) · [Runtime 账本与连接恢复](../amadeusd/execution.md#持久执行与连接恢复)
