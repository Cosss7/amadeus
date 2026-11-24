# Runtime 工作区与交付

修改项目目录、Thread 工作区的准备、复用或交付时读本文。两种准备命令都保存原请求，并在重投时逐字段核对。`amadeusd` 保存准备进度，Runtime 保存真实路径、实际资源及每次准备命令的决定。[项目目录准备请求](../app/project-node-binding.md#项目目录准备) · [Thread 工作区准备状态](../app/workspace.md)

## 项目目录准备

收到 `project.prepare` 时，执行端先持久登记 `commandId`，再解析用户选择的绝对路径，并核对目录是否存在且落在 `execution.roots` 的范围内。同一真实目录最多绑定一个项目。Runtime 串行核对目录归属并保存成功绑定。如果目录本身包含 `.git`，执行端核实该目录是 Git 工作目录的根。其余目录按普通目录处理。 [本机目录授权](configuration.md#节点配置与授权)

Runtime 在执行账本的 `runtime_project_directory` 保存实际目录绑定，在 `project_directory_command` 保存准备命令和结果。`project.prepared` 的成功结果提供规范路径和 Git 类型，失败结果提供原因。Runtime 同事务保存结果、成功绑定和待传消息。应用侧保存匹配结果后发送 ack，Runtime 据此清除待传消息。 [应用侧项目目录状态](../app/project-node-binding.md#项目目录准备) · [目录结果的身份与确认](../execution-protocol.md#项目目录准备) · [项目目录命令](../../../services/amadeusd/internal/runtime/project_directories.go) · [本机路径检查](../../../services/amadeusd/internal/workspace/project.go)

## 资源与准备命令

Runtime 在 `workspace_command` 按 commandId 保存准备命令和结果，在 `runtime_workspace` 按项目和 workspaceId 保存路径、Git 类型及准备状态。Git 工作区还保存基准提交。节点收到 `workspace.prepare` 后按账本和允许目录核对真实路径。Git 项目在 `.amadeus/worktrees/` 下以稳定标识创建 detached worktree，基于首次准备时的 HEAD。普通项目在项目工作目录下创建以 Thread ID 命名的子目录。准备独立于模型执行容量。

对同一工作区串行核实。已有工作区须匹配前次准备的实际目录，Git 还核对公共目录。目录丢失或被重定向时，Runtime 拒绝并保留文件。以新命令重试时沿用已持久预留的路径和基准提交。Runtime 把 `workspace.prepared` 结果和待传消息同事务保存，重投已完成命令时重传原结果。[工作区准备协议](../execution-protocol.md#工作区准备) · [Thread 工作区准备状态](../app/workspace.md#请求与结果) · [工作区命令](../../../services/amadeusd/internal/runtime/workspace_commands.go) · [工作区实现](../../../services/amadeusd/internal/workspace/workspace.go)

## 执行与快照

Thread 每轮使用完整 `Dispatch`。`config.cwd` 指项目工作目录，`workspace.id` 选择该 Thread 在执行端的稳定工作区。执行端在接纳派发时重新检查目录授权，在打开会话前核实实际工作区。核实后用对应的 worktree 或 Thread 子目录作为引擎工作目录。 [执行接纳](execution.md#接纳与提交) · [派发消息中的工作区字段](../execution-protocol.md#3-消息目录)

执行端确认引擎和工具已停止且工作区仍稳定后，从 Git 工作区采集相对基准提交的累计 diff，并排除 `.amadeus` 输出目录。普通工作区只采集附件。两种工作区均从 `.amadeus/deliveries/` 下由项目和 `runId` 决定的子目录收集最多 16 个普通文件，支持 UTF-8 的 `.txt`、`.log`、`.md`、`.json` 以及与扩展名匹配的 PNG/JPEG。diff 和附件原始字节合计最多 2 MiB，采集问题写入 `delivery.diagnostic`。 [交付快照字段与保证](../execution-protocol.md#交付快照) · [快照采集实现](../../../services/amadeusd/internal/workspace/workspace.go)

`Result` 分别保存 `delivery` 和模型 `output`。停止证据不足或工作区已经交给后继活动时，`delivery.diagnostic` 记录未采集原因。带交付内容的结果编码超过 `4 MiB - 16 KiB` 时，执行端移除 diff 和附件，保留模型输出及工作区原文件，并记录诊断。预留空间供对账响应封装使用。 [消息编码预算](../execution-protocol.md#2-消息封装) · [终态与快照时机](execution.md#终态停止与容量释放) · [结果裁剪实现](../../../services/amadeusd/internal/runtime/terminal.go)

Git 可执行文件由 `execution.gitBin` 指定，`AMADEUS_GIT_BIN` 可覆盖。Windows 默认优先查找标准 Git for Windows 的 `Git/cmd/git.exe`，其次查找 `PATH` 中的 Git。执行端以独立参数调用 Git。 [本机启动配置](configuration.md#节点配置与授权)
