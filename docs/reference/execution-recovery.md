# 执行账本与恢复

Amadeus 采用**单账本 `runs` + 确定性启动自愈恢复**模型，移除了旧版双账本（`execution_run` / `executor.command`）、进程内 outbox 重放与“重启后待核实（limbo）”阻塞状态。全系统所有在途与历史执行均记录于本机 SQLite 的 `runs` 表中。[架构决策记录](../../.agents/notes/implemented/architecture/2026-12-02-effect-v4-rewrite.md) · [Schema 定义](../../packages/domain/src/db/schema.ts)

## 单账本与数据库独占不变量

`runs` 表通过三条 SQLite 部分唯一索引在底层强制执行独占约束，杜绝并发交接：

- `runs_active_thread`: `UNIQUE (thread_id) WHERE released_at IS NULL`
- `runs_active_session`: `UNIQUE (session_id) WHERE released_at IS NULL`
- `runs_active_workspace`: `UNIQUE (workspace_id) WHERE workspace_id IS NOT NULL AND released_at IS NULL`

每次 Run 只持久化三个决定正确性的最小关键事实：`native_session_id`（打开会话后、发输入前落盘）、`session_delivered_posts`（输入被接收时落盘）和 `terminal_output`（收到模型终态后、清理前落盘）。正常结束时，模型终态可先发布为正式 Post，待 `ProcessSupervisor` 确认进程树退出后再写入 `released_at`；若停机超时中断时尚未确认进程树清空，调度器仅收敛 Run/Work 状态而保持 `runs.released_at = NULL`，确保独占锁不提前释放并交由下次启动自愈恢复核验清理（运行期偶发异常则由后台协程等待进程树清空后再写 `released_at`，且已终态等待清理的 Run 不再占用全局 `Executor.maxConcurrent` 并发名额）。[执行器实现](../../packages/execution/src/executor.ts) · [调度器实现](../../packages/domain/src/scheduler.ts)

## OS 级进程树隔离（`ProcessSupervisor`）

所有外部驱动子进程（`dsh`、`codex`）及 Git 子进程均由 `ProcessSupervisor` 托管（[process-supervisor.ts](../../packages/execution/src/process-supervisor.ts)）：

- **Windows（`win32`）**：按需动态加载 `koffi` 绑定 `kernel32.dll` Job Object API（[win32-job.ts](../../packages/execution/src/win32-job.ts)），在子进程创建后、发送首个输入前绑定 Job Object 并开启 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`。停止时调用 `TerminateJobObject` 并轮询 `QueryInformationJobObject` 直到 `ActiveProcesses === 0`，句柄随 Effect `Scope` 关闭释放；即使守护进程崩溃，操作系统也会自动终止整个子孙进程树。
- **Unix（macOS / Linux）**：以 `detached: true` 创建独立进程组，并将 `os_pgid` 连同宿主机 `os_boot_id`（Linux `/proc/sys/kernel/random/boot_id` / macOS `kern.bootsessionuuid`）及组长进程启动时间 `os_pgid_start_time` 一并持久化至 `runs` 表。停止时向 `-pgid` 发送 `SIGTERM` 并在宽限期后升级 `SIGKILL`，轮询 `process.kill(-pgid, 0)` 返回 `ESRCH` 确认进程树清空；`Executor`、`Scheduler` 与 `runStartupRecovery` 在确认全部被跟踪进程树清空前绝不提前写入 `released_at`。

[进程树测试](../../packages/execution/src/process-supervisor.test.ts)

## 确定性启动自愈恢复

每次守护进程取得数据库排他锁后、监听 HTTP 与启动调度器前，同步执行幂等的 `runStartupRecovery`（[recovery.ts](../../packages/domain/src/recovery.ts)），将所有历史未释放 Run（含停机超时因未确认清空进程树而保留 `released_at = NULL` 的 Run）与中断准备任务确定性收敛至干净状态：

1. **Unix 孤儿进程组核验兜底**：扫描 `released_at IS NULL AND os_pgid IS NOT NULL` 的行，调用 `ProcessSupervisor.reapOrphanProcessGroup({ pgid, bootId, startTime })`，先核对宿主机 `boot_id` 一致并排除当前进程、父进程及自身进程组；当组长进程仍存活时核对其启动时间严格匹配 `os_pgid_start_time`，当组长进程已先行退出但同 `pgid` 下仍有孤儿子孙进程存活（无组长孤儿进程组）时核验组内成员归属与启动时间安全无误后向 `-pgid` 发送终止信号并确认清空、计入 `reapedProcessGroups`，无法核验或跨系统重启时绝不盲发信号（Windows 由 `KILL_ON_JOB_CLOSE` 保障）。若同次启动下的已核验孤儿进程组处于内核不可杀 `D` 状态而超时（`terminate_failed`），恢复流程只收敛 `runs.status` 与 `works.state` 而继续保留 `released_at = NULL`，避免并发污染工作区；对停机前已收敛为终态、仅因等待进程树清空而保留 `released_at = NULL` 的 Run，核验清空后直接补写 `released_at` 而不覆盖既有 `works.state`。
2. **已落盘终态幂等补发（Case A / Case B）**：若未释放 Run 已有 `terminal_output`：
   - 若 `published_post_id IS NULL`，按领取时持久化在 `runs.mentionable_targets_json` 的冻结可提及集合原子校验并发布正式 Post（Worker 回复命中 `@你` 时一并登记 `pending_questions`），写回 `published_post_id`；若 Worker 回复校验失败且未达修正重试上限，则标记 Run 失败并释放占用，同时将 Work 转入 `correcting` 待调度器自动修正。
   - 若 `published_post_id` 已存在，跳过发布绝不重复。
   - 标记 `status = 'completed'`、`works.state = 'completed'` 与 `released_at`。
3. **未建会话自动重排（Case C）**：若 Run 停留在 `status = 'claimed'` 且 `native_session_id IS NULL`（尚未打开驱动会话），标记 Run 为 `interrupted` 并写 `released_at`，同时将对应未请求停止的 Work 重置回 `queued` 自动重排（若已请求停止则结算为 `cancelled`）。
4. **中途崩溃保留进度并自动解锁（Case D）**：若 Run 停留在 `session_ready` 或 `running` 且尚无 `terminal_output`，保留已落盘的 `sessions.native_session_id` 与 `session_delivered_posts`，将 Run 标记为 `interrupted`（若曾请求停止则为 `stopped` / `cancelled`）并立即写 `released_at` 释放全部独占锁，后续交办可直接接续原原生会话。
5. **重置中断的准备任务**：将停留在 `preparing` 状态的 `project_directory_bindings` 与 `thread_workspaces` 重置为 `queued`，由调度器重新准备。

恢复全程幂等，重复执行不会产生重复 Post 或副作用。[启动恢复单元测试](../../packages/domain/src/recovery.test.ts) · [崩溃恢复端到端测试](../../tests/integration/crash-recovery.e2e.test.ts)
