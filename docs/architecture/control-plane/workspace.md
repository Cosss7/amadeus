# 控制面工作区准备

修改 Thread 的工作区准备状态、命令派发、结果确认或失败重试时读本文。控制面记录每次准备尝试，节点负责创建和核实 Git worktree。[节点工作区与交付](../amadeusd/workspace.md#资源与准备命令) · [控制面公共约定](../control-plane.md)

## 状态归属

| 持久记录 | 控制面维护的状态 |
|---|---|
| `workspace` | 以 Thread ID 为稳定 workspaceId，关联项目、节点、仓库、当前命令及准备状态 |
| `workspace_attempt` | 以 commandId 区分每次尝试，保存原请求、是否已派发、已接受结果和结果消息 ID |

Thread 首次通过[首帖或回复发起 Work](thread-posts.md#thread-参与者与会话)时，发布事务登记工作区和首次准备请求，状态为 queued。ready 记录节点返回的实际目录和基准提交，failed 记录该次失败原因。后续 Work 沿用已有工作区。普通 Thread 和普通回复无需准备工作区。

## 请求与结果

只有[当前在线节点上报了匹配的项目仓库授权](project-node-binding.md#离线项目与工作区准备)，控制面才选取该节点的 queued 或 preparing 请求。发送前持久标记该尝试已派发，并把当前准备状态改为 preparing。连接断开后，可在原节点重新登记匹配授权时重发同一命令。

首个结果须来自原节点，关联原项目、仓库、workspaceId 和 commandId，并属于已派发且仍为 preparing 的当前尝试。控制面在同一事务保存结果及其消息 ID，将工作区更新为 ready 或 failed，提交后才回 ack。已保存结果的内容和消息 ID 均相同时可再次确认，内容或身份冲突时拒绝。[工作区准备协议](../execution-protocol.md#工作区准备) · [控制面工作区事务](../../../services/control-plane/internal/project/workspace.go)

## 失败重试

重试入口 `POST /api/threads/{id}/workspace/retry` 接收 `{commandId}`，指向用户看到的失败尝试。控制面检查当前项目成员关系和该 Thread 的创建者身份。只有该命令仍是当前失败尝试时，才生成新 commandId 并回到 queued。workspaceId 沿用 Thread ID。重放针对同一 Thread 历史命令的重试请求时返回当前状态。

如果第一次准备的失败结果已保存但 ack 丢失，重试会创建新尝试。之后收到完全相同的旧失败结果及消息 ID，控制面可以补发确认，当前状态仍由新命令及其结果推进。

## 对协作与派发的影响

[Thread 详情](thread-posts.md#读取与-http-入口) 提供当前工作区状态。ready 后相应 Work 可以进入[工作领取检查](execution.md#领取与派发)。派发到达节点后，节点会重新核对本机授权以及实际 worktree。[Web 工作区与重试反馈](../web.md#工作区与工作反馈)
