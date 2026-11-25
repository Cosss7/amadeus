# 协作模块与 Runtime 的执行接口

协作模块拥有 Work、每次尝试的输入和正式回复。Runtime 拥有承载活动的本机实例与工作区，负责报告它实际观察到的执行结果和资源占用。[协作模块](../collaboration/work.md) · [Runtime](../runtime/README.md)

## 命令与执行身份

一次派发绑定一次 Run、一个 Participant 的逻辑会话和本轮冻结的输入。Runtime 把回执和结果关联到原命令、原执行及已知实例。停止是针对原执行的独立命令。即使后续执行恢复了同一份引擎历史，其实例也可能已经更换，迟到的结果或停止证明仍属于原执行。[派发与事实核对](../../../services/amadeusd/internal/app/project/execution.go) · [停止目标核对](../../../services/amadeusd/internal/runtime/cancellation.go)

## 接纳、结果与资源释放

Runtime 接纳命令、引擎接受输入、活动结束分别需要对应的证据。模型终态给出本轮结果，是否据此发表正式 Post 由协作模块决定。即使已有终态，交接工作区仍需 Runtime 证明原实例及其工作负载已释放。[终态与清理](../../../services/amadeusd/internal/runtime/terminal.go) · [停止与释放的判定](../../../packages/protocol/types.go)

## 重放与恢复

Runtime 在提交模型输入前登记原命令，重复交付相同命令只返回已有回执。执行事实及其待传记录一起持久化，协作模块在应用事实的事务中确认接收。连接中断后，两端可以补传证据、核对原命令。提交或停止仍无法确认时，对应的尝试保留为待核实。[Runtime 执行账本](../runtime/storage.md) · [接收事务](../../../services/amadeusd/internal/app/project/outbox.go) · [结果确认](../../../services/amadeusd/internal/app/project/pending_result.go)
