# 本机工作区与文件交付

协作服务记录 Thread 在执行端绑定哪个工作区。Runtime 负责该工作区在本机对应哪个目录、目录是否获准使用，以及当前哪次执行可以写入。[协作侧的工作区绑定](../collaboration/directories.md)

## 路径与归属

一个实际项目目录只能归属一个项目。项目可以保有多个已经核实的目录，已建工作区继续引用其原目录，并受当下的目录授权约束。[目录归属](../../../services/amadeusd/internal/runtime/project_directories.go) · [目录授权](../host.md#目录授权)

Git 项目的工作区是有固定基准提交的 worktree，普通项目的工作区是 Thread 的专属子目录。Runtime 保存工作区身份与实际路径的对应关系，恢复或复用时据此核对同一资源。工作区可以跨 Run 保留，独占写入权随活动交接。[工作区准备](../../../services/amadeusd/internal/runtime/workspace_commands.go) · [实际目录核验](../../../services/amadeusd/internal/workspace/workspace.go)

## 交付快照

文件交付是归属某次执行的快照。Runtime 在原生实例退出工作区、下一项活动接管之前采集文件。Git 差异相对于工作区最初的基准，可以包含此前多轮积累的改动。后来写入工作区的内容不会改变已经保存的快照。[交付采集](../../../services/amadeusd/internal/runtime/terminal.go) · [跨轮文件变更](../../../services/amadeusd/internal/workspace/workspace_test.go)
