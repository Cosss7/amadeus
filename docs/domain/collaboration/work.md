# 交办与执行尝试

Work 表示一条 Post 交办的工作，记录触发 Post、承接的 ThreadAgent 或 RouterAgent，以及使用的逻辑 Session。要查看是谁交办，可读取触发 Post 的作者。Run 表示执行这项工作的一次尝试。一项刚交办的 Work 可以仍在排队。同一项 Work 也可以先后有多个 Run。 [工作登记](../../../services/amadeusd/internal/app/project/thread.go) · [尝试的建立](../../../services/amadeusd/internal/app/project/execution.go)

## 工作与尝试

派发 Work 需要执行器有并发名额并报告所选引擎可用。Worker 还需要所属 Thread 的工作区就绪，Router 使用临时工作目录。同一触发 Thread 或同一逻辑 Session 同时至多由一个 Run 持有执行权。排队的 Work 按触发 Thread 或 Session 内的交办次序领取。来自同一项目不同 Thread 的 Router Work 因此仍在该项目会话内顺序执行。 [工作领取](../../../services/amadeusd/internal/app/project/execution.go) · [执行权约束](../../../services/amadeusd/internal/app/project/store.go)

协作服务在领取工作时为该 Run 固定输入。触发 Post 使用初次发布的版本，已交办的任务据此执行。Router 收到触发 Post、定位信息和工作说明，其他讨论按需读取。新 Worker 首轮中，触发 Post 是唯一必带的发言。Christina 可以选入本 Thread 的特定 Post 版本和一段说明，也可以提交空选择。准备完成且所需资源已释放后，Worker 可以领取原 Work。如果有效选择尚未提交而 Christina 不可用、失败或超时，Worker 依据触发 Post 开始。准备中有效提交的选择固定到原 Work，可用于尚未接收输入的重试。[输入与进度判断](../../../services/amadeusd/internal/app/project/execution.go) · [首轮准备与超时](../../../services/amadeusd/internal/app/project/worker_preparation.go)

Worker 接续会话时收到尚未交付的讨论，正文使用领取时的最新版本。本轮触发 Post 以初次发布的版本单独呈现一次。收到迟到的执行事实时，协作服务按原 Run 核对、记录。只有这项 Work 最近的一次尝试可以更新它当前的执行进度。[首轮与接续输入](../../../services/amadeusd/internal/app/project/worker_preparation_test.go) · [旧 Run 的迟到事实](../../../services/amadeusd/internal/app/project/reconcile_test.go)

## 结果与占用

每个 Run 至多发表一条最终回复。引擎报告完成后，协作服务校验完整回复，以 Run 的 Agent 身份写入触发 Thread。回复发布校验失败时，协作服务记录原因。可以继续修正时，原 Work 用新的 Run 接续会话，向 Agent 提供上一次的校验错误。触发 Thread 和会话的执行权优先交给这次修正，排在后面的工作继续等待。 [结果结算](../../../services/amadeusd/internal/app/project/publication.go) · [发布失败后的修正](../../../services/amadeusd/internal/app/project/publication_test.go)

协作确认最终回复已发表，Agent 执行确认原活动已经释放资源。这两件事可以分别成立。回复已经可见时，原 Run 仍可能持有触发 Thread 或 Session 的执行权，调度器须等到原活动释放资源才可交接。需要修正回复时，原 Work 在实际资源释放后仍有优先派发权。 [回复已发表但仍有占用的情形](../../../services/amadeusd/internal/app/project/execution_test.go) · [协作与执行的交接](../execution-handoff.md)

## 执行证据

协作服务为 Session 保存指向引擎原生历史的句柄。引擎打开会话时就可能报告句柄。确认本轮输入已被接受后，协作服务登记 Worker Session 实际收到的 Post。首轮只收到部分背景时，较早的未交付发言可在接续时补入。若原生历史可能已存在，却缺少可恢复的句柄，要求接续该 Session 的 Work 会失败。[会话与执行事实的核对](../../../services/amadeusd/internal/app/project/execution.go) · [讨论接收记录](../../../services/amadeusd/internal/app/project/worker_background.go)

## 取消与停止

本机用户可以取消仍在排队且没有占用执行资源的工作。若调度器已领取该 Work，用户可以请求停止它当前占用资源的 Run。协作服务核对目标 Work 属于请求指定的 Thread，记录停止意图，阻止该 Work 再次派发或开始回复修正。尚未发送的尝试可直接收回，已经运行的尝试要等原执行的资源释放得到确认。停止与完成相遇时，已产生且通过校验的最终回复仍可发表。[取消排队工作](../../../services/amadeusd/internal/app/project/interruption.go) · [停止判定](../../../services/amadeusd/internal/app/project/stop.go) · [停止与结果的先后顺序](../../../services/amadeusd/internal/app/project/stop_test.go)
