# Thread 的 Agent 调用权限

## 归档原因

这条规则属于独立控制面的多人协作。单机阶段由本机用户发起 Agent 工作，旧版规则的授权范围留作历史参考。云项目的共享 Agent 权限按云端协作场景重新设计。 [单机与云端决策](../../implemented/architecture/2026-11-24-local-first-deployment.md)

## 问题

项目成员共享 Thread 和回复。为确定本阶段的 Agent 调用边界，维护者比较了所有成员均可发起工作、通过授权接续他人会话，以及由 Thread 创建者负责发起工作的方案。 [多人协作需求](../../../../docs/prd/archived/2026-11-20-multi-user-collaboration.md)

## 决定

只有仍属项目成员的 Thread 创建者可以通过 `@` 调用自己的 Agent。Bob 可以在 Alice 创建的 Thread 中读写普通 Post，也可以在自己创建的 Thread 中调用自己的 Agent。控制面用成员资格、Thread 创建者和 Agent 注册归属校验调用。 [各自发起 Agent 工作](../../../../docs/prd/archived/2026-11-20-multi-user-agent-work.md)

## 考虑过的方案

- **允许成员在同一 Thread 各自调用自己的 Agent。** 两人都能在原讨论中直接发起工作，系统也要处理不同用户的执行节点和工作区在同一 Thread 中的调度。
- **允许成员调用另一个成员授权的 Agent。** Bob 可以接续 Alice 的 Agent。控制面需要额外区分跨用户授权、发起人与执行所有者、派生调用以及撤权后的在途工作。

## 收益与代价

这条边界使同一 Thread 的调用和派生 Work 都由一个用户负责。其他成员需要在自己创建的 Thread 中发起 Agent 工作。US-008 的跨用户调用和接续场景留待后续重新确定权限和执行语义。 [US-008](../../../../docs/vision.md#us-008)
