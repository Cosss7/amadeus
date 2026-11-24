# Runtime 执行生命周期

修改本机命令接纳、原生会话复用、停止、容量或故障恢复时读本文。`amadeusd` 决定 Work 是否可以派发与结算，Runtime 决定命令是否可以在本机执行，以及哪些已观察的事实足以释放本机占用。[工作派发与结算](../app/execution.md)

## 接纳与提交

Runtime 以 `commandId` 和命令内容去重。新命令经本机授权、剩余容量及工作区和会话占用检查后，将接纳决定和回执写入账本。入账事务提交后才记录本机占用、核实工作区、准备活动工具环境、创建或恢复引擎实例。应用侧在独占启动阶段用此顺序识别尚未接纳的 Run。已知的原生句柄随实例身份在提交前保存，首次提交后获得的句柄由适配器随执行事实提供。Runtime 将派发时冻结的输入原样交给 `Submit`。 [启动恢复](../app/execution.md#断连与对账) · [领取与派发](../app/execution.md#领取与派发) · [节点配置与授权](configuration.md#节点配置与授权) · [实际执行目录](workspace.md#执行与快照) · [活动发帖的工具环境](agent-post.md#活动作用域) · [接纳与提交实现](../../../services/amadeusd/internal/runtime/runtime.go)

正常派发和修正均使用 Dispatch，接续活动同时携带原生会话句柄。Runtime 根据实际配置和适配器能力决定是否复用原实例。 [执行消息目录](../execution-protocol.md#3-消息目录) · [引擎接纳契约](../engine-adapter-contract.md#3-身份与持久句柄)

首次无 Resume 的派发逐条核对同一逻辑 Session 的历史。来源及阶段明确证明尚未构造、没有开始、实例、句柄或结果且原派发也无 Resume 的拒绝，可以在故障修复后重试首次启动。一般工厂失败、Unknown 或较早已有真实历史仍要求恢复或核实。会话工厂、实例和原生历史的职责见 [引擎适配契约](../engine-adapter-contract.md#3-身份与持久句柄)。

Runtime 将明确未构造的 BeforeOpen 工厂错误回传为 engine_not_opened。构造后失败时保留已知的实例、句柄和停止证据。无工作区的活动可复用空闲实例，但需要原生句柄与配置匹配，并成功更换本机工具环境。实例既无法更新工具环境又不具备恢复能力时，Runtime 保留原实例并拒绝该输入。需要沿原句柄打开新实例时，先确认已有实例已被释放。[可选工具环境接口](../engine-adapter-contract.md#4-最小操作与可选能力) · [具体引擎的启动与恢复](engines.md)

## 持久执行与连接恢复

执行账本使用服务打开的本机 SQLite，和协作记录共用连接。Runtime 管理账本中的命令、待传记录、项目目录、工作区及活动发帖操作。 [本机数据与事务](../app.md#数据与事务) · [账本存储](../../../services/amadeusd/internal/runtime/journal.go)

首次回执、回执内容的更新和执行事件与账本同事务写入 outbox，应用侧在接收事务中移除待传记录。只涉及内部执行阶段、工作区关联、目标取消意图或终态与清理检查点时，Runtime 只更新账本。重启补传沿用待传记录的身份，重复命令可以用新的消息交接已保存回执。构造失败时也保存已知句柄和停止证明。 [应用侧处理与去重](../app/execution.md#接收执行事实) · [消息身份与重放](../execution-protocol.md#2-消息封装)

Runtime 将最终结果和引用原命令的待处理记录同事务保存，随后发送 `LocalResultReady`。应用侧读取原结果后，在发布事务中移除该记录。活动发帖请求由匹配的发布决定结束重传。 [最终结果通知](../execution-protocol.md#最终结果通知) · [应用侧发布](../app/execution.md#最终回复与工作结算) · [活动发帖的确认条件](agent-post.md#发布与重放)

进程内链路在服务启动时建立，任一端异常退出都会触发服务关闭。下次启动时，Runtime 补传待传消息和待处理的结果通知。应用侧通过进程内调用按命令 ID 批量读取账本和当前实例状态。`running` 需要本进程仍持有已开始、状态明确的实例，`queued` 需要本进程已接纳且尚处在打开会话前。已持久化的原结果保持其终态，无终态且无法核实的命令报告 `unknown`。启动时清理旧版待传对账包装，原账本和独立执行事实仍可恢复。 [重放与对账协议](../execution-protocol.md#5-重复断连与恢复规则) · [应用对账结果](../app/execution.md#断连与对账) · [Runtime 观察](../../../services/amadeusd/internal/runtime/observations.go)

## 终态、停止与容量释放

Runtime 先保存原生终态的 `ObservedResult` 检查点，再核实清理并保存取得的停止证据。在满足快照条件时采集工作区交付，随后在同一事务中提交最终 `Result`、待处理记录并清除原生终态检查点。保存重试时释放全局锁，重读账本并保留并发写入的可靠停止证明，复用已经完成的 `Close` 和快照。尚在采集的终态在本进程对账中保持待核实。重启时复用已提交的 `Result`。只有检查点时，Runtime 保留原终态和输出，有已就绪的工作区则同时标明交付未确认。 [终态采集](../../../services/amadeusd/internal/runtime/terminal.go) · [账本恢复](../../../services/amadeusd/internal/runtime/journal.go) · [工作区快照条件](workspace.md#执行与快照) · [工作结算](../app/execution.md#最终回复与工作结算)

原生终态可附带单轮停止证明。带工作区的活动还须确认工具工作负载和根实例已退出或不适用，且原实例不可继续使用，才能采集交付并释放占用。缺少该证明时，Runtime 保留原终态及本机容量和会话占用。终态提交后，Runtime 对仍持有的原实例在后台重试 `Close`，逐步延长重试间隔。证明实例已关闭后，Runtime 复核原命令和实例，用原 Run 的下一序号保存停止事实，提交成功后才释放占用。重启后，账本中缺少可靠实例关闭证明的工作区保留待确认占用，原终态照常恢复。 [后台清理与停止事实](../../../services/amadeusd/internal/runtime/cleanup.go)

### 执行停止

Runtime 独立持久保存 Cancel 命令和目标命令的取消意图，以原 Execution 和已知实例定位目标。构造会话期间收到取消会阻止后续提交输入。对已有实例，Runtime 可收集正在进行的清理证据。带工作区的停止调用 Close，并按实例关闭证据确认。无工作区的活动可按实际能力发起 turn 中断，缺少中断入口时调用 Close。同一实例上的关闭和中断串行处理，并发的同类请求共享结果。已证明实例关闭时复用该证明。旧取消只处理原活动和实例。

取消早于原 Dispatch 到达时，Runtime 保存意图，后续收到该 Dispatch 时跳过原生会话构造和输入。若取消带有 Runtime 未观察到的实例 ID，原命令记为 unknown 并保留占用。只有明确处于构造前且无已有恢复绑定或实例时，才可报告 SessionNotCreated。

获得可靠停止证据后，Runtime 同事务保存目标的 stopped 和 cleanup、取消命令与回执 outbox，然后释放本机执行容量。保存失败或证据不明时保持占用，重启时从账本恢复。没有原生终态也未证实停止时，取消回执保持待核实，并沿用原命令重试。独立取消回执可先于原 Result 回传，并为原 Work 的停止结算提供依据。[执行停止协议](../execution-protocol.md#执行停止) · [Work 停止与结算](../app/execution.md#单项取消与当前工作停止) · [Runtime 取消事务](../../../services/amadeusd/internal/runtime/cancellation.go)

工作区派发在前一活动释放后沿原生句柄打开新实例。已经开始采集的工作区先完成原结果。独立停止证明先放行时，迟到结果仍归原实例，交付记录说明工作区已交给后续活动。工作区路径和快照内容见 [Runtime 工作区与交付](workspace.md)。

不带工作区的 turn 取消会话可在中断后保留有限数量的空闲实例，后续输入继续使用原实例。配置变化、空闲实例已释放或工作区派发需要隔离旧采集时，使用原生句柄恢复新实例。关闭运行时与删除历史的区别见 [适配契约](../engine-adapter-contract.md#6-取消与资源释放)。

公共进程监管在 Windows 上先挂起创建引擎，加入带 kill-on-close 的 Job Object 后再恢复执行，使工具后代从启动起处于同一受管范围。停止后分别观察根进程与 Job 的活跃进程数。Unix 使用独立进程组并观察组退出。[进程监管](../../../services/amadeusd/internal/process/process.go)

## 服务退出

进程退出信号触发关闭。托管运行还接收私有控制管道中的 `stop`，管道关闭也触发退出。服务开始关闭时暂停工作派发，已经开始的派发数据库操作可以完成。Web 优雅关闭的等待窗口为 5 秒，超时后主动关闭。随后 Runtime 停止启动后台清理重试，协调仍在进行的关闭操作，停止本机活动并保存事实。 [CLI 停止与确认](../cli.md#停止与确认) · [暂停派发与处理事实](../app/execution.md#服务退出) · [服务退出实现](../../../services/amadeusd/local_daemon.go)

待存终态和关闭时新取得的清理证据使用独立于活动取消的保存预算。超出预算仍无法保存时，Runtime 返回 `ErrUnpersistedFacts`，服务以非零状态退出。进入关闭流程时若两端尚在运行，服务在本机活动收尾后最多等待 3 秒处理待传记录。随后取消链路，等待两端退出，再关闭共享数据库。仍待处理的记录留到下次启动。强制结束时，只有已经保存的检查点和可靠证据可用于恢复。 [链路生命周期与重放](../execution-protocol.md#5-重复断连与恢复规则) · [本机退出与补传](../../../services/amadeusd/internal/runtime/runtime.go) · [事实保存预算](../../../services/amadeusd/internal/runtime/terminal.go)
