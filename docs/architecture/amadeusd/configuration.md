# 节点配置、授权与部署

修改执行机器的节点身份、仓库授权、启动配置或本机启动器时读本文。

## 节点配置与授权

配置包含 nodeId、name、url（ws/wss 执行端点）、私有 token、database、maxConcurrent、roots，以及本机允许的 projects（id/repository）。token 只用于本机私有配置与握手 Authorization 头，不进入注册消息或普通日志。

节点为工作区准备和派发核对目标节点及 projectId。请求指定的仓库经真实路径解析后须与该项目授权仓库指向同一目录，并位于 roots 内。派发还要求请求的引擎已在节点登记且可用。引擎和工具以当前操作系统用户身份运行。[工作区准备](workspace.md#资源与准备命令) · [执行接纳](execution.md#接纳与提交) · [授权检查](../../../services/amadeusd/internal/runtime/runtime.go)

```json
{
  "nodeId": "server-1", "name": "Server",
  "url": "ws://CONTROL_HOST:7801/ws/amadeusd",
  "token": "REPLACE_WITH_PRIVATE_RANDOM_TOKEN_32_CHARS_OR_LONGER",
  "database": "/var/lib/amadeus/amadeusd.db", "maxConcurrent": 2,
  "roots": ["/srv/work"],
  "projects": [{"id": "proj-website", "repository": "/srv/work/website"}]
}
```

roots 和 projects 的有效变更会热更新并重新注册，已经接纳的活动继续执行。身份、连接、数据库路径、容量上限或引擎启动配置变化需要重启。CLI 的 autoProjects 选项负责将绑定本机的项目仓库同步到本机授权清单，独立 amadeusd 使用明确配置的清单。启动及授权同步用法见 [本地运行](../../../README.md#本地运行)。

控制面核对节点报告的项目和仓库与已有项目是否匹配。修改节点登记或项目绑定时读 [控制面连接登记与就绪](../control-plane/project-node-binding.md#连接登记与就绪)。修改启动配置或热更新时从 [节点入口](../../../services/amadeusd/main.go) 和 [CLI 本机授权同步](../../../apps/cli/src/local-node.ts) 进入代码。

## 本机启动器

Windows CLI 从 `.build` 读取构建产物，在 `%LOCALAPPDATA%/Amadeus/runtime/` 按规范化仓库身份和二进制内容哈希生成运行快照。通过新文件写入程序字节，避免将仓库继承的 Low 完整性标签复制到运行镜像；已有快照在运行前核对文件类型与内容哈希。CLI 检查启动者完整性，并用快照中的 amadeusd 检查实际执行身份，然后启动控制面和节点。非 Windows 保留原构建路径。

`amadeusd -check-environment` 仅检查操作系统执行身份，不读取私有配置或创建引擎；Windows 低完整性返回明确错误。直接启动带真实 dsh 配置的 amadeusd 时也进行检查。上述检查不修改令牌或仓库权限。

CLI up 为每次启动保存 `.amadeus/instances/` 下的私有实例身份和本机控制通道。其他终端的 `amadeus down --addr HOST:PORT`（仓库内为 `pnpm stop --addr HOST:PORT`）按当前代码目录和地址定位，经鉴权请求原启动器执行停止流程；默认地址为 127.0.0.1:7801，`pnpm stop` 使用该默认值。启动器等待其所持有的 amadeusd 退出，再停止控制面；`--no-node` 只关闭其控制面。命令确认进程退出后才报告完成，不依赖进程名称或重新猜测 node-config 路径。

实例记录的回收、发布与删除按地址互斥。若进程在修改记录时异常中断并留下锁，命令会给出锁路径并报错；确认没有启动器在修改记录后，手工移除该锁再重试。

本机实例记录和控制通道由 [CLI 实例管理](../../../apps/cli/src/instance-control.ts) 实现。节点收到关闭信号后的保存和回传见 [服务退出](execution.md#服务退出)。
