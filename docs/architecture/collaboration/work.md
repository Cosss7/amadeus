# 工作与执行尝试

Work 是 Thread 中由一条 Post 交办的一项工作。协作服务保存它的发起人、承接工作的 Participant、逻辑 Session 和在 Thread 内的次序。[工作登记](../../../services/amadeusd/internal/app/project/thread.go)

## 工作与尝试

每次执行尝试用独立的 Run 表示。尚未开始的 Work 可以没有 Run，一项 Work 也可以先后有多个 Run。各次尝试分别固定本轮输入并保存结果。例如，修正最终回复会产生新的 Run，工作仍归属原发言和原 Participant。[Run 的建立与输入](../../../services/amadeusd/internal/app/project/execution.go) · [回复发布与修正](../../../services/amadeusd/internal/app/project/publication.go)

## 结果与占用

同一 Thread 同时至多由一个 Run 持有执行权，执行端的并发名额另行计算。协作服务据此安排讨论内的工作顺序，Runtime 按本机资源决定是否接纳派发。[Thread 占用约束](../../../services/amadeusd/internal/app/project/store.go) · [工作领取](../../../services/amadeusd/internal/app/project/execution.go)

同一 Run 至多发表一条最终回复。回复写入讨论历史和原实例释放工作区是两个独立的事实。前者由协作服务确认，后者由 Runtime 确认。回复已经可见时，原 Run 仍可能持有执行权，后续工作须等到资源可以交接。[结果结算](../../../services/amadeusd/internal/app/project/publication.go) · [接纳、结果与资源释放](../interfaces/execution.md#接纳结果与资源释放)

## 执行证据

Session 可以跨多次 Run 使用。协作服务记录原生会话的句柄，据此标识可接续的引擎历史。只有引擎已接受输入的证据，才能推进 Session 已读到的讨论位置。两类记录都须与原尝试匹配。[会话进度的确认](../../../services/amadeusd/internal/app/project/execution.go) · [重放与恢复](../interfaces/execution.md#重放与恢复)
