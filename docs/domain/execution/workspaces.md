# 执行工作区与文件交付

Thread 协作为讨论绑定工作区。Agent 执行核实该工作区实际使用的本机目录，管理独占使用，并采集每次 Run 交付的文件快照。工作区可以跨 Run 复用，快照属于采集它的那次 Run。[协作侧的工作区绑定](../collaboration/workspaces.md) · [交付采集](../../../services/amadeusd/internal/runtime/terminal.go)

## 路径与归属

一个实际项目目录在本执行端只能归属一个项目，同一项目可以先后绑定多个目录。准备或使用工作区时，Runtime 按目录实际指向的位置核对项目归属和当前授权。项目改选目录后，已经固定项目目录的工作区继续使用原处。[项目目录归属](../../../services/amadeusd/internal/runtime/project_directories.go) · [目录授权](../../reference/local-instance.md#目录授权) · [更换项目目录后的工作区](../../../services/amadeusd/internal/runtime/project_directories_test.go)

Git 工作区使用隔离的 worktree，准备时固定基准提交。普通项目使用 Thread 专属子目录。再次准备或使用时，Runtime 核验实际目录是否符合原有绑定。已就绪的目录丢失、重定向或指向其他仓库时，Runtime 将此次准备判为失败，以便在原处恢复已有工作。[工作区准备与复用](../../../services/amadeusd/internal/runtime/workspace_commands.go) · [目录核对](../../../services/amadeusd/internal/workspace/workspace.go)

## 交付快照

Runtime 采集为本次 Run 留在交付目录里的文件。对 Git 工作区，还采集相对于创建工作区时基准提交的差异，因此本轮的差异可能包含前几轮累积的改动。取回已经保存的交付时，读到的是采集当时的内容。[文件和差异的采集](../../../services/amadeusd/internal/workspace/workspace.go) · [跨轮改动与快照的用例](../../../services/amadeusd/internal/workspace/workspace_test.go)

Runtime 只在原实例和工具负载已经释放、工作区仍由本轮占用时采集文件。若清理尚待确认或工作区已交给后续执行，Runtime 仍可报告模型终态，并注明本轮缺少可核实的快照。采集部分文件失败时，交付一并说明缺失原因。[采集时机与诊断](../../../services/amadeusd/internal/runtime/terminal.go) · [清理未确认时的交付用例](../../../services/amadeusd/internal/runtime/delivery_test.go)
