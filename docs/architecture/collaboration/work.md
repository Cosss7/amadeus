# 工作与执行尝试

Work 表示一条 Post 交办的工作，记录其发起人、承接的 ThreadAgent 和逻辑 Session。Run 表示执行这项工作的一次尝试。一项刚交办的 Work 可以仍在排队，没有 Run。同一项 Work 也可以先后有多个 Run。[工作登记](../../../services/amadeusd/internal/app/project/thread.go) · [尝试的建立](../../../services/amadeusd/internal/app/project/execution.go)

## 工作与尝试

一项 Work 要在所属 Thread 的工作区就绪、执行端有并发名额且报告所选引擎可用时才能派发。同一 Thread 同时至多由一个 Run 持有执行权。在同一执行端，排队的 Work 按其在 Thread 内的交办次序领取。[工作领取](../../../services/amadeusd/internal/app/project/execution.go) · [Thread 执行权约束](../../../services/amadeusd/internal/app/project/store.go)

协作服务在领取工作时为该 Run 固定输入，包括交办工作的原 Post、Session 尚未确认收到的讨论和本轮可提及的对象。排队期间发表的补充说明可以进入本轮输入，领取之后发表的新 Post 留给后续尝试。收到迟到的执行事实时，协作服务按原 Run 核对、记录。只有这项 Work 最近的一次尝试可以更新它当前的执行进度。[输入与进度判断](../../../services/amadeusd/internal/app/project/execution.go) · [旧 Run 的迟到事实](../../../services/amadeusd/internal/app/project/reconcile_test.go)

## 结果与占用

每个 Run 至多发表一条最终回复。引擎报告完成后，协作服务校验完整回复，再以原 ThreadAgent 的身份将它写入讨论。若回复中的提及无法发表，协作服务记录原因。可以继续修正时，原 Work 用新的 Run 接续会话，向 Agent 提供上一次的校验错误。Thread 的执行权优先交给这次修正，排在后面的工作继续等待。[结果结算](../../../services/amadeusd/internal/app/project/publication.go) · [发布失败后的修正](../../../services/amadeusd/internal/app/project/publication_test.go)

协作服务确认最终回复已发表，Runtime 确认原执行已经释放资源。这两件事可以分别成立。回复已经可见时，原 Run 仍可能占用工作区，调度器须等到原执行释放资源才可交接给下一个 Run。[回复已发表但仍有占用的情形](../../../services/amadeusd/internal/app/project/execution_test.go) · [资源释放的执行契约](../interfaces/execution.md)

## 执行证据

协作服务为 Session 保存指向引擎原生历史的句柄，并记录引擎已接受的讨论背景覆盖到哪一条 Post。引擎打开会话时就可能报告句柄。只有确认本轮输入已被接受，协作服务才将讨论进度推进到本轮输入的末尾。若原生历史可能已存在，却缺少可恢复的句柄，要求接续该 Session 的 Work 会失败。[会话与执行事实的核对](../../../services/amadeusd/internal/app/project/execution.go) · [会话接续与讨论进度](../../../services/amadeusd/internal/app/project/execution_test.go)

## 取消与停止

Work 的发起人可以取消仍在排队且没有占用执行资源的工作。若调度器已领取该 Work，停止请求针对它当前占用资源的 Run。协作服务记录停止意图，阻止该 Work 再次派发或开始回复修正。尚未发送的尝试可直接收回，已经运行的尝试要等原执行的资源释放得到确认。停止与完成相遇时，已产生且通过校验的最终回复仍可发表。[取消排队工作](../../../services/amadeusd/internal/app/project/interruption.go) · [停止判定](../../../services/amadeusd/internal/app/project/stop.go) · [停止与结果的先后顺序](../../../services/amadeusd/internal/app/project/stop_test.go)
