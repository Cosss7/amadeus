# 本机 CLI 与实例管理

修改本机服务启动、实例归属、授权同步或关闭确认时读本文。CLI 管理自己启动的控制面和 amadeusd 子进程，并协调两者的启动和退出。命令用法见 [本地运行](../../README.md#本地运行)。

## 状态归属

| 状态 | 存放位置 |
|---|---|
| 启动器的实例 ID、PID、仓库归属、地址和私有控制通道 | 当前仓库下的 `.amadeus/instances/`，以规范化地址选取记录 |
| 直属子进程、启动与停止进度、项目同步定时器 | 启动器进程内存 |
| 托管节点 ID 和登记凭据 | 节点账本旁的 `<账本路径>.identity.json`，重启时复用 |
| 长期启动设置与手动授权策略 | 默认 `.amadeus/config.yaml`，由用户维护 |
| 自动同步的项目授权 | `amadeusd` 内存，CLI 通过私有控制通道交接 |

本机实例身份用于另一个终端找到原启动器。节点身份和控制面连接由节点配置及登记决定。[控制面节点身份登记](control-plane/project-node-binding.md#节点身份登记)

## 启动与实例归属

`amadeus up` 在启动控制面前发布该仓库和地址的实例记录及本机控制通道。相同地址的记录发布、回收和清理通过本机锁串行。已退出启动器留下的记录可以由下一次启动回收，仍存活的记录用于确认是否已有启动器。遗留锁会报告路径，需先确认原写入者已退出再处理。[本机实例记录](../../apps/cli/src/instance-control.ts)

启动器调用 Go 配置模块解析 YAML 和覆盖项，将生效值传给子进程。它先启动控制面并等待 `/health`，再以 `local:true` 登记托管节点。amadeusd 从私有 stdin 管道接收本次启动配置，通过执行连接登记并进入 ready。`--no-node` 只启动控制面。[启动与进程持有](../../apps/cli/src/main.ts) · [节点配置与授权](amadeusd/configuration.md#节点配置与授权) · [节点连接与就绪](control-plane/project-node-binding.md#连接登记与就绪)

## 同步本机授权

本机 CLI 默认启用 `node.autoProjects`。启用时以节点 ID 和登记凭据调用 `/api/nodes/projects`，获取绑定到该节点的候选项目。CLI 按真实目录是否位于配置的 roots 内筛选，保留控制面记录的仓库路径，将整份结果交给节点。新节点在收到本次授权前使用空清单。[节点候选接口](control-plane/project-node-binding.md#接口)

节点启动后，CLI 每 1.5 秒尝试再次同步，同一时间保留一次请求，应用结果前再次核对配置。有效变更经私有控制通道更新内存授权并触发重新登记。手动模式使用 YAML 中的 `node.projects`，设置 `node.autoProjects: false` 启用。[授权同步代码](../../apps/cli/src/local-node.ts) · [节点配置与授权](amadeusd/configuration.md#节点配置与授权) · [控制面授权交接](control-plane/project-node-binding.md#离线项目与工作区准备)

## 开通账号

`amadeus account create` 使用控制面二进制的开户模式。命令接受登录名、显示名，以及用于定位实例数据的 `--config` 和 `--db`。操作者的系统账号需要有目标部署配置和数据库的访问权限。开户结果写入当前终端。[本地运行](../../README.md#本地运行) · [控制面开户与存储](control-plane/accounts.md#账号开通)

## 管理项目成员

`amadeus project member add|remove --project-id ID --login LOGIN` 由控制面主机的管理员执行。命令使用和开户相同的实例配置及系统权限，接受 `--config` 和 `--db` 覆盖。成员变更提交后返回账号 ID、登录名和显示名。 [项目成员与工作撤销](control-plane/project-node-binding.md#项目成员)

## 停止与确认

`amadeus down --addr HOST:PORT` 从当前仓库和地址定位实例，默认地址为 127.0.0.1:7801。命令使用记录中的专用凭据向原启动器请求状态和停止，PID 用于观察该启动器是否存活。停止请求的成功响应表示启动器已接纳关闭请求。

启动器停止授权同步，通过私有控制通道请求 amadeusd 退出，并在控制面仍运行时等待节点关闭，最多 15 秒。随后向剩余直属子进程发出终止请求并等待退出。全部确认退出后清理原实例记录。若无法确认直属子进程均已退出，保留记录并报告失败。[启动器关闭流程](../../apps/cli/src/main.ts) · [节点服务退出](amadeusd/execution.md#服务退出)

down 在原启动器退出且其记录已移除或更换后报告完成。执行事实的保存和回传由节点的关闭流程负责。实例记录与地址不匹配或控制通道无法确认时，命令返回相应错误。[停止确认](../../apps/cli/src/instance-control.ts)

## Windows 运行快照

Windows CLI 检查启动者完整性，将 `.build` 产物的程序字节写入 `%LOCALAPPDATA%/Amadeus/runtime/`，目录由规范化仓库身份和二进制内容哈希区分。新文件继承运行目录的安全属性，避免把构建产物的 Low 完整性标签带入运行镜像。已有快照在运行前校验文件类型和内容哈希。随后用快照中的 amadeusd 检查实际执行身份。其他系统沿用构建路径。[运行快照](../../apps/cli/src/runtime.ts) · [节点执行身份检查](amadeusd/configuration.md#执行身份检查)
