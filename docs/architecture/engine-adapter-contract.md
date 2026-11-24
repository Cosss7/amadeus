# 引擎适配契约

修改驱动、会话能力、引擎输入或停止证据时读本文。适配器向 amadeusd 的 Runtime 提供进程内的工厂和会话接口。Runtime 用这些接口创建或打开原生会话、提交输入、读取观察并取得停止证据。 [Runtime 接纳与提交](amadeusd/execution.md#接纳与提交) · [执行协议](execution-protocol.md)

## 1. 边界与默认形态

当前两个 Go 驱动均在 amadeusd 内运行。fake 在进程内模拟会话，dsh 驱动经 stdio JSON-RPC 管理独立的引擎进程。Runtime 持有注册表和活动实例，适配器负责将原生观察映射为会话事件和停止证据。 [Runtime 内部结构](amadeusd/README.md#内部结构) · [启动配置与驱动探测](amadeusd/engines.md#探测与登记)

## 2. 注册与复用

注册表按引擎 ID 持有可共享的 Driver。`Definition` 提供标识和能力上限，`Probe` 根据传入配置报告可用性、版本、诊断和可用能力。Runtime 启动时探测，并提交结果供登记。打开或恢复会话时，注册表还会按当前会话配置探测一次，通过后才调用 `Create` 或 `Resume` 取得独立实例。 [启动探测与登记](amadeusd/engines.md#探测与登记) · [打开及恢复前的检查](../../services/amadeusd/internal/engine/registry.go)

Session 保存自己的原生句柄、当前活动、事件订阅和待答复请求。创建、提交、原生事件和停止操作推进这些状态。引擎持有持久历史，通用进程监管负责节点持有的进程和工作负载。

## 3. 身份与持久句柄

逻辑 sessionId 关联原生会话的上下文，instanceId 标识一次实际运行实例。创建或恢复实例时，适配器保留传入的逻辑 sessionId，并提供本次 instanceId。释放运行时后沿原生句柄恢复时，使用新的实例身份。

恢复前要核对引擎、逻辑会话和真实的原生句柄。恢复失败时明确返回原因，保留原有历史。会话历史能否恢复，由适配器依据真实持久位置和配置核实。句柄元数据仅承载恢复用的非敏感信息，凭据来自本机执行环境。[协议身份字段](execution-protocol.md#1-数据边界) · [Runtime 接纳与提交](amadeusd/execution.md#接纳与提交)

## 4. 最小操作与可选能力

| 接口 | 操作与保证 |
|---|---|
| `Driver` | Definition、Probe、Create。创建返回隔离的会话实例，启动与协议就绪失败须保留各自证据 |
| `Resumer` | Resume。仅当实际配置支持时，使用匹配的原生句柄打开实例 |
| `Session` | Info、Submit、Updates、Close。输入、事件与终态关联原活动和实例 |
| `Interrupter` | Interrupt 按 activityId 处理目标，调用者先核对实际实例 |
| `Responder` | Respond 按 requestId 回应引擎交互。当前协议执行入口的支持情况见 [消息目录](execution-protocol.md#3-消息目录) |
| `ToolEnvironmentUpdater` | SetToolEnvironment 在空闲实例上替换下一活动的本机工具环境，保留旧活动身份的隔离 |

`Definition`、`Probe` 和实例能力逐层收窄。注册表校验恢复入口，创建或恢复时校验实际句柄、更新流和可选中断或交互入口。恢复返回的 `nativeId` 必须与原句柄一致。返回的实例校验失败时，注册表调用 `Close` 并保留取得的清理证据。工厂既未报错也未返回实例时，注册表报告不确定。 [Go 接口](../../services/amadeusd/internal/engine/engine.go) · [驱动注册与校验](../../services/amadeusd/internal/engine/registry.go)

Submit 的 context 约束调用等待，实际活动以后续终态或显式中断为准。Runtime 通过 OpenOptions.ToolEnvironment 提供活动发帖命令和私有调用配置。Runtime 选择实例和复用的条件见 [接纳与提交](amadeusd/execution.md#接纳与提交)，发帖凭据的作用域见 [Runtime 活动发帖](amadeusd/agent-post.md#活动作用域)。

## 5. 投递与执行结果

适配器分别报告输入接受、活动开始和原生终态。Updates 每项携带一个 Event 或 Result，保留来源身份、序号及该活动的输出或失败证据。原生句柄经确认后可随回执或 SessionOpened 交给节点。无法证明输入已被接受时回报 unknown，缺少可核实终态时保留执行不确定性。最终输出取自原生引擎可确认的工作结束边界。[执行事实语义](execution-protocol.md#4-接受终态与取消) · [dsh 的结束边界](amadeusd/engines.md#dsh)

BeforeOpen 表示本次尚未构造原生运行实例。FailedOpen 保留已知实例、句柄和停止证据，适用于同次构造已经产生需清理的资源。Runtime 依据这两类证据决定本次接纳与占用。[构造错误类型](../../services/amadeusd/internal/engine/open_error.go) · [Runtime 接纳与提交](amadeusd/execution.md#接纳与提交)

## 6. 取消与资源释放

Interrupt 针对原活动，Close 针对整个运行实例。适配器分别报告活动停止、会话能否继续使用、父进程及受管工具工作负载的退出状态。原生活动已完成时，后续清理使用独立证据。Close 释放进程、连接与订阅，持久历史可继续用于恢复。

适配器使用引擎原生取消与公共进程监管取得证据。进程级终止应说明对会话复用的影响，外部服务只报告实际可观察的资源状态。[停止证据与确认条件](execution-protocol.md#执行停止) · [节点停止与容量释放](amadeusd/execution.md#执行停止)

## 7. 契约验证

实现或修改适配器时，用现有离线测试核对能力收窄、原生句柄恢复、会话隔离和取消与终态竞争。[驱动契约测试](../../services/amadeusd/internal/engine/registry_test.go) · [fake 会话测试](../../services/amadeusd/internal/engine/fake/fake_test.go) · [dsh 终态测试](../../services/amadeusd/internal/engine/dsh/output_test.go)
