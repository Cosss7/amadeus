# 代码设计约束

记录修复中发现、能指导其他代码改动的设计约束。新增条目时写清适用条件，并给出一个能检验该约束的场景。

## 状态转移依据对应的证据

设计涉及外部副作用、异步结果或资源交接的代码时，先明确每项状态回答什么问题、由哪个模块提供证据。将可以独立变化的事实分别建模，并在接口中用可区分的类型或字段传递。错误诊断记录失败的阶段和原始原因。状态转移使用与该判断对应的结构化证据。

- 证据不足时，只将对应的判断标为待核实。断线、超时和重启后保留已确认的事实与原始诊断。收到迟到的证据时，先核对它属于原来的操作和资源实例。
- 自动重试可能产生副作用的操作，须有证据表明原操作未生效，或有协议保证可按原操作身份安全重放。交接独占资源前，须确认原持有者已释放该资源。需要跨重启恢复时，先保存释放证明，再交接。

例如，引擎确认接收输入后，在返回结果前断线。接收状态仍然成立，执行结果需要核实。即使可以确认输入未提交，已启动的进程仍可能占用工作区。取得释放证明后可以交接工作区，原执行结果仍可能无法确认。 [协作与执行的交接](domain/execution-handoff.md) · [观测失败后保留接收事实的回归测试](../services/amadeusd/internal/app/project/execution_issue_test.go) · [重启后保留接收证据的回归测试](../services/amadeusd/internal/executor/execution_evidence_test.go)

## 部署配置由使用它的服务加载

同一个服务入口负责读取配置、应用默认值并装配依赖。启动器可以传递配置文件路径，并使用服务报告的运行信息管理进程。例如，直接执行 `amadeusd --config FILE` 和通过 `pnpm start --config FILE` 启动时，两个入口都由运行服务的进程读取配置，启动器用服务报告的地址登记停机入口。[服务入口](../services/amadeusd/main.go) · [本机实例](reference/local-instance.md)

## 配置目录和注册校验归引擎适配器

服务启动时根据已接入的引擎声明部署配置字段，将 YAML 直接解码为各适配器定义的类型。适配器负责应用默认值、解释路径和环境变量、校验选项并探测启动条件。执行器接收已构造的驱动。例如，拼错引擎 ID 时，服务在读取配置时报告错误。新增引擎时，在服务的配置类型和启动装配中显式接入适配器。[启动配置](../services/amadeusd/local_config.go) · [启动装配](../services/amadeusd/local_engines.go)

当配置随引擎变化时，由同一个适配器提供选项和配置校验。对于能报告模型目录的引擎，适配器将引擎的原生目录转换为注册选项。新增或变更注册需要启动时已探测到的本机引擎，并使用该角色的选项。启动探测核对本机启动入口和必要配置，推理所需的认证、网络连接和模型访问由执行过程判断。

例如，某引擎的启动入口在本机可用时，通用注册入口和表单可直接使用适配器提供的模型和推理强度选项。移除启动入口并重启后，已有注册仍可查看，引擎会显示不可用原因，新增注册须选择探测通过的引擎。 [注册接口](../services/amadeusd/internal/engine/registration.go) · [注册回归](../tests/integration/registration.e2e.test.ts)

同一引擎按角色使用不同启动配置时，注册目录和校验依据该角色实际使用的启动配置。例如，同一个 dsh 模型在 Worker profile 和 `amadeus-router` 中可以支持不同推理强度。选择 dsh 为 Christina 注册时，表单只提供专用 profile 支持的值。[dsh 配置校验](../services/amadeusd/internal/engine/dsh/models.go) · [角色专用配置回归](../services/amadeusd/internal/engine/dsh/router_test.go)

## 协作工具权限归协作服务

不同引擎为同一角色提供协作工具时，适配器负责对接各自的工具协议，协作服务按原 Run 确定角色、项目和操作权限。例如，Christina 使用 dsh 的专用 profile 或 Codex 的动态工具请求读取其他项目的 Thread，协作服务都会拒绝。[讨论读取权限](../services/amadeusd/internal/app/project/thread_tool.go) · [引擎适配器](reference/engines.md)
