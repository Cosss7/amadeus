# Amadeus 本机架构

本机实例由 CLI 托管。浏览器通过 HTTP 向 `amadeusd` 提交协作请求。进程内的协作服务维护项目、讨论与工作，Runtime 在本机执行命令，两者通过执行协议交接请求和结果。[本机实例](host.md) · [服务组装](../../services/amadeusd/local_daemon.go)

## 协作模型

```mermaid
erDiagram
    Project ||--o{ Thread : "包含"
    Thread ||--|{ Post : "保存发言"
    Thread ||--o{ ThreadAgent : "拥有"
    RegisteredAgent ||--o{ ThreadAgent : "提供注册配置"
    ThreadAgent ||--|| Session : "拥有逻辑会话"
    Project ||--o{ Session : "保存 Router 会话"
    Post ||--o| Work : "交办"
    Post ||--o{ PostRevision : "保存正文修订"
    ThreadAgent ||--o{ Work : "承担"
    RouterAgent ||--o{ Work : "承担"
    Work ||--o{ Run : "包含执行尝试"
```

Post 记录 Thread 中谁发表了什么。一条 Post 可以只记录发言，也可以交办一项 Work。提及 RegisteredAgent 会用这份注册配置建立新的 ThreadAgent 和逻辑 Session，提及已有 ThreadAgent 会把工作交回原会话。提及 RouterAgent 会把工作交给该 Router 在触发 Thread 所属项目的当前 Session。一项 Work 可以有多次 Run，例如在同一项工作内修正未能发布的最终回复。 [本机协作](collaboration/README.md) · [工作与执行尝试](collaboration/work.md)

## 模块边界

协作服务决定派发哪一次 Run，以及执行结果能否作为正式 Post 写入 Thread。Runtime 掌握引擎实例，报告引擎是否接受输入、取得了什么结果、执行资源是否已经释放。用户可能已经读到回复，同一 Thread 中的下一项工作仍在等待原执行释放工作区。[执行契约](interfaces/execution.md) · [Runtime](runtime/README.md) · [回复可见后交接执行权的测试](../../services/amadeusd/internal/app/project/execution_test.go)

协作服务记录哪条 Thread 使用哪个工作区。Runtime 核实实际目录是否获准使用、是否与绑定相符，并从该工作区采集归属本次执行的文件快照。[项目目录与 Thread 工作区](collaboration/directories.md) · [本机工作区与文件交付](runtime/worktrees.md)

浏览器持有当前标签页的草稿，服务端持有正式的协作记录。发帖成功时，Post 已经进入讨论历史，它交办的 Work 可能仍在排队。浏览器通过服务端快照读取后续进展，变更通知指出哪些快照需要重读。[浏览器客户端](browser.md) · [HTTP 契约](interfaces/http.md)
