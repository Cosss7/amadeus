# 执行协议

本文说明 `amadeusd` 向 Runtime 交接命令和接收执行事实时的消息、身份关联、确认和重放。发出请求和处理事实的业务规则见 [工作派发与结算](app/execution.md)，执行账本、接纳和清理见 [Runtime 执行生命周期](amadeusd/execution.md)，对引擎的调用见 [引擎适配契约](engine-adapter-contract.md)。相关入口见 [本机 HTTP 与存储](app.md) 与 [Runtime](amadeusd/README.md)。

## 1. 数据边界

`Execution` 关联一次执行的 `projectId`、`runId`、`agentId`、`nodeId`、`sessionId` 和 `activityId`，六项均必填。agentId 指 Thread 参与者，sessionId 指逻辑会话，runId 和 activityId 分别标识本次执行尝试和本轮输入活动。`config.cwd` 指已准备的项目目录，Runtime 按本机允许目录和账本核对。[节点配置与授权](amadeusd/configuration.md#节点配置与授权)

`SessionHandle` 包含 `engineId`、`sessionId`、`nativeId`，可带非敏感 `metadata`。`instanceId` 标识本次运行时实例；释放运行时后恢复可沿用会话和原生句柄，但会产生新的执行实例。Run、进程 PID 和引擎品牌都不能充当持久会话身份。

Runtime 与适配器如何使用句柄与运行时实例，见 [适配器身份与持久句柄](engine-adapter-contract.md#3-身份与持久句柄)。

## 2. 消息封装

共享实现位于 `packages/protocol`。两端经无缓冲的进程内通道交接 `Frame`，其中包含消息 ID 和通过校验的 Go 消息。发送成功表示对端已取走消息及其可变字段。关闭链路会释放两端等待中的收发。持久接收由各消息的确认规则决定。 [进程内链路](../../packages/protocol/local_link.go) · [接收执行事实](app/execution.md#接收执行事实) · [执行账本与确认](amadeusd/execution.md#持久执行与连接恢复)

`id` 标识传输封装，重发同一待传帧时保留原 ID。`commandId` 标识操作，同一命令的回执、进度和结果都关联它。重投重复命令时，已存事实可能重新封装为新消息，仍按事实身份去重。取消使用自己的命令 ID，并指向已有活动。

大小预算由生产端按编码后的大小执行。`amadeusd` 校验完整 `dispatch` 封装，超过 4 MiB 时将本次尝试记为 `input_too_large` 并保留 Thread 原有内容。Runtime 把非空对账响应拆成单项消息，每条沿用同一 `requestId` 并完整携带该项的 Result，单条编码超过 4 MiB 时返回错误。带工作区的 Result 预留对账封装空间，超出快照预算时保留原始输出并裁剪交付内容。 [派发输入与失败结算](app/execution.md#领取与派发) · [Runtime 对账](amadeusd/execution.md#持久执行与连接恢复) · [交付快照预算](amadeusd/workspace.md#执行与快照)

需要保存完整待传消息时，Runtime 使用 v8 JSON 封装，读取时解码为 Go 消息。命令内容指纹和大小预算也使用这个编码。解码时校验版本、消息类型、字段及消息身份。变更持久编码时，同步更新版本及读写两侧的消息定义。`options` 和交互 `answer` 允许携带未预定义结构的 JSON 值。 [编解码校验](../../packages/protocol/codec.go)

## 3. 消息目录

下表列出进程内消息及账本中的 `Result`。字段采用持久编码中的名称，`LocalResultReady` 使用 Go 字段。字段和校验以 `packages/protocol` 的定义为准。

| 消息或事实 | 方向或位置 | 内容 |
|---|---|---|
| `register` | Runtime → `amadeusd` | `nodeId/name/version/maxConcurrent`，`engines[]` 的 `id/version?/capabilities/available/diagnostic?` |
| `heartbeat` | Runtime → `amadeusd` | `nodeId`，更新当前执行端的最近活动时间 |
| `project.prepare` | `amadeusd` → Runtime | `commandId/nodeId/projectId/projectName/directory?/remoteUrl?/useLocal?`，准备或核实项目目录 |
| `project.prepared` | Runtime → `amadeusd` | `commandId/nodeId/projectId/state`，ready 携带 `directory` 及可选 `git`，failed 携带 `failure` |
| `workspace.prepare` | `amadeusd` → Runtime | `commandId/nodeId/projectId/workspaceId/repository/threadId?`，在已准备的项目目录准备 Thread 工作区 |
| `workspace.prepared` | Runtime → `amadeusd` | `commandId/nodeId/projectId/workspaceId/repository/state`，ready 携带 `cwd` 和 `baseRevision` 或 `nonGit`，failed 携带 `failure` |
| `dispatch` | `amadeusd` → Runtime | `commandId/execution/config/input`，可选 `resume`、`workspace{id}`；config 包含 `engineId/cwd` 和可选 `model/systemPrompt/options`，由 Runtime 校验本机授权 |
| `input` | `amadeusd` → Runtime | `commandId/execution/instanceId/text`，Runtime 可对现存实例提交下一活动。当前 Thread 调度使用 `dispatch`。实例核对和复用见 [接纳与提交](amadeusd/execution.md#接纳与提交) |
| `cancel` | `amadeusd` → Runtime | `commandId/execution/reason`，可选 `instanceId`；已知实例必须指定，尚未启动时可按已登记的活动撤销 |
| `respond` | `amadeusd` → Runtime | `commandId/execution/instanceId/requestId/answer`，为引擎交互回复保留的编解码格式。当前 Runtime 返回不支持 |
| `receipt` | Runtime → `amadeusd` | `commandId/execution/admission`，可选 `instanceId/failure/stop/handle`；见第 4 节 |
| `event` | Runtime → `amadeusd` | `execution/instanceId/commandId/seq/occurredAt/kind` 和对应载荷；见下文 |
| `result` | 执行账本及对账响应 | 同样的关联、序号与时间，`state`，可选 `output/failure/usage/handle/stop/delivery/sessionNotCreated` |
| `LocalResultReady` | Runtime → `amadeusd` | `CommandID`，`Frame.ID` 标识所引用的待处理记录。见 [最终结果通知](#最终结果通知) |
| `ack` | `amadeusd` → Runtime | `nodeId/messageId`，确认已提交的执行回执、事件、项目目录或工作区准备结果及对账响应 |
| `reconcile.request` | `amadeusd` → Runtime | `nodeId/requestId/known[]`；每项含 `execution/instanceId?/lastSeq` |
| `reconcile.response` | Runtime → `amadeusd` | `nodeId/requestId/observations[]`；每项含上述游标、`state` 和可选 `result/handle` |
| `agent.post.request` | Runtime → `amadeusd` | `requestId/commandId/execution/instanceId/body`，原活动作用域内已经持久接受的主动发帖操作 |
| `agent.post.result` | `amadeusd` → Runtime | 完整回显前四项，`postId` 或 `failure` 二选一，表示 `amadeusd` 已持久保存的发布决定 |

`amadeusd` 如何生成稳定 Dispatch 和冻结输入见 [领取与派发](app/execution.md#领取与派发)，Runtime 如何根据命令接纳和提交见 [Runtime 接纳与提交](amadeusd/execution.md#接纳与提交)。

事件 kind 与载荷：`session.opened` 可带真实 `handle`，无持久句柄时不编造；`activity.started` 无附加载荷；`message` 带 `text`；`tool.call/tool.result` 带 `tool`；`usage` 带非负 `inputTokens/outputTokens`；`interaction.request` 带 `interaction{requestId,kind,prompt}`；`stop` 带停止证据。每条只能带与 kind 对应的载荷。`interaction.kind` 为 `approval` 或 `question`。工具调用至少包含 `callId/name`，结果至少包含 `callId`，可带 `input/output/isError`。

首次消息 `register` 带入本次启动的探测结果和容量。`available` 与 `diagnostic` 来自驱动 Probe，`amadeusd` 核实执行身份后使用这份登记。 [Runtime 如何构造登记](amadeusd/engines.md#探测与登记) · [本机执行端登记与就绪](app/project-node-binding.md#连接登记与就绪)

同一执行实例产生的 event 与 result 共用从 1 开始递增的 `seq`，跨活动延续。重放事实保留原序号和时间，接收端按节点、实例、序号去重并核验活动关联。事实可能因重放乱序到达，`occurredAt` 是观测时间。对账游标按活动记录最近事实，可存在序号间隔。[Runtime 执行账本](amadeusd/execution.md#持久执行与连接恢复) · [接收执行事实](app/execution.md#接收执行事实)

## 4. 接受、终态与取消

以下 admission 状态描述输入命令的回执。取消命令回执的含义见 [执行停止](#执行停止)。

| admission | 含义 |
|---|---|
| `admitted` | Runtime 已接纳待确认，尚无引擎接受证据 |
| `accepted` | 引擎按其协议确认接受，必须携带 `instanceId`；尚不证明活动开始或完成 |
| `rejected` | 明确未接受，必须给出 `failure{code,message}` |
| `unknown` | 接受与否无法证明，必须给出原因，等待对账 |

`activity.started` 是开始事实，`result` 是活动终态。每个活动最多一个终态。`state` 为 `completed/failed/cancelled`，failed 必须保留失败原因。`output` 是原始模型输出。证据从引擎发出的边界见 [适配器投递与执行结果](engine-adapter-contract.md#5-投递与执行结果)，业务投影见 [最终回复与工作结算](app/execution.md#最终回复与工作结算)。

### 交付快照

`workspace{id}` 标识 Thread 在执行节点上的稳定工作区，`config.cwd` 指项目目录。`delivery{workspaceId,repository,cwd,baseRevision?,nonGit?,diff,artifacts,diagnostic?}` 的 repository 回显 `dispatch.config.cwd`，cwd 是实际工作目录。Git 工作区须提供基准提交，`nonGit: true` 时无基准提交且 diff 为空。每项 artifact 含 name、mediaType、data，文件字节在 Go 中以 `[]byte` 表示，写入 JSON 时使用 base64。支持 text/plain、image/png、image/jpeg，文件字节与 diff 合计最多 2 MiB。无 diagnostic 的完整快照须伴随可靠停止证据。[Runtime 快照采集](amadeusd/workspace.md#执行与快照)

### 执行停止

`StopEvidence` 分别表达 `mode`（none/turn/process）、`requested`、`activityStopped`、`sessionUsable`、`root` 和 `workload`，可带诊断 `detail`。root/workload 为 `live/unproven/exited/not_applicable`。`requested` 表示已向目标发出请求，不证明停止。`not_applicable` 只用于确实没有对应受管进程的情况，不能用于掩盖观测缺失。

取消终态必须证明活动已停止，且其工具工作负载已退出或确实不适用。process 降级还要求父进程退出或不适用，且不能宣称会话仍可用。turn 取消允许父进程继续存活。只有取得并保存可靠停止证据，才能产生 cancelled。

原生活动完成先赢得终态时，迟到取消不改写 completed；随后清理错误用独立 `stop` 事件记录。completed 可同时携带未证实清理的信息，这不抹掉已经观测到的模型结果，也不允许未经核查直接复用仍占用的执行资源。

取消回执使用取消自己的 commandId，回显原 Execution，并关联已知实例。取消的 accepted 仅确认该取消命令已处理。回执可携带真实句柄及独立 StopEvidence，只有符合上述条件的证据才证明停止。独立证明可以先于原 Result 到达，无需分配原活动的结果或序号。迟到的真实 Result 仍归原活动。

`result.sessionNotCreated=true` 是显式的未创建证明，只允许 cancelled、无 handle/output、可靠 stop，且 stop.mode=none、sessionUsable=false、root/workload=not_applicable。Runtime 只在原生工厂尚未打开、没有恢复句柄或既有实例的明确接纳阶段使用；构造已经开始、查无记录或实例名带 admission 前缀均不能代替此证明。`amadeusd` 另核对已有接纳、句柄和会话证据，拒绝矛盾事实，允许后来原名字首次建立真实会话。

取消意图、停止证据和本机容量见 [Runtime 停止执行](amadeusd/execution.md#执行停止)。停止回执核对及工作结算见 [Work 停止与结算](app/execution.md#单项取消与当前工作停止)。引擎如何取得证据见 [适配契约](engine-adapter-contract.md#6-取消与资源释放)。

## 5. 重复、断连与恢复规则

| 情况 | 处理规则 |
|---|---|
| 同一 commandId、相同完整请求 | 返回已登记回执/事实，不提交第二次输入；命令记录须先于外部副作用持久建立 |
| 同一 commandId、不同请求 | 拒绝身份冲突，不覆盖先前执行；重试业务尝试使用新的 Run 和命令 |
| 引擎可能已接受但回执丢失 | 保留 unknown/待确认并对账；恢复传输不等于允许重新执行命令 |
| 旧 activity/instance 的取消迟到 | 只查询或处理原目标，不能取消新活动或新实例 |
| 运行中的链路任一端退出 | 服务进入关闭流程，已保存且未确认的事实保留在账本 |
| 服务再次启动并登记本机执行端 | 重发待确认的消息和待处理的结果通知，仍无证据的已发送执行等待核实 |
| 取消回执或确认丢失 | 沿用原取消命令身份，补传原目标的证据 |
| 对账没有相关记录 | 返回 unknown，不能把“没有本地记录”当作未执行证明 |
| 对账返回终态 | 必须附可校验的原 result，关联、状态和序号与快照一致，沿用执行事实校验和去重逻辑 |
| 恢复历史缺失、工作环境不匹配或能力不支持 | 明确拒绝；新建会话需要独立决定，不能冒充原生恢复 |

正常关闭时暂时保留链路以处理已经保存的事实。重新启动时建立新链路，从共享库补传待确认的消息和待处理的结果通知。 [服务退出顺序](amadeusd/execution.md#服务退出) · [恢复 Work 状态](app/execution.md#断连与对账)

对账的非终态为 `unknown/queued/running`。`running` 和包含已知序号的观察都需要标明实例。对账响应覆盖请求中的活动，并额外回报本机未确认的活动。`amadeusd` 将缺少响应的条目保留为待对账。跨进程的幂等性依赖持久的命令与事实记录。

requestId 关联当前连接发出的查询轮次。接收端仅用当前连接已发出、且不早于已应用轮次的响应更新非终态。同轮分帧响应均可应用，已收到较新轮次后忽略旧轮次的动态状态。

旧响应仍可补齐原生 `handle` 或回传原 Result，经相同事实事务校验、去重和保存后才 ack。句柄的原生身份和 `metadata` 不可变。快照与内嵌 Result 各自携带句柄时，两者必须完全相同。`queued` 要求当前进程仍持有该活动，且记录仍在打开会话前的 `admitted` 阶段。从重启前恢复的活动若仍无终态，以及查无记录的活动，均返回 `unknown`。 [Runtime 如何得出观察状态](amadeusd/execution.md#持久执行与连接恢复) · [更新 Work 与 Run](app/execution.md#断连与对账)

### 最终结果通知

Runtime 将最终 `Result` 写入命令账本，并在同一事务中写入指向该命令的待处理记录。`LocalResultReady` 通过 Go 通道携带记录 ID 和命令 ID。应用侧按记录 ID 从共享库读取原结果，核对命令和执行身份，并在保存发布决定的事务中删除待处理记录。记录删除后，重复通知直接结束。事务回滚时，原结果和待处理记录可在重启后继续使用。 [Runtime 结果记账](amadeusd/execution.md#持久执行与连接恢复) · [应用侧发布](app/execution.md#最终回复与工作结算)

### 项目目录准备

`amadeusd` 发送 `project.prepare` 核对已有本地目录时提供明确的 directory 和 `useLocal: true`。结果回显命令、执行端和项目身份，ready 提供规范路径及 Git 类型。准备消息独立于引擎执行。重启恢复时沿用原 commandId 和结果消息 ID，`amadeusd` 持久确认后移除待传消息。[项目目录准备请求](app/project-node-binding.md#项目目录准备) · [Runtime 目录准备](amadeusd/workspace.md#项目目录准备)

### 工作区准备

`workspace.prepare` 在已准备的项目目录创建或核实 Thread 工作区。workspaceId 关联资源，commandId 关联单次尝试。准备 Thread 工作区时，threadId 随命令提供，普通目录以它命名。准备命令和结果各自独立于模型执行，结果没有实例或事件序号。ready 表示 Runtime 已创建或核实相应 Git worktree 或普通目录，failed 提供失败原因。

服务重启后沿用原准备命令，已有结果保持原消息 ID 和内容。`amadeusd` 持久接受结果后发送 ack，Runtime 可据此移除待传消息。明确失败后可用新 commandId 重试，沿用原 workspaceId。

路径、资源状态和恢复见 [Runtime 工作区准备](amadeusd/workspace.md#资源与准备命令)，命令派发、结果核对和重试见 [Thread 工作区准备状态](app/workspace.md#请求与结果)。

### 活动发帖

`agent.post.request` 表示 Runtime 已在原活动作用域内持久接纳操作。请求可晚于该活动的终态或对账响应到达，始终指向原命令、Execution 和实例。同一节点重投同一 requestId 时保留原身份和正文。

`agent.post.result` 回显 requestId、commandId、Execution 和 instanceId，携带成功的 postId 或拒绝原因。它证明 `amadeusd` 已持久保存该操作的决定。重复请求沿用原决定，完整匹配的结果由 Runtime 持久保存后才结束该请求的重传。普通 ack 不结算发帖请求。

发帖凭据的校验、持久接纳与重传见 [Runtime 活动发帖](amadeusd/agent-post.md#发布与重放)，原派发核对与决定落库见 [Agent 发帖的发布规则](app/thread-posts.md#agent-发帖)。

## 6. 派发与事实确认示例

[`flow.json`](../../packages/protocol/testdata/flow.json) 提供 JSON 编解码样例。本机处理回执、事件和最终结果的流程如下。

```mermaid
sequenceDiagram
  box amadeusd
    participant C as 派发与发布
    participant N as Runtime
  end
  participant E as 引擎会话
  C->>N: dispatch（稳定 commandId）
  N->>N: 持久登记命令与接纳回执
  N->>E: 创建或恢复会话，提交输入
  E-->>N: 接受与活动开始证据
  N->>N: 持久保存回执和事件
  N-->>C: receipt / event
  C->>C: 校验关联、去重并持久保存
  C->>N: ack（原 messageId）
  N->>N: 删除已确认的 outbox 消息
  E-->>N: 终态证据
  N->>N: 保存终态检查点
  N->>N: 核实清理并采集交付
  N->>N: 同事务保存最终结果和待处理记录
  N-->>C: LocalResultReady（待处理记录 ID 与命令 ID）
  C->>C: 读取账本，同事务应用结果并删除待处理记录
```
