# 节点执行生命周期

修改本机命令接纳、原生会话复用、停止、容量或故障恢复时读本文。控制面决定 Work 是否可以派发与结算，节点决定命令是否可以在本机执行，以及哪些已观察的事实足以释放本机占用。[控制面工作派发与结算](../control-plane/execution.md)

## 接纳与提交

节点以 `commandId` 和命令内容去重。新命令经本机授权、剩余容量及工作区和会话占用检查后，将接纳决定和回执写入账本。接纳后记录本机占用，再核实工作区、准备活动工具环境、创建或恢复引擎实例。只有节点已经知道的原生句柄才会随实例身份在提交前保存，首次提交后获得的句柄由适配器随执行事实提供。节点将控制面冻结的输入原样交给 Submit。[控制面领取与派发](../control-plane/execution.md#领取与派发) · [节点配置与授权](configuration.md#节点配置与授权) · [接纳与提交](../../../services/amadeusd/internal/runtime/runtime.go)

控制面的正常派发和修正使用 Dispatch。节点收到协议的 Input 时，先核对目标 instanceId 对应当前逻辑 Session 的本机实例，再把输入与该实例的配置、原仓库、工作区和已知句柄组合成 Dispatch，沿正常接纳路径处理。是否复用原实例由实际配置和适配器能力决定。[执行消息目录](../execution-protocol.md#3-消息目录) · [Input 入口](../../../services/amadeusd/internal/runtime/cancellation.go)

首次无 Resume 的派发逐条核对同一逻辑 Session 的历史。来源及阶段明确证明尚未构造、没有开始、实例、句柄或结果且原派发也无 Resume 的拒绝，可以在故障修复后重试首次启动。一般工厂失败、Unknown 或较早已有真实历史仍要求恢复或核实。会话工厂、实例和原生历史的职责见 [引擎适配契约](../engine-adapter-contract.md#3-身份与持久句柄)。

## 持久执行与连接恢复

执行数据库与控制面库独立，以 AMAJ application_id 和 user_version=6 标识当前格式，保存 command、outbox、workspace、workspace_command 和 agent_post 记录，不提供旧库升级。独占文件锁防止多个 amadeusd 同时拥有同一份日志。

执行回执、事件和结果与账本同事务写入 outbox，收到控制面的持久确认后移除，命令账本继续用于去重。构造失败时也保存已知句柄和停止证明。重连补传保留原帧，重复命令可以用新的消息封装原回执。活动发帖请求由匹配的发布决定结束重传，规则见 [活动发帖工具](agent-post.md#发布与重放)。[消息封装](../execution-protocol.md#2-消息封装) · [节点账本](../../../services/amadeusd/internal/runtime/journal.go)

断连时继续保存执行事实，重连后补传。对账响应保留 requestId，分帧时保留原结果身份。running 需要本进程仍持有已开始、状态明确的实例，queued 需要本进程已接纳且尚处在打开会话前。服务重启后，仍无可靠结果或停止证据的未决命令保持占用并报告 unknown。查无记录也返回 unknown；对账不会再次提交输入。跨机器确认和重放规则见 [执行协议](../execution-protocol.md#5-重复断连与恢复规则)，快照如何应用见 [控制面断连与对账](../control-plane/execution.md#断连与对账)。

## 终态、停止与容量释放

采集流程依次保存原生终态的 ObservedResult 检查点、清理证据和最终事实。保存重试时释放全局锁、重读账本并保留并发写入的可靠停止证明，已完成的 Close 和快照只执行一次。尚未落盘的终态在本进程对账中保持待核实。重启遇到已保存的检查点时沿用原终态和输出，并标明未完成的交付。是否可以释放容量仍取决于持久停止证明。[终态采集](../../../services/amadeusd/internal/runtime/terminal.go)

### 执行停止

节点独立持久保存 Cancel 命令和目标命令的取消意图，以原 Execution 和已知实例定位目标。构造会话期间收到取消会阻止后续提交输入。节点只操作原活动和实例，旧取消无法中断新活动。

取消早于原 Dispatch 到达时，节点保存意图，后续收到该 Dispatch 时跳过原生会话构造和输入。若取消带有节点未观察到的实例 ID，原命令记为 unknown 并保留占用。只有明确处于构造前且无已有恢复绑定或实例时，才可报告 SessionNotCreated。

获得可靠停止证据后，节点同事务保存目标的 stopped 和 cleanup、取消命令与回执 outbox，然后释放本机执行容量。保存失败或证据不明时保持占用，重启时从账本恢复。独立取消回执可先于原 Result 回传，并为控制面提供核实原 Work 停止的依据。[执行停止协议](../execution-protocol.md#执行停止) · [控制面工作停止](../control-plane/execution.md#单项取消与当前工作停止) · [节点取消事务](../../../services/amadeusd/internal/runtime/cancellation.go)

工作区派发在前一活动释放后沿原生句柄打开新实例。已经开始采集的工作区先完成原结果。独立停止证明先放行时，迟到结果仍归原实例，交付记录说明工作区已交给后续活动。工作区路径和快照内容见 [节点工作区与交付](workspace.md)。

不带工作区的 turn 取消会话可在中断后保留有限数量的空闲实例，后续输入继续使用原实例。配置变化、空闲实例已释放或工作区派发需要隔离旧采集时，使用原生句柄恢复新实例。关闭运行时与删除历史的区别见 [适配契约](../engine-adapter-contract.md#6-取消与资源释放)。

公共进程监管在 Windows 上先挂起创建引擎，加入带 kill-on-close 的 Job Object 后再恢复执行，使工具后代从启动起处于同一受管范围。停止后分别观察根进程与 Job 的活跃进程数。Unix 使用独立进程组并观察组退出。[进程监管](../../../services/amadeusd/internal/process/process.go)

## 服务退出

退出时先停止本机活动、持久保存结果，在控制面连接仍可用时最多补传 3 秒；未确认的数据保留到重连。CLI 通过私有配置的 stopping 标志触发这一关闭流程。

待存终态和关闭时新取得的清理证据使用独立于活动取消的排空预算。保存超过预算仍失败时返回 ErrUnpersistedFacts，amadeusd 以非零状态退出；退出通知仍有界消费，避免引擎关闭因事件通道背压卡住。在途数据库操作仍受既有超时约束。已保存检查点继续通过日志恢复；任何终态记录尚未落盘前被强杀时保持 Unknown，不推定结果或重交原输入。
