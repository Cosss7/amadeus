# 同一实例中的两人协作

类型：产品需求
对应用户故事：[US-001](../../vision.md#us-001)、[US-007](../../vision.md#us-007)、[US-008](../../vision.md#us-008)

## 解决的问题

两个人需要用自己的身份在同一个 Amadeus 实例里协作。US-001 中，用户在自己创建的项目 Thread 邀请 Agent 工作。共享的 Thread 和回复为 US-007 的同项目交接提供基础，并覆盖 US-008 中共同使用项目、注册个人节点和准备仓库的部分。

## 需求描述

实例管理员开通两个账号。用户可以在 Web 创建项目，自动成为成员并添加其他成员。管理员可以增删成员。项目成员可以在项目中创建、阅读和回复 Thread，Post 作者栏显示发帖人的显示名。

用户各自注册自己的执行节点，并为自己的每个 Agent 注册选择一个节点。项目可以共享远程仓库地址，成员可以在自己的节点复用项目目录或准备远程副本。每个 Thread 由其创建者通过 `@` 邀请或接续自己的 Agent。工作在 Agent 绑定的节点上执行，正式回复发布到原 Thread，项目成员可以阅读并普通回复。

本轮覆盖项目和成员设置、共享 Thread 和由 Thread 创建者发起的个人 Agent 工作。[项目内共享 Agent](../proposed/2026-11-23-project-agent-sharing.md)、`@` 用户、首页收录和 Router 自动交接留待后续版本设计。

### 实施依赖

| 子需求 | 提供的能力及依赖 |
| --- | --- |
| [账号与登录](2026-11-20-multi-user-accounts.md) | 通过真实登录为 HTTP 请求提供用户身份，供后续需求使用。 |
| [项目访问隔离](2026-11-20-multi-user-project-access.md) | 依赖账号与登录。用户创建项目并添加成员，控制面据成员关系检查项目与协作记录访问。 |
| [个人执行节点](2026-11-23-personal-execution-nodes.md) | 依赖账号与登录。用户注册个人节点，为自己的 Agent 提供可选的执行位置。 |
| [共享 Thread 与作者](2026-11-20-multi-user-thread-collaboration.md) | 依赖项目访问隔离，在共享项目内记录 Thread 创建者和每条 Post 的实际作者，让两名成员在同一 Thread 交流。 |
| [个人项目目录与工作区](2026-11-23-personal-project-workspaces.md) | 依赖项目成员关系与个人节点，在目标节点上复用目录或克隆远程仓库。 |
| [各自发起 Agent 工作](2026-11-20-multi-user-agent-work.md) | 使用 Thread 创建者的 Agent 注册、节点和本地目录，执行结果回到发起工作的 Thread。 |

## 验收条件

在同一控制面实例上开通 Alice、Bob 两个账号，使用两个独立浏览器会话走正常 HTTP 登录流程。Alice 创建两个项目，并把 Bob 加入其中一个。执行使用两个独立的 fake 节点和可离线访问的测试 Git 远程，按仓库的[浏览器回归和离线验收约定](../../../README.md#测试与验收)运行。

1. 两个浏览器分别以 Alice 和 Bob 的身份登录。Alice 在共享项目创建 Thread 并发出首帖。Bob 打开同一 Thread 并回复。Alice 读取到 Bob 的回复，两个浏览器看到一致的作者显示名，持久记录中 Thread 创建者仍为 Alice。
2. Alice 在私有项目创建 Thread 并能打开详情。Bob 的项目和 Thread 列表中没有这些记录，经直达链接或 HTTP 请求也无法读取或发帖。
3. Alice 为共享项目填写远程仓库地址，使用自己的节点克隆到默认项目目录。两人分别注册自己的节点和一个同名 Agent，在各自创建的 Thread 中发起工作。两个 Work 分别在各自绑定的 fake 节点及本地工作区执行成功，两个浏览器都能读到两个 Thread 各自的 Agent 回复。
4. Bob 打开 Alice 创建的 Thread，可以读到 Agent 回复并发表普通回复。Bob 的回复框没有 Agent 调用入口，直接提交指向任一 Agent 的 `mention` 也被拒绝，且没有新增 Post 或 Work。Alice 可以在该 Thread 中接续自己的原 Agent。

## 验收记录

Chrome 回归使用 Alice 和 Bob 两个独立会话，验证共享 Thread 保留各自的 Post 作者和原创建者，私有项目与 Thread 在另一账号的目录、直达链接和 HTTP 接口中均不可访问。[双账号浏览器场景](../../../scripts/browser/harness.mjs)

同一实例上的两个 fake 节点各自准备本地 Git 目录。Alice 和 Bob 分别调用本人注册的同名 Agent，两个 Work 均在各自的工作区完成并回帖。Bob 可在 Alice 的 Thread 普通回复，直接调用 Agent 的请求被拒绝。Alice 接续后沿用原会话。撤销 Alice 的项目权限后，Bob 的已排队 Work 在其节点重连后完成。[个人项目目录端到端测试](../../../tests/integration/personal-project-workspaces.e2e.test.ts) · [项目成员权限测试](../../../tests/integration/project-access.e2e.test.ts)
