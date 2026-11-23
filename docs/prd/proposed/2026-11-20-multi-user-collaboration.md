# 同一实例中的两人协作

类型：产品需求
对应用户故事：[US-001](../../vision.md#us-001)、[US-007](../../vision.md#us-007)

## 解决的问题

两个人需要用自己的身份在同一个 Amadeus 实例里协作。每人能在共享 Thread 中发帖并邀请自己注册的 Agent，对应 US-001 中从项目 Thread 发起 Agent 工作的流程。同项目的两个人能读取同一段工作背景并继续交流，为 US-007 中把 Thread 里的工作交给同项目用户提供协作基础。

## 需求描述

实例管理员预置两个用户、项目和项目成员关系。用户各自登录 Web，使用自己的身份操作。项目成员可以在项目中创建 Thread、阅读和回复。Post 作者栏显示发帖人的显示名。两人可以在同一个 Thread 内分别用自己的注册 Agent 发起工作，执行结果发布到原 Thread。

本轮覆盖共享 Thread 内的交流和个人 Agent 发起工作。自助开通账号和管理成员、接续他人邀请的 Agent、停止他人发起的 Work，以及 `@` 用户、首页收录和 Router 自动交接由后续需求定义。

### 实施依赖

| 子需求 | 提供的能力及依赖 |
| --- | --- |
| [账号与登录](../implemented/2026-11-20-multi-user-accounts.md) | 通过真实登录为 HTTP 请求提供用户身份，供后续需求使用。 |
| [项目访问隔离](2026-11-20-multi-user-project-access.md) | 依赖账号与登录，按请求用户的项目成员关系决定项目及其 Thread 的访问范围。 |
| [共享 Thread 与作者](2026-11-20-multi-user-thread-collaboration.md) | 依赖项目访问隔离，在共享项目内记录 Thread 创建者和每条 Post 的实际作者，让两名成员在同一 Thread 交流。 |
| [各自发起 Agent 工作](2026-11-20-multi-user-agent-work.md) | 依赖共享 Thread 与作者，使用触发 Post 的作者身份查找其个人注册，将两次独立执行的结果发布到同一 Thread。 |

## 验收条件

在同一控制面实例上预置 Alice、Bob、一个两人都是成员的共享项目，以及一个仅 Alice 是成员的私有项目。使用两个独立浏览器会话，经 Web 走正常 HTTP 登录流程。执行使用 fake 节点，按仓库的[浏览器回归和离线验收约定](../../../README.md#测试与验收)运行。

1. 两个浏览器分别以 Alice 和 Bob 的身份登录。Alice 在共享项目创建 Thread 并发出首帖。Bob 打开同一 Thread 并回复。Alice 读取到 Bob 的回复，两个浏览器看到一致的作者显示名，持久记录中 Thread 创建者仍为 Alice。
2. Alice 在私有项目创建 Thread 并能打开详情。Bob 的项目和 Thread 列表中没有这些记录，经直达链接或 HTTP 请求也无法读取或发帖。
3. 两人分别注册一个同名 Agent，再从各自浏览器在共享 Thread 中各发起一次工作。两项 Work 均在 fake 节点实际执行成功，分别绑定发起人的注册 ID，并各生成一条正式 Agent 回复。两人都能在原 Thread 读到这两条回复。
