# Thread 协作与 Agent 执行的交接

Thread 协作把 Work 的一次 Run 交给 Agent 执行，并据执行阶段推进共享单账本 `runs` 的状态。派发固定 Run、角色、逻辑 Session、工作区与输入文本。单机模式下两者同属一个 Effect v4 守护进程，通过类型化的 `Executor` 服务接口与阶段回调协作，同时保留清晰的边界以便未来替换为远程执行节点。[执行器实现](../../packages/execution/src/executor.ts) · [调度器实现](../../packages/domain/src/scheduler.ts)

## 阶段事实与协作判断

| Agent 执行提供的阶段事实 | Thread 协作可以作出的判断 |
| --- | --- |
| 领取并创建 Run（`claimed`） | 原子登记唯一执行账本 `runs`，由 SQLite 部分唯一索引锁定 Thread、Session 与 Workspace。 |
| 打开或接续原生会话（`session_ready`） | 立即落盘 `native_session_id`（及 Unix 下的 `os_pgid`），确保后续会话连续性与崩溃兜底。 |
| 驱动接收本轮输入（`running`） | 在 `session_delivered_posts` 登记 Worker Session 本轮实际收到的 Post。 |
| 模型产出终态文本（`terminal_output`） | 立即先于清理落盘终态文本，经回复校验通过后可先原子发表正式 Post（用户立刻可读）。 |
| 进程树清空、快照采集完成并写入 `released_at` | 解除 Thread、Session 与 Workspace 占用，再按派发顺序调度下一项 Work。 |

所有阶段落盘与发布均以原 `run_id` 为归属。一个 Run 至多发布一条最终回复（`runs.published_post_id` 唯一约束）。回复可见与资源释放解耦：当模型终态已校验发布、但进程树退出确认或 2 MiB 快照采集尚未结束时，用户已可读到回复，下一项工作继续等待 `released_at` 落盘后再交接。[Schema 约束](../../packages/domain/src/db/schema.ts) · [协作调度测试](../../packages/domain/src/scheduler.test.ts)

停止请求指向当前在途 Run 的活动句柄及进程树。带工作区的活动须等 `ProcessSupervisor` 确认进程树完全清空并写入 `released_at` 后，才可交接工作区。进程异常崩溃时，不再进入“重启后待核实（limbo）”僵局，而是由启动期确定性自愈恢复自动完成孤儿进程清理、已落盘终态补发与占用解锁。[启动自愈恢复](../../packages/domain/src/recovery.ts) · [执行器测试](../../packages/execution/src/executor.test.ts)

## 执行期间的协作操作

执行方为在途 Run 签发独立活动凭证（Worker 使用 Bearer Token，Codex Router 使用 stdio 动态工具回调），协作方据此确认操作归属的 `run_id`、角色、项目和触发 Thread。Worker 发帖和 Router 写入操作均按 `(run_id, request_id)` 或 `(run_id, operation_id)` 在数据库内幂等登记，同身份重放返回原决定，换内容则报冲突。[协作权限](collaboration/agents.md#协作权限) · [工具凭证](../../packages/execution/src/tool-tokens.ts) · [工具处理实现](../../packages/domain/src/tools.ts)

## 判例

- 驱动已接收输入后守护进程意外退出：重启恢复保留已落盘的 `native_session_id` 与 `session_delivered_posts`，标记原 Run 为 `interrupted` 并立即释放占用，后续交办可直接接续原原生会话。
- 原 Run 的完整回复已发表、工作区清理尚在进行：用户立即看到回复，SQLite 部分唯一索引阻止下一项 Work 提前占用工作区，待 `released_at` 写入后再交接。
- 收到模型终态并落盘 `terminal_output` 后在发帖或快照采集前崩溃：重启恢复按 `run_id` 幂等补发最终回复（已发布则不重复），标注快照未完整采集，并写入 `released_at` 解锁。

协议细节与自愈恢复流程见[本机执行协议](../reference/execution-protocol.md)及[执行账本与恢复](../reference/execution-recovery.md)。
