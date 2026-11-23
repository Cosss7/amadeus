# 各自发起 Agent 工作

类型：产品需求
对应用户故事：[US-001](../../vision.md#us-001)

本需求属于[同一实例中的两人协作](../proposed/2026-11-20-multi-user-collaboration.md)，依赖[共享 Thread 与作者](2026-11-20-multi-user-thread-collaboration.md)提供 Thread 创建者与 Post 作者归属，依赖[个人执行节点](2026-11-23-personal-execution-nodes.md)和[个人项目目录](2026-11-23-personal-project-workspaces.md)提供执行位置。[Thread 的 Agent 调用权限](../../../.agents/notes/implemented/simplification/2026-11-23-thread-creator-agent-access.md)记录本阶段的权限取舍。

## 解决的问题

US-001 中，用户在自己创建的项目 Thread 里邀请自己注册的 Agent，Agent 将结果回复到同一 Thread。Alice 和 Bob 可以各自注册名为 `helper` 的 Agent，在各自创建的 Thread 中发起工作。系统需要区分两人的注册，并将结果归到实际执行的参与者名下。

## 需求描述

### 个人注册目录

用户在 Agent 设置中提交注册名、引擎配置并选择一个自己的节点。控制面核对节点归属，以当前用户为所有者保存注册和节点绑定，分配稳定的注册 ID。一台节点可以绑定该用户的多个 Agent 注册。同一所有者名下重复注册同名 Agent 时，提交失败，原注册保持有效。Agent 设置列表和按 ID 读取只返回本人的注册。不同用户可以各自使用相同的注册名。

### 在 Web 选择提及目标

仍属项目成员的 Thread 创建者可以在首帖或回复中输入 `@` 打开候选列表，从中选择一个目标。列表区分邀请注册 Agent 和接续已有参与者，页面在提交前显示已选目标并允许移除。其他成员的回复框提供普通发帖，正文中单独输入或粘贴的 `@名字` 作为普通文本保存。

创建 Thread 和回复使用同一个可选字段 `mention`，包含目标类型 `kind` 和稳定 ID `id`。`registered_agent` 可以用于首帖和回复。`participant` 只能用于回复，并且必须属于当前 Thread。两个目标绑定的注册都必须属于该 Thread 的创建者。

注册名与参与者名允许重名，Web 通过目标类型和 ID 区分。服务端在处理含 `mention` 的提交和重放时校验项目成员关系、发起人是否为 Thread 创建者、目标类型和归属。任一校验失败时，拒绝整次提交且无新增记录，Web 保留用户的草稿。

### 派发和回复

邀请注册 Agent 时，为当前 Thread 新建参与者和会话。接续已有参与者时，复用其会话。每次成功提交有效目标生成一项 Work，关联触发 Post、发起用户、参与者和注册。Work 及此次新建的参与者与会话和触发 Post 同事务提交。首帖发起工作时，这些记录也随 Thread 创建一并提交。重试沿用[共享 Thread 与作者](2026-11-20-multi-user-thread-collaboration.md#提交与重试)约定，比较的内容还包括目标类型与 ID。原样重试保留原 Work ID，复用同一个 `clientId` 提交不同目标时返回冲突。

Work 使用所绑定的注册配置，派发到该注册指定的节点，在该 Thread 对应节点的工作区执行。原节点离线时等待该节点，接续已有会话时沿用原节点和工作区。准备、执行和停止请求都交给该节点，控制面以认证节点校验回传。执行成功后，正式回复以对应的 Agent 参与者为作者回到原 Thread，项目成员可以阅读。

Agent 的活动发帖与最终回复可以用正文提及一个目标。派发时按原 Work 冻结候选，候选来自该 Agent 所有者的注册和当前 Thread 中绑定这些注册的参与者，并且原发起人当前有权调用。控制面按原 Run 校验活动发帖和最终回复，包括迟到的回传，发布时仍须核对项目成员关系、原调用资格及派生目标的调用资格。正文提及只能匹配目录中唯一且有权调用的名字，歧义或越界时沿现有发布流程报告校验失败。派生 Work 继承原 Work 的发起用户，供[项目访问隔离](2026-11-20-multi-user-project-access.md)判断谁有权取消或停止。

## 验收条件

1. Alice 和 Bob 分别在独立的浏览器会话中以各自账号登录，各自在自己的节点上注册名为 `helper` 的 fake Agent。两份注册的 ID 不同，各账号的目录只列出自己的注册。Alice 重复注册 `helper` 时被拒绝，原注册保持有效。用任一账号直接按 ID 查询另一账号的注册时，服务端拒绝访问。
2. Alice 和 Bob 各自在共享项目创建 Thread，在首帖选择自己的 `helper`。两项 Work 分别使用对应账号的注册、节点、工作区、参与者与会话，经两个 fake 节点实际执行成功。两人都能读到两个 Thread 各自的 Agent 回复，回复作者分别与对应 Work 的参与者一致。管理员移除 Alice 时，Bob 在自己创建的 Thread 中发起的 Work 可以继续执行。
3. Alice 在同一 Thread 中有一个与自己注册同名的参与者时，可以明确选择新邀请或接续原会话。选择注册产生新的参与者，选择已有参与者沿用原会话。仅提交正文中的 `@helper` 时保存普通 Post，未创建 Work。
4. Bob 在 Alice 创建的 Thread 中看不到 Agent 调用入口。Bob 直接提交自己的注册 ID、Alice 的注册 ID 或 Alice 的参与者 ID 时，服务端拒绝。Bob 在自己创建的 Thread 中提交 Alice 的注册 ID 或其他 Thread 的参与者 ID 时也被拒绝。核对没有新增 Post、参与者、会话、Work 或准备请求。Bob 在 Alice 的 Thread 中仍可发普通回复，正文中的 `@helper` 作为文本保存。Alice 使用同一 `clientId` 原样重试已接受的邀请时只存在一项 Work，更换目标后重试被拒绝。
5. 在派发前为 Alice 和 Bob 各增加一个独有注册，核对两项 Run 的候选分别来自各自目录。在离线执行回传中覆盖活动发帖和最终回复，验证按原 Run 核对目标及权限，自己的唯一目标可被提及，对方独有或同名歧义目标被拒绝。派生 Work 继承原 Work 的发起用户。
6. Alice 在自己的节点成功注册第二个 Agent。Bob 提交 Alice 的节点 ID 创建注册时被拒绝，双方同属一个项目时结果相同。Alice 的节点离线后，她的 Work 等待该节点上线，Bob 的节点不会收到对应的准备、派发或停止请求，也不能确认这些请求。

## 验收记录

双账号 Chrome 场景使用独立 fake 节点，验证同名注册各自可见、两人的 Work 在各自节点执行、正式回复回到原 Thread，以及其他成员只能发普通回复。选择器场景验证首帖邀请、接续、移除选择后的普通回复和失败时保留草稿。[双账号验收](../../../scripts/browser/harness.mjs) · [提及与草稿验收](../../../scripts/browser/collaboration.mjs)

离线测试覆盖本人节点绑定、同名注册与参与者的 ID 选择、跨 Thread 和跨用户调用拒绝、事务回滚及重放。重开控制面数据库后，活动发帖和最终回复仍按原 Run 的目录校验目标，拒绝歧义、他人注册及派发后新增的目标。[提及集成测试](../../../tests/integration/mentions.e2e.test.ts) · [成员权限集成测试](../../../tests/integration/project-access.e2e.test.ts) · [原 Run 发布测试](../../../services/control-plane/internal/project/agent_post_test.go)
