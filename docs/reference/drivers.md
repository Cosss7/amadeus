# 执行适配器

执行器通过适配器打开或接续会话，并通过适配器的会话对象提交输入、读取运行结果、更新下一轮的工具凭证和请求停止。适配器选择对应驱动的操作，并协调针对同一实例的停止与关闭请求。执行器根据收到的证据更新执行账本和工作区占用。[适配器会话](../../services/amadeusd/internal/adapter/session.go) · [执行契约](execution-protocol.md)

## 驱动装配与可用性

服务启动时将驱动配置交给适配器，由适配器创建 Codex、dsh 和 fake 驱动。适配器探测本机启动入口和必要配置，并向注册目录、协作调度和执行器提供同一份启动探测结果。打开或接续会话时，适配器按驱动 ID 选择驱动，依据本轮配置再次探测，并校验原生会话身份和能力。[驱动装配](../../services/amadeusd/internal/adapter/config.go) · [能力校验](../../services/amadeusd/internal/adapter/adapter.go) · [能力与实际操作不一致的用例](../../services/amadeusd/internal/adapter/adapter_test.go)

部署文件在 `drivers.codex` 和 `drivers.dsh` 下存放各驱动的启动配置。`execution` 存放执行器共用的 `roots`、`gitBin` 和 `maxConcurrent`。服务按固定字段读取 YAML，遇到未知字段时报告行号。各驱动依据自己的命令和目录约定处理默认值、文件路径、环境变量和合法性校验。例如，dsh 在解析 Node.js 启动命令和 `AMADEUS_DSH_BIN` 时记录要探测的脚本入口。[启动配置](../../services/amadeusd/config.go) · [dsh 配置解析](../../services/amadeusd/internal/adapter/internal/dsh/config.go)

没有显式启动命令时，驱动按 `PATH` 顺序选择第一个匹配的入口。dsh 在 Windows 查找 `dsh.exe`，在 macOS 和 Linux 查找 `dsh`。启动探测只检查本机入口与必要配置，网络、认证和模型访问在实际执行时确认。[dsh 探测](../../services/amadeusd/internal/adapter/internal/dsh/dsh.go)

适配器按角色返回模型、推理强度和启动探测结果。新增 Worker 或新增、变更 Christina 配置时，适配器检查启动可用性，再委托驱动按角色校验所选配置。协作服务保存和查询用户注册。驱动不可用时，仍可查询已有注册，目录提供相应的驱动诊断。重送 Christina 当前配置时，服务直接返回已保存配置。[注册接口](../../services/amadeusd/internal/adapter/registration.go) · [创建 Agent](../../services/amadeusd/internal/app/project/service.go) · [Router 配置](../../services/amadeusd/internal/app/project/router_agent.go) · [注册表单](../../apps/web/src/App.tsx)

内置 fake 驱动用于离线验证，无需配置。离线演示和常规测试关闭驱动自动发现。[fake 驱动](../../services/amadeusd/internal/adapter/internal/fake/fake.go)

dsh 自行决定最大输出 Token 数。Agent 注册和执行初始化均无此设置。[注册校验](../../services/amadeusd/internal/adapter/internal/dsh/models.go) · [dsh 初始化](../../services/amadeusd/internal/adapter/internal/dsh/dsh.go)

dsh Web 和桌面端提供交互界面。Amadeus 通过 stdio JSON-RPC 连接 dsh 的 SDK profile。[dsh CLI 帮助](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/cli-help.zh.md#dsh-sdk)

新注册 Worker 的内置 profile 默认是 `sdk`，首次使用时由 dsh 初始化。Amadeus 只读检查有效 home 下的 profile 清单与补丁，发现直接声明 SDK 组合包或 JSON-RPC 服务的自定义 profile。通过其他组合包间接提供 SDK 服务的 profile 可以通过实例配置指定。注册选中的 `options.profile` 优先于实例默认值，子进程仍使用实例配置的 home。`sdk-minimal` 退出新注册和部署选项，已有明确使用它的 Worker 继续按原 profile 执行。[发现 profile](../../services/amadeusd/internal/adapter/internal/dsh/profiles.go) · [目录快照](../../services/amadeusd/internal/app/api.go) · [dsh 启动](../../services/amadeusd/internal/adapter/internal/dsh/dsh.go)

Christina 的 dsh 派发使用专用 `amadeus-router` profile。注册目录和校验使用该 profile 的模型与推理强度，profile 由驱动指定。目录探测和执行都启动隔离的 dsh home。启动时将原生 `.credentials.yaml` 和 `.env` 复制到临时 home，由 dsh 读取凭据，进程结束后清理。执行历史保存到可接续的原生历史目录。专用 profile 只向模型提供 Amadeus 项目讨论与 Thread 管理工具。启动过程核对工具目录就绪后才允许本轮输入。Worker 在所选 profile 下通过本地 Amadeus 命令请求本项目的讨论快照。[Router 注册目录](../../services/amadeusd/internal/adapter/internal/dsh/models.go) · [Christina 的 dsh 配置](../../services/amadeusd/internal/adapter/internal/dsh/router.go) · [工具目录检查](../../services/amadeusd/internal/adapter/internal/dsh/router-tool.mjs) · [Worker 读取命令](../../services/amadeusd/internal/posttool/cli.go)

注册目录使用 dsh 按实际 profile 提供的模型和推理强度。驱动用查询到的目录校验已知组合。查询失败或选择目录外的模型时，可以手动填写模型和推理强度，实际可用性由 dsh 在执行时确认。[目录及校验](../../services/amadeusd/internal/adapter/internal/dsh/models.go) · [组合校验与初始化用例](../../tests/integration/startup.e2e.test.ts)

dsh SDK 初始化需要 `provider` 和 `model`。注册未指定模型时，驱动优先使用 dsh 为该 profile 提供的默认模型，其次使用 dsh 返回目录的首项。两者都未取得时，只有 `deepseek-official` 使用内置的 SDK 启动缺省 `deepseek-flash`。其他 provider 需要在注册时显式指定模型才能执行。选择默认推理强度时，初始化请求省略该字段，由 dsh 决定实际强度。[默认模型解析](../../services/amadeusd/internal/adapter/internal/dsh/catalog.go) · [dsh 初始化](../../services/amadeusd/internal/adapter/internal/dsh/dsh.go)

dsh 在提交 prompt 前准备原生会话。准备调用失败时，本轮输入可以确认为未提交。prompt 发送后的通用 JSON-RPC 错误保留为提交待核实，带有原生消息身份的回执可补充接收证据。等待执行结果出错时，驱动单独报告观测错误，并继续处理原会话能提供的事实。[提交和观测](../../services/amadeusd/internal/adapter/internal/dsh/dsh.go) · [RPC 传输](../../services/amadeusd/internal/adapter/internal/dsh/rpc.go)

## Codex

默认从 `PATH` 查找 `codex` 并附加 `app-server` 参数。可通过 `drivers.codex.command` 指定 Codex App Server 的 stdio 启动命令。认证由 Codex 处理，`home` 可指向已登录的 Codex 目录，省略时使用 `CODEX_HOME` 或 `~/.codex`。[Codex 部署配置](../../services/amadeusd/internal/adapter/internal/codex/options.go)

启动探测通过后，Codex 驱动从 App Server 读取可用模型和各自支持的推理强度，供 Worker 与 Christina 注册使用。未选模型时使用 Codex 的原生配置。查询失败时仍可手动填写模型和推理强度，实际可用性由 Codex 在执行时确认。[Codex 目录查询](../../services/amadeusd/internal/adapter/internal/codex/models.go) · [注册与校验](../../services/amadeusd/internal/adapter/internal/codex/options.go)

每次执行打开独立的 App Server 实例。Amadeus 保存 Codex 原生 thread ID，后续通过原 ID 接续。Codex 驱动按本轮 turn ID 收取回执和最终回答。Codex 的终态和进程树释放分别核对。[Codex 执行实现](../../services/amadeusd/internal/adapter/internal/codex/session.go) · [离线续接回归](../../tests/integration/codex.e2e.test.ts)

Codex Worker 在 Thread 工作区内以非交互方式执行。`drivers.codex.networkAccess` 是 YAML 布尔值，默认关闭命令网络。若要在系统限制命令网络时使用通过回环 HTTP 访问 Amadeus 的协作命令，可在部署配置显式将它设为 `true`，允许 Codex 驱动中的命令访问网络。[Codex App Server](https://learn.chatgpt.com/docs/app-server)

Christina 选用 Codex 时，Codex 驱动在建立原生 thread 时提供项目讨论和 Thread 管理的动态工具。接续时，App Server 从原生会话恢复工具目录，执行器为本次 Run 提供新的调用回调。dsh 的专用 profile 和 Codex 的动态工具使用同一套协作规则。[Codex 原生会话](../../services/amadeusd/internal/adapter/internal/codex/session.go) · [协作工具协议](execution-protocol.md#执行期间的协作工具)

Christina 的 Codex 回合采用只读沙箱并关闭命令网络。Codex 驱动为本次会话关闭 Shell、网页搜索、应用、插件和 Hooks 等功能，并逐项停用 Codex 配置中的 MCP 服务。这些设置作为 App Server 的会话配置传入。[Codex Router 配置](../../services/amadeusd/internal/adapter/internal/codex/router.go)

## 原生历史与实例

协作服务保存逻辑 Session，驱动保存原生会话历史，执行器持有适配器会话来操作当前实例。接续可以打开新实例，但必须核对句柄确实属于原驱动、逻辑 Session 和原生历史。fake 的历史随服务进程存续。dsh 可以在进程重启后接续，前提是驱动支持恢复，原历史和工作目录仍可用。[历史身份校验](../../services/amadeusd/internal/adapter/adapter.go) · [fake 的历史保存](../../services/amadeusd/internal/adapter/internal/fake/fake.go) · [dsh 的恢复判断](../../services/amadeusd/internal/adapter/internal/dsh/dsh.go)

打开实例失败时，驱动应说明失败发生时是否可能已有原生资源，交回已知的实例身份、历史句柄和清理证据。执行器据此区分可以直接归还名额的失败和仍须核实的执行。只有能够确认此前从未建成原生会话时，才可以为同一个逻辑 Session 重新尝试首次创建。[打开失败的处理](../../services/amadeusd/internal/executor/executor.go) · [首次创建失败后的重试条件](../../services/amadeusd/internal/executor/preconstruction_test.go)
