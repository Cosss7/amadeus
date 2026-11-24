# Agent 注册

修改可复用的 Agent 配置、注册名或可用性展示时读本文。公共存储与 HTTP 约定见 [控制面](control-plane.md)。

## 归属与状态

控制面在 `registered_agent` 保存注册 ID、本机用户与执行身份、注册名、引擎、可选模型、引擎选项和创建时间。HTTP 提供 `POST /api/agents` 新增、`GET /api/agents` 列表和 `GET /api/agents/{id}` 查询。注册记录创建后保留原配置，同一配置可跨本机项目使用。

创建时修剪名称、引擎和模型两端空白。请求使用本机执行 `nodeId`。注册名允许 1 至 64 个字母、数字、下划线或连字符，在本机唯一，可以与已有参与者同名。引擎支持 dsh 和开发用 fake，模型可省略。dsh 选项支持非空字符串 `reasoningEffort` 与正整数 `maxTokens`，fake 的选项须为空。[本机身份与就绪](control-plane/project-node-binding.md#连接登记与就绪) · [注册服务](../../services/amadeusd/internal/collaboration/project/service.go)

## 注册如何进入执行

选择注册 Agent 时，新建参与者和逻辑 Session。选择已有参与者 ID 时接续原会话。派发从注册读取引擎、模型和选项，使用该 Thread 的工作区。控制面的业务记录保存注册 ID，`execution.agentId` 保存参与者 ID。[Thread 参与者与会话](control-plane/thread-posts.md#thread-参与者与会话) · [领取与派发](control-plane/execution.md#领取与派发) · [执行端状态归属](amadeusd/README.md#状态归属)

`GET /api/engines` 返回引擎、默认注册名和本机探测结果。注册界面显示所选引擎的基础可用性，当前不可用也可保存合法的注册配置。认证、模型访问及实际执行在使用时验证。[执行端探测与登记](amadeusd/engines.md#探测与登记) · [Web 项目和 Agent 目录](web.md#项目和-agent-目录)
