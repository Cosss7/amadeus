# 代码设计约束

记录修复中发现、能指导其他代码改动的设计约束。新增条目时写清适用条件，并给出一个能检验该约束的场景。

## 状态转移依据对应的证据

设计涉及外部副作用、异步结果或资源交接的代码时，先明确每项状态回答什么问题、由哪个模块提供证据。将可以独立变化的事实分别建模，并在接口中用可区分的类型或字段传递。错误诊断记录失败的阶段和原始原因。状态转移使用与该判断对应的结构化证据。

- 证据不足时，只将对应的判断标为待核实。断线、超时和重启后保留已确认的事实与原始诊断。收到迟到的证据时，先核对它属于原来的操作和资源实例。
- 自动重试可能产生副作用的操作，须有证据表明原操作未生效，或有协议保证可按原操作身份安全重放。交接独占资源前，须确认原持有者已释放该资源。需要跨重启恢复时，先保存释放证明，再交接。

例如，引擎确认接收输入后，在返回结果前断线。接收状态仍然成立，执行结果需要核实。即使可以确认输入未提交，已启动的进程仍可能占用工作区。取得释放证明后可以交接工作区，原执行结果仍可能无法确认。 [协作与执行的交接](domain/execution-handoff.md) · [观测失败后保留接收事实的回归测试](../services/amadeusd/internal/app/project/execution_issue_test.go) · [重启后保留接收证据的回归测试](../services/amadeusd/internal/executor/execution_evidence_test.go)

## 配置目录和注册校验归引擎适配器

当配置随引擎变化时，由同一个适配器提供选择目录和注册校验。注册校验依据已知的引擎配置，运行时探测负责判断当前能否执行。

例如，添加一个提供模型和推理强度目录的引擎后，通用注册入口和表单可直接使用该目录。引擎离线时，用户仍能保存适配器认可的配置。 [注册接口](../services/amadeusd/internal/engine/registration.go) · [离线注册回归](../services/amadeusd/internal/app/api_test.go)

同一引擎按角色使用不同启动配置时，注册目录和校验依据该角色实际使用的启动配置。例如，同一个 dsh 模型在 Worker profile 和 `amadeus-router` 中可以支持不同推理强度。Christina 的注册只提供专用 profile 支持的值。[dsh 配置校验](../services/amadeusd/internal/engine/dsh/models.go) · [角色专用配置回归](../services/amadeusd/internal/engine/dsh/router_test.go)
