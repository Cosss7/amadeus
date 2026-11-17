# 控制面项目服务

修改配置与协作 API、项目数据和节点登记前读取本文。总体边界见 [架构入口](architecture.md)，跨机器消息见 [执行协议](execution-protocol.md)。

## 职责与业务记录

控制面维护用户注册 Agent、项目、Thread/Post、参与者、会话绑定、工作队列、Run、事实、工作区准备和节点登记。当前接通正常派发、执行事实持久确认、断线重启核实，以及最终回复发布和同会话修正。旧 Task、看板、计划、审批和报告业务已删除。

注册 Agent 归单用户 `local` 所有，可跨项目复用，保存独立 ID、唯一注册名、引擎、可选模型和引擎选项。首版只新增和读取，不提供修改、停用、删除接口。注册、引擎类型、节点和项目分别具有自己的身份。

项目保存名称、执行机器上的绝对仓库路径与节点 ID。省略节点时使用 CLI 已登记的本机默认值；没有默认值时提示填写。显式离线节点可以保存，控制面不在自己的磁盘检查远程仓库。

## 数据与事务

SQLite 启用 WAL、外键及 busy timeout，单连接顺序处理事务。数据库以 application_id=AMAD、user_version=10 标识当前格式；仅接受空库或当前格式，不提供旧数据导入或结构升级。

表为 `registered_agent`、`project`、`node_identity`、`thread`、`post`、`participant`、`session`、`work`、`work_stop`、`workspace`、`workspace_attempt`、`execution_run`、`execution_fact`、`execution_message` 和 `agent_post_operation`。注册记录由 `(owner_id,name)` 唯一约束保证不被同名创建覆盖。关联字段与完整 JSON body 同事务保存，节点登记不写入用户注册配置。

控制面与 amadeusd 执行日志分别标识归属，不能交换使用。启动与路径见 [使用说明](../README.md)。

## Thread 与 Post

创建提交包含 clientId、标题、项目和首条正文。Thread、首 Post、稳定工作区及首次准备请求同事务保存；失败全部回滚，不占用提交身份。普通发帖同样要求 clientId，作者固定由控制面生成。

Thread 创建按用户与 clientId 去重，发帖按 Thread、作者种类、作者 ID 与 clientId 去重。成功操作重放复用已保存记录，内容冲突拒绝；新的 clientId 即使正文相同也创建新 Post。首 Post 与普通发帖分别使用各自的操作身份范围。

Post 保留原始正文、作者、时间及 Thread 内递增 sequence。每条正式 Post 另有全局 publication_order，用于列表按最近发布顺序稳定排序。摘要折叠空白并截取前 120 个字符，详情按 Thread 内序号读取；详情读取使用一致的只读事务，不追加业务记录。

CommonMark 代码、邮箱和转义中的普通 `@` 不计作提及。正文允许零个或一个实际提及，多个提及（含重复同目标）或未知名字导致发布拒绝。按完整名字精确查找用户注册或当前 Thread 参与者，不按引擎名前缀猜测。

注册名邀请新建 Participant 和独立逻辑 Session，名字以实际注册名加 `-` 开头；参与者名接续原绑定。生成名字避开注册名和本 Thread 参与者名；新增注册若与已有参与者同名则拒绝，避免改变原名字的寻址含义。

每个有效提及创建一项 queued Work，保存触发 Post、参与者、Session 和 Thread 内递增工作序号。Post、Participant、Session、Work 同事务提交，失败全部回滚。Post 的提及目标不可变；`Post.work` 读取 Work 权威记录，状态不复制到 Post 的持久正文中。详情返回参与者目录，Web 只在对应触发 Post 下显示名字及等待处理。

用户发帖、内部 `PublishAgentPost`、活动内发帖与最终回复共用发布内核。Agent 作者由原 Run 绑定的 Thread 参与者生成，公共 HTTP 不接受指定作者。`AcceptPostRequest` 核对原节点、命令、完整 Execution 和实例，以节点及 requestId 保存成功或拒绝决定，并用共享消息事实存储拒绝身份冲突。正式 Post、派生工作及操作决定同事务提交；保存失败不返回结果。终态后到达的可信原活动请求仍按原身份处理，重放不会重新校验已经拒绝的正文或重复创建 Post。Web 呈现 Markdown 的段落、列表与代码，原始 HTML 不作为可执行内容。

冻结输入包含 `tools.post.instructions` 和开工时可提及的注册及参与者名字。实际工具调用经节点作用域认证，结果返回原工具；主动发帖不结算原 Work，不另向正在工作的会话提交反馈 Run。普通问题发布后，Agent 仍正常结束本轮，其他队列项随后执行；用户提及原名字回答时接续原会话。

## 独立工作区准备

每条 Thread 以自身 ID 关联稳定工作区，包括没有提及的 Thread。准备状态为 queued、preparing、ready 或 failed；详情返回 workspace，记录当前命令、仓库、节点、实际 worktree、基准提交及失败原因。资源准备不启动引擎，不结算 queued Work，也不发布状态 Post。

当前认证节点连接按本次登记的项目仓库授权领取请求，发送前持久标记 dispatched。授权尚未同步时保持 queued。连接断开后命令仍在库中，重连重投保留命令身份；结果必须匹配原命令、节点、项目、仓库和工作区。准备结果和资源状态同事务保存后才 ack，重复结果不覆盖新尝试。

重试提交携带用户看到的失败 commandId，只为该次失败生成一项新请求；旧 commandId 重放返回当前状态，不能在后续尝试失败后再次创建请求。工作区身份继续沿用 Thread ID，既有目录和文件由节点核实复用。首 Post 下显示必要等待与失败反馈，失败才提供重试按钮；ready 后移除反馈，不展示内部身份或路径。

## 节点身份与执行绑定

节点通过控制面主机的 `POST /api/nodes/enroll` 登记 ID、名称和私有 token；控制面仅保存 token 的 SHA-256 摘要。相同 ID 的不同 token 被拒绝。CLI 传 `local:true` 保存默认本机节点，手动 `-enroll-config` 不设置默认本机身份。

amadeusd 连接 `/ws/amadeusd`，携带 `Authorization: Bearer ...` 与 `X-Amadeus-Node`。首帧上报身份、引擎 Probe 结果和 `projects:[{id,repository}]`。每项项目授权必须与控制面已有项目的节点和仓库标识一致；节点登记不创建项目、不注册或修改 Agent。

CLI 只同步绑定本机且实际路径处于既有 roots 内的项目授权；其他节点、根外或链接越界的仓库不会被自动授权。amadeusd 的真实目录和 roots 检查见 [本机授权](amadeusd.md#本机授权与配置)。

连接成功登记后处理同一节点的心跳及对应工作区结果。节点在线和 ready 取决于当前认证连接，控制面重启后恢复登记信息但保持离线，直到节点重连。迟到的旧连接不能下线或续活新连接。

## 配置合法性与可用性

注册名支持字母、数字、下划线与连字符，最长 64 字符。引擎支持 dsh 与开发用 fake；模型可省略。dsh 选项支持非空字符串 reasoningEffort 与正整数 maxTokens，其他选项拒绝，fake 不接收额外选项。

`GET /api/engines` 展示引擎默认名及当前可用性。结果来自已连接节点的 Probe 上报，离线或不可用时显示原因。Probe 只检查基础启动条件，保存注册也只表示配置已持久保存；认证、模型访问和实际执行需在后续会话中验证。

## 派发、事实与取消

节点连接的派发循环调用 `ClaimNextRun`，只在工作区 ready、项目仓库授权匹配、引擎可用且节点有容量时选择 Thread 队首；同一事务保存 Run、稳定 Dispatch、当时的完整或增量正式 Post、触发 Post、实际工作目录，以及 Thread 与节点两类占用。实际消息超过现有 4 MiB 限制时，在外部副作用前明确失败，不截断协作背景。

`MarkRunDispatched` 在外部发送前持久标记，Session 保存原生句柄、执行位置及已确认输入覆盖的 Post 游标。收到接受、开始或正常结果证据后才推进背景游标；未提交取消不推进。曾经打开或可能接受输入而缺少句柄时，不沿用旧名字创建新原生会话。

明确未创建的拒绝包括容量、关闭、授权、工作区、工具环境和显式 BeforeOpen 对应的 engine_not_opened。释放本次未接纳占用与清理会话存在标记分别判断：只有本次无原生观测/接受/开始、原派发无 Resume、开工前无可能存在标记、当前无句柄且历史没有新的存在证据时，才解除本次派发增加的保守标记。较早 Run 的迟到证据同样保留原绑定；自动重排仍只适用于 capacity 与 node_shutdown。

`AcceptExecutionFact` 核对完整执行关联、命令与实例，分别保存事实和消息身份，重复封装的同一事实只应用一次。事件与结果按节点、实例、序号去重，回执按实际内容去重并校验接纳进展。结果先到时仍接收旧序号的背景证据及后续 Stop；迟到回执不回退已确认进展，停止证据不被更旧结果覆盖。本地断连的 NeedsReconcile 与接受未知分别保存，缓存的旧接受或开始消息不能冒充连接恢复后的当前执行状态。

正常结果的最终输出在事实事务内通过统一发布内核创建 Post，Run 保存 FinalPostID；相同结果重放不重复发布，不同 Work 的相同正文独立保留。发布成功但未确认停止时保持 awaiting_post 及 Thread 占用；资源释放后 Work 变为 completed，移除触发 Post 下提示，下一项按 FIFO 执行。

发布因无效或多个提及被拒绝时，Run 保存 PublicationFailure，Work 保存 PendingFeedbackFor 并进入 correcting，不生成正式 Post、目标参与者或目标工作。取得节点容量并确认上一实例停止后，以新的 Run/Activity/命令在原 Work、参与者、Session 和注册配置上接续；输入纳入当时增量背景及 publicationError 的来源、错误和修正要求。Thread 占用同事务转移，原 Work 的顺序不变。不增加修正次数限制。

未发送的修正遇到重连，或明确未开始而因 capacity、node_shutdown 被拒绝时，保留原反馈来源，继续等待修正；原命令可能执行时仍先核实。数据库保存失败使事实及发布决定一起回滚，不能提前 ack、结算或丢失反馈。空白最终输出明确记为 missing_final_reply 失败，不拼接事件文本或工具日志生成回复。

失败与拒绝分别保留原因，未确认清理继续占用。普通工作因 capacity 或 node_shutdown 明确未开始时恢复 queued；未知执行保持占用，先向原节点核实。Run 与事实保存在内部，未新增公共执行详情入口。

WebSocket 接通登记、心跳、独立工作区准备、Agent 派发、Receipt/Event/Result 持久确认和 ReconcileResponse。节点连接接管、断开标记、派发与快照应用串行处理，旧连接不能把新连接的工作标成 unknown 或解除其待核实状态；目录读取与心跳不等待数据库操作。

重新连接时，尚未标记发送的 Run 释放占用、将 Work 放回队列，重新开工时纳入离线期间的新 Post；已标记发送的 Run 保留原命令、输入及占用，只向节点查询。非终态快照必须属于当前连接已发出的有效轮次，且序号不落后；缺失、旧轮次或 unknown 均不能解锁。查询窗口满时等待原请求返回，避免慢响应被持续淘汰。原 Result 和静态句柄即使由旧查询返回，也经共享事实事务验证保存；包装消息和内嵌事实一起提交，失败全部回滚。旧 Run 的迟到事实不覆盖同 Work 后续 Run 的投影。

### 单项取消与当前工作停止

`CancelQueuedWork` 与领取使用同一事务，只取消仍为 queued 且该 Work 没有节点或 Thread 占用的项。取消保留触发 Post、参与者和 Session，不生成 Run 或回复，也不推进背景游标；重复取消返回原状态。

`StopWork` 对已领取的当前 Work 持久保存 stopId 及 `work_stop`，冻结原 Run、Execution、已知实例和独立 Cancel 命令。重复操作沿用原记录。明确未发送的输入可以本地停止；已发送或待核实的输入保持 stopping 和占用。停止修正中的 Work 清除待反馈来源，领取与发送均核对停止意图，不再生成修正输入，也不重新排队原输入。

节点派发循环优先发送持久停止请求，连接内限频重投，重连沿用原命令。取消回执单独关联停止记录，经同一事实事务去重保存；取消的 accepted 不代表原输入已接受，不推进背景游标。可靠 Stop 可在缺少原 Result 时确认停止并释放占用，不合成原活动终态；没有可靠证据时持续待核实。

迟到的真实 completed 仍按原 Run 发布最终 Post，可将已停止 Work 结算为完成，但不覆盖后续 Run 或解除其占用。取消结果通过显式 SessionNotCreated 及无句柄、无接纳、无既存会话等证据，证明本次尚未创建并解除该次派发的保守存在标记；接纳阶段实例名不能作为证明。明确未创建的拒绝按派发规则核对，已存在的原生会话继续使用原句柄。

详情中的 canStop 从该 Work 的实际占用及停止记录派生。Web 在原触发 Post 旁显示取消、停止、已停止或停止待确认；节点离线时显示等待连接后停止。queued 根据已有节点、工作区和前序工作状态说明等待原因，缺少确切信息时显示等待处理。已发布正文、文件和其他排队项保留，不新增执行详情或历史工作列表。可靠性规则见 [执行协议](execution-protocol.md) 与 [amadeusd](amadeusd.md)。

## HTTP API

| 入口 | 行为 |
|---|---|
| `GET /api/state` | 项目、节点在线状态、引擎基础能力和 localNodeId |
| `GET /api/engines` | 支持的引擎、默认注册名、基础可用性和原因 |
| `GET /api/agents` | 当前用户的注册配置 |
| `GET /api/agents/{id}` | 指定注册配置 |
| `POST /api/agents` | `{name,engineId,model?,options?}` 新增独立注册 |
| `GET /api/projects` | 项目配置列表 |
| `POST /api/projects` | `{name,repository,nodeId?}` 新增项目 |
| `GET /api/threads` | Thread 列表及最后正式 Post 的摘要和时间 |
| `POST /api/threads` | `{clientId,title,projectId,body}` 事务创建 Thread 与首 Post |
| `GET /api/threads/{id}` | Thread、项目、参与者目录、workspace 及按序排列的 Post，触发 Post 带当前 Work |
| `POST /api/threads/{id}/posts` | `{clientId,body}` 发布 Post，提及时原子排队，重复操作复用结果 |
| `POST /api/threads/{id}/workspace/retry` | `{commandId}` 重试该次失败准备，返回当前 workspace；重复提交复用后续请求 |
| `POST /api/threads/{id}/works/{workId}/cancel` | `{}` 事务取消仍为 queued 且无占用的单项 Work，重复取消返回原状态；已领取返回冲突 |
| `POST /api/threads/{id}/works/{workId}/stop` | `{}` 持久停止当前 Work，返回含 stopId/canStop 的当前 Work；跨 Thread 拒绝，重复操作复用原停止身份 |
| `POST /api/nodes/enroll` | `{nodeId,name,token,local?}` 本机管理入口登记节点 |
| `GET /ws/amadeusd` | 已登记节点的执行协议连接，处理工作区准备、派发和持久执行事实 |

写请求拒绝未知字段、非对象及多个 JSON 值，正文上限 1 MiB。错误使用 `{error:{code,message}}`，区分参数错误、名称冲突、记录不存在及内部错误。旧看板、卡片、计划、审批、Task Thread、报告和交付 API 不再提供。
