# 交办与执行尝试

Work 表示一条 Post 交办的工作，记录触发 Post、承接的 ThreadAgent 或 RouterAgent，以及使用的逻辑 Session。要查看是谁交办，可读取触发 Post 的作者。Run 表示执行这项工作的一次尝试，持久化在唯一执行账本 `runs` 表中。一项刚交办的 Work 可以仍在排队，同一项 Work 也可以先后有多个 Run（例如回复校验修正或重启重排）。[调度器实现](../../../packages/domain/src/scheduler.ts)

## 工作与尝试

派发 Work 需要执行器有并发名额并报告所选驱动可用。Worker 还需要所属 Thread 的工作区就绪，Router 使用临时工作目录。同一触发 Thread 或同一逻辑 Session 同时至多由一个未释放（`released_at IS NULL`）的 Run 持有执行权。排队的 Work 按触发 Thread 或 Session 内的交办次序领取。来自同一项目不同 Thread 的 Router Work 因此仍在该项目会话内顺序执行。[调度器实现](../../../packages/domain/src/scheduler.ts)

协作服务在领取工作时为该 Run 固定输入并检查 4 MiB 渲染预算。触发 Post 使用初次发布的版本，已交办的任务据此执行。Router 收到触发 Post、定位信息和工作说明，其他讨论按需读取。新 Worker 首轮中，触发 Post 是唯一必带的发言。Christina 可以选入本 Thread 的特定 Post 版本和一段说明，也可以提交空选择。准备完成且所需资源已释放后，Worker 可以领取原 Work。如果有效选择尚未提交而 Christina 不可用、失败或超时，Worker 依据触发 Post 开始。准备中有效提交的选择固定到原 Work，可用于尚未接收输入的重试。[提示词渲染](../../../packages/domain/src/prompts.ts)

Worker 接续会话时收到尚未交付的讨论（基于 `session_delivered_posts` 差集），正文使用领取时的最新版本。本轮触发 Post 以初次发布的版本单独呈现一次。[调度器实现](../../../packages/domain/src/scheduler.ts)

## 结果与占用

每个 Run 至多发表一条最终回复。驱动产出终态文本后，协作服务先落盘 `terminal_output` 并校验回复，校验通过即以 Run 的 Agent 身份写入触发 Thread。回复发布校验失败时，协作服务记录原因；可以继续修正时，原 Work 用新的 Run 接续会话，向 Agent 提供上一次的校验错误。触发 Thread 和会话的执行权优先交给这次修正，排在后面的工作继续等待。[调度器测试](../../../packages/domain/src/scheduler.test.ts)

协作确认最终回复已发表，Agent 执行确认原进程树已退出并完成快照采集后再写入 `released_at`。这两件事解耦：回复已经可见时，原 Run 仍可短暂持有 Thread 或 Session 的独占索引，调度器须等 `released_at` 写入后再交接下一项工作。需要修正回复时，原 Work 在资源释放后仍有优先派发权。[协作与执行的交接](../execution-handoff.md)

## 执行证据与自愈

协作服务为 Session 保存指向驱动原生历史的 `native_session_id`（驱动打开会话时即刻落盘）。确认本轮输入已被接收后，登记 `session_delivered_posts`。守护进程异常退出后，启动期确定性自愈恢复会自动处理遗留 Run：已落盘 `terminal_output` 的幂等补发，未到 `session_ready` 的重排原 Work，已入轮的保留会话进度并标记 `interrupted` 同时立即释放全部独占锁。[启动自愈恢复](../../../packages/domain/src/recovery.ts)

## 取消与停止

本机用户可以取消仍在排队且没有占用执行资源的工作。若调度器已领取该 Work，用户可以请求停止它当前占用资源的 Run。协作服务核对目标 Work 属于请求指定的 Thread，记录 `stop_requested_at` 意图，阻止该 Work 再次派发或开始回复修正。尚未运行的尝试可直接收回，运行中的尝试通过 `Executor.requestStop` 触发进程树停止并等待确认释放。停止与完成相遇时，已产生且通过校验的最终回复仍可发表。[Thread 与 Post 实现](../../../packages/domain/src/threads.ts) · [调度器实现](../../../packages/domain/src/scheduler.ts)
