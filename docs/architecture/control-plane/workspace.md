# 控制面工作区准备

修改 Thread 的工作区准备状态、命令派发、结果确认或失败重试时读本文。控制面记录每次准备尝试，节点创建和核实 Git worktree 或普通目录。[节点工作区与交付](../amadeusd/workspace.md#资源与准备命令) · [控制面公共约定](../control-plane.md)

## 状态归属

| 持久记录 | 控制面维护的状态 |
|---|---|
| `workspace` | 每个 Thread 和节点拥有一个稳定 workspaceId，关联项目目录尝试、当前命令和准备状态 |
| `workspace_attempt` | 以 commandId 区分每次尝试，保存原请求、是否已派发、已接受结果和结果消息 ID |

Thread 首次通过首帖或回复在某节点发起 Work 时，发布事务登记该节点的工作区和首次准备请求，状态为 queued。缺少项目目录时，同事务登记默认目录的准备命令。ready 记录节点返回的实际目录，Git 工作区另有基准提交。后续使用同一节点的 Work 沿用已有工作区。普通 Thread 和普通回复无需准备工作区。[Thread 参与者与会话](thread-posts.md#thread-参与者与会话) · [个人项目目录准备](project-node-binding.md#离线项目与工作区准备)

## 请求与结果

相应项目目录 ready、Thread 创建者仍是项目成员且节点连接就绪时，控制面选取该节点的 queued 或 preparing 请求。发送前保存含已解析项目目录的请求，将首次准备改为 preparing。连接断开后可在原节点回归时重投同一命令。

首个结果须来自原节点，关联原项目、仓库、workspaceId 和 commandId，并属于已派发且仍为 preparing 的当前尝试。控制面在同一事务保存结果及其消息 ID，将工作区更新为 ready 或 failed，提交后才回 ack。已保存结果的内容和消息 ID 均相同时可再次确认，内容或身份冲突时拒绝。[工作区准备协议](../execution-protocol.md#工作区准备) · [控制面工作区事务](../../../services/amadeusd/internal/collaboration/project/workspace.go)

## 失败重试

重试入口 `POST /api/threads/{id}/workspace/retry` 接收 `{nodeId,commandId}`。控制面检查项目成员关系、Thread 创建者身份、节点归属及命令是否属于该 Thread 在该节点的工作区。当前命令失败时生成新 commandId，沿用 workspaceId 并回到 queued。重放历史命令的重试请求时返回当前状态。

如果第一次准备的失败结果已保存但 ack 丢失，重试会创建新尝试。之后收到完全相同的旧失败结果及消息 ID，控制面可以补发确认，当前状态仍由新命令及其结果推进。

## 对协作与派发的影响

Thread 详情向创建者提供自己各节点的工作区和目录失败反馈，其他项目成员看到 Work 状态和正式回复。工作区 ready 后，相应 Work 可以参与领取。节点接纳执行前重新核对已准备的目录和实际工作区。[Thread 详情](thread-posts.md#读取与-http-入口) · [工作领取检查](execution.md#领取与派发) · [Web 工作区与重试反馈](../web.md#工作区与工作反馈)
