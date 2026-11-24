# 活动发帖工具

修改 Agent 执行中主动发帖的本机入口、调用凭据、重复提交或结果传递时读本文。节点负责接纳本机操作并传递发布决定。

## 活动作用域

Runtime 启动时在回环地址上开启活动网关，提供 `POST /post`。打开或复用引擎实例前，Runtime 生成临时调用文件，在内存中把凭据绑定到原命令和 `Execution`。引擎工具环境中的 `AMADEUS_POST_COMMAND` 指向本机 amadeusd 可执行文件，`AMADEUS_INVOCATION_FILE` 指向调用文件。`Submit` 使用派发时冻结的输入。 [Runtime 准备工具环境](execution.md#接纳与提交) · [适配器接收工具环境](../engine-adapter-contract.md#4-最小操作与可选能力)

Agent 执行 `amadeusd post --id STABLE --body TEXT`，也可用 `--body -` 从标准输入读取。发布决定由 CLI 返回原工具调用。结果待确认时保留原 ID 和正文重试，修改被拒正文时使用新的操作 ID。[发帖 CLI](../../../services/amadeusd/internal/posttool/cli.go)

## 发布与重放

网关验证临时凭据、操作 ID 和正文，正文最多 1 MiB。命令进入提交阶段、实例身份已知、活动仍占用且没有取消意图或已观察终态时，网关可接纳新操作。同一活动使用相同 ID 和正文时可重放已登记操作，包括活动结束后持有效凭据的调用。同一 ID 改用其他正文会产生冲突。活动凭据的作用域限于本次进程，已持久登记的待传请求可在服务重启后补传。 [活动状态和本机占用](execution.md#终态停止与容量释放)

Runtime 按原命令和 CLI ID 派生稳定 requestId，将请求和待传消息同事务写入 `agent_post` 和 outbox。Runtime 发出的请求表明原活动作用域已通过接纳检查，因此即使传输晚于终态，接收方也能按原派发核对身份。正式 Post 的作者与发布决定由 `amadeusd` 确定。[Agent 发帖的发布规则](../app/thread-posts.md#agent-发帖)

执行端收到与原请求的命令、`Execution` 和实例一致的发布决定后，在同一事务保存决定并移除待传消息，原工具调用随后可以返回结果。工具调用超时后，已接纳的请求仍可继续发送。链路中止后，未确认请求留待下次启动补传。 [活动发帖的消息与确认](../execution-protocol.md#活动发帖) · [服务启动时的补传](execution.md#持久执行与连接恢复) · [网关鉴权与账本事务](../../../services/amadeusd/internal/runtime/agent_post.go)
