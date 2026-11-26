# Amadeus 领域模型

Amadeus 让人与 Agent 围绕同一个项目持续协作。Thread 保存讨论，Post 记录发言和交办，Agent 可以在已有工作会话中接续。Thread 协作是产品的核心，Agent 执行支持人们把讨论中的交办变成实际工作。

本文记录当前本机版的概念、规则和职责边界，覆盖提出需求、回答问题、邀请评审、关闭讨论和 Christina 管理项目讨论等已交付场景。云端项目、成员授权和 GitHub 事件的产品方向见[产品愿景](../vision.md)。

## 限界上下文

| 上下文 | 回答的问题 | 负责的事实 |
| --- | --- | --- |
| [Thread 协作](collaboration/README.md) | 谁在什么讨论中交办工作，Agent 的回复何时成为正式发言，哪项工作可以接续？ | Project、Thread、Post、参与者、逻辑 Session、Work、Run 和工作区绑定。 |
| [Agent 执行](execution/README.md) | 本机能否接纳一次尝试，引擎实际接收了什么，工作区什么时候可以交接？ | 派发接纳、原生执行活动、结果、实际工作区、文件交付与资源释放。 |

这两个模型在当前本机实例中协作。Thread 协作用 Run 标识一次尝试并派发，Agent 执行将接收、结果和释放证据归到原尝试，协作再据此判断能否发帖和继续派发。回复已经出现在 Thread 中、原执行还占用工作区时，用户可以读到回复，下一项工作仍要等待。[协作与执行的交接](execution-handoff.md)

工作区也由两边协作。Thread 协作记下哪条 Thread 使用哪个工作区。Agent 执行核实真实目录，管理实际占用，并以原 Run 为归属采集文件交付。[项目目录与工作区绑定](collaboration/workspaces.md) · [执行工作区与文件交付](execution/workspaces.md)

查本机部署、客户端和协议实现时，读[实现参考](../reference/README.md)。更新这里的术语、边界或业务规则时，读[领域文档编写规则](AGENTS.md)。
