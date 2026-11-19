# 节点工作区与交付

修改 Git worktree 的准备、验证、复用或交付内容时读本文。控制面保存 Thread 的准备进展，节点保存实际资源和每次准备命令的决定。修改重试入口或状态投影时读 [控制面工作区准备](../control-plane/workspace.md#失败重试)。

## 资源与准备命令

节点按 commandId 持久保存准备命令及其结果，按项目和 workspace ID 持久保存 worktree 路径、基准提交及是否已准备完成。一个资源可以有多次准备尝试，独立准备无需占用模型执行容量。

收到 workspace.prepare 后，节点先保存命令身份和结果消息 ID，再检查项目仓库真实路径与 roots 授权。首次准备先固定基准 HEAD 和资源路径，再在仓库 `.amadeus/worktrees/` 下创建 detached worktree。对同一资源串行核实，对不同资源可独立准备。已有资源须匹配实际目录和 Git 公共目录。已准备的目录丢失或被重定向时，节点明确拒绝，保留用户文件。[节点配置与授权](configuration.md#节点配置与授权)

节点把 workspace.prepared 结果和待传消息同事务保存。ready 表示本次已创建或核实相应 worktree 并保存其路径和基准提交。failed 带有适合显示的原因，底层错误留在节点命令的 diagnostic。接到已完成的同一命令时，节点重传原结果。关闭中断时保留待处理命令，重投后核实已保存的资源。失败后以新命令重试时，若已有持久预留，节点沿用原路径和基准提交。结果身份和确认语义见 [工作区准备协议](../execution-protocol.md#工作区准备)。

检查持久化、并发准备和结果回传时从 [工作区命令](../../../services/amadeusd/internal/runtime/workspace_commands.go) 进入代码。检查 Git 目录、基准提交和路径验证时读 [工作区实现](../../../services/amadeusd/internal/workspace/workspace.go)。

## 执行与快照

Thread 每轮使用完整 Dispatch，config.cwd 指定授权仓库，workspace 选择稳定工作区。节点每次派发都重新检查仓库授权和实际 Git worktree，核实后将 worktree 用作引擎工作目录。独立 Input 路径也保留授权仓库和实际工作目录的区别。执行者按仓库约定准备工作环境。

节点确认引擎及工具已经停止且工作区仍稳定后，使用临时 Git index 生成相对初始 HEAD 的累计 diff，包含新增、删除、已提交和未提交改动。补丁排除 `.amadeus` 输出目录。快照可从按 runId 区分的 `.amadeus/deliveries/` 子目录附带普通 UTF-8 txt/log/md/json、PNG/JPEG 文件。文件为可选交付，采集排除链接和错误图片类型。diff 与文件合计上限为 2 MiB，文件最多 16 个。采集问题写入 Delivery.diagnostic。

Delivery 与原始模型 output 分别保存在 Result 中。`repository` 保留原 dispatch.config.cwd 供接收端对照，`cwd` 记录实际工作目录。停止证据不足或工作区已经交给后继活动时，Result 说明交付未采集。修改快照时机或容量释放条件时读 [终态、停止与容量释放](execution.md#终态停止与容量释放)。

Git 可执行文件可通过本机 `AMADEUS_GIT_BIN` 绝对路径指定。Windows 默认优先使用标准 Git for Windows 的 `Git/cmd/git.exe`，否则从 PATH 查找；Git 命令以独立参数执行。
