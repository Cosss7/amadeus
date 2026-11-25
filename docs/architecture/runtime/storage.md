# 执行账本与恢复

执行账本保存 Runtime 对本机执行已经确认的事实，包括接纳了哪条命令、取得了什么结果、哪些资源已经释放。这些记录跨服务重启保留。活的引擎实例属于运行中的进程，可接续的会话历史由引擎持有。[账本](../../../services/amadeusd/internal/runtime/journal.go) · [引擎适配器](engines.md)

## 持久记录与外部执行

Runtime 先持久登记接纳决定，再调用外部引擎。数据库事务覆盖不到引擎进程，因此即使账本中已有一条命令，也可能无法确定引擎是否收到了输入。模型终态和输出单独入账，采集文件快照中断时，已保存的模型结果仍可恢复。[命令接纳](../../../services/amadeusd/internal/runtime/runtime.go) · [终态持久化](../../../services/amadeusd/internal/runtime/terminal.go)

## 重启后的占用

Runtime 根据账本重建未决命令的占用，并按原身份补交尚未确认的执行事实。仅凭重启前的记录无法确认某个实例此刻仍在运行。原命令缺少释放证据时，对应名额和工作区继续保留，直到可以核实。[资源占用恢复](../../../services/amadeusd/internal/runtime/runtime.go) · [运行观察](../../../services/amadeusd/internal/runtime/observations.go) · [与协作服务的交付保证](../interfaces/execution.md#重放与恢复)
