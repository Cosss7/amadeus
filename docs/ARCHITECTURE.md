# Amadeus 架构

运行图回答「系统跑在哪里，组件怎么通信」

```mermaid
flowchart TB
    browser["浏览器 Web UI"]
    cli["CLI 启动器"]

    subgraph daemon["amadeusd 进程"]
        http["HTTP 入口"]
        control["实例控制"]
        collaboration["Thread 协作"]
        runtime["执行 Runtime"]
        adapter["agent 适配器"]
        fake["内置 fake 引擎"]

        http --> collaboration
        collaboration <-->|"进程内命令与执行事实"| runtime
        runtime --> adapter
        runtime --> fake
    end

    subgraph agent["agent 子进程"]
        native["agent 原生会话"]
    end

    database[("本机 SQLite")]
    workspace["本机目录与 Thread 工作区"]
    history[("agent 原生历史")]

    browser <-->|"HTTP 请求与 SSE 通知"| http
    cli -->|"启动、停止与目录授权"| control
    collaboration -->|"协作记录与原生会话句柄"| database
    runtime -->|"执行账本"| database
    runtime -->|"目录准备、占用与交付采集"| workspace
    adapter <-->|"stdio JSON-RPC"| agent
    native -->|"读写"| history
```

业务图回答「业务逻辑」

```mermaid
flowchart TB
    user["本机用户"]
    router["RouterAgent（Christina）"]
    registered["RegisteredAgent（Worker 注册）"]
    project["Project"]
    thread["Thread（标题、标签）"]
    post["Post"]
    worker["ThreadAgent（具名 Worker）"]
    routerSession["项目级 Router Session"]
    workerSession["ThreadAgent 的逻辑 Session"]
    work["Work"]
    run["Run"]

    user -->|"单独注册"| router
    user -->|"注册"| registered
    user -.->|"创建"| thread
    user -.->|"发表"| post

    project -->|"包含"| thread
    thread -->|"保存发言"| post
    thread -->|"拥有参与者"| worker
    router -.->|"在项目内创建和管理"| thread
    router -.->|"在项目内发表"| post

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
