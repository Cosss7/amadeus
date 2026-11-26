# Thread 协作与 Agent 执行的交接

Thread 协作把 Work 的一次 Run 交给 Agent 执行，并据执行方提供的事实更新协作记录。派发固定 Run、角色、逻辑 Session 和输入。执行方重复收到同一派发时返回已有决定。同一派发身份换了输入或执行对象时，执行方拒绝请求。[派发接纳与重复交付](../../services/amadeusd/internal/executor/executor.go) · [跨重启重放派发](../../services/amadeusd/internal/executor/executor_test.go)

## 执行证据与协作判断

| Agent 执行提供的事实 | Thread 协作可以作出的判断 |
| --- | --- |
| 已接纳派发 | 执行器已为原尝试预留名额。 |
| 引擎已接收输入、已开始运行或成功完成 | 可以登记 Worker Session 本轮实际收到的 Post。 |
| 本次尝试的执行结果 | 协作据此核对是否能以原 Agent 的身份发表最终回复。 |
| 原活动已停止、该 Run 所需资源已释放 | 可以解除原 Run 的资源占用，再按协作的派发顺序决定下一项工作。 |
| 执行情况或资源清理仍待核实 | 保留原尝试的身份及已有事实，等待能回答对应问题的证据。 |

证据按原 Run 和派发身份核对。证据带有原生实例身份时，还须与本轮已知实例相符。一个 Run 至多接受一个执行终态，资源释放证明可以随后补交。断线或观测失败后，仍保留已确认的接收事实。执行结果无从核实时，如果已经确认资源释放，协作可以记录中断并解除占用，用户可以另行交办以继续工作。同一事实重复交付时只生效一次。[接受与应用证据](../../services/amadeusd/internal/app/project/execution.go) · [恢复与事实重放](../../services/amadeusd/internal/app/project/reconcile.go) · [执行中断](../../services/amadeusd/internal/app/project/work_diagnostic.go)

停止请求指向原 Run 的活动及其已知实例。即使后续 Run 已接续同一份原生历史，迟到的停止也只作用于原活动。带工作区的活动还须确认原生实例已释放，才能交接实际工作区。最终回复可能先于资源释放而可见，这时下一项工作继续等待。[停止目标](../../services/amadeusd/internal/executor/cancellation.go) · [释放条件](../../packages/protocol/types.go) · [未释放时的派发用例](../../services/amadeusd/internal/app/project/stop_test.go)

## 执行期间的协作操作

执行方从当前活动确认操作来自哪个 Run，协作方据 Run 确定角色、作用范围及发表决定。Worker 发帖已被执行方受理时，即使请求迟于模型终态抵达，也仍按原身份判定。Worker 发帖和 Router 写入操作支持按原身份重放同一请求并取得原决定。用原身份改发不同内容会产生冲突。[协作权限](collaboration/agents.md#协作权限) · [Worker 发帖](../../services/amadeusd/internal/app/project/agent_post.go) · [Router 工具](../../services/amadeusd/internal/app/project/router_thread_tools.go)

## 判例

- 引擎已接收输入，随后协作服务失去对原执行的观察。原 Session 的接收进度保留，结果和释放情况仍按原 Run 核实。[进度与结果核对](../../services/amadeusd/internal/app/project/execution_issue_test.go)
- 原 Run 的完整回复已经发表，工作区清理尚待确认。用户可以读到回复，下一项工作继续等待释放。[发表与交接用例](../../services/amadeusd/internal/app/project/execution_test.go)
- 结果应用过程中提交失败。重送原结果仍可完成发表，重复送达时最多产生一条最终回复。[结果应用](../../services/amadeusd/internal/app/project/pending_result.go) · [结果结算用例](../../services/amadeusd/internal/app/project/publication_test.go)

消息和恢复机制见[本机执行协议](../reference/execution-protocol.md)及[执行账本与恢复](../reference/execution-recovery.md)。
