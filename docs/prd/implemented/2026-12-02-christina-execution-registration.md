# 单独注册 Christina 的执行 Agent

类型：产品需求
对应用户故事：[US-006](../../vision.md#us-006)

## 解决的问题

用户要在 Thread 中请 Christina 筛选 issue，得先让 Christina 有自己的执行配置。原来的 Agent 设置只允许从已注册的 Worker 中选择，即使用户只想使用 Christina，也得先创建一份可以被单独 `@` 的 Worker 注册。[在项目 Thread 中邀请 Christina](2026-11-26-christina-project-sessions.md)

## 需求描述

本机用户可以在 Agent 设置的 Christina 区域直接注册并查看她的执行配置，选择引擎，并按需填写模型和该引擎为 Christina 提供的选项。本机实例保存一份当前配置，适用于本实例的各个项目，重启后继续生效。配置合法时，即使执行环境暂时不可用也可以保存。

尚未注册 Christina 时，用户可以浏览已有项目和 Thread，也可以注册 Worker。创建项目、修改或重试项目目录、管理 Thread、发帖、重试工作区、取消和停止工作仍须先完成 Christina 的注册。

`@Christina` 触发的工作以及 Christina 为新 Worker 准备首轮上下文的工作，都使用这份配置。Christina 在 Thread 中的提及和署名使用她自己的身份。普通 Agent 注册列表和交办给新 Worker 的候选项只列出单独注册的 Worker。

更改执行配置须等 Christina 在各项目的工作结算并释放资源，包括为 Worker 准备首轮上下文的工作。更改生效后，下一次工作会为对应项目建立新会话，后续工作接续该会话。已有 Thread、Post 和工作记录可以继续查看。重复保存相同配置时，继续使用各项目的当前会话。

## 验收条件

1. 尚未注册 Christina 时，用户可以读取已有项目和讨论并注册 Worker。创建项目、发帖及通过发帖邀请 Worker 等协作操作须先完成 Christina 的注册。
2. 用户在没有任何 Worker 注册时，可以直接为 Christina 保存合法的执行配置，并在重启后查看。用户可以创建项目和 Thread，通过 `@Christina` 交办，执行使用为 Christina 保存的引擎、模型和选项，回复署名为 Christina。
3. 用户为 Christina 和 Worker 保存不同的执行配置。创建新 Worker 时，Christina 的首轮上下文准备与 Worker 的正式执行分别使用各自配置。普通 Agent 注册列表、发帖时的新 Worker 候选项和 Christina 可选的 Worker 交办目标只列出 Worker 注册。
4. 配置无效时，保存失败并指出问题。执行环境暂时不可用时，用户仍能保存合法配置。直接 `@Christina` 的工作继续排队，具备派发条件后开始。首轮上下文准备沿用既有规则，遇到 Christina 不可用、准备失败或超时且没有有效选择时，Worker 在资源可用后依据触发 Post 开始。[Worker 首轮输入](2026-11-26-worker-first-input.md)
5. Christina 还有未结算的工作或仍占用执行资源时，更改配置被拒绝。Christina 的工作结算且资源释放后，即使普通 Worker 仍在执行，更改也能成功。下一次 Christina 工作在对应项目建立新会话，历史讨论和工作记录仍可查看。重复保存相同配置后，下一次工作接续当前会话。
