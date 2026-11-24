# 本机 CLI 与实例管理

CLI 管理自己启动的 `amadeusd` 子进程，取得生效的启动配置，并确认目标实例退出。命令和配置示例见 [本地运行](../../README.md#本地运行)。

## 状态归属

| 状态 | 存放位置 |
| --- | --- |
| 启动器实例 ID、PID、仓库归属、目标地址和私有停止凭据 | 当前仓库的 `.amadeus/instances/`，按规范化地址选择记录 |
| 直属 `amadeusd` 子进程和启动与停止进度 | 启动器进程内存 |
| 长期启动设置和允许目录 | 用户维护的本机配置文件，默认为 `.amadeus/config.yaml` |
| 当前允许目录及其配置来源 | `amadeusd` 内存 |

## 启动与实例归属

`amadeus up` 让 `amadeusd -resolve-config` 解析配置和覆盖项，并要求使用本机环回地址。CLI 发布私有停止记录后，启动一个 `amadeusd -managed`，通过 stdin 发送解析后的启动配置，以及用于重载授权的调用目录、配置路径和显式工作目录覆盖项。`/health` 成功响应中的 `pid` 与直属子进程一致时，CLI 报告 Web 可用。执行端另经进程内登记进入就绪状态，Web 通过 `/api/state` 读取。 [启动入口](../../apps/cli/src/main.ts) · [本机 HTTP 接口](app.md#http-api) · [执行端就绪](app/project-node-binding.md#连接登记与就绪) · [amadeusd 配置](amadeusd/configuration.md#节点配置与授权)

同一仓库和地址的实例记录由本机锁串行创建、回收和清理。仍存活的启动器保有记录，已退出的启动器留下的记录可由下一次启动回收。遇到遗留锁时会报告路径。 [实例记录](../../apps/cli/src/instance-control.ts)

## 同步本机授权

启动器在启动时一次性交接授权配置来源。服务按启动时的路径基准和覆盖项读取允许目录，再由 Runtime 核对目录的真实路径。 [CLI 配置来源](../../apps/cli/src/config.ts) · [服务端重载规则](amadeusd/configuration.md#节点配置与授权)

## 停止与确认

`amadeus down --addr IP:PORT` 从当前仓库和地址定位实例，默认地址为 `127.0.0.1:7801`。命令用记录中的专用凭据向原启动器请求状态和停止。PID 只用于观察启动器是否存活。停止请求的成功响应表示启动器已经接纳请求。

启动器向直属 `amadeusd` 发送 `stop` 并关闭 stdin，等待服务停止派发、关闭 Web 并收尾执行。等待超过 15 秒时向直属进程发出终止请求，再等最多 5 秒。子进程成功退出后，启动器清理自己的实例记录。子进程退出失败、被强制结束或仍未退出时，保留记录并报告失败。 [启动器关闭流程](../../apps/cli/src/main.ts) · [服务退出与未确认事实](amadeusd/execution.md#服务退出)

`down` 在原启动器退出且其记录已移除或更换后报告完成。对没有匹配记录的运行中服务，命令报告无法验证归属。 [停止确认](../../apps/cli/src/instance-control.ts)

离线演示启动自己的实例，等待启动器确认 Web 归属。结束时使用同一停止流程，先核对实例记录中的 PID 与本次创建的启动器一致。 [演示入口](../../apps/cli/src/demo.ts)

## Windows 运行快照

Windows CLI 检查启动者完整性，将 `.build` 中的 amadeusd 程序字节写入 `%LOCALAPPDATA%/Amadeus/runtime/`，目录由规范化仓库身份和二进制内容哈希区分。新文件继承运行目录的安全属性。已有快照在运行前校验文件类型和哈希，再以 `amadeusd -check-environment` 核对实际运行身份。其他系统直接使用构建路径。 [运行快照](../../apps/cli/src/runtime.ts) · [执行身份检查](amadeusd/configuration.md#执行身份检查)
