# 单独注册 Christina 的执行 Agent

类型：产品需求
对应用户故事：[US-006](../../vision.md#us-006)

## 解决的问题

用户要在 Thread 中请 Christina 筛选 issue 并补建 Thread，需要能为 Christina 单独选择和配置执行引擎，例如 US-006 中的 Codex。原来的 Agent 设置只允许从已注册的 Worker 中选择，即使用户只想使用 Christina，也得先创建一份可以被单独 `@` 的 Worker 注册。[在项目 Thread 中邀请 Christina](2026-11-26-christina-project-sessions.md)

## 需求描述

本机用户可以在 Agent 设置的 Christina 区域直接注册并查看她的执行配置。注册或更改时，从本次启动探测通过且支持 Christina 的引擎中选择，按需填写模型和该引擎为 Christina 提供的选项。本机实例保存一份当前配置，适用于本实例的各个项目，重启后继续生效。引擎失去本机可用性时，用户仍可查看已保存配置和不可用原因。

Codex 与 dsh 均可用于 Christina。引擎负责提供模型和推理强度选项。提及、署名、项目会话和协作权限遵循同一套 Christina 规则。[Agent 身份与会话](../../domain/collaboration/agents.md)

尚未注册 Christina 时，用户可以浏览已有项目和 Thread，也可以注册 Worker。创建项目、修改或重试项目目录、管理 Thread、发帖、重试工作区、取消和停止工作仍须先完成 Christina 的注册。

`@Christina` 触发的工作以及 Christina 为新 Worker 准备首轮上下文的工作，都使用这份配置。Christina 在 Thread 中的提及和署名使用她自己的身份。普通 Agent 注册列表和交办给新 Worker 的候选项只列出单独注册的 Worker。

更改执行配置须等 Christina 在各项目的工作结算并释放资源，包括为 Worker 准备首轮上下文的工作。更改生效后，下一次工作会为对应项目建立新会话，后续工作接续该会话。已有 Thread、Post 和工作记录可以继续查看。重复保存相同配置时，继续使用各项目的当前会话。

## 验收条件

1. 尚未注册 Christina 时，用户可以读取已有项目和讨论并注册 Worker。创建项目、发帖及通过发帖邀请 Worker 等协作操作须先完成 Christina 的注册。
2. 用户在没有任何 Worker 注册时，可以直接为 Christina 保存合法的执行配置，并在重启后查看。用户可以创建项目和 Thread，通过 `@Christina` 交办，执行使用为 Christina 保存的引擎、模型和选项，回复署名为 Christina。
3. 用户为 Christina 和 Worker 保存不同的执行配置。创建新 Worker 时，Christina 的首轮上下文准备与 Worker 的正式执行分别使用各自配置。普通 Agent 注册列表、发帖时的新 Worker 候选项和 Christina 可选的 Worker 交办目标只列出 Worker 注册。
4. 配置无效或选用未探测通过的引擎时，保存失败并指出问题。本机已探测到支持 Christina 的引擎时，网络或模型服务不可达仍可保存合法配置。已有配置的引擎未探测通过时，直接 `@Christina` 的工作继续排队，具备派发条件后开始。首轮上下文准备遇到 Christina 不可用、准备失败或超时且没有有效选择时，Worker 在资源可用后依据触发 Post 开始。[Worker 首轮输入](2026-11-26-worker-first-input.md)
5. Christina 还有未结算的工作或仍占用执行资源时，更改配置被拒绝。Christina 的工作结算且资源释放后，即使普通 Worker 仍在执行，更改也能成功。下一次 Christina 工作在对应项目建立新会话，历史讨论和工作记录仍可查看。重复提交相同配置仍可取得已保存配置，即使当前引擎未探测通过或 Christina 还有未结算的工作。下一次工作接续当前会话。
6. 用户选择 Codex 作为 Christina 后，可以通过 `@Christina` 请她读取项目内讨论、创建 Thread 并在原 Thread 回复。后续提及继续同一项目会话。为 Worker 准备首轮上下文时，Codex 可以读取讨论并为原交办提交选择。跨项目的协作请求被拒绝。
