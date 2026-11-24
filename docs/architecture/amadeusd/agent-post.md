# 活动发帖工具

修改 Agent 执行中主动发帖的本机入口、调用凭据、重复提交或结果传递时读本文。节点负责接纳本机操作并传递发布决定。

## 活动作用域

amadeusd 提供仅监听 loopback 的活动网关。开始执行前，节点生成本机调用配置，在内存中将凭据绑定到原命令和 Execution。引擎适配器通过 OpenOptions.ToolEnvironment 接收 `AMADEUS_POST_COMMAND` 和 `AMADEUS_INVOCATION_FILE`，分别指向本机 amadeusd 可执行文件和该调用配置。Submit 继续使用控制面冻结的原文。[适配器工具环境接口](../engine-adapter-contract.md#4-最小操作与可选能力)

Agent 执行 `amadeusd post --id STABLE --body TEXT`，也可用 `--body -` 从标准输入读取。发布决定由 CLI 返回原工具调用。结果待确认时保留原 ID 和正文重试，修改被拒正文时使用新的操作 ID。[发帖 CLI](../../../services/amadeusd/internal/posttool/cli.go)

## 发布与重放

网关只在命令已进入提交阶段、实例身份已知、活动仍占用且尚无取消意图和已观察终态时接纳新操作。活动结束后，有效凭据仅可用原 ID 和正文重放已登记操作。重启会恢复待传请求，活动凭据只在生成凭据的 amadeusd 进程中有效。活动状态和容量的变化见 [节点执行生命周期](execution.md#终态停止与容量释放)。

节点按原命令和 CLI ID 派生稳定 requestId，将请求和待传消息同事务写入 `agent_post` 和 outbox。节点发出的请求表明原活动作用域已通过接纳检查，因此即使传输晚于终态，接收方也能按原派发核对身份。正式 Post 的作者与发布决定由控制面确定。[控制面 Agent 发帖](../control-plane/thread-posts.md#agent-发帖)

节点收到匹配的发布决定后，同事务保存决定、移除待传消息，原工具调用随后可以返回结果。超时或进程内链路中止时，节点保留已接纳的请求以供补传。确认条件见 [活动发帖协议](../execution-protocol.md#活动发帖)，本机事务见 [节点发帖网关](../../../services/amadeusd/internal/runtime/agent_post.go)。
