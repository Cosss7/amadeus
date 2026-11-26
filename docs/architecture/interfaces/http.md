# 本机 HTTP 接口

浏览器和其他本机客户端通过回环地址访问协作服务。服务核对请求指向的本机主机名或地址，浏览器写请求还需通过同源检查。请求以服务确定的本机用户身份进入协作服务，由它核对目标资源归属并记录用户发言的作者。[本机 HTTP 入口](../../../services/amadeusd/internal/app/local.go) · [请求身份绑定](../../../services/amadeusd/internal/app/api.go) · [发言归属](../../../services/amadeusd/internal/app/project/thread.go)

## 身份与提交

客户端可以读取和保存本机用户的 Router 执行配置。保存以已注册 Agent 的 ID 指定执行配置。协作服务要求先完成 Router 配置，才接受创建项目、维护项目目录、创建和管理 Thread、发帖、重试工作区、取消和停止等用户写请求。读请求和 Agent 注册可用于配置前的浏览及准备。 [请求门禁](../../../services/amadeusd/internal/app/api.go) · [配置校验](../../../services/amadeusd/internal/app/project/router_agent.go)

客户端为每次创建 Thread 或发表用户 Post 分配提交身份。服务在同一用户的 Thread 创建请求中识别重复提交，发帖则限定在同一作者、同一条 Thread 内。客户端按原身份和原始请求参数重放时会取回同一项记录，即使 Thread 后来已经改名、更新标签或关闭，或 Post 正文已有后续版本。复用已经成功的提交身份，更换内容、提及对象或回答目标，会产生冲突。首次请求被拒绝或回滚时，其提交身份仍可使用。 [提交与重放](../../../services/amadeusd/internal/app/project/thread.go) · [跨 Thread、回滚及并发重试用例](../../../services/amadeusd/internal/app/project/thread_test.go)

写请求成功表示协作服务已提交本次操作。后续执行有单独的确认条件。例如，停止正在运行的 Work 时，成功响应可以显示停止待确认，原执行何时释放资源由 Runtime 提供证据，客户端可从后续的 Work 状态得知结果。[停止判定](../../../services/amadeusd/internal/app/project/stop.go) · [执行契约](execution.md)

## Thread 管理

客户端创建 Thread 时可以填写标签。更新时只提交需要替换的标题或标签，空标签数组用于清空标签。关闭和重新打开请求返回目标 Thread 的最新状态。仍有排队或在途工作时，关闭请求返回冲突。已关闭 Thread 可以读取和更新标题与标签，新发帖请求返回冲突。 [管理接口](../../../services/amadeusd/internal/app/api.go) · [管理规则](../../../services/amadeusd/internal/app/project/thread_management.go) · [发帖检查](../../../services/amadeusd/internal/app/project/thread.go)

## Post 版本

Thread 详情提供 Post 的当前正文、原始作者和发布时间。已编辑的 Post 还提供最近编辑的时间和编辑者。读取 Post 版本的接口允许用户按发布顺序查看原文及后续编辑，Thread 关闭后仍可读取。客户端用详情快照更新当前正文。 [版本读取接口](../../../services/amadeusd/internal/app/api.go) · [版本归属与排序](../../../services/amadeusd/internal/app/project/post_revision.go)

## 快照与通知

读接口提供目录、Thread 列表和单条 Thread 详情的快照。目录汇集已保存的项目、Agent 注册、Router 身份及其执行配置、执行端身份。执行端是否已连接、各引擎当前能否使用由本次连接的报告决定，因此已注册的 Agent 可以出现在目录中，同时其引擎暂不可用。 [目录快照](../../../services/amadeusd/internal/app/api.go)

通知指出哪些快照需要重读。协作数据有变更时，只有事务提交后才通知订阅者。Thread 标题、标签、关闭状态和 Post 编辑变更通知 Thread 列表和对应详情。执行端连接或断开也会触发目录刷新。一次通知可以合并多次变化，恢复连接的客户端通过重读当前快照补齐中断期间的变化。[提交后的通知](../../../services/amadeusd/internal/app/project/store.go) · [通知范围与合并用例](../../../services/amadeusd/internal/app/events_test.go) · [浏览器视图刷新](../browser.md#视图刷新)
