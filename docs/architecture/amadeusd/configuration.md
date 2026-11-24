# 本机启动配置与目录授权

修改 `amadeusd` 的启动设置、允许目录或执行身份检查时读本文。运行示例见 [本地运行](../../../README.md#本地运行)。

## 节点配置与授权

直接运行 `amadeusd -config FILE` 时，服务从指定配置文件读取设置，默认查找当前工作目录的 `.amadeus/config.yaml`。CLI 托管时，启动器调用同一解析器，并经私有 stdin 传入解析后的启动配置和授权配置来源。配置文件在读取、热更新和退出时保持原样。 [CLI 启动与实例归属](../cli.md#启动与实例归属) · [配置解析](../../../packages/startup/config.go)

```yaml
addr: '127.0.0.1:7801'
database: ./projects.db
execution:
  maxConcurrent: 2
  roots:
    - /work
```

`addr` 必须使用回环 IP 和有效端口。`database` 指定本机 SQLite 文件，同时保存协作数据和执行账本。`execution` 决定允许目录、容量上限和引擎启动方式。派发命令从 Agent 注册带入引擎、模型和选项。引擎和工具以当前操作系统用户身份运行。 [Web 监听与本机身份](../app.md#http-api) · [本机数据库](../app.md#数据与事务) · [执行账本](execution.md#持久执行与连接恢复) · [Agent 注册如何进入执行](../agent-registration.md#注册如何进入执行) · [启动时的引擎配置与探测](engines.md#探测与登记)

Runtime 按 `execution.roots` 校验真实路径。未设置允许目录时使用启动目录及可用的系统用户主目录，`--work-dir` 或 `AMADEUS_WORK_DIR` 可将其覆盖为单一目录。`amadeusd` 发送目录准备命令，Runtime 核实用户指定的目录并将绑定写入账本。准备工作区和接纳派发时都要求账本中有该项目的目录绑定，并复核实际路径和当前允许范围。接纳派发时还检查引擎可用性，打开会话前再次核实工作区。 [项目目录准备请求](../app/project-node-binding.md#项目目录准备) · [项目目录核对](workspace.md#项目目录准备) · [派发中的身份与目录字段](../execution-protocol.md#1-数据边界) · [执行接纳](execution.md#接纳与提交)

直启和 CLI 托管均由服务定期从配置文件读取允许目录。托管服务以 CLI 的调用目录定位相对配置路径及工作目录覆盖项，YAML 中的相对目录仍以配置文件所在目录为基准。Runtime 解析实际路径并确认各项均为目录后，才替换内存中的允许范围。已接纳的活动继续执行，后续授权检查使用更新后的范围。解析失败时继续使用当前生效的范围。其他启动设置在重启时生效。 [CLI 交接授权配置来源](../cli.md#同步本机授权) · [服务端读取变更](../../../services/amadeusd/launcher.go) · [应用目录授权](../../../services/amadeusd/internal/runtime/runtime.go)

## 执行身份检查

`amadeusd -check-environment` 在打开配置或启动引擎前检查操作系统执行身份。Windows 低完整性会返回明确错误。使用 dsh 启动 `amadeusd` 时也会执行检查，Windows 启动器从实际运行镜像调用此入口。[CLI 运行快照](../cli.md#windows-运行快照) · [执行身份检查代码](../../../services/amadeusd/internal/process/environment_windows.go)
