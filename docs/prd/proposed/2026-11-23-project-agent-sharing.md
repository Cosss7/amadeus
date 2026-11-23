# 项目内共享 Agent

类型：产品需求
对应用户故事：[US-008](../../vision.md#us-008)

本需求留到后续版本重新设计。本阶段的实现范围见[各自发起 Agent 工作](../implemented/2026-11-20-multi-user-agent-work.md)和[Thread 的 Agent 调用权限](../../../.agents/notes/implemented/simplification/2026-11-23-thread-creator-agent-access.md)。

## 解决的问题

US-008 中，Alice 想让 Bob 调整她的 Agent 已经起草的方案。Bob 需要能在原 Thread 中调用这个 Agent，Alice 继续管理她的节点和 Agent 注册。

## 需求描述

后续设计需支持 Alice 授权 Bob 在指定项目中调用自己的 Agent。Bob 能在同一 Thread 中请求 Agent 调整已有结果，工作在 Alice 的节点上执行，回复回到原 Thread。授权的对象、会话接续、Work 操作权限和撤权后的执行处理在后续版本确定。

## 验收条件

未来版本需要验证 US-008 的完整场景。Alice 注册节点和 Agent，在共享 Thread 中生成方案，并授权 Bob 在项目内调用该 Agent。Bob 在原 Thread 发起调整，执行发生在 Alice 的节点，正式回复发布到原 Thread，节点仍由 Alice 管理。具体授权及撤权验收随设计补齐。
