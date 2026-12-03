# Amadeus 架构

Amadeus 采用全栈 TypeScript + Effect v4 单进程本机守护架构，划分为 `packages/contract`、`packages/domain`、`packages/execution`、`packages/drivers`、`packages/server`、`apps/cli` 与 `apps/web`。

运行图回答「系统跑在哪里，组件怎么通信」

```mermaid
flowchart TB
    browser["apps/web (React 19 + Effect HttpApiClient + SSE)"]
    cli["apps/cli (amadeus up / down / serve / demo / post / read-thread)"]

    subgraph daemon["packages/server 单进程守护实例"]
        http["HttpApiBuilder + 回环/CSRF/门禁中间件 + SSE PubSub"]
        recovery["启动确定性自愈恢复"]

        subgraph domain["packages/domain (Thread 协作)"]
            collab["CollaborationService (项目/Thread/Post/Agent/Router)"]
            scheduler["Scheduler + 提示词渲染"]
            tools["协作工具 (Worker post/read-thread + Christina 9 项工具)"]
        end

        subgraph execution["packages/execution (Agent 执行)"]
            executor["Executor (并发 Semaphore + 在途 Run 表)"]
            workspace["WorkspaceManager (Git worktree / 普通目录 / 2 MiB 快照)"]
            proc["ProcessSupervisor (Win32 koffi Job Object / Unix PGID)"]
        end

        subgraph drivers["packages/drivers (执行适配器)"]
            fake["fake (离线脚本驱动)"]
            dsh["dsh (stdio JSON-RPC + 隔离 Router home)"]
            codex["codex (App Server stdio JSON-RPC + 动态工具)"]
        end

        http --> collab
        recovery --> collab
        recovery --> proc
        collab --> scheduler
        scheduler <-->|"类型化服务调用与阶段回调"| executor
        executor --> workspace
        executor --> proc
        executor --> drivers
        tools --> collab
        drivers -->|"工具回调"| tools
    end

    contract["packages/contract (共享 Schema / HttpApi / TaggedError)"]
    database[("本机 SQLite (node:sqlite, WAL + EXCLUSIVE)")]
    fs["本机目录与 Thread 工作区"]
    history[("驱动原生会话历史")]

    browser <-->|"强类型 HTTP + SSE /api/events"| http
    browser -.->|"共享契约"| contract
    http -.-> contract
    cli -->|"实例控制 / 内部工具 HTTP"| http
    collab -->|"规范化表 + 单账本 runs"| database
    executor -->|"阶段落盘与独占索引"| database
    workspace -->|"核验、创建与交付采集"| fs
    dsh -->|"读写"| history
    codex -->|"读写"| history
```

业务图回答「业务逻辑」

```mermaid
flowchart TB
    user["本机用户（你）"]
    router["RouterAgent（Christina）"]
    registered["RegisteredAgent（Worker 注册）"]
    project["Project"]
    thread["Thread（标题、标签）"]
    post["Post"]
    worker["ThreadAgent（具名 Worker）"]
    routerSession["项目级 Router Session"]
    workerSession["ThreadAgent 的逻辑 Session"]
    work["Work"]
    run["Run（单账本执行记录）"]

    user -->|"单独配置"| router
    user -->|"注册"| registered
    user -.->|"创建"| thread
    user -.->|"发表"| post

    project -->|"包含"| thread
    thread -->|"保存发言"| post
    thread -->|"拥有参与者"| worker
    router -.->|"在项目内创建和管理"| thread
    router -.->|"在项目内发表与修订"| post

    post -.->|"@ 注册 Agent"| registered
    post -.->|"@ 已有参与者"| worker
    post -.->|"@ Christina"| router
    registered -->|"被提及时生成"| worker
    worker -->|"一一对应"| workerSession
    router -->|"按项目建立或接续"| routerSession
    project -->|"至多一个当前会话"| routerSession

    post -->|"可交办"| work
    work -->|"每次尝试记录为"| run
```
