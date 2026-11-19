# 本机 CLI 与实例管理

修改本机服务启动、实例归属、授权同步或关闭确认时读本文。CLI 管理自己启动的控制面和 amadeusd 子进程，并协调两者的启动和退出。命令用法见 [本地运行](../../README.md#本地运行)。

## 状态归属

| 状态 | 存放位置 |
|---|---|
| 启动器的实例 ID、PID、仓库归属、地址和私有控制通道 | 当前仓库下的 `.amadeus/instances/`，以规范化地址选取记录 |
| 直属子进程、启动与停止进度、项目同步定时器 | 启动器进程内存 |
| 节点身份、roots、projects 和 stopping | 节点私有配置，CLI 根据启动选项、授权同步和退出请求更新 |

本机实例身份用于另一个终端找到原启动器。节点身份和控制面连接由节点配置及登记决定。[控制面节点身份登记](control-plane/project-node-binding.md#节点身份登记)

## 启动与实例归属

`amadeus up` 在启动控制面前发布该仓库和地址的实例记录及本机控制通道。相同地址的记录发布、回收和清理通过本机锁串行。已退出启动器留下的记录可以由下一次启动回收，仍存活的记录用于确认是否已有启动器。遗留锁会报告路径，需先确认原写入者已退出再处理。[本机实例记录](../../apps/cli/src/instance-control.ts)

启动器先启动控制面并等待 /health。有节点配置时，以 `local:true` 向控制面登记默认本机节点，完成首次项目授权同步后启动 amadeusd。CLI 此时报告启动状态，节点随后通过执行连接登记并进入 ready。`--no-node` 只启动和管理控制面。[启动与进程持有](../../apps/cli/src/main.ts) · [节点连接与就绪](control-plane/project-node-binding.md#连接登记与就绪)

## 同步本机授权

CLI 为新配置默认启用 autoProjects。启用时从 /api/state 读取项目，按本机 nodeId 和真实目录是否位于已有 roots 内筛选，保留控制面记录的仓库路径，用结果更新本机 projects。控制面持有项目配置与注册 Agent，目录授权写入节点私有配置。

节点启动后，CLI 每 1.5 秒尝试再次同步，同一时间保留一次请求。收到响应后重新读配置，核对节点身份、autoProjects 和 stopping，再写入授权。节点热加载有效变更并重新登记。独立维护授权清单时使用 `autoProjects:false`。[授权同步代码](../../apps/cli/src/local-node.ts) · [节点配置与授权](amadeusd/configuration.md#节点配置与授权) · [控制面授权交接](control-plane/project-node-binding.md#离线项目与工作区准备)

## 停止与确认

`amadeus down --addr HOST:PORT` 从当前仓库和地址定位实例，默认地址为 127.0.0.1:7801。命令使用记录中的专用凭据向原启动器请求状态和停止，PID 用于观察该启动器是否存活。停止请求的成功响应表示启动器已接纳关闭请求。

启动器停止授权同步，写入节点配置的 stopping 标志，并在控制面仍运行时等待节点关闭，最多 15 秒。随后向剩余直属子进程发出终止请求并等待退出。全部确认退出后清理原实例记录。若无法确认直属子进程均已退出，保留记录并报告失败。[启动器关闭流程](../../apps/cli/src/main.ts) · [节点服务退出](amadeusd/execution.md#服务退出)

down 在原启动器退出且其记录已移除或更换后报告完成。执行事实的保存和回传由节点的关闭流程负责。实例记录与地址不匹配或控制通道无法确认时，命令返回相应错误。[停止确认](../../apps/cli/src/instance-control.ts)

## Windows 运行快照

Windows CLI 检查启动者完整性，将 `.build` 产物的程序字节写入 `%LOCALAPPDATA%/Amadeus/runtime/`，目录由规范化仓库身份和二进制内容哈希区分。新文件继承运行目录的安全属性，避免把构建产物的 Low 完整性标签带入运行镜像。已有快照在运行前校验文件类型和内容哈希。随后用快照中的 amadeusd 检查实际执行身份。其他系统沿用构建路径。[运行快照](../../apps/cli/src/runtime.ts) · [节点执行身份检查](amadeusd/configuration.md#执行身份检查)
