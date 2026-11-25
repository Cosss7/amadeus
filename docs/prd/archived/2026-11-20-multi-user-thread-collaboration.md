# 共享 Thread 与作者

类型：产品需求
对应用户故事：[US-007](../../vision.md#us-007)、[US-008](../../vision.md#us-008)

## 归档原因

旧需求面向同一实例内多个登录账号发帖。单机阶段继续保存 Post 作者并处理重复提交，这里保留多账号协作和重放隔离的验收条件。 [单机与云端决策](../../../.agents/notes/implemented/architecture/2026-11-24-local-first-deployment.md)

本需求属于[同一实例中的两人协作](2026-11-20-multi-user-collaboration.md)，依赖[项目访问隔离](2026-11-20-multi-user-project-access.md)提供的账号身份和项目成员授权。

## 解决的问题

US-007 的工作交接和 US-008 的项目协作都需要成员打开同一个 Thread，读到已有讨论并回复。本需求提供共享访问和发帖，让项目成员可以接着原讨论工作，并识别 Thread 的发起人和每条 Post 的作者。

## 需求描述

用户可以在 Thread 列表看到自己所属项目的 Thread，也可以直接打开链接进入同一条 Thread。项目成员可以阅读已有 Post 并回复，其他成员刷新详情后可以看到新回复。列表、详情、创建和发帖由控制面依据当前账号的项目成员关系授权。

控制面从当前账号确定并保存 Thread 创建者的用户 ID，以及首条 Post 和每条回复的作者用户 ID。成员回复后，Thread 的创建者仍是最初创建它的用户。客户端请求指定创建者或作者时，控制面拒绝提交。每条用户 Post 都显示作者账号的显示名。

### 提交与重试

普通 Thread 与首条 Post 在同一事务中提交，可以在没有执行环境时创建。首帖或回复首次产生 Work 时，在同一事务内保存 Work 和[工作区准备请求](../../architecture/collaboration/directories.md#thread-工作区)。任一步骤写入失败时，整次提交回滚。

创建 Thread 按创建者用户 ID 和 `clientId` 去重，回复按 Thread ID、作者用户 ID 和 `clientId` 去重。重放须先满足当前访问权限。原样重试返回原 Thread 或 Post 的 ID，返回的详情和 Work 状态可反映最新状态，系统不重复创建记录。同一操作范围内使用原 `clientId` 提交不同内容时，系统拒绝请求且不产生副作用。后续的显式 Agent 提及目标及其重放规则见[各自发起 Agent 工作](2026-11-20-multi-user-agent-work.md)。

## 验收条件

1. Alice 和 Bob 是同一项目的成员，分别使用实际账号登录同一个实例。Alice 通过 Web 创建 Thread 并发布首条 Post。Bob 从列表和直接链接打开的都是这条 Thread，能看到 Alice 发布的首条 Post。
2. Bob 在 Web 回复后，Alice 刷新这条 Thread 即可看到回复。两人的页面都显示首条 Post 的作者为 Alice、回复的作者为 Bob。HTTP 详情中，Thread 的创建者和首条 Post 的作者仍为 Alice 的用户 ID，回复作者为 Bob 的用户 ID。使用任一账号提交指定创建者或作者的创建、回复请求时，控制面拒绝提交，且不新增记录。
3. 使用两人的实际 HTTP 会话，在同一项目用相同的 `clientId` 各自创建普通 Thread。两次创建各保存一条 Thread 和一条首 Post，均无准备请求。两人在同一共享 Thread 用相同的 `clientId` 各自回复，两条回复均保留。每人原样重试创建和回复时，分别收到原 Thread 或 Post 的 ID，记录数没有增加。改动标题、所属项目或首帖正文后复用创建的 `clientId`，或改动回复正文后复用回复的 `clientId`，请求均被拒绝，已有记录未被修改。
4. 在验收数据中移除 Bob 的项目成员关系，保留其仍有效的会话。Bob 重放先前在该项目成功的创建或回复请求时被拒绝，无法取得原结果，也无新增记录。
5. 在测试中让首条 Post 写入失败，核对没有留下该次创建的 Thread。解除故障后，同一账号原样重试，Thread 和首条 Post 各保存一份。

使用两浏览器会话（`git show c63803a:scripts/browser/harness.mjs`）核对共享 Thread 及作者，使用项目访问集成验收（`git show c63803a:tests/integration/project-access.e2e.test.ts`）验证不同用户的提交身份和撤权后的重放。控制面工作区测试（`git show c63803a:services/control-plane/internal/project/workspace_test.go`）覆盖首次准备请求与发帖的事务边界。
