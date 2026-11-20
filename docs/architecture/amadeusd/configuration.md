# 节点配置、授权与部署

修改执行机器的节点身份、仓库授权、启动配置或执行身份检查时读本文。

## 节点配置与授权

用户维护部署 YAML 中的 `node` 设置。独立运行使用 `amadeusd -config FILE`，默认从工作目录加载 `.amadeus/config.yaml`。独立节点由运维指定 `nodeId`、`url`（ws/wss 执行端点）和私有 `token`。托管节点由启动器生成身份和凭据，通过私有 stdin 控制通道接收生效配置。执行连接用握手 Authorization 头传凭据。[CLI 启动与实例归属](../cli.md#启动与实例归属)

本机配置决定引擎启动方式，派发从 [Agent 注册](../agent-registration.md#注册如何进入执行) 带入用户选择的引擎、模型和选项。登记中的授权字段见 [执行消息目录](../execution-protocol.md#3-消息目录)。

节点为工作区准备和派发核对目标节点及 projectId。请求指定的仓库经真实路径解析后须与该项目授权仓库指向同一目录，并位于 roots 内。派发还要求请求的引擎已在节点登记且可用。引擎和工具以当前操作系统用户身份运行。[工作区准备](workspace.md#资源与准备命令) · [执行接纳](execution.md#接纳与提交) · [授权检查](../../../services/amadeusd/internal/runtime/runtime.go)

独立部署的 YAML 示例中，控制面读取 `controlPlane`，节点读取 `node`。两端可使用各自机器上的文件。用 `control-plane -config FILE` 启动控制面，也可通过 `control-plane -config FILE -enroll-config NODE_FILE` 从私有 YAML 登记节点身份。

```yaml
controlPlane:
  addr: '0.0.0.0:7801'
  database: /var/lib/amadeus/control-plane.db
node:
  nodeId: server-1
  name: Server
  url: ws://CONTROL_HOST:7801/ws/amadeusd
  token: REPLACE_WITH_PRIVATE_RANDOM_TOKEN_32_CHARS_OR_LONGER
  database: /var/lib/amadeus/amadeusd.db
  maxConcurrent: 2
  roots:
    - /srv/work
  projects:
    - id: proj-website
      repository: /srv/work/website
```

roots 和 projects 的有效变更会热更新并重新登记，已经接纳的活动继续执行。身份、连接、数据库路径、容量上限或引擎启动配置变化需要重启。独立节点从文件读取明确配置的授权清单。托管节点通过私有控制通道热更新授权并在内存中保存生效值。[CLI 同步本机授权](../cli.md#同步本机授权) · [本地运行](../../../README.md#本地运行)

控制面核对节点报告的项目和仓库与已有项目是否匹配。修改节点登记或项目绑定时读 [控制面连接登记与就绪](../control-plane/project-node-binding.md#连接登记与就绪)。修改启动配置或热更新时从 [节点入口](../../../services/amadeusd/main.go) 进入代码。

## 执行身份检查

`amadeusd -check-environment` 在打开配置或启动引擎前只检查操作系统执行身份。Windows 低完整性返回明确错误。直接启动带 dsh.command 配置的 amadeusd 也会执行检查。Windows 启动器从实际运行镜像调用这一入口。[CLI 运行快照](../cli.md#windows-运行快照) · [节点执行身份检查代码](../../../services/amadeusd/internal/process/environment_windows.go)
