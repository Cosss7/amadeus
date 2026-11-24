# 节点工作区与交付

修改项目目录、Thread 工作区的准备、复用或交付时读本文。控制面保存准备进度，节点保存真实路径、实际资源及每次准备命令的决定。[控制面项目目录准备](../control-plane/project-node-binding.md#项目目录准备) · [控制面 Thread 工作区](../control-plane/workspace.md)

## 项目目录准备

收到 `project.prepare` 时，执行端持久登记 commandId，再解析用户选择的绝对路径，并核对目录是否存在且落在 `execution.roots` 的范围内。同一真实目录可绑定一个项目。目录含有 Git 元数据时，执行端核对该路径是否为已有仓库的根目录。[本机目录配置](configuration.md#节点配置与授权)

准备成功时，执行端在账本中记录规范路径和 Git 类型，持久保存 `project.prepared` 待传消息。准备失败时保留原因，以便用户修改目录或重试。[项目目录命令](../../../services/amadeusd/internal/runtime/project_directories.go) · [本机路径检查](../../../services/amadeusd/internal/workspace/project.go) · [项目目录准备协议](../execution-protocol.md#项目目录准备)

## 资源与准备命令

节点按 commandId 持久保存工作区准备命令和结果，按项目和 workspaceId 保存路径、Git 类型及准备状态。Git 工作区还保存基准提交。节点收到 `workspace.prepare` 后按账本和允许目录核对真实路径。Git 项目在 `.amadeus/worktrees/` 下以稳定标识创建 detached worktree，基于首次准备时的 HEAD。普通项目在项目工作目录下创建以 Thread ID 命名的子目录。准备独立于模型执行容量。

对同一工作区串行核实。已有工作区须匹配前次准备的实际目录，Git 还核对公共目录。目录丢失或被重定向时，节点拒绝并保留文件。以新命令重试时沿用已持久预留的路径和基准提交。节点把 `workspace.prepared` 结果和待传消息同事务保存，重投已完成命令时重传原结果。[工作区准备协议](../execution-protocol.md#工作区准备) · [控制面工作区准备](../control-plane/workspace.md#请求与结果) · [工作区命令](../../../services/amadeusd/internal/runtime/workspace_commands.go) · [工作区实现](../../../services/amadeusd/internal/workspace/workspace.go)

## 执行与快照

Thread 每轮使用完整 Dispatch。`config.cwd` 指项目工作目录，`workspace.id` 选择该 Thread 在节点上的稳定工作区。节点每次接纳都重新检查允许范围和实际工作区，核实后用对应的 worktree 或 Thread 子目录作为引擎工作目录。[执行接纳](execution.md#接纳与提交)

节点确认引擎和工具已停止且工作区仍稳定后，从 Git 工作区采集相对初始 HEAD 的累计 diff，排除 `.amadeus` 输出目录。普通工作区仅采集允许的交付附件。两种工作区都可从按 runId 区分的 `.amadeus/deliveries/` 子目录附带最多 16 个普通 UTF-8 txt/log/md/json、PNG/JPEG 文件，采集排除链接和错误图片类型。采集问题写入 Delivery.diagnostic。[交付快照协议](../execution-protocol.md#交付快照)

Delivery 与原始模型 output 分别保存在 Result 中。停止证据不足或工作区已经交给后继活动时，Result 说明交付未采集。编码接近帧上限时，节点可省去交付 diff 和附件，保留原始模型输出并记录诊断。修改快照时机或容量释放条件时读 [终态、停止与容量释放](execution.md#终态停止与容量释放)。

Git 可执行文件可通过本机 `AMADEUS_GIT_BIN` 绝对路径指定。Windows 默认优先使用标准 Git for Windows 的 `Git/cmd/git.exe`，否则从 PATH 查找；Git 命令以独立参数执行。
