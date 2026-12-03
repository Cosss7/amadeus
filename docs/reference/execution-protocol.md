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

- **Worker 协作命令与动态工具**：执行器在 `<workspaceRoot>/bin` 生成跨平台 `amadeus` 包装器并前置到 Worker `PATH`，同时将本次 Run 的临时凭证与回环地址写入 `0600` 私有文件并通过 `AMADEUS_INVOCATION_FILE` 传入（Run 退出即删除，不经环境变量暴露明文 Token）；Worker 可直接运行 `amadeus post [--request-id ID] [BODY...]`（`POST /internal/tools/worker/post`）和 `amadeus read-thread [--thread-id ID] [--after-sequence N]`（`GET /internal/tools/worker/read-thread`）。Codex Worker 额外通过 App Server 动态工具提供 `post` 与 `read_thread`，在默认 `networkAccess: false` 沙箱下亦可协作。[CLI 工具实现](../../apps/cli/src/post-tool.ts) · [Worker 包装器](../../packages/execution/src/worker-shim.ts)
- **Christina（Router）9 项协作工具**：支持 `list_threads`、`read_thread`、`prepare_worker_context`、`create_thread`、`update_thread`、`publish_post`、`edit_post`、`close_thread`（含 `finalBody` 原子发布并关闭）与 `reopen_thread`。[工具契约](../../packages/contract/src/models.ts) · [工具实现](../../packages/domain/src/tools.ts)
  - `dsh` Router 通过隔离临时 home 中的 `router-tool.mjs` 调用 `POST /internal/tools/router/invoke`（携带 Bearer Token）。
  - `codex` Router 通过 App Server stdio JSON-RPC 动态工具回调，校验原生 `threadId`/`turnId` 后直接调用执行器提供的 `routerToolInvoker`。
- **幂等与防冲突**：Worker 发帖按 `(run_id, request_id)` 登记于 `agent_post_operations`，Router 写入按 `(run_id, operation_id)` 登记于 `router_tool_operations`；相同身份与指纹重放返回原结果，修改内容返回 `409 ConflictError`。
