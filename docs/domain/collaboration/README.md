# Thread 协作

Thread 协作让人和 Agent 在项目中持续交流、交办和接续工作。它维护正式讨论、参与者、工作的归属和发表决定，并依据来自 Agent 执行的事实安排后续工作。[US-001 提出需求](../../vision.md#us-001) · [US-002 回答并接续](../../vision.md#us-002) · [US-003 邀请评审](../../vision.md#us-003) · [US-004 关闭 Thread](../../vision.md#us-004) · [US-006 协调项目讨论](../../vision.md#us-006)

## 模型关系

```mermaid
erDiagram
    Project ||--o{ Thread : "包含"
    Thread ||--|{ Post : "保存发言"
    Post ||--o{ PostRevision : "保存正文修订"
    Thread ||--o{ ThreadAgent : "拥有具名参与者"
    RegisteredAgent ||--o{ ThreadAgent : "提供注册配置"
    ThreadAgent ||--|| Session : "接续逻辑会话"
    Project ||--o{ Session : "保存 Router 会话"
    Post ||--o| Work : "交办"
    ThreadAgent |o--o{ Work : "作为 Worker 承接"
    RouterAgent |o--o{ Work : "作为 Router 承接"
    Session ||--o{ Work : "接续"
    Work ||--o{ Run : "包含执行尝试"
```

一个 Project 汇集同一项目的讨论和项目级会话。每条 Thread 与首条 Post 一起建立，其后每条 Post 记录谁发表了什么。一条 Post 可以只记录交流，也可以向 Agent 交办一项 Work，或向用户提出一个待回答问题。ThreadAgent 是一条 Thread 中可被再次提及的具名 Worker，Christina 是本机实例的 Router，在每个 Project 中接续各自的 Session。

- [Thread、Post 与待回答问题](threads.md)说明讨论记录、发布与关闭规则。
- [Agent 身份与会话](agents.md)说明邀请、接续及 Worker 和 Router 的协作权限。
- [交办与执行尝试](work.md)说明 Work、Run 的归属、派发、结算与停止。
- [项目目录与工作区绑定](workspaces.md)说明项目改选目录和 Thread 接续工作的规则。

协作确定 Work 的目标、为它建立 Run 并认定正式 Post。Agent 执行核实实际目录、接纳派发并报告结果，协作按[交接规则](../execution-handoff.md)决定如何使用这些事实。
