# Agent 注册

修改用户可复用的 Agent 配置、注册名或可用性展示时读本文。公共存储与 HTTP 约定见 [控制面](control-plane.md)。

## 归属与状态

控制面在 `registered_agent` 保存注册 ID、所有者、注册名、引擎、可选模型、引擎选项和创建时间。当前所有者为 `local`，同一配置可跨项目使用。HTTP 提供 `POST /api/agents` 新增、`GET /api/agents` 列表和 `GET /api/agents/{id}` 查询。注册记录创建后保持原配置。

创建时修剪名称、引擎和模型两端空白。注册的所有者来自用户会话，注册名允许 1 至 64 个字母、数字、下划线或连字符，按所有者唯一。创建事务同时检查绑定到该用户注册的 Thread 参与者名字，以维持既有名字的寻址含义。引擎支持 dsh 和开发用 fake，模型可省略。dsh 选项支持非空字符串 `reasoningEffort` 与正整数 `maxTokens`，fake 的选项须为空。[控制面请求身份](control-plane/accounts.md#会话与请求身份) · [注册服务](../../services/control-plane/internal/project/service.go)

## 注册如何进入执行

在 Thread 中提及注册名会创建新参与者和逻辑 Session。提及参与者名会沿用原绑定。派发从参与者关联的注册记录读取引擎、模型和选项，项目另行决定节点和授权仓库。注册 ID 留在控制面的业务记录中，`execution.agentId` 传参与者 ID。开发名字寻址读 [Thread 参与者与会话](control-plane/thread-posts.md#thread-参与者与会话)，开发配置冻结读 [领取与派发](control-plane/execution.md#领取与派发)，开发节点侧身份交接读 [节点状态归属](amadeusd/README.md#状态归属)。

`GET /api/engines` 返回支持的引擎、默认注册名和基础可用性。基础可用性来自 [ready 节点的 Probe 登记](control-plane/project-node-binding.md#连接登记与就绪)，注册可以离线保存，认证、模型访问及实际执行在使用时验证。节点登记提供引擎能力与项目授权，注册配置由前述 HTTP 入口维护。修改探测或机器权限时读 [节点引擎接入](amadeusd/engines.md) 和 [节点配置、授权与部署](amadeusd/configuration.md)，修改界面配置合并时读 [Web 项目和 Agent 目录](web.md#项目和-agent-目录)。
