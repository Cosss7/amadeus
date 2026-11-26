# 协作服务与 Runtime 的执行契约

协作服务决定为哪项 Work 建立 Run、由哪个 Run 持有触发 Thread 和逻辑 Session 的执行权，以及哪些内容可以成为正式 Post。Runtime 决定本机是否接纳派发，并报告引擎执行和资源占用。双方通过 Run 将这些决定关联到同一次尝试。 [工作与执行尝试](../collaboration/work.md) · [Runtime](../runtime/README.md)

## 命令与执行身份

一次派发为一个 Run 固定执行端、Agent 角色、逻辑 Session 和本轮输入。Runtime 登记派发后，再次收到相同命令时返回已记录的回执。同一命令身份对应不同输入或执行对象时，Runtime 拒绝此次交付。 [命令接纳](../../../services/amadeusd/internal/runtime/runtime.go) · [跨重启重放派发](../../../services/amadeusd/internal/runtime/runtime_test.go)

执行事实必须归属原派发。事实带有实例身份时，双方还需核对它与本轮已知的原生实例是否一致。停止有独立的命令身份，目标是原 Run 的活动及其已知实例。即使后续 Run 接续了同一份引擎历史，迟到的停止请求也只对原活动有效。[执行事实核对](../../../services/amadeusd/internal/app/project/execution.go) · [停止目标核对](../../../services/amadeusd/internal/runtime/cancellation.go)

## 接纳、结果与资源释放

Runtime 接纳命令表示已为本轮预留本机执行资源。协作服务要有引擎已接收输入的证据，才能推进 Session 已读到的讨论位置。引擎确认接收、活动已经开始、执行成功完成，都能提供这项证据。每个 Run 至多有一个终态，协作服务根据终态和发布规则决定是否写入最终回复。[执行事实与会话进度](../../../services/amadeusd/internal/app/project/execution.go) · [最终回复的发布判断](../../../services/amadeusd/internal/app/project/publication.go)

回执记录派发接纳和输入接收。驱动可以依据发送边界或原生协议确认本轮输入未提交或未入队。会话创建、观测失败和清理结果分别需要各自的证据。连接断开后已确认的输入接收仍然成立，匹配原命令和实例的迟到回执或终态可以补交。[共享消息](../../../packages/protocol/messages.go) · [Runtime 保存证据](../../../services/amadeusd/internal/runtime/execution_evidence.go)

收到停止请求后，Runtime 须核实目标活动和工具负载都已停止。带工作区的 Run 还须确认原生实例已释放，协作服务才能将工作区交给下一项工作。因此，Thread 中已经可见最终回复时，原 Run 仍可能持有执行权。[停止与释放的判定](../../../packages/protocol/types.go) · [结果已到达而清理仍待确认的用例](../../../services/amadeusd/internal/runtime/delivery_test.go)

观测或清理出错时，Runtime 交付独立诊断，按原 Run 和已知实例核对。结果不可取得但确认资源已释放时，协作服务记录执行中断并解除占用。继续执行需要新的明确交办。原输入的接收待核实期间保留原命令身份。[诊断与状态投影](../../../services/amadeusd/internal/app/project/work_diagnostic.go) · [按原活动停止](../../../services/amadeusd/internal/runtime/cancellation.go)

## 执行期间的协作工具

Agent 可以在执行期间读取 Thread。Runtime 用活动凭证确定原派发并核对活动仍在执行。协作服务从 Run 判断可读取的项目。读取工具按发表顺序返回讨论页，调用方可以按返回的序号接续读取。 [Runtime 受理读取](../../../services/amadeusd/internal/runtime/thread_tool.go) · [协作服务读取授权](../../../services/amadeusd/internal/app/project/thread_tool.go)

Worker 可以在执行期间请求发表 Post。Runtime 在原活动尚在执行、已有实例且尚未请求停止时受理新请求，记录它的来源和正文。协作服务根据原 Run 确定作者、Thread 和发布决定。已受理的请求即使晚于模型终态送达，仍按原身份处理。重试同一次操作会取得同一发布决定，用原操作身份更换正文会产生冲突。 [Runtime 受理发帖](../../../services/amadeusd/internal/runtime/agent_post.go) · [协作服务判定发布](../../../services/amadeusd/internal/app/project/agent_post.go)

Router 的项目协作工具也使用当前活动身份。运行中的 Router 可以创建 Thread、更新标题与标签、关闭和重开、发布带结构化提及的 Post，以及编辑已发 Post 的正文。服务在同一 Run 内按操作身份登记请求和结果，重放相同请求取回原决定。复用操作身份更换参数时，服务拒绝请求。Router 关闭触发 Thread 时同时提交最终回复，接到后续执行终态时按原最终 Post 归属结算。 [Router 写入与重放](../../../services/amadeusd/internal/app/project/router_thread_tools.go) · [执行结果结算](../../../services/amadeusd/internal/app/project/publication.go)

## 重放与恢复

Runtime 把执行事实及其待交付记录一同保存。协作服务将事实应用到原 Run，并在同一次提交中确认接收。交付中断后可以重送，同一事实只生效一次。重复使用同一事实身份却改变内容时，协作服务拒绝应用。终态之后仍可以补交原实例的释放证明。[执行账本](../runtime/storage.md) · [结果接收](../../../services/amadeusd/internal/app/project/pending_result.go) · [事实去重与核实](../../../services/amadeusd/internal/app/project/reconcile.go)
