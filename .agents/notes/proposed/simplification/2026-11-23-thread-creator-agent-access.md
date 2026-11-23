# Thread 的 Agent 调用权限

## 问题

项目成员共享 Thread 和回复。之前的设计还允许成员在同一个 Thread 中发起 Agent 工作，涉及选择各自的节点和工作区，或经授权接续另一位成员的 Agent 会话。首版需要确定多人协作和 Agent 调用的边界。 [多人协作提案](../../../../docs/prd/proposed/2026-11-20-multi-user-collaboration.md)

## 拟议方案

维护者决定本阶段只允许仍属项目成员的 Thread 创建者通过 `@` 调用自己的 Agent。Bob 可以在 Alice 创建的 Thread 中读写普通 Post，也可以在自己创建的 Thread 中调用自己的 Agent。这样共享 Thread 的 Agent 执行权限可以由项目成员资格、Thread 创建者和 Agent 注册归属直接判断。 [本阶段的 Agent 工作](../../../../docs/prd/proposed/2026-11-20-multi-user-agent-work.md)

US-008 中跨用户调用和接续 Agent 的场景留到后续版本重新设计。 [US-008](../../../../docs/vision.md#us-008) · [后续共享 Agent 提案](../../../../docs/prd/proposed/2026-11-23-project-agent-sharing.md)

## 考虑过的方案

- **允许成员在同一 Thread 各自调用自己的 Agent。** 两人都能在原讨论中直接发起工作，系统也要处理不同用户的执行节点和工作区在同一 Thread 中的调度。
- **允许成员调用另一个成员授权的 Agent。** Bob 可以接续 Alice 的 Agent。控制面需要额外区分跨用户授权、发起人与执行所有者、派生调用以及撤权后的在途工作。

## 验收条件

Alice 在自己创建的 Thread 调用自己的 Agent。Bob 能阅读结果和普通回复，回复框没有 Agent 调用入口，直接提交自己或 Alice 的 Agent 目标均被拒绝且不创建 Work。Bob 在自己创建的 Thread 能调用自己的 Agent。 [Agent 工作验收](../../../../docs/prd/proposed/2026-11-20-multi-user-agent-work.md#验收条件)

## 风险

项目成员需要在自己创建的 Thread 中发起自己的工作。跨用户调用和沿用另一位成员的会话需要后续版本重新确定权限和执行语义。
