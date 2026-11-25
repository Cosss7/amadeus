# Amadeus 本机架构

Amadeus 以 Thread 保存项目中的协作关系。协作服务维护讨论历史和工作归属，Runtime 管理在本机执行工作所需的引擎和工作区。两者位于同一个 `amadeusd` 进程内，通过执行协议交接命令和结果。[服务组装](../../services/amadeusd/local_daemon.go) · [执行契约](interfaces/execution.md)

## 协作模型

```mermaid
erDiagram
    Project ||--o{ Thread : "包含"
    Thread ||--|{ Post : "保存发言"
    Thread ||--o{ Participant : "拥有"
    RegisteredAgent ||--o{ Participant : "提供注册配置"
    Participant ||--|| Session : "拥有逻辑会话"
    Post ||--o| Work : "交办"
    Participant ||--o{ Work : "承担"
    Work ||--o{ Run : "包含执行尝试"
```

中间的 `--` 连接两个实体。读两端的数量时，`|` 表示一，`o` 表示零，分叉 `{` 表示多。例如，一份注册配置可以对应零个或多个 Participant，每个 Participant 恰好引用一份注册配置。

Post 记录已经发表的内容和作者。Work 记录由哪条 Post 交办、由哪个 Participant 承担的工作。Run 记录这项工作的一次执行尝试。讨论历史、工作和执行尝试各有独立身份，可以分别追溯。[本机协作](collaboration/README.md) · [工作与执行尝试](collaboration/work.md) · [协作记录的关系约束](../../services/amadeusd/internal/app/project/store.go)

## 模块边界

协作服务决定哪些内容成为正式 Post，以及 Work 的进度如何变化。Runtime 管理引擎实例和实际工作目录，记录引擎是否接受输入、产出了什么结果、是否已经释放资源。执行结果由 Runtime 确认，是否据此发表回复由协作服务判定。[结果交接](../../services/amadeusd/internal/app/project/pending_result.go) · [Runtime](runtime/README.md)

Web 客户端通过本机 HTTP 接口提交请求、读取协作状态，自己持有尚未提交的草稿。CLI 启动器管理服务进程的生命周期。协作记录和执行账本保存在实例独占的本机数据库中，工作区文件和引擎原生历史由各自的执行资源持有。[浏览器](browser.md) · [HTTP 契约](interfaces/http.md) · [本机实例](host.md)
