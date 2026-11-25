# 引擎适配器

Runtime 通过适配器打开引擎实例、提交输入并取得运行或停止的证据。驱动声明支持的能力，实际可用范围由当前引擎环境和已打开的实例确定。Runtime 按这个范围判断实例能否接续历史、能否停止当前活动，以及停止后是否还占用资源。[驱动接口](../../../services/amadeusd/internal/engine/engine.go) · [能力与实例校验](../../../services/amadeusd/internal/engine/registry.go)

## 驱动装配与可用性

服务启动时在同一实例装配 `fake` 和 `dsh` 驱动，并分别报告可用状态。内置 `fake` 驱动可直接运行。`dsh` 使用执行环境配置的启动命令，命令未配置或找不到启动程序时报告不可用。启动探测用于确认启动程序可用，认证和模型访问在执行时验证。[驱动装配](../../../services/amadeusd/local_daemon.go) · [dsh 探测](../../../services/amadeusd/internal/engine/dsh/dsh.go)

协作服务把 Agent 注册时选定的引擎随执行命令传给 Runtime。Runtime 按命令中的引擎标识选择驱动，并在打开或接续会话前用本次会话配置再次探测。[Agent 注册](../collaboration/README.md#注册与会话) · [工作派发](../../../services/amadeusd/internal/app/project/execution.go) · [驱动选择与探测](../../../services/amadeusd/internal/engine/registry.go)

## 原生历史与实例

逻辑 Session 归协作服务，原生会话历史归引擎，当前可操作的实例归 Runtime。接续同一份历史可以使用新的实例。适配器须确认打开的是原生句柄所指的那份历史。[会话身份](../collaboration/README.md#注册与会话) · [恢复校验](../../../services/amadeusd/internal/engine/registry.go)

两种引擎的历史有不同的存续期限。fake 在驱动内存中保存历史，可以跨实例接续，服务重启后历史随进程消失。dsh 管理持久的原生历史，可在重启后通过原句柄恢复仍可访问的会话。[fake 驱动](../../../services/amadeusd/internal/engine/fake/fake.go) · [dsh 驱动](../../../services/amadeusd/internal/engine/dsh/dsh.go)
