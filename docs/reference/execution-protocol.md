# 本机执行协议

服务启动时将同一份驱动探测结果和并发上限交给执行器与协作服务。两者通过进程内链路提交派发、停止、执行证据与工具请求。业务语义和双方的决定权见[协作与执行的交接](../domain/execution-handoff.md)。[服务组装](../../services/amadeusd/daemon.go) · [消息定义](../../packages/protocol/messages.go) · [证据类型](../../packages/protocol/types.go)

## 命令与执行身份

执行器登记派发身份和请求内容，再通过适配器打开原生会话。重复收到相同派发时重发已记录的回执。身份相同而内容不同则拒绝。停止命令有独立身份，目标包含原 Run 及已知实例。匹配执行事实时，协作侧核对派发及实例身份。[命令接纳](../../services/amadeusd/internal/executor/executor.go) · [停止目标校验](../../services/amadeusd/internal/executor/cancellation.go) · [执行事实核对](../../services/amadeusd/internal/app/project/execution.go)

协作服务将 Worker 输入渲染为自然语言说明和 XML Post 区块。触发帖和上下文帖使用 `author_kind` 标记原作者是用户（`user`）还是 Agent（`agent`），使用 `author` 提供显示名。如果正文是已编辑的版本，区块还提供 `edited_by_kind` 和 `edited_by`。协作服务在派发前按最终文本检查 4 MiB 输入预算，执行器将冻结文本直接提交给驱动。Christina 在准备首轮上下文时，可根据 Thread 读取返回的 `revision`，使用 `prepare_worker_context` 为原交办提交选择。[输入预算](../../services/amadeusd/internal/app/project/execution.go) · [Worker 提示词](../../services/amadeusd/internal/app/project/worker_prompt.go) · [提交上下文选择](../../services/amadeusd/internal/app/project/router_thread_tools.go)

## 接纳、结果与资源释放

回执区分派发接纳和输入接收。驱动可以依据发送边界或原生协议证明输入未提交或未入队。原生会话创建、观测失败、执行终态和清理结果通过各自的证据传递。观测或清理错误带原命令、已知实例和对应阶段的诊断。[执行证据的保存](../../services/amadeusd/internal/executor/execution_evidence.go) · [诊断与状态展示](../../services/amadeusd/internal/app/project/work_diagnostic.go)

## 执行期间的协作工具

协作工具按当前派发身份执行。HTTP 工具请求由执行器检查活动凭证。Codex 适配器从 App Server 的 stdio 接收 Router 动态工具请求，核对原生 thread ID 和 turn ID，再调用执行器为本次 Run 提供的回调。HTTP 和 Codex 入口各自将工具参数解码为对应操作的 Go 类型。后续同进程调用携带该操作和执行身份，由协作服务核对权限并处理。[执行身份检查](../../services/amadeusd/internal/executor/thread_tool.go) · [操作类型](../../packages/protocol/thread_tool.go) · [Codex 动态工具](../../services/amadeusd/internal/adapter/internal/codex/router.go)

Thread 读取按发表顺序分页，用返回的最后序号接续读取。Worker 的新发帖请求需要活动仍在执行、实例已知且尚未收到停止请求。Router 写入由协作服务在同一 Run 内登记操作和结果。[Worker 发帖](../../services/amadeusd/internal/executor/agent_post.go) · [Router 写入与重放](../../services/amadeusd/internal/app/project/router_thread_tools.go)

## 重放与恢复

执行器把执行事实与其待交付记录一起保存。协作应用原事实与确认接收在同一次提交中生效；交付中断或提交失败后可以重送。重复使用事实身份并改变内容时，协作侧拒绝应用。终态之后仍可补交原实例的释放证明。[执行账本与恢复](execution-recovery.md) · [结果接收事务](../../services/amadeusd/internal/app/project/pending_result.go) · [事实去重](../../services/amadeusd/internal/app/project/reconcile.go)
