# Thread、Post 与参与者

修改 Thread 创建、发帖、提及寻址、参与者绑定或协作历史读取时读本文。本地项目、工作配置和公共 HTTP 约定见 [本机 HTTP 与存储](../app.md)。

## 状态归属

| 持久记录 | 维护的状态 |
|---|---|
| Thread | 创建者用户 ID、项目、标题、创建时间及创建操作身份 |
| Post | 原始正文、作者身份及发帖时的显示名、提及目标、发布时间、Thread 内递增序号及全局发布顺序 |
| Participant 与逻辑 Session | Thread 内的参与者名、关联的注册配置和稳定 Session 绑定 |
| Work | 有效提及派生的工作，记录触发 Post、实际参与者、Session 和 Thread 内工作序号 |
| Agent 发帖决定 | 原活动发帖请求的身份、原 Run 与已提交的发布或拒绝结果 |

Post 保存发布时的提及目标。详情中的 `Post.work` 从 Work 权威记录读取当前状态，运行进度通过 [工作派发与结算](execution.md) 推进。

## 创建 Thread

用户提交 `clientId`、标题、项目、首条正文和可选的注册 Agent 提及目标。`amadeusd` 从本机请求身份确定 Thread 创建者和首 Post 作者。Thread、首 Post 和提及触发的 Work 及工作区准备请求在同一事务中提交。请求校验或入库失败时，事务回滚，校正请求后可复用原 `clientId`。[本机项目](project-node-binding.md#保存项目) · [Thread 工作区准备状态](workspace.md#状态归属) · [Web 草稿与提交身份](../web.md#草稿与提交身份)

创建按当前用户 ID 和 clientId 去重。`amadeusd` 检查请求项目和原 Thread 的本机归属。原样重放返回同一 Thread 的当前详情。修改标题、项目、正文或提及目标后复用原 clientId 会产生冲突。首 Post 随 Thread 创建，普通回复有独立的操作身份范围。[本机请求身份](../app.md#http-api)

## Post 发布

用户回复按 Thread、当前用户 ID 和 clientId 去重，比较原正文及提及目标的类型和 ID。原样重放返回原 Post 和当前 Work 状态。正文或提及目标变更会返回冲突。新的 clientId 表示新的发布操作。

Post 要求有效的非空 UTF-8 正文，用户正文中的 @ 是普通文本。成功发布后保留原正文，分配 Thread 内 Post 序号和全局发布顺序。HTTP 响应返回 Post 及其关联的可选 Work，Web 按 Post ID 合并更新。[Post 发布事务](../../../services/amadeusd/internal/app/project/thread.go) · [Web 发帖响应合并](../web.md#详情刷新与写入响应)

## Thread 参与者与会话

用户可用可选的 `mention: {kind,id}` 调用本机注册 Agent 或接续参与者。服务端按稳定 ID 和类型核对归属，参与者必须属于当前 Thread 且绑定本机注册。首帖支持注册 Agent，回复支持两种目标。[Web 提及选择](../web.md#草稿与提交身份)

- 选择 `registered_agent` 时，新建 Participant 和独立逻辑 Session。参与者名以注册名加 `-` 开头，在当前 Thread 内唯一。Post 的 Mention 标识注册目标，Work 关联实际参与者和 Session。
- 选择 `participant` 时，沿用原 Participant、Session 和节点。Post 的 Mention 和 Work 都指向该参与者。参与者可以与注册 Agent 同名。

每次成功的提及和 Post 同事务创建一项 queued Work，保存发起人和注册绑定的节点。首次发起工作时，同一事务登记 Thread 的工作区和准备请求。后续 Work 复用该工作区。首次实际执行时 Runtime 创建原生会话，后续使用已知句柄恢复。[参与者绑定](../../../services/amadeusd/internal/app/project/participants.go) · [Agent 注册约束](../agent-registration.md#归属与状态) · [Work 领取条件](execution.md#领取与派发) · [Runtime 状态归属](../amadeusd/README.md#状态归属)

## Agent 发帖

用户发帖、活动发帖和最终回复共用 `publishPost` 写入 Post 和提及派生的 Work。活动发帖在发布请求的事务中保存决定，最终回复随执行结果处理。派发时冻结 `tools.post.instructions` 和可调用目标，目标包含类型、稳定 ID 和名字，来自注册所有者的注册目录和当前 Thread 的参与者。 [Post 写入逻辑](../../../services/amadeusd/internal/app/project/thread.go) · [最终回复事务](execution.md#最终回复与工作结算) · [Runtime 活动发帖工具](../amadeusd/agent-post.md#活动作用域)

`AcceptPostRequest` 核对本机执行身份、已发送的原 Run、命令、完整 Execution 和已知实例，从原 Run 确定作者。已接纳的请求可以晚于原活动终态或下一项 Work 开工。活动发帖和最终回复均复核原 Work 的本机归属与调用目标，再按原 Run 解析正文中的一个实际 `@名字`。只有唯一匹配且仍具备调用资格的目标能创建新 Work，沿用原发起人。CommonMark 代码、邮箱和转义中的 @ 作为普通文本。已拒绝或未创建原生会话的执行不能登记新发布决定。[正文提及解析](../../../services/amadeusd/internal/app/project/post_body.go)

`amadeusd` 按节点和 requestId 保存发布决定，重放返回原决定，身份或内容冲突由共享事实存储拒绝。成功时，正式 Post、提及派生的 Work 和决定同事务保存。正文校验失败时，发布部分回滚并保存拒绝决定。两种决定都会保存原生会话存在的证据，必要时补齐原 Run 的实例身份。提交后回传决定，再由 Runtime 交给原工具调用。[发布事务](../../../services/amadeusd/internal/app/project/agent_post.go) · [活动发帖协议](../execution-protocol.md#活动发帖)

活动发帖保留原 Work 和后续 Run 的执行状态与占用，也不推进原输入的背景游标。工具收到校验错误后可用新操作重发。最终回复及其修正随 [工作结算](execution.md#最终回复与工作结算) 推进。

## 读取与 HTTP 入口

Thread 详情在同一个只读事务中返回项目、参与者目录及按 Thread 内序号排列的 Post，并关联现有工作区和 Work 状态。列表包含本机项目的 Thread，并按各 Thread 最后一个正式 Post 的全局发布顺序排序。摘要折叠空白，超过 120 个 Unicode 码点时保留前 120 个并追加省略号。[工作区状态投影](workspace.md#对协作与派发的影响) · [Web 列表与详情读取](../web.md#详情刷新与写入响应)

| 入口 | 行为 |
|---|---|
| `GET /api/threads` | Thread 列表及最后正式 Post 的摘要和时间 |
| `POST /api/threads` | 以 `{clientId,title,projectId,body,mention?}` 创建 Thread 和首 Post |
| `GET /api/threads/{id}` | Thread 详情及上述关联记录 |
| `POST /api/threads/{id}/posts` | 以 `{clientId,body,mention?}` 发布 Post，有效提及原子排队 |
