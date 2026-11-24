# Thread 工作区准备状态

修改 Thread 的工作区准备状态、命令派发、结果确认或失败重试时读本文。`amadeusd` 记录每次准备尝试，Runtime 创建和核实 Git worktree 或普通目录。[Runtime 工作区与交付](../amadeusd/workspace.md#资源与准备命令) · [本机 HTTP 与存储](../app.md)

## 状态归属

| 持久记录 | 维护的状态 |
|---|---|
| `workspace` | 每个 Thread 和执行身份拥有一个稳定 `workspaceId`，关联项目目录尝试、当前命令、准备状态、实际目录及 Git 基准提交 |
| `workspace_attempt` | 以 `commandId` 区分每次尝试，保存原请求、是否已派发、已接受结果和结果消息 ID |

Thread 首次通过首帖或回复发起 Work 时，发布事务登记工作区和首次准备请求，状态为 queued。ready 记录 Runtime 返回的实际目录，Git 工作区另有基准提交。后续 Work 沿用已有工作区。普通 Thread 和普通回复无需准备工作区。[Thread 参与者与会话](thread-posts.md#thread-参与者与会话) · [本机项目目录准备](project-node-binding.md#项目目录准备)

## 请求与结果

相应项目目录 ready 且进程内链路就绪时，`amadeusd` 选取 queued 或 preparing 请求。发送 `workspace.prepare` 前保存含已解析项目目录的请求，并将首次准备改为 preparing。准备结果到达前可重发同一命令，服务重启后也可按持久队列继续派发。[项目目录就绪条件](project-node-binding.md#项目目录准备) · [Runtime 工作区创建与核对](../amadeusd/workspace.md#资源与准备命令)

首个 `workspace.prepared` 须来自原执行端，关联原项目、目录、`workspaceId` 和 `commandId`，并属于已派发且仍为 preparing 的当前尝试。成功结果的工作区类型必须与项目目录报告的 Git 类型匹配。`amadeusd` 在同一事务保存结果及其消息 ID，将工作区更新为 ready 或 failed，提交后才回 ack。已保存结果的内容和消息 ID 均相同时可再次确认，内容或身份冲突时拒绝。[工作区准备协议](../execution-protocol.md#工作区准备) · [工作区准备事务](../../../services/amadeusd/internal/app/project/workspace.go)

## 失败重试

重试入口 `POST /api/threads/{id}/workspace/retry` 接收 `{nodeId,commandId}`。`amadeusd` 检查本机归属及命令是否属于该 Thread 的工作区。当前命令失败时生成新 commandId，沿用 workspaceId 并回到 queued。重放历史命令的重试请求时返回当前状态。

如果第一次准备的失败结果已保存但 ack 丢失，重试会创建新尝试。之后收到完全相同的旧失败结果及消息 ID，`amadeusd` 可以补发确认，当前状态仍由新命令及其结果推进。

## 对协作与派发的影响

Thread 详情提供工作区状态、目录失败反馈、Work 状态和正式回复。工作区 ready 后，相应 Work 可以参与领取。Runtime 接纳执行前重新核对已准备的目录和实际工作区。[Thread 详情](thread-posts.md#读取与-http-入口) · [工作领取检查](execution.md#领取与派发) · [Web 工作区与重试反馈](../web.md#工作区与工作反馈)
