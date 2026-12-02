# 先交付单机版，再接入云端协作

## 问题

旧版启动器分别运行控制面和 `amadeusd`，两者通过 WebSocket 通信。个人使用也要开通账号、登记节点，并管理两个进程。单机版需要让用户直接用本机目录和 Agent 工作，同时保留未来云项目可沿用的 Thread 协作和执行边界。旧部署见 `git show c63803a:docs/architecture/architecture.md`。

## 决定

单机版由一个本机 `amadeusd` 进程提供 Web、项目与 Thread 存储、任务调度和执行。Web 只监听回环地址。单机版初次交付使用本机身份记录作者和发起人，后续决定删除固定账号、由协作服务直接记录 Post 作者。多人协作仍在产品愿景里。 [本机实例](../../../../docs/reference/local-instance.md) · [本机协作模型](../../../../docs/domain/README.md) · [固定的人类参与者](../simplification/2026-11-27-local-participants-without-accounts.md) · [云端协作场景](../../../../docs/vision.md#us-008)

`amadeusd` 保存项目、Thread/Post、参与者、逻辑 Session 和 Work，通过进程内链路向执行器派发命令并接收结果。执行器持有本机工作区、驱动会话和执行账本。外部驱动和 Git 会产生进程外副作用，因此保留命令身份、持久执行记录、结果去重和停止证明。重启后未知的执行须先核实。 [发帖事务](../../../../services/amadeusd/internal/app/project/thread.go) · [进程内执行链路](../../../../services/amadeusd/internal/executor/link.go)

单机初次交付移除了独立控制面、开户和密码会话、成员管理、远程节点登记及本机 WebSocket 接线。项目目录直接绑定到项目，工作区绑定到 Thread，执行证据按原 Run、命令和实例核对。

**旧控制面及多人协作的 Git 基线是 `c63803a`（`c63803afbb225568f78be4cab1e34066490f07d8`）。** 独立控制面、账号与成员权限、节点连接、Web 界面和回归用例均可从该提交找回。可用 `git show c63803a:services/control-plane/internal/project/project_members.go` 查成员授权与撤权，或用 `git ls-tree -r --name-only c63803a -- services/control-plane services/amadeusd apps/web tests/integration` 查看旧代码和用例。云端开发按届时的账号、项目权限和设备授权模型，从这份基线挑选可复用的逻辑和用例。

云端阶段在同一个应用里提供创建或加入云项目。独立部署的控制面（Control Plane）负责云项目的共享记录和权限，本地项目由本机独立保存。用户将 `amadeusd` 登记为云端执行设备，并明确授权设备为哪些云项目执行及使用哪些本机路径。工作区、原生会话和凭据留在执行机器上。已有本地项目的历史如何导入云端，在需要该能力时单独定义。

## 考虑过的方案

- **继续分开部署控制面与执行节点。** 可以沿用已有的双账号协作，个人用户也要承担开户、节点登记和两个进程的配置。当前阶段优先简化个人工作流。
- **交付单机版，同时维护可独立部署的旧控制面。** 可以立即运行旧版多人协作，也会继续维护旧部署入口、权限规则和相应回归。云端有明确需求时，可以从 Git 基线恢复适用的实现。

## 收益与代价

个人用户可以直接打开应用，在本机项目中发起和接续工作。单机服务停止时调度和执行一同停止，重启时根据原有命令与执行记录核实未结束的工作。

旧版多人实现把 Agent 调用限制在 Thread 创建者本人。云端实现共享 Agent 时，需要明确谁可以发起和接续、由谁的设备执行、结果如何署名，以及撤权后如何处理在途工作。云端和本机的任务还需要明确路由，并协调本机容量和工作区。 [旧权限决策](../../archived/simplification/2026-11-23-thread-creator-agent-access.md) · [旧身份决策](../../archived/architecture/2026-11-20-user-identity-system.md)

## 已归档的旧方案

- 独立控制面的决策包括[用户身份系统选型](../../archived/architecture/2026-11-20-user-identity-system.md)和[Thread 的 Agent 调用权限](../../archived/simplification/2026-11-23-thread-creator-agent-access.md)。项目数据库沿用[开发期数据库版本](2026-11-23-pre-release-database-version.md)规则。
