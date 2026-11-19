# 节点配置、授权与部署

修改执行机器的节点身份、仓库授权、启动配置或执行身份检查时读本文。

## 节点配置与授权

配置包含 nodeId、name、url（ws/wss 执行端点）、私有 token、database、maxConcurrent、roots，以及本机允许的 projects（id/repository）。token 只用于本机私有配置与握手 Authorization 头，不进入注册消息或普通日志。

本机配置决定引擎启动方式，派发从 [Agent 注册](../agent-registration.md#注册如何进入执行) 带入用户选择的引擎、模型和选项。登记中的授权字段见 [执行消息目录](../execution-protocol.md#3-消息目录)。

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

roots 和 projects 的有效变更会热更新并重新注册，已经接纳的活动继续执行。身份、连接、数据库路径、容量上限或引擎启动配置变化需要重启。独立 amadeusd 使用明确配置的清单。由 CLI 启动时，授权如何写入本机配置见 [CLI 同步本机授权](../cli.md#同步本机授权)。[本地运行](../../../README.md#本地运行)

控制面核对节点报告的项目和仓库与已有项目是否匹配。修改节点登记或项目绑定时读 [控制面连接登记与就绪](../control-plane/project-node-binding.md#连接登记与就绪)。修改启动配置或热更新时从 [节点入口](../../../services/amadeusd/main.go) 进入代码。

## 执行身份检查

`amadeusd -check-environment` 在打开配置或启动引擎前只检查操作系统执行身份。Windows 低完整性返回明确错误。直接启动带 dsh.command 配置的 amadeusd 也会执行检查。Windows 启动器从实际运行镜像调用这一入口。[CLI 运行快照](../cli.md#windows-运行快照) · [节点执行身份检查代码](../../../services/amadeusd/internal/process/environment_windows.go)
