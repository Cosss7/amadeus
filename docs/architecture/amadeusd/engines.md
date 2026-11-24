# 节点引擎接入

修改 fake 或 dsh 的本机配置、探测、原生事件映射或会话恢复时读本文。新驱动及公共操作语义见 [引擎适配契约](../engine-adapter-contract.md)。

## 探测与登记

服务在内存注册表中安装 fake 和 dsh 两个驱动，启动时探测两者。`execution.engine` 默认为 `fake`。设置为 `dsh` 时，服务将本机 dsh 启动配置传给该驱动，fake 仍可用。默认模式下 dsh 驱动以空启动配置探测并报告不可用，即使 YAML 中保存了 `execution.dsh.command`。 [本机配置归属](configuration.md#节点配置与授权) · [驱动初始化](../../../services/amadeusd/local_daemon.go)

Runtime 将启动时的 `available`、`version`、`capabilities` 和 `diagnostic` 放入进程内登记。`amadeusd` 使用当前连接的探测记录支撑 Agent 注册界面和派发检查。注册表在创建或恢复会话时按本轮配置再次探测。 [执行端登记消息](../execution-protocol.md#3-消息目录) · [执行端登记](../app/project-node-binding.md#连接登记与就绪) · [注册配置可用性](../agent-registration.md#注册如何进入执行) · [驱动的探测契约](../engine-adapter-contract.md#2-注册与复用)

## fake

fake 提供可人工控制的会话和确定性脚本。离线演示使用默认脚本发布 Thread 回复并接续原生会话。离线验收通过 model=test/slow、test/fail-once、test/wait 选择慢结果、同一原生会话首轮失败和持续运行场景。test/correct-twice 连续两次输出非法提及后给出合法回复，test/handoff/目标名 与 test/handoff-author 分别邀请指定对象和交回触发 Post 的 Agent 作者。test/post-collaboration/目标名 和 test/post-retry 实际启动本机发帖 CLI，验证进展、错误回传、交接和待确认重试。

每个会话独立，历史保存在当前驱动内存中。同一驱动可以按句柄恢复会话。服务重启后，尝试用旧句柄接续时会报告原历史缺失。普通 fake 活动的进程停止证据为 `not_applicable`。发帖场景将 CLI 子进程作为工作负载管理，`Close` 或 `Interrupt` 先取消并等待任务和子进程退出。观察到退出时记录 `workload=exited`，缺少证据时保持 `unproven`。 [活动发帖工具](agent-post.md#活动作用域) · [引擎停止证据](../engine-adapter-contract.md#6-取消与资源释放)

[fake 实现](../../../services/amadeusd/internal/engine/fake/fake.go) · [脚本场景](../../../services/amadeusd/internal/engine/fake/scripted.go)

## dsh

dsh 适配模块直接驱动原生 stdio JSON-RPC，每个会话使用独立引擎进程。本机配置的 `execution.dsh.command` 是可执行文件与独立参数数组，可设置 profile/provider/model/home。派发请求不能替换可执行文件或凭据。

启用 `dsh` 启动模式时，配置校验要求解析出启动命令和历史目录。历史目录可以沿用默认值。驱动找不到已配置的启动程序时，探测报告不可用。探测成功只证明启动程序等基本条件，认证与模型访问在实际执行时验证。 [启动配置校验](../../../packages/startup/config.go)

原生事件确认会话后，适配器发布真实句柄。恢复先核对持久目录与工作目录，再调用 `session/resume`。初始化时发送缺少会话 ID 的请求探测恢复能力。能够识别缺少 ID 的错误才会启用恢复，其他响应使句柄记录 `resume=false`，后续恢复尝试被明确拒绝。 [原生句柄的适配契约](../engine-adapter-contract.md#3-身份与持久句柄)

session/prompt 的 messageId 确认原生 Session 已创建并接纳输入，适配器把句柄放入回执，由节点持久回传。后台调用 session/wait 等待根会话及受管理子任务空闲。stdio 按顺序接收通知，读到该响应时冻结最后根会话终态和助手文本。结果仅取响应前最后一条根会话助手消息，消息为空时保存空文本。等待失败或缺少可核实终态时，适配器把实例标为不确定并结束事件流，由节点保留待核实状态。[节点执行账本](execution.md#持久执行与连接恢复)

dsh 的工作结束边界使用 `session/wait`。相关实现可参考 `dsh-v0.2.2-rc.1` 的 [session/wait 实现](https://github.com/deepseek-ai/deepseek-harness/blob/66491b05e3f05ad35bcdd4f6cd7ed26041d9e3db/packages/sdk/server/src/server.ts#L367)，不以首个 turn/end 代替整个工作结束。

dsh 适配器发布 process 取消能力。它先尝试原生 shutdown，再用公共进程监管确认引擎及工具退出。运行实例释放后保留历史，续跑通过原生恢复。当前声明的交互回复能力为 false。

sdk-minimal profile 的凭据服务与会话压缩配置由本机 dsh 管理。需要读取 DSH_HOME/.credentials.yaml 时，在对应 profile 的 cordis.patch.yml 配置 `@deepseek-ai/dsh-credentials-local`，或使用原生支持的环境变量认证。持久目录中的历史压缩格式需要与 profile 匹配。启动环境变量和配置示例见 [使用真实 dsh](../../../README.md#使用真实-dsh)。

[dsh 适配实现](../../../services/amadeusd/internal/engine/dsh/dsh.go) · [原生协议客户端](../../../services/amadeusd/internal/engine/dsh/rpc.go)
