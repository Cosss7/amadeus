# 执行账本与恢复

执行账本保留 Runtime 对原命令的接纳决定、观察到的执行结果和资源释放证据。协作服务据此补收事实，Runtime 据此恢复占用。活的引擎实例属于正在运行的服务进程，能够跨实例接续的历史由引擎持有。[执行记录](../../../services/amadeusd/internal/runtime/journal.go) · [引擎适配器](engines.md)

## 持久记录与外部执行

Runtime 先持久登记派发，再打开引擎，并在提交输入前保存原生实例的身份。记录写入失败时可以重试保存，重复派发也能认出同一命令。若服务在接纳后中断，恢复时仍无法确认输入是否已提交，Runtime 保留原有占用并报告待核实。[派发与提交](../../../services/amadeusd/internal/runtime/runtime.go) · [实例身份持久化的用例](../../../services/amadeusd/internal/runtime/identity_persistence_test.go) · [命令重放的用例](../../../services/amadeusd/internal/runtime/runtime_test.go)

重启恢复按最后一个持久阶段判断输入。当账本尚未进入引擎准备阶段，Runtime 可以证明原命令没有启动实例或提交输入，并归还预留名额。准备阶段已开始时，释放仍取决于已有证明。已经收到的提交回执和原始诊断保存在账本里，重启产生自己的诊断。[账本恢复](../../../services/amadeusd/internal/runtime/journal.go) · [重启前未开始构造的用例](../../../services/amadeusd/internal/runtime/runtime_test.go)

收到模型终态后，Runtime 先保存本轮结果，再完成资源清理和文件交付。如果服务在采集快照时重启，仍可交付已保存的原始输出，并注明文件采集未完成。[终态保存](../../../services/amadeusd/internal/runtime/terminal.go) · [文件采集中断的恢复用例](../../../services/amadeusd/internal/runtime/delivery_test.go)

## 重启后的占用

Runtime 根据已保存的结果和释放证据重建未决命令的占用。要报告活动仍在运行，还须在本进程中找到与原执行匹配的活实例。缺少当前观察时保留待核实状态，并按原身份补交已确认的事实。[占用恢复](../../../services/amadeusd/internal/runtime/runtime.go) · [运行观察](../../../services/amadeusd/internal/runtime/observations.go) · [执行契约](../interfaces/execution.md#重放与恢复)

本机服务重启后，协作服务在已取得持久记录的独占权、尚未派发新工作时核对原命令。若执行账本里没有该命令，协作侧也没有回执、原生活动或停止回执等相反证据，则可确认当时没有接纳这次派发，解除先前占用。仍需执行的 Work 可以排队并建立新的 Run。运行中一次查询缺少观察时，原 Run 继续等待核实。[派发前恢复](../../../services/amadeusd/internal/app/execution_runs.go) · [未接纳命令的判断](../../../services/amadeusd/internal/app/project/reconcile.go) · [未派发与已观察实例的恢复用例](../../../services/amadeusd/internal/app/project/reconcile_test.go)
