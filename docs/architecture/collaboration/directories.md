# 项目目录与 Thread 工作区

协作服务保存项目在执行端选定的目录，以及每条 Thread 使用哪个工作区。Runtime 核实并管理这些绑定所指向的本机目录。调度器根据协作服务确认的准备结果判断 Work 是否具备执行条件。[工作领取](../../../services/amadeusd/internal/app/project/execution.go) · [本机工作区与文件交付](../runtime/worktrees.md)

## 项目目录绑定

同一项目在一个执行端至多有一个当前目录绑定。首次选择目录和改选目录都会建立独立的准备请求，能否使用该目录由执行端核验。只有当前绑定的准备结果能决定它是否就绪。即便旧目录后来也确认可用，这项结果仍归旧请求。[目录选择与结果归属](../../../services/amadeusd/internal/app/project/project_locations.go)

## Thread 工作区

Thread 可以先用于讨论。首次向某个执行端交办 Work 时，协作服务将这项 Work、该 Thread 在该端的工作区归属和准备请求一起登记。该 Thread 后续交给同一执行端的 Work 共用这个工作区，须等工作区就绪才可派发。准备失败后，针对该次失败重试会建立新的准备尝试，沿用原工作区、原 Work 和已发表的 Post。[工作区的建立与重试](../../../services/amadeusd/internal/app/project/workspace.go) · [首次交办与准备失败的情形](../../../services/amadeusd/internal/app/project/workspace_test.go)

项目改选目录时，还在等候首次派发准备请求的工作区转用新绑定。协作服务一旦按已核实的项目目录派发工作区准备请求，就为该工作区固定了项目目录。此后即使项目另选目录，在原 Thread 中接续工作的 Agent 仍使用原工作区及其中的文件。[目录变更](../../../services/amadeusd/internal/app/project/project_locations.go) · [工作区准备](../../../services/amadeusd/internal/app/project/workspace.go) · [更改项目目录后接续原工作区](../../../services/amadeusd/internal/runtime/project_directories_test.go)
