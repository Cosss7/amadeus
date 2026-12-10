# 本机执行协议

守护进程启动时将同一份 `DriverRegistry` 探测结果与 `ExecutorConfig` 注入协作调度器（`packages/domain`）和执行器（`packages/execution`）。单机版取消了历史双进程 WebSocket 与进程内 outbox 协议，两者在同进程内通过类型化的 `Executor` 服务接口与阶段回调直接协作，共享同一本机 SQLite 单账本 `runs`。[守护进程装配](../../packages/server/src/daemon.ts) · [协作与执行的交接](../domain/execution-handoff.md)

## 派发与阶段回调

调度器在单次 SQLite 事务中原子领取排队 Work 并插入 `runs`（初始状态 `claimed`，受 `runs_active_thread`、`runs_active_session`、`runs_active_workspace` 部分唯一索引保护），随后调用 `Executor.executeRun`。执行器通过并发 `Semaphore` 控流，在以下关键节点回调协作层落盘：

1. `onProcessSpawned({ osPgid, osProcessIdentity })`：驱动子进程创建后立即落盘 Unix 下的 `runs.os_pgid`、`runs.os_boot_id` 与 `runs.os_pgid_start_time`，确保在打开原生会话前崩溃或停机超时也能在恢复时精确核验并回收进程组。
2. `onSessionOpened({ nativeSessionId, osPgid, osProcessIdentity })`：打开或接续原生会话后、发送首个输入前立即落盘 `runs.status = 'session_ready'`、`runs.native_session_id`、`sessions.native_session_id` 并补齐进程组标识。
3. `onInputAccepted()`：驱动接受本轮输入时落盘 `runs.status = 'running'` 并写入 `session_delivered_posts`。
4. `onTerminalOutput(output)`：收到模型终态文本后、进入进程清理前立即落盘 `runs.terminal_output`，保证终态文本不因后续清理异常或进程崩溃丢失。
5. 终态发布与释放：协作层校验终态输出（含 512 KiB 正文上限与单 `@mention` 约束）并发表正式 Post（更新 `runs.published_post_id`），待 `ProcessSupervisor` 确认进程树退出后写入 `runs.released_at` 解除全部占用。

[执行器实现](../../packages/execution/src/executor.ts) · [调度器实现](../../packages/domain/src/scheduler.ts) · [执行账本与恢复](execution-recovery.md)

## 输入渲染与预算

协作服务在领取工作时由 [prompts.ts](../../packages/domain/src/prompts.ts) 将输入渲染为自然语言说明与 XML `<post>` 区块，按驱动协作模式（`cli` 或 `dynamic_tools`）提供对应工具指引，并在提交前强制检查 4 MiB（`MAX_PROMPT_BYTES`）UTF-8 字节预算：

- `<post>` 属性包含 `id`、`sequence`、`revision`、`author_kind`（`user` 或 `agent`）和 `author`。回复特定 Post 时附加 `reply_to_post_id`；引用已编辑版本时附加 `edited_by_kind` 与 `edited_by`。顶层项目/Thread 元数据同样做 XML 转义，防止注入伪造 `<post>` 区块。
- Worker 首轮输入固定包含触发 Post（初次发布版本），并按需附加 Christina 选入的上下文 Post 版本与 `note`（选择阶段前置限制 3 MiB 预算）；后续接续输入包含 `session_delivered_posts` 差集中、早于同会话更晚非取消 Work 的未交付 Post（最新版本）与本轮触发 Post。若未读积压超过 4 MiB，通过二分查找自动保留触发 Post 与最近的完整 Post，在提示词中明确注明已省略的早期 `sequence` 区间及按需读取方式（`amadeus read-thread` 或 `read_thread` 工具），并在本轮输入被接收时将该截止点前的全部未交付 Post（含已向会话交代省略区间的早期 Post）记入 `session_delivered_posts`，避免后续短消息回合将陈旧大帖逆序回灌进原生会话。
- 回复校验失败时渲染 `renderWorkerCorrectionPrompt` 携带校验错误与原回复（若被拒回复超过 64 KiB 自动截断保留首部 32 KiB 与尾部 16 KiB），在原 Work 上优先派发修正 Run。

[提示词测试](../../packages/domain/src/prompts.test.ts)

## 执行期间的协作工具

执行器在每轮 Run 启动前向 `ToolTokenRegistry` 注册临时 Bearer Token，并在 Run 退出时自动注销：[工具凭证实现](../../packages/execution/src/tool-tokens.ts)

- **统一协作工具接口**：所有角色统一通过 `POST /internal/tools/invoke`（或进程内 `toolInvoker`）执行协作工具，由领域层按当前 Run 角色校验权限。Worker 可调用 `read_thread` 与 `publish_post`（仅限当前触发 Thread）；Christina（Router）可调用全部 9 项协作工具。[工具定义](../../packages/contract/src/tools.ts) · [工具契约](../../packages/contract/src/models.ts) · [工具实现](../../packages/domain/src/tools.ts)
  - `dsh` 通过 `--patch` 挂载通用插件 [amadeus-tools.mjs](../../packages/drivers/assets/dsh/amadeus-tools.mjs)，按需注册本次 Run 声明的工具并携带临时 Bearer Token 调用 `POST /internal/tools/invoke`。
  - `codex` 通过 App Server stdio JSON-RPC 动态工具回调（[tools.ts](../../packages/drivers/src/codex/tools.ts)），校验原生 `threadId`/`turnId` 后直接调用执行器提供的 `toolInvoker`。
- **幂等与防冲突**：所有写入类协作工具统一按 `(run_id, action, operation_id)` 登记于 `tool_operations`；相同身份与指纹重放返回原结果，修改内容返回 `409 ConflictError`。
