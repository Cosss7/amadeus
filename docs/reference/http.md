# 本机 HTTP 接口

浏览器和其他本机客户端通过回环地址访问协作服务。服务核对本机主机名或地址，浏览器写请求还须通过跨源保护。协作路由操作本实例的项目、Thread 和 Agent 注册，用户发帖时由协作服务记录本机人类作者。[本机 HTTP 入口](../../services/amadeusd/internal/app/local.go) · [协作路由](../../services/amadeusd/internal/app/api.go) · [发帖与作者](../domain/collaboration/threads.md)

## 配置与提交

客户端通过 `PUT /api/router-agent` 保存本实例的 Router 执行配置。请求包含 `driverId`，可同时提供 `model` 和 `options`。状态快照通过 `routerAgent.config` 返回已保存的配置，通过 `routerDrivers` 提供 Router 的配置目录和各驱动的启动探测状态。新增或变更配置须选用探测通过的驱动。重送已保存的配置会返回原配置。项目、Thread、发帖、重试、取消和停止等写接口执行[本机协作的准备条件](../domain/collaboration/agents.md#注册与本机准备)。[Router 接口与请求门禁](../../services/amadeusd/internal/app/api.go)

Worker 注册与 Router 配置的 `options` 支持固定字段 `profile` 和 `reasoningEffort`，填写时使用非空字符串。dsh Worker 可选用 SDK profile，Codex 与 dsh 的两个角色均可选择推理强度。具体可用值由对应驱动和角色的目录决定。[注册选项](../../packages/protocol/driver_options.go) · [驱动配置目录](drivers.md)

创建 Thread 和发表用户 Post 使用客户端提交身份 `clientId`。客户端丢失响应后，按原身份重送原参数，适用[发布与重试规则](../domain/collaboration/threads.md#发布与重试)。写请求的成功响应确认本次操作已提交。停止请求可能返回停止待确认，客户端从后续 Work 快照读取进展。[提交实现](../../services/amadeusd/internal/app/project/thread.go) · [停止响应](../../services/amadeusd/internal/app/project/stop.go)

## Thread 管理

客户端创建 Thread 时可以填写标签。更新时只提交需要替换的标题或标签，空标签数组表示清空。关闭与重开接口返回 Thread 的最新状态，关闭条件和发帖限制见[关闭与重开](../domain/collaboration/threads.md#关闭与重开)。[管理接口](../../services/amadeusd/internal/app/api.go)

## Post 版本

Thread 详情提供 Post 的当前正文、原作者和发布时间。已编辑的 Post 还提供最近编辑的时间和编辑者。版本接口按发布顺序返回初次发表及后续版本，编辑与归属规则见[Post 修订](../domain/collaboration/threads.md#post-修订)。[版本读取接口](../../services/amadeusd/internal/app/api.go)

## 快照与通知

`/health` 成功响应表示本机已完成启动恢复并开始提供 HTTP。读接口提供目录、Thread 列表和单条 Thread 详情的快照。Thread 详情在建立工作区绑定后提供 `workspace`。目录汇集已保存的项目、Agent 注册、Router 身份及其执行配置。`drivers` 和 `routerDrivers` 分别提供对应角色的配置选项、启动时探测到的驱动可用性和诊断。客户端使用探测通过的选项建立或变更配置，并可用诊断解释已保存驱动的不可用状态。[目录快照](../../services/amadeusd/internal/app/api.go) · [本机启动](local-instance.md#实例归属)

通知指出哪些快照需要重读。协作数据有变更时，只有事务提交后才通知订阅者。Thread 标题、标签、关闭状态和 Post 编辑变更通知 Thread 列表和对应详情。一次通知可以合并多次变化，恢复连接的客户端通过重读当前快照补齐中断期间的变化。[提交后的通知](../../services/amadeusd/internal/app/project/store.go) · [通知范围与合并用例](../../services/amadeusd/internal/app/events_test.go) · [浏览器视图刷新](browser.md#视图刷新)
