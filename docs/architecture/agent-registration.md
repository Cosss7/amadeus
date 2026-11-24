# Agent 注册

修改可复用的 Agent 配置、注册名或可用性展示时读本文。公共存储与 HTTP 约定见 [本机 HTTP 与存储](app.md)。

## 归属与状态

`amadeusd` 在 `registered_agent` 保存注册 ID、本机用户与执行身份、注册名、引擎、可选模型、引擎选项和创建时间。`POST /api/agents` 接收 `name`、`engineId` 和可选的 `model`、`options`，返回 `201` 和持久保存的注册记录，`GET /api/agents` 按创建顺序列出本机注册。注册记录创建后保留原配置，同一配置可跨本机项目使用。[Web 注册和目录刷新](web.md#项目和-agent-目录)

创建时修剪 `name`、`engineId` 和 `model` 两端空白。HTTP 服务为注册指定本机执行身份，协作服务核对该身份归本机用户所有。注册名允许 1 至 64 个 Unicode 字母、数字、下划线或连字符，在本机唯一，可以与已有参与者同名。引擎支持 dsh 和开发用 fake，模型可省略。dsh 选项支持非空字符串 `reasoningEffort` 与正整数 `maxTokens`，fake 的选项须为空。[本机身份与就绪](app/project-node-binding.md#连接登记与就绪) · [注册服务](../../services/amadeusd/internal/app/project/service.go)

## 注册如何进入执行

选择注册 Agent 时，新建参与者和逻辑 Session。选择已有参与者 ID 时接续原会话。派发从注册读取引擎、模型和选项，使用该 Thread 的工作区。参与者和 Session 的协作记录保存注册 ID，`execution.agentId` 保存参与者 ID。 [Thread 参与者与会话](app/thread-posts.md#thread-参与者与会话) · [领取与派发](app/execution.md#领取与派发) · [Runtime 状态归属](amadeusd/README.md#状态归属) · [引擎启动配置的归属](amadeusd/configuration.md#节点配置与授权)

`GET /api/state` 的 `engines` 提供引擎、默认注册名、当前连接的探测结果与不可用原因。`amadeusd` 用 Runtime 登记中的引擎可用性判断 queued Work 是否能被领取。创建注册只检查配置和本机归属，当前不可用的引擎也可以保存合法注册。认证和模型访问在实际执行时验证。[Runtime 探测与登记](amadeusd/engines.md#探测与登记) · [Web 项目和 Agent 目录](web.md#项目和-agent-目录)
