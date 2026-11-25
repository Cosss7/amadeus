# 引擎适配器

Runtime 通过适配器打开引擎实例、提交输入并取得运行或停止的证据。驱动声明支持的能力，实际可用范围由当前引擎环境和已打开的实例确定。Runtime 按这个范围判断实例能否接续历史、能否停止当前活动，以及停止后是否还占用资源。[驱动接口](../../../services/amadeusd/internal/engine/engine.go) · [能力与实例校验](../../../services/amadeusd/internal/engine/registry.go)

## 原生历史与实例

逻辑 Session 归协作服务，原生会话历史归引擎，当前可操作的实例归 Runtime。接续同一份历史可以使用新的实例。适配器须确认打开的是原生句柄所指的那份历史。[会话身份](../collaboration/README.md#注册与会话) · [恢复校验](../../../services/amadeusd/internal/engine/registry.go)

两种引擎的历史有不同的存续期限。fake 在驱动内存中保存历史，可以跨实例接续，服务重启后历史随进程消失。dsh 管理持久的原生历史，可在重启后通过原句柄恢复仍可访问的会话。[fake 驱动](../../../services/amadeusd/internal/engine/fake/fake.go) · [dsh 驱动](../../../services/amadeusd/internal/engine/dsh/dsh.go)
