# 实现参考

修改本机启动、客户端、协议或执行实现时，按对应入口查阅当前 TypeScript + Effect v4 实现及回归用例。协作和执行所遵循的领域规则见[领域模型](../domain/README.md)，整体组件拓扑见[系统架构](../ARCHITECTURE.md)。

- [本机实例](local-instance.md)说明统一 CLI、实例归属、停机、`node:sqlite` 独占库与目录授权。
- [本机 HTTP 接口](http.md)说明 Effect `HttpApi` 契约、安全边界、提交方式和 SSE 快照通知。
- [浏览器客户端](browser.md)说明 `HttpApiClient` 接入、草稿、提交确认及断线后的视图刷新。
- [本机执行协议](execution-protocol.md)说明单进程 `Executor` 调用、输入渲染与协作工具接口。
- [执行账本与恢复](execution-recovery.md)说明单账本 `runs` 阶段落盘、进程树隔离与确定性启动自愈恢复。
- [执行适配器](drivers.md)说明 `fake` / `dsh` / `codex` 驱动配置、探测、可用性和原生历史。
