# Runtime

Runtime 持有本机的引擎实例、执行名额和工作区。协作服务派发 Run、查询未决执行或要求停止时，Runtime 负责核实可以动用哪些资源，以及实际发生了什么。[执行契约](../interfaces/execution.md) · [引擎适配器](engines.md)

## 活动与容量

接纳一轮执行需要目标引擎可用、项目目录获准使用，并有空闲的执行名额。同一逻辑 Session 同时至多执行一轮输入，同一工作区同时至多由一次执行使用。即使本机还有其他名额，尚在运行或清理待确认的活动仍占用自己的 Session 和工作区。[接纳判断](../../../services/amadeusd/internal/runtime/runtime.go) · [清理未确认时的占用](../../../services/amadeusd/internal/runtime/delivery_test.go)

准备工作区是独立的操作。工作区就绪表示已为 Thread 核实实际目录。本机的模型执行名额已满时，其他 Thread 仍可以准备工作区。[本机工作区](worktrees.md) · [准备工作区与执行容量的用例](../../../services/amadeusd/internal/runtime/workspace_commands_test.go)

## 停止与工作区交接

Runtime 针对原活动及其实例执行中断或关闭。没有使用工作区的活动中断后，若引擎确认活动已停且实例可复用，Runtime 可以为该 Session 保留实例。要交接工作区，还需确认原实例已释放。Runtime 将足以归还资源的证据持久保存后才归还名额。清理尚待核实时，后续尝试仍针对原实例，已保存的模型结果可以独立交付。[实例清理](../../../services/amadeusd/internal/runtime/cleanup.go) · [释放证据持久化的用例](../../../services/amadeusd/internal/runtime/cleanup_test.go) · [执行账本与恢复](storage.md)
