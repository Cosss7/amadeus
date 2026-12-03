# 执行工作区

Thread 协作为讨论绑定工作区。Agent 执行核实该工作区实际使用的本机目录并管理独占使用。工作区可以跨 Run 复用。[协作侧的工作区绑定](../collaboration/workspaces.md) · [工作区管理器](../../../packages/execution/src/workspace-manager.ts)

## 路径与归属

一个实际项目目录只能归属一个项目（`project_directory_ownership` 主键约束），同一项目可以先后绑定多个目录。准备或使用工作区时，执行器按目录 `realpath` 核对项目归属和当前 `execution.roots` 授权。项目改选目录后，已经固定项目目录的工作区继续使用原处。[工作区管理器](../../../packages/execution/src/workspace-manager.ts) · [目录授权](../../reference/local-instance.md#目录授权)

Git 工作区使用隔离的 worktree，准备时固定基准提交（`base_commit`）。普通项目使用 Thread 专属子目录。再次准备或使用时，执行器核验实际目录是否符合原有绑定。已就绪的目录丢失、重定向或指向其他仓库时，执行器将此次准备判为失败，以便在原处恢复已有工作。[工作区测试](../../../packages/execution/src/workspace-manager.test.ts)
