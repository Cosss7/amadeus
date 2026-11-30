# Agent 执行

Agent 执行在用户授权的执行环境里接纳一次尝试，运行 Agent，并说明本轮实际发生了什么。当前本机版由执行器实现，负责原生执行活动、实例、名额和实际工作区，提供输入接收、执行结果、文件交付和资源释放的证据。Thread 协作据此安排下一项工作或发表最终回复。[协作与执行的交接](../execution-handoff.md) · [US-001 执行工作并回复](../../vision.md#us-001) · [US-002 在原会话中接续](../../vision.md#us-002)

## 接纳与占用

接纳一轮执行需要目标引擎可用、目录在当前授权内且执行器有空闲名额。同一逻辑 Session 同时至多执行一轮输入，同一工作区同时至多由一次执行使用。即使本机还有其他名额，清理尚待确认的活动仍会占用它的 Session 和工作区。准备工作区有独立的完成条件，模型执行名额已满时，其他 Thread 仍可准备工作区。[接纳判断](../../../services/amadeusd/internal/executor/executor.go) · [清理未确认时的占用](../../../services/amadeusd/internal/executor/delivery_test.go) · [工作区准备与执行容量](../../../services/amadeusd/internal/executor/workspace_commands_test.go)

## 原生会话与活动

逻辑 Session 由协作模型维护。Agent 执行通过原生会话句柄识别可接续的引擎历史，并跟踪本轮实际活动及其所用实例。接续同一历史可以打开新的实例，实例和活动身份仍须核对。只有能确认原生会话尚未创建时，才可为原逻辑 Session 再尝试首次创建。历史是否支持跨重启接续取决于引擎和原历史仍否可用。[历史身份校验](../../../services/amadeusd/internal/adapter/adapter.go) · [首次创建失败的重试](../../../services/amadeusd/internal/executor/preconstruction_test.go) · [引擎实现](../../reference/engines.md)

## 停止与释放

Agent 执行按原活动和实例处理停止。无工作区的活动结束后，如果引擎确认已停止且实例可复用，执行器可以保留同一实例。带工作区的活动还要确认原实例已释放，才能交接工作区。释放证据需要保存成功后才归还名额。已取得的结果可以先行交付，后续清理仍针对原活动和实例。[实例清理](../../../services/amadeusd/internal/executor/cleanup.go) · [释放证据持久化](../../../services/amadeusd/internal/executor/cleanup_test.go) · [执行账本与恢复](../../reference/execution-recovery.md)

文件连续性、交付内容和采集条件见[执行工作区与文件交付](workspaces.md)。
