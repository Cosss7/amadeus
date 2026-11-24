# 先交付单机版，再接入云端协作

## 问题

当前本机启动器分别运行控制面和 `amadeusd`，两者通过 WebSocket 通信。个人使用也要开通账号、登记节点，并按分布式部署管理两个进程。下一阶段需要简化日常使用，同时让未来的云项目能沿用 Thread 协作和本机 Agent 执行。 旧部署见 `git show c63803a:docs/architecture/architecture.md`。

## 拟议方案

方向已确定，实施待完成。先归档旧交付方案的 Note 和 PRD，现有架构文档仍用于查阅运行代码。当前阶段由一个本机 `amadeusd` 进程提供 Web、项目与 Thread 存储、任务调度和执行。用户在本机选项目目录和 Agent，即可创建 Thread、工作和接续，无需云账号或远程节点登记。多人协作仍在产品最终愿景里。 [产品愿景](../../../../docs/vision.md) · [云端协作场景](../../../../docs/vision.md#us-008)

迁入项目、Thread/Post、参与者、逻辑 Session、Work 排队和结果发布等业务逻辑。保留协作记录与本机执行之间的边界，通过进程内调用派发命令和回收结果。外部引擎和 Git 操作仍有进程外副作用，需保留命令身份、持久执行记录、结果去重和停止证明。重启后未知的执行须先核实。 [发帖事务](../../../../services/amadeusd/internal/collaboration/project/thread.go)

完成单机替换后，从交付路径删除独立控制面、开户和密码会话、成员管理、远程节点登记及本机 WebSocket 接线。保留作者、发起人和执行归属等业务身份，供本机记录和日后云端设计使用。

**旧控制面及多人协作的 Git 基线是 `c63803a`（`c63803afbb225568f78be4cab1e34066490f07d8`）。** 独立控制面、账号与成员权限、节点连接、Web 界面和回归用例均可从该提交找回。可用 `git show c63803a:services/control-plane/internal/project/project_members.go` 查成员授权与撤权，或用 `git ls-tree -r --name-only c63803a -- services/control-plane services/amadeusd apps/web tests/integration` 查看旧代码和用例。云端开发按届时的账号、项目权限和设备授权模型，从这份基线挑选可复用的逻辑和用例。

云端阶段在同一个应用里提供创建或加入云项目。云控制面负责云项目的共享记录和权限，本地项目由本机独立保存。用户将 `amadeusd` 登记为云端执行设备，并明确授权设备为哪些云项目执行及使用哪些本机路径。工作区、原生会话和凭据留在执行机器上。已有本地项目的历史如何导入云端，在需要该能力时单独定义。

## 考虑过的方案

- **继续按现状部署控制面与执行节点。** 可以立即沿用已有的双账号协作，个人用户也要承担开户、节点登记和两个进程的配置。当前阶段优先简化个人工作流。
- **交付单机版，同时维护可独立部署的旧控制面。** 可以立即运行旧版多人协作，也会继续维护旧部署入口、权限规则和相应回归。云端有明确需求时，可以从 Git 基线恢复适用的实现。

## 风险

已有多人实现把 Agent 调用限制在 Thread 创建者本人。云端实现共享 Agent 时，需要明确谁可以发起和接续、由谁的设备执行、结果如何署名，以及撤权后如何处理在途工作。现有运行时只连接一个控制面，后续需明确云项目的任务和结果如何路由，并统一协调本机容量和工作区。 [旧权限决策](../../archived/simplification/2026-11-23-thread-creator-agent-access.md) · [旧身份决策](../../archived/architecture/2026-11-20-user-identity-system.md) · [现有节点连接](../../../../services/amadeusd/internal/runtime/link.go)

## 已归档的旧方案

- 独立控制面的决策包括[用户身份系统选型](../../archived/architecture/2026-11-20-user-identity-system.md)和[Thread 的 Agent 调用权限](../../archived/simplification/2026-11-23-thread-creator-agent-access.md)。[开发期数据库版本](../../implemented/architecture/2026-11-23-pre-release-database-version.md)仍适用于现有存储，随单机存储方案决定其适用范围。
