# Runtime

Runtime 管理本机执行资源，并向协作模块提供可以核实的执行证据。工作如何派发和结算由协作模块决定。本机命令的接纳及资源的交还由 Runtime 决定。[协作模块的工作模型](../collaboration/work.md#工作与尝试) · [执行接口](../interfaces/execution.md)

## 活动与容量

Runtime 持有活动占用的并发名额、逻辑会话关联的活引擎实例，以及项目目录绑定和工作区资源。名额归执行命令，实例归逻辑会话，工作区可以跨多轮执行复用。本机接纳同时受目录授权、引擎可用性和占用约束。Runtime 先持久保存接纳，再打开实例或提交输入。[接纳与资源关系](../../../services/amadeusd/internal/runtime/runtime.go) · [原生实例](engines.md) · [工作区](worktrees.md) · [执行账本](storage.md)

## 停止与工作区交接

终态和资源释放由不同证据确认。已运行的活动须先持久保存释放证明，再归还并发名额。带工作区的执行还须证实原生实例与工具负载已经释放。已经有执行结果但释放尚待核实的活动继续占用资源。[资源释放判定](../../../packages/protocol/types.go) · [终态与释放测试](../../../services/amadeusd/internal/runtime/delivery_test.go) · [协作侧结果与占用](../collaboration/work.md#结果与占用)
