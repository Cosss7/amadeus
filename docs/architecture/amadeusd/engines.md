# 节点引擎接入

修改 fake 或 dsh 的本机配置、探测、原生事件映射或会话恢复时读本文。新驱动及公共操作语义见 [引擎适配契约](../engine-adapter-contract.md)。

## 探测与登记

节点启动时对驱动执行 Probe，将 available、version、capabilities 和 diagnostic 放入登记。控制面使用当前连接的探测信息判断引擎基础可用性，供 Agent 注册界面和派发检查使用。[探测入口](../../../services/amadeusd/main.go) · [控制面连接登记](../control-plane/project-node-binding.md#连接登记与就绪) · [注册配置可用性](../agent-registration.md#注册如何进入执行)

## fake

fake 提供可人工控制的会话和 scripted 演示模式，默认返回普通 Thread 文本。离线验收通过 model=test/slow、test/fail-once、test/wait 选择慢结果、同一原生会话首轮失败和持续运行场景；test/correct-twice 连续两次输出非法提及后给出合法回复，test/handoff/目标名 与 test/handoff-author 分别邀请指定对象和交回触发 Post 的 Agent 作者。test/post-collaboration/目标名 和 test/post-retry 实际启动本机发帖 CLI，验证进展、错误回传、交接和离线重试，不增加调试 HTTP。

每个会话独立，支持同一 Driver 内的句柄恢复；新 Driver 不持有旧历史。普通 fake 活动没有 OS 进程，停止证据为 not_applicable；发帖场景的真实 CLI helper 作为工作负载管理，Close/Interrupt 先取消并等待任务及 helper 退出，观察到退出时记录 workload=exited，无法证明时保持 unproven。

[fake 实现](../../../services/amadeusd/internal/engine/fake/fake.go) · [脚本场景](../../../services/amadeusd/internal/engine/fake/scripted.go)

## dsh

dsh 适配模块直接驱动原生 stdio JSON-RPC，每个会话使用独立引擎进程。本机配置的 dsh.command 是可执行文件与独立参数数组，可设置 profile/provider/model/home；控制面请求不能替换可执行文件或凭据。

dsh 未配置命令或找不到启动程序时报告不可用。Probe 成功只证明启动程序等基本条件，认证与模型访问在实际执行时验证。

原生事件确认会话后，适配器发布真实句柄。恢复调用 session/resume，同时核对原持久目录与工作目录。初始化时使用缺少必要参数的请求检查方法是否存在，该请求不创建会话或发送输入；方法缺失时，真实句柄记录 resume=false，后续恢复明确拒绝。

session/prompt 的 messageId 确认原生 Session 已创建并接纳输入，适配器把句柄放入回执，由节点持久回传。后台调用 session/wait 等待根会话及受管理子任务空闲。stdio 按顺序接收通知，读到该响应时冻结最后根会话终态和助手文本。结果仅取响应前最后一条根会话助手消息，消息为空时保存空文本。等待失败或缺少可核实终态时，适配器把实例标为不确定并结束事件流，由节点保留待核实状态。[节点执行账本](execution.md#持久执行与连接恢复)

3D 使用官方发布 `dsh-v0.2.2-rc.1` 验证真实模型、三名参与者及两份独立注册配置，正常释放实例和节点重启后均沿用原生历史。结束边界对照该版本的 [session/wait 实现](https://github.com/deepseek-ai/deepseek-harness/blob/66491b05e3f05ad35bcdd4f6cd7ed26041d9e3db/packages/sdk/server/src/server.ts#L367)，不以首个 turn/end 代替整个工作结束。

dsh 适配器发布 process 取消能力。它先尝试原生 shutdown，再用公共进程监管确认引擎及工具退出。运行实例释放后保留历史，续跑通过原生恢复。当前声明的交互回复能力为 false。

sdk-minimal profile 的凭据服务与会话压缩配置由本机 dsh 管理。需要读取 DSH_HOME/.credentials.yaml 时，在对应 profile 的 cordis.patch.yml 配置 `@deepseek-ai/dsh-credentials-local`，或使用原生支持的环境变量认证。持久目录中的历史压缩格式需要与 profile 匹配。启动环境变量和配置示例见 [使用真实 dsh](../../../README.md#使用真实-dsh)。

[dsh 适配实现](../../../services/amadeusd/internal/engine/dsh/dsh.go) · [原生协议客户端](../../../services/amadeusd/internal/engine/dsh/rpc.go)
