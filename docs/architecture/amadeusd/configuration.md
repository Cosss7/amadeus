# 本机启动配置与目录授权

修改 `amadeusd` 的启动设置、允许目录或执行身份检查时读本文。运行示例见 [本地运行](../../../README.md#本地运行)。

## 节点配置与授权

直接运行 `amadeusd -config FILE` 时，服务从指定配置文件读取设置，默认使用当前工作目录的 `.amadeus/config.yaml`。CLI 托管模式由启动器解析配置并经私有 stdin 传入。两种方式使用相同的配置解析器。配置文件在读取、热更新和退出时保持原样。[CLI 启动与实例归属](../cli.md#启动与实例归属) · [配置解析](../../../packages/startup/config.go)

```yaml
addr: '127.0.0.1:7801'
database: ./projects.db
execution:
  database: ./execution.db
  maxConcurrent: 2
  roots:
    - /work
```

本机配置决定允许目录、容量上限和引擎启动方式。派发命令从 Agent 注册带入用户选择的引擎、模型和选项。引擎和工具以当前操作系统用户身份运行。[Agent 注册如何进入执行](../agent-registration.md#注册如何进入执行) · [引擎配置](engines.md)

执行管理按 `execution.roots` 校验真实路径。未配置时使用启动目录及可用的系统用户主目录。控制面发送目录准备命令，执行端核实用户指定的目录并将绑定写入账本。接纳 Work 时重新验证目录绑定、工作区与引擎的可用性。[控制面目录准备](../control-plane/project-node-binding.md#项目目录准备) · [项目目录核对](workspace.md#项目目录准备) · [执行接纳](execution.md#接纳与提交)

允许目录的有效变更会热更新，已经接纳的活动继续执行。直接运行的服务从配置文件刷新目录，托管模式由 CLI 通过私有管道更新。其他启动设置在重启时生效。[CLI 同步本机授权](../cli.md#同步本机授权) · [服务启动与热更新入口](../../../services/amadeusd/launcher.go)

## 执行身份检查

`amadeusd -check-environment` 在打开配置或启动引擎前检查操作系统执行身份。Windows 低完整性会返回明确错误。使用 dsh 启动 `amadeusd` 时也会执行检查，Windows 启动器从实际运行镜像调用此入口。[CLI 运行快照](../cli.md#windows-运行快照) · [执行身份检查代码](../../../services/amadeusd/internal/process/environment_windows.go)
