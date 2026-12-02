# 执行工作区与文件交付

Thread 协作为讨论绑定工作区。Agent 执行核实该工作区实际使用的本机目录，管理独占使用，并采集每次 Run 交付的文件快照。工作区可以跨 Run 复用，快照属于采集它的那次 Run。[协作侧的工作区绑定](../collaboration/workspaces.md) · [工作区管理器](../../../packages/execution/src/workspace-manager.ts)

## 路径与归属

一个实际项目目录只能归属一个项目（`project_directory_ownership` 主键约束），同一项目可以先后绑定多个目录。准备或使用工作区时，执行器按目录 `realpath` 核对项目归属和当前 `execution.roots` 授权。项目改选目录后，已经固定项目目录的工作区继续使用原处。[工作区管理器](../../../packages/execution/src/workspace-manager.ts) · [目录授权](../../reference/local-instance.md#目录授权)

Git 工作区使用隔离的 worktree，准备时固定基准提交（`base_commit`）。普通项目使用 Thread 专属子目录。再次准备或使用时，执行器核验实际目录是否符合原有绑定。已就绪的目录丢失、重定向或指向其他仓库时，执行器将此次准备判为失败，以便在原处恢复已有工作。[工作区测试](../../../packages/execution/src/workspace-manager.test.ts)

## 交付快照

执行器采集为本次 Run 留在交付目录里的文件。对 Git 工作区，还采集相对于创建工作区时 `base_commit` 的差异，因此本轮的差异可能包含前几轮累积的改动。交付差异文本和文件内容合计最多 2 MiB（超预算时按 UTF-8 安全截断并标记 `truncated`）。取回已经保存的交付时，读到的是采集当时的内容。[工作区管理器](../../../packages/execution/src/workspace-manager.ts) · [UTF-8 截断工具](../../../packages/execution/src/utf8.ts)

执行器只在原进程树已经清空、工作区仍由本轮占用时采集文件。若进程在落盘 `terminal_output` 后、完成快照采集前意外崩溃，启动自愈恢复仍会补发已落盘的最终回复，并在 `delivery_snapshot_json` 中注明 `incompleteReason`。采集部分文件失败时，对应条目一并说明 `missingReason`。[启动自愈恢复](../../../packages/domain/src/recovery.ts)
