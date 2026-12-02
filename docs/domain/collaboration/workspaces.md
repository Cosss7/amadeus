# 项目目录与工作区绑定

Thread 协作保存项目选定的本机目录，以及每条 Thread 使用哪个工作区。Agent 执行核实并管理这些绑定所指向的本机目录。协作根据准备结果判断 Worker Work 是否具备派发条件。[项目与目录管理](../../../packages/domain/src/projects.ts) · [执行工作区与文件交付](../execution/workspaces.md)

## 项目目录绑定

同一项目至多有一个当前目录绑定（`project_directory_bindings_current` 部分唯一索引）。本机用户创建项目时一起登记所选目录和准备请求。改选目录会建立独立的准备请求，能否使用该目录由执行器核验。只有当前绑定的准备结果能决定它是否就绪。即便旧目录后来也确认可用，这项结果仍归旧请求。[项目与目录管理](../../../packages/domain/src/projects.ts)

## Thread 工作区

Thread 可以先用于讨论。首次交办 Worker Work 时，协作将 Post、Work、工作区绑定（`thread_workspaces`）和准备请求一起登记。项目还未选定目录时，首次交办会被拒绝。绑定已保存而准备失败时，原 Post 和 Work 保留，重试只建立新的准备尝试（新 `command_id`），沿用原工作区身份。同一 Thread 后续的 Worker Work 共用这个工作区，等工作区就绪后才可派发。Christina 使用独立的临时执行目录。[Thread 与 Post 实现](../../../packages/domain/src/threads.ts) · [调度器实现](../../../packages/domain/src/scheduler.ts)

项目改选目录时，还在等候首次派发准备请求的工作区转用新绑定。协作服务一旦按已核实的项目目录固定 `directory_binding_id` 并准备该工作区，此后即使项目另选目录，在原 Thread 中接续工作的 Agent 仍使用原工作区及其中的文件。[工作区管理器](../../../packages/execution/src/workspace-manager.ts)
