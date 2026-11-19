# 执行协议 v7

> 修改控制面与 amadeusd 的消息、重放、对账或适配调用前读取本文。
> 数据边界见 [架构](architecture.md)，操作语义见 [适配契约](engine-adapter-contract.md)。

本协议只传递控制面与 amadeusd 之间的执行请求和事实。项目业务由 [控制面](control-plane.md) 维护，本机执行资源由 [amadeusd](amadeusd/README.md) 管理。

当前控制面已接通工作区准备、Agent 派发、执行事实持久确认、断线重启核实、最终回复、活动发帖及当前工作停止。已发送的未决执行在重连后先核实，不重新提交输入；非法最终回复的修正是原 Work 下新的 Run/Activity，使用原会话句柄。交互回复消息保留底层能力，未增加对应产品入口。

## 1. 数据边界

| 所有者 | 对象与最小关联 |
|---|---|
| 控制面 | 用户注册与项目配置；Thread/Post；参与者、逻辑 Session 与 queued Work；工作区准备请求与结果；节点身份及最近登记信息 |
| amadeusd | 本机引擎和可用能力；稳定 worktree 与准备命令；Session、原生 Handle、执行 Instance、Activity；命令回执和待确认事实 |
| 引擎 | 原生上下文、转录与可恢复历史；amadeusd 使用其真实句柄 |

命令、活动、会话和执行尝试均有独立 ID。amadeusd 保存执行账本与事实，不持有控制面业务库，也不解析模型输出来修改项目。控制面保存 Thread、Post、参与者、Session、Work 和 Run，派发使用稳定命令与 Activity，execution.agentId 指参与者 ID，注册配置 ID 另由控制面保存。

`Execution` 为所有执行命令、回执和事实提供六个必填关联：`projectId`、`runId`、`agentId`、`nodeId`、`sessionId`、`activityId`。节点本机授权按项目和仓库匹配，不维护注册 Agent 名单。派发的 config.cwd 必须与 projectId 对应的授权仓库指向同一真实目录，并满足 roots 及节点引擎检查，不能仅凭 ID 或同一父目录取得授权。登记报告已有身份、项目授权及引擎探测结果，不创建项目或改写用户注册配置。

`SessionHandle` 包含 `engineId`、`sessionId`、`nativeId`，可带非敏感 `metadata`。`instanceId` 标识本次运行时实例；释放运行时后恢复可沿用会话和原生句柄，但会产生新的执行实例。Run、进程 PID 和引擎品牌都不能充当持久会话身份。

引擎终态在清理和交付采集前持久保存。若采集中断后重启，仍回传已观测的原终态与模型输出，并标明交付不完整；未知清理继续占用执行资源，不能据此重跑。

## 2. 消息封装

共享实现位于 `packages/protocol`，线格式不含 Go 类型信息。每条消息是一个 UTF-8 JSON 对象，通过经过认证的 WebSocket 文本帧传递；编解码器与连接管理分别负责序列化和传输。

```json
{
  "version": 7,
  "id": "dispatch-1",
  "type": "dispatch",
  "payload": {
    "commandId": "command-1",
    "execution": {
      "projectId": "project-1", "runId": "run-1",
      "agentId": "agent-1", "nodeId": "node-1",
      "sessionId": "session-1", "activityId": "activity-1"
    },
    "config": {"engineId": "fake", "cwd": "/work/amadeus"},
    "input": "检查当前仓库并返回结果。"
  }
}
```

`id` 是这条消息的稳定回传/去重身份，补传保留原值；`commandId` 是操作的幂等身份。同一命令的回执、进度和结果使用各自的消息 ID，均关联原命令 ID。取消和交互回复使用新的命令 ID，并指向已有活动。

仅接收和发送 v7，拒绝其他版本、未知消息、未知字段、空身份、空/null payload 及尾随第二个 JSON 值；字段采用下述大小写。新增字段或消息时升级协议版本，控制面与 amadeusd 同步更新，不保留历史协议读取或指纹升级逻辑。`options` 和交互 `answer` 是显式开放的 JSON；普通字符串、整数、布尔值不携带引擎 SDK 对象。

## 3. 消息目录

方向中的 CP 指控制面，N 指 amadeusd。每条均包含第 2 节的封装，Go 字段的 JSON 名称和校验以 `packages/protocol/messages.go`、`types.go` 为准。

| type | 方向 | payload |
|---|---|---|
| `register` | N → CP | `nodeId/name/version/maxConcurrent`，`engines[]` 的 `id/version?/capabilities/available/diagnostic?`，`projects[]` 的 `id/repository`。项目 ID 不重复，凭据不随登记广播 |
| `heartbeat` | N → CP | `nodeId`；连接时效由接收端记录，只改变可用性 |
| `workspace.prepare` | CP → N | `commandId/nodeId/projectId/workspaceId/repository`，独立准备已授权仓库中的稳定 worktree，不创建引擎会话 |
| `workspace.prepared` | N → CP | 同样五项关联和 `state`；ready 必须带 `cwd/baseRevision` 且无 failure，failed 必须带 `failure` 且无 cwd/baseRevision |
| `dispatch` | CP → N | `commandId/execution/config/input`，可选 `resume`、`workspace{id}`；config 包含 `engineId/cwd` 和可选 `model/systemPrompt/options`，由 amadeusd 校验本机授权 |
| `input` | CP → N | `commandId/execution/instanceId/text`；向明确的现存实例提交下一活动，不能重叠执行或暗中创建新实例 |
| `cancel` | CP → N | `commandId/execution/reason`，可选 `instanceId`；已知实例必须指定，尚未启动时可按已登记的活动撤销 |
| `respond` | CP → N | `commandId/execution/instanceId/requestId/answer`；回答引擎授权或提问，由实际会话能力决定是否可用 |
| `receipt` | N → CP | `commandId/execution/admission`，可选 `instanceId/failure/stop/handle`；见第 4 节 |
| `event` | N → CP | `execution/instanceId/commandId/seq/occurredAt/kind` 和对应载荷；见下文 |
| `result` | N → CP | 同样的关联、序号与时间，`state`，可选 `output/failure/usage/handle/stop/delivery/sessionNotCreated` |
| `ack` | CP → N | `nodeId/messageId`；表示已持久保存某条回传消息，不能代替引擎接受回执 |
| `reconcile.request` | CP → N | `nodeId/requestId/known[]`；每项含 `execution/instanceId?/lastSeq` |
| `reconcile.response` | N → CP | `nodeId/requestId/observations[]`；每项含上述游标、`state` 和可选 `result/handle` |
| `agent.post.request` | N → CP | `requestId/commandId/execution/instanceId/body`，原活动作用域内已经持久接受的主动发帖操作 |
| `agent.post.result` | CP → N | 完整回显前四项，`postId` 或 `failure` 二选一，表示控制面已持久保存的发布决定 |

控制面如何生成稳定 Dispatch 和冻结输入见 [领取与派发](control-plane/execution.md#领取与派发)，节点如何根据命令接纳和提交见 [节点接纳与提交](amadeusd/execution.md#接纳与提交)。

事件 kind 与载荷：`session.opened` 可带真实 `handle`，无持久句柄时不编造；`activity.started` 无附加载荷；`message` 带 `text`；`tool.call/tool.result` 带 `tool`；`usage` 带非负 `inputTokens/outputTokens`；`interaction.request` 带 `interaction{requestId,kind,prompt}`；`stop` 带停止证据。每条只能带与 kind 对应的载荷。`interaction.kind` 为 `approval` 或 `question`。工具调用至少包含 `callId/name`，结果至少包含 `callId`，可带 `input/output/isError`。

引擎的 available 与 diagnostic 来自驱动 Probe。dsh 的探测只证明启动程序等基本条件；认证和模型访问仍需实际执行验证。控制面如何核对首帧和项目授权、恢复连接状态，见 [连接登记与就绪](control-plane/project-node-binding.md#连接登记与就绪)。

每个执行实例的 event 与 result 共用从 1 开始、严格递增的 `seq`，跨活动不重置；重放保留原序号、消息 ID 和时间。接收端按节点、实例、序号去重并核验活动关联，不能把 `occurredAt` 当作跨机器排序依据。对账游标按活动记录最近事实，可存在序号间隔。尚未 ack 的可重放消息由 [amadeusd 的执行日志](amadeusd/execution.md#持久执行与连接恢复) 持久保留。

## 4. 接受、终态与取消

以下 admission 状态描述输入命令的回执。取消命令回执的含义见 [执行停止](#执行停止)。

| admission | 含义 |
|---|---|
| `admitted` | amadeusd 已接纳待确认，尚无引擎接受证据 |
| `accepted` | 引擎按其协议确认接受，必须携带 `instanceId`；尚不证明活动开始或完成 |
| `rejected` | 明确未接受，必须给出 `failure{code,message}` |
| `unknown` | 接受与否无法证明，必须给出原因，等待对账 |

`activity.started` 是开始事实，`result` 是活动终态。每个活动最多一个终态。`state` 为 `completed/failed/cancelled`，failed 必须保留失败原因。`output` 是原始模型输出。控制面如何据此发布 Post、修正回复和结算 Work，见 [最终回复与工作结算](control-plane/execution.md#最终回复与工作结算)。

`workspace{id}` 为项目下稳定的工作区身份，config.cwd 仍指已授权仓库；实际 worktree 由 amadeusd 选择。`delivery{workspaceId,repository,cwd,baseRevision,diff,artifacts,diagnostic?}` 是 amadeusd 在停止确认后采集的交付快照，与原始 output 分离。repository 保留 dispatch.config.cwd 原始标识供接收端核对，cwd 是实际工作目录。每个 artifact 含 name、mediaType、data（base64 文件字节），支持 text/plain、image/png、image/jpeg，总文件字节与 diff 不超过 2 MiB。没有 diagnostic 的完整快照必须有确认停止的证据；不完整快照明确说明原因。保留这些底层字段不引入首版 diff 或附件界面。

执行帧不超过 4 MiB。一次对账允许拆成多条 reconcile.response，各帧保留请求的 requestId，观察结果的并集覆盖请求记录；完整交付结果分帧回传，不能将多份文件快照聚合成无法接收的大帧。

### 执行停止

`StopEvidence` 分别表达 `mode`（none/turn/process）、`requested`、`activityStopped`、`sessionUsable`、`root` 和 `workload`，可带诊断 `detail`。root/workload 为 `live/unproven/exited/not_applicable`。`requested` 表示已向目标发出请求，不证明停止。`not_applicable` 只用于确实没有对应受管进程的情况，不能用于掩盖观测缺失。

取消终态必须证明活动已停止，且其工具工作负载已退出或确实不适用；process 降级还要求父进程退出或不适用，且不能宣称会话仍可用。turn 取消允许父进程继续存活。仅发信号、收到回执、等待超时或 WebSocket 断开，都不足以产生 cancelled。

原生活动完成先赢得终态时，迟到取消不改写 completed；随后清理错误用独立 `stop` 事件记录。completed 可同时携带未证实清理的信息，这不抹掉已经观测到的模型结果，也不允许未经核查直接复用仍占用的执行资源。

取消回执使用取消自己的 commandId，回显原 Execution，并关联已知实例。取消的 accepted 仅确认该取消命令已处理。回执可携带真实句柄及独立 StopEvidence，只有符合上述条件的证据才证明停止。独立证明可以先于原 Result 到达，无需分配原活动的结果或序号。迟到的真实 Result 仍归原活动。

`result.sessionNotCreated=true` 是显式的未创建证明，只允许 cancelled、无 handle/output、可靠 stop，且 stop.mode=none、sessionUsable=false、root/workload=not_applicable。节点只在原生工厂尚未打开、没有恢复句柄或既有实例的明确接纳阶段使用；构造已经开始、查无记录或实例名带 admission 前缀均不能代替此证明。控制面另核对已有接纳、句柄和会话证据，拒绝矛盾事实，允许后来原名字首次建立真实会话。

取消意图、停止证据和本机容量见 [节点执行停止](amadeusd/execution.md#执行停止)。停止回执核对及工作结算见 [控制面工作停止](control-plane/execution.md#单项取消与当前工作停止)。引擎如何取得证据见 [适配契约](engine-adapter-contract.md#6-取消与资源释放)。

## 5. 重复、断连与恢复规则

| 情况 | 处理规则 |
|---|---|
| 同一 commandId、相同完整请求 | 返回已登记回执/事实，不提交第二次输入；命令记录须先于外部副作用持久建立 |
| 同一 commandId、不同请求 | 拒绝身份冲突，不覆盖先前执行；重试业务尝试使用新的 Run 和命令 |
| 引擎可能已接受但回执丢失 | 保留 unknown/待确认并对账；恢复传输不等于允许重新执行命令 |
| 旧 activity/instance 的取消迟到 | 只查询或处理原目标，不能取消新活动或新实例 |
| 执行连接断开或执行服务重启 | 未确认事实持久保留，未知结果等待核实；不推定引擎停止，不自动重跑 |
| 取消回执或确认丢失 | 使用持久的原取消命令重投、补传；已证明停止的本地标记与回执共同恢复，缺少证明则继续占用 |
| 对账没有相关记录 | 返回 unknown，不能把“没有本地记录”当作未执行证明 |
| 对账返回终态 | 必须附可校验的原 result，关联、状态和序号与快照一致，再按正常结果路径去重落库 |
| 恢复历史缺失、工作环境不匹配或能力不支持 | 明确拒绝；新建会话需要独立决定，不能冒充原生恢复 |

对账的非终态为 `unknown/queued/running`；running 必须标明实例，已知序号也必须标明实例。对账响应应覆盖请求中的活动，额外回报本机未确认活动；CP 将缺少响应的条目保留为待对账，不能按“未出现”结算。禁止凭内存中的 unknown 状态承诺跨重启幂等。

requestId 关联当前连接发出的查询轮次。控制面仅用当前连接已发出、且不早于已应用轮次的响应更新非终态；较旧快照不能解除待核实状态。每个连接最多保留八个未应答轮次，窗口满时暂停新查询，不淘汰仍可能返回的慢请求。同轮分帧响应均可应用，已收到较新轮次后忽略旧轮次的动态状态。

旧响应仍可补齐原生 handle 或回传原 result，经相同事实事务校验、去重和保存后才 ack。handle 的原生身份及 metadata 不可变；快照与内嵌 result 同时携带 handle 时必须完全相同。queued 只表示当前节点仍持有、尚未提交输入的活动；节点重启后的未决记录及查无记录均返回 unknown。快照如何推进 Work 与 Run 见 [控制面断连与对账](control-plane/execution.md#断连与对账)。

### 工作区准备

workspace.prepare 表示在指定节点为项目准备稳定 worktree，以 workspaceId 关联资源，以 commandId 关联单次尝试。准备命令和结果各自独立于模型执行，结果没有实例或事件序号。workspace.prepared 回显原请求的五项关联。ready 表示节点已创建或核实并记录对应 worktree，failed 报告该次尝试的失败原因。

连接恢复后沿用原准备命令，已有结果保持原消息 ID 和内容。控制面持久接受结果后发送 ack，节点可据此移除待传消息。明确失败后可用新 commandId 重试，沿用原 workspaceId。

路径、资源状态和恢复见 [节点工作区准备](amadeusd/workspace.md#资源与准备命令)，命令派发、结果核对和重试见 [控制面工作区准备](control-plane/workspace.md#请求与结果)。

### 活动发帖

`agent.post.request` 表示节点已在原活动作用域内持久接纳操作。请求可晚于该活动的终态或对账响应到达，始终指向原命令、Execution 和实例。同一节点重投同一 requestId 时保留原身份和正文。

`agent.post.result` 回显 requestId、commandId、Execution 和 instanceId，携带成功的 postId 或拒绝原因。它证明控制面已持久保存该操作的决定。重复请求沿用原决定，完整匹配的结果在节点持久保存后才结束该请求的重传。普通 ack 不结算发帖请求。

发帖凭据的校验、持久接纳与重传见 [节点活动发帖](amadeusd/agent-post.md#发布与重放)，原派发核对与决定落库见 [控制面 Agent 发帖](control-plane/thread-posts.md#agent-发帖)。

## 6. 内部 Go 适配接口

执行消息在 amadeusd 内部被转换为工厂与会话调用。接口定义、能力收窄以及调用生命周期由 [适配契约](engine-adapter-contract.md#4-最小操作与可选能力) 维护；具体引擎的进程与历史管理见 [节点引擎接入](amadeusd/engines.md)。

## 7. 完整业务路径与样例

节点使用已登记的私有 token 建立连接，发送 register 并持续发送 heartbeat。Thread 保存后独立准备工作区；节点授权和引擎可用时，控制面领取队首 Work、冻结背景、持久标记发送，再派发 Dispatch。节点创建或恢复会话并输入，回传的 Receipt/Event/Result 经控制面校验和事务提交后才 ack。最终发布或拒绝决定与结果一起保存，发布成功及停止确认后才释放 Thread；需要修正时沿用原 Work 和会话，以新命令提交具体错误。

[`flow.json`](../../packages/protocol/testdata/flow.json) 提供当前版本注册及两组 dispatch/result 的编解码样例；Thread 工作区和实际派发另有进程验收。以下时序说明执行关联与持久确认规则。

```mermaid
sequenceDiagram
  participant C as 执行协议调用方
  participant N as amadeusd runtime
  participant E as 引擎会话
  C->>N: dispatch（稳定 commandId）
  N->>N: 持久登记命令与接纳回执
  N->>E: 创建或恢复会话，提交输入
  E-->>N: 接受、活动开始与终态证据
  N->>N: 持久保存执行事实与 outbox
  N-->>C: receipt / event / result
  C->>C: 校验关联、去重并持久保存
  C->>N: ack（原 messageId）
  N->>N: 删除已确认的 outbox 消息
```
