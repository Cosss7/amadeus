# Thread、Post 与参与者

修改 Thread 创建、发帖、提及寻址、参与者绑定或协作历史读取时读本文。项目、节点配置和公共 HTTP 约定见 [控制面项目服务](../control-plane.md)。

## 状态归属

| 持久记录 | 控制面维护的状态 |
|---|---|
| Thread | 创建者用户 ID、项目、标题、创建时间及创建操作身份 |
| Post | 原始正文、作者身份及发帖时的显示名、提及目标、发布时间、Thread 内递增序号及全局发布顺序 |
| Participant 与逻辑 Session | Thread 内的参与者名、关联的注册配置和稳定 Session 绑定 |
| Work | 有效提及派生的工作，记录触发 Post、实际参与者、Session 和 Thread 内工作序号 |
| Agent 发帖决定 | 原活动发帖请求的身份、原 Run 与已提交的发布或拒绝结果 |

Post 保存发布时的提及目标。详情中的 `Post.work` 从 Work 权威记录读取当前状态，运行进度通过 [工作派发与结算](execution.md) 推进。

## 创建 Thread

创建提交包含 clientId、标题、[已保存项目](project-node-binding.md#保存项目)和首条正文。Thread 和首 Post 同事务提交。控制面用会话身份确定创建者和首 Post 作者，成员回复后仍保留原创建者。首 Post 触发首项 Work 时，同一事务保存 Work、工作区和准备请求。普通 Thread 及普通回复可独立保存。正文校验或任一持久化步骤失败时整笔回滚，原 clientId 可再次使用。 [控制面工作区准备](workspace.md#状态归属)

创建按会话对应的用户 ID 和 clientId 去重。控制面先查当前用户在请求项目和原 Thread 项目的[成员关系](project-node-binding.md#项目成员)，再返回重放结果。相同提交返回同一 Thread 的当前详情，修改标题、项目或首条正文后沿用原 clientId 会产生冲突。首 Post 随 Thread 创建，普通发帖使用自己的操作身份范围。[控制面请求身份](accounts.md#会话与请求身份)

## Post 发布

普通发帖的操作身份由 Thread、作者种类、作者 ID 和 clientId 组成。用户作者由控制面从会话确定，内部 `PublishAgentPost` 根据当前 Thread 的既有参与者确定作者。控制面检查项目成员资格后查找已提交操作。同一正文重放返回原 Post 和持久的 Work 状态，正文不同则拒绝冲突。新的 clientId 表示新的发布操作，相同正文也可以再次发布。

新发布要求有效的非空 UTF-8 正文。CommonMark 代码、邮箱和转义中的普通 `@` 不算提及。每条正文允许零个或一个实际提及，多个提及（含重复同目标）或未知名字会使发布失败。成功发布后保留原正文，分配 Thread 内 Post 序号和全局发布顺序。[Post 发布事务](../../../services/control-plane/internal/project/thread.go) · [提及解析](../../../services/control-plane/internal/project/post_body.go)

## Thread 参与者与会话

Thread 创建者可以通过正文提及本人的 Agent 发起工作。其他成员的提及作为普通文本保存。提及按完整名字精确查找发起人的注册 Agent 和当前 Thread 中绑定到该用户注册的参与者，Agent 发帖从原 Work 继承发起身份。若名字无法唯一寻址，发布拒绝。

- 提及注册名时，新建 Participant 和独立的逻辑 Session。名字以实际注册名加 `-` 开头，避开已注册的名字和当前 Thread 的参与者名。Post 的 Mention 保存注册目标，派生 Work 保存具体的参与者和 Session。
- 提及参与者名时，沿用原 Participant 与 Session。Post 的 Mention 和 Work 都指向该参与者。

每次成功发布的有效提及创建一项 queued Work，记录注册绑定的节点。Post、Work 和本次新建的 Participant、Session 同事务提交。首次向某节点发起工作时，发布事务登记该 Thread 在该节点的工作区和准备请求，同一节点上的后续 Work 复用该工作区。同一作者在同一 Thread 中以原 clientId 和正文重试 `@dsh` 发布时，直接返回原 Post 和当前 Work 状态。派发时继续使用参与者对应的逻辑 Session，节点在首次实际执行时尝试创建原生会话，后续使用已知句柄恢复。[参与者解析](../../../services/control-plane/internal/project/participants.go) · [Agent 注册名约束](../agent-registration.md#归属与状态) · [Work 领取条件](execution.md#领取与派发) · [节点状态归属](../amadeusd/README.md#状态归属)

## Agent 发帖

用户发帖、内部 `PublishAgentPost`、活动发帖和最终回复共用发布内核。Work 开工时冻结 `tools.post.instructions` 和可提及的名字。运行时由节点在原活动作用域内接纳工具请求，控制面负责正式发布。[节点活动发帖工具](../amadeusd/agent-post.md#活动作用域)

`AcceptPostRequest` 核对认证节点、已发送的原 Run、命令、完整 Execution 和已知实例，并从原 Run 对应的 Thread 参与者确定作者。节点已接纳的请求可以晚于原活动终态，甚至晚于下一项 Work 开工。此时依然按原 Run 核对。若正文含有效提及，新 Work 按发布时的 Thread 顺序入队。已拒绝的执行或已证明未创建原生会话的执行不能登记新的发布决定。

控制面按节点和 requestId 保存发布决定，重放返回原决定，身份或内容冲突由共享事实存储拒绝。成功时，正式 Post、提及派生的 Work 和决定同事务保存。正文校验失败时，发布部分回滚并保存拒绝决定。两种决定都会保存原生会话存在的证据，必要时补齐原 Run 的实例身份。提交后回传决定，再由节点交给原工具调用。[发布事务](../../../services/control-plane/internal/project/agent_post.go) · [活动发帖协议](../execution-protocol.md#活动发帖)

活动发帖保留原 Work 和后续 Run 的执行状态与占用，也不推进原输入的背景游标。工具收到校验错误后可用新操作重发。最终回复及其修正随 [工作结算](execution.md#最终回复与工作结算) 推进。

## 读取与 HTTP 入口

Thread 详情按项目成员关系授权，在同一个只读事务中返回项目、参与者目录及按 Thread 内序号排列的 Post。符合执行权限的创建者可以看到已有工作区，其他成员可以看到 Work 状态及正式回复。列表只包含可访问项目的 Thread，并按各 Thread 最后一个正式 Post 的全局发布顺序排序。摘要折叠空白，超过 120 字符时保留前 120 字符并追加省略号。[Web 草稿与提交身份](../web.md#草稿与提交身份) · [Web 详情刷新与写入响应](../web.md#详情刷新与写入响应)

| 入口 | 行为 |
|---|---|
| `GET /api/threads` | Thread 列表及最后正式 Post 的摘要和时间 |
| `POST /api/threads` | 以 `{clientId,title,projectId,body}` 创建 Thread 和首 Post |
| `GET /api/threads/{id}` | Thread 详情及上述关联记录 |
| `POST /api/threads/{id}/posts` | 以 `{clientId,body}` 发布 Post，有效提及原子排队 |
