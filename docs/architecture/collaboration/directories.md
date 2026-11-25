# 项目目录与 Thread 工作区

协作服务记录项目在执行端使用哪个目录，以及 Thread 的工作区归属。Runtime 管理这些记录所指向的本机文件，并报告目录是否可用。执行端的身份跨重启保留，它当前是否在线由 Runtime 的连接确认。[执行端连接](../../../services/amadeusd/internal/app/execution_runs.go) · [本机工作区](../runtime/worktrees.md)

## 项目目录绑定

同一项目在一个执行端至多有一个当前目录绑定。每次准备都有独立身份，Runtime 的核验结果归属对应的准备请求。旧目录的结果即使迟到，也只说明旧目录的状况。[项目目录绑定](../../../services/amadeusd/internal/app/project/project_locations.go)

## Thread 工作区

同一 Thread 在一个执行端至多有一个工作区，归该 Thread 的多项 Work 共用。工作区的身份跨准备尝试和执行轮次保留。它一旦绑定实际目录，即使项目换了当前目录，既有工作区仍然指向原处。[工作区的归属](../../../services/amadeusd/internal/app/project/workspace.go) · [目录变更](../../../services/amadeusd/internal/app/project/project_locations.go)
