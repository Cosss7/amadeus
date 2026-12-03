# Agent 执行

Agent 执行在用户授权的执行环境里接纳一次尝试，运行 Agent，并向协作层报告本轮关键阶段事实。当前本机版由 `packages/execution` 实现，通过并发 `Semaphore`、`WorkspaceManager` 与 `ProcessSupervisor` 管理在途活动、进程树隔离、实际工作区、2 MiB 文件交付快照与资源释放。[协作与执行的交接](../execution-handoff.md) · [US-001 执行工作并回复](../../vision.md#us-001) · [US-002 在原会话中接续](../../vision.md#us-002)

## 接纳与占用

接纳一轮执行需要目标驱动可用、目录在当前授权内且执行器并发 `Semaphore` 有空闲名额。同一 Thread、同一逻辑 Session 与同一工作区同时至多由一个未释放（`released_at IS NULL`）的 Run 占用，该不变量由 SQLite 部分唯一索引在数据库层强制保证。即使还有其他并发名额，清理尚未完成的活动仍会占用其 Thread、Session 和工作区。准备工作区独立于模型执行并发槽位，模型执行名额已满时其他 Thread 仍可准备工作区。[执行器实现](../../../packages/execution/src/executor.ts) · [Schema 约束](../../../packages/domain/src/db/schema.ts)

## 原生会话与活动

逻辑 Session 由协作模型维护。Agent 执行通过原生会话句柄（`native_session_id`）识别可接续的驱动历史，并在打开或接续原生会话后、发送首个输入前立即回调落盘。只有原 Run 停留在未建立原生会话的 `claimed` 阶段时，重启恢复才会重新排队原 Work；已经建好会话的历史是否支持跨重启接续取决于对应驱动（如 `dsh`、`codex` 持久化于磁盘，内置 `fake` 仅存内存）。[驱动抽象](../../../packages/execution/src/driver.ts) · [驱动实现](../../reference/drivers.md)

## 停止与释放

停止请求触发对应在途 Run 的 `stopSignal`，由 `ProcessSupervisor` 对 OS 级进程树执行强杀与退出确认（Windows 通过 `koffi` 调用 Job Object `TerminateJobObject` 并轮询 `ActiveProcesses === 0`；Unix 向 `-pgid` 发送信号并确认 `ESRCH`）。模型终态一经产生即优先落盘 `terminal_output`，随后再确认进程树清空、采集 2 MiB 交付快照并最终写入 `released_at` 归还名额与工作区。[进程树监管](../../../packages/execution/src/process-supervisor.ts) · [执行账本与恢复](../../reference/execution-recovery.md)

文件连续性、交付内容和采集条件见[执行工作区与文件交付](workspaces.md)。
