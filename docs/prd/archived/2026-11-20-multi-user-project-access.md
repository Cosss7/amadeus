# 项目访问隔离

类型：技术需求

## 归档原因

单机阶段采用本机身份，旧实例内的成员隔离和撤权处理作为云端权限设计的历史依据。 [单机与云端决策](../../../.agents/notes/implemented/architecture/2026-11-24-local-first-deployment.md)

支持[同一实例中的两人协作](2026-11-20-multi-user-collaboration.md)，依赖[账号与登录](2026-11-20-multi-user-accounts.md)提供请求用户身份。

## 解决的问题

同一个项目的成员需要访问共同的 Thread 和 Post，并且可以各自在自己的执行环境里工作。项目创建和成员授权需要独立于执行节点、机器上的目录和 Agent 注册。

## 需求描述

### 创建项目与管理成员

已登录用户在 Web 输入项目名称创建项目，可选填共享的远程仓库地址。控制面在同一事务中保存项目和创建者的成员关系。项目记录保存共享身份、名称和远程仓库地址，执行位置另行保存。[个人项目目录与工作区](2026-11-23-personal-project-workspaces.md)定义了按个人节点选择本地目录和准备仓库的流程。 旧版项目存储（`git show c63803a:docs/architecture/control-plane/project-node-binding.md`）

US-008 中，创建项目的用户可以把 Bob 加入该项目。提案为仍在项目中的创建者提供添加成员的权限，普通成员具有相同的协作权限，实例管理员仍可通过目标实例的本机命令添加或移除任何成员。创建者被移除后失去添加成员的权限。成员必须是已开通的账号，重复添加只保留一条成员关系。管理员可以移除最后一位成员，随后也可以为项目重新添加成员。

### 项目、Thread 与 Work 权限

项目成员可以浏览项目、创建和读取 Thread、发布回复。控制面以当前会话的用户 ID 校验成员关系。列表、直接访问、写操作和提交重放使用同一规则。无权访问的项目和 Thread 返回与记录不存在相同的响应。Web 目录和详情只返回当前用户所属的项目。

项目成员可以阅读共享 Thread 中的 Work 状态与正式回复。[发起 Agent 工作](2026-11-20-multi-user-agent-work.md#在-web-选择提及目标)限于 Thread 创建者。成员可以重试自己的工作区准备。用户取消排队中的 Work 或停止可停止的 Work 时，控制面还须核对当前用户是该 Work 的发起人并检查状态。其他成员的本地配置及故障详情保留给执行方。

### 移除成员

移除生效时，该用户立即失去访问权限，仍有效的会话和已有提交身份继续按当前成员关系校验。保留已经发布的 Post 和作者。取消由该成员发起且尚未发送的 Work，对仍在执行的 Work 登记停止请求。控制面将成员关系变更、取消决定和停止意图一并持久化。此后拒绝领取这些 Work、发起准备或发布新的 Agent Post，原节点仍可回传已发送请求的结果和停止证据，以便结算和释放资源。

## 验收条件

1. Alice 与 Bob 分别登录。Alice 从 Web 创建两个项目，开通时可以只填名称，且两个项目起初只有 Alice 一位成员。Alice 把 Bob 加入其中一个项目，重复添加只保留一条关系。重启控制面后，Alice 仍能看到两个项目，Bob 只看到共享项目。Bob 尝试向该项目添加其他成员时被拒绝。
2. Bob 的项目、Thread 列表和完整 Web 响应中找不到私有项目记录。Bob 使用有效的私有项目或 Thread ID 直接创建 Thread、读取、回复或重放 Alice 的成功请求时被拒绝。核对拒绝操作未增加 Thread、Post、Work 或准备请求。
3. Alice、Bob 分别发起自己的 Work。Bob 能重试自己工作区失败的准备请求，并能取消或停止由他发起且状态符合的 Work。Bob 加入 Alice 的项目后，对 Alice 的工作区重试以及对 Alice 的 Work 取消和停止请求仍被拒绝，相关状态和请求记录无变化。两名成员在同一项目使用独立执行位置的场景由[各自发起 Agent 工作](2026-11-20-multi-user-agent-work.md#验收条件)覆盖。
4. 管理员从共享项目中移除创建者 Alice。保留 Alice 的会话，验证此后 Alice 无法列出、直接访问、添加成员、发帖或重放原提交。Bob 仍可协作并读到 Alice 的历史 Post。Alice 发起的 Work 按状态取消或登记停止请求，迟到的 Agent 输出不会新增正式 Post。继续移除 Bob 后，该项目从所有 Web 目录消失，管理员重新添加成员后可恢复访问。

覆盖见两账号项目访问验收（`git show c63803a:tests/integration/project-access.e2e.test.ts`）、成员移除与 Work 回传（`git show c63803a:services/control-plane/internal/project/project_revocation_test.go`）和浏览器成员管理验收（`git show c63803a:scripts/browser/harness.mjs`）。
