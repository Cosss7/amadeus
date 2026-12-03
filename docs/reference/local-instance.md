# 本机实例

一个 `amadeus` 守护进程在同一 Node.js 24+ 进程内提供 Web 静态资源、本机 HTTP/SSE 接口、协作服务（`packages/domain`）、执行器（`packages/execution`）与驱动适配器（`packages/drivers`）。服务启动时由 [config.ts](../../packages/server/src/config.ts) 读取部署配置（YAML 覆盖默认值，环境变量覆盖 YAML，遇到未知字段报错并指出行号），再由 [daemon.ts](../../packages/server/src/daemon.ts) 装配全部 Effect `Layer`。统一 CLI（[main.ts](../../apps/cli/src/main.ts)）提供 `up`、`down`、`serve`、`demo`、`post`、`read-thread` 六个子命令，可通过 `--config FILE` 指定配置文件。[执行适配器](drivers.md)

托管启动（`amadeus up`）时，后台启动器以 `amadeus serve --managed` 拉起守护进程：守护进程先向 stdout 报告配置地址，收到启动器登记完成后的 stdin 换行确认才打开数据库并绑定 HTTP；正常停机由启动器关闭 stdin 管道触发，登记完成前管道关闭则直接退出。[CLI 入口](../../apps/cli/src/main.ts) · [实例控制](../../apps/cli/src/instance-control.ts)

## 实例归属

守护进程在打开 SQLite 并取得独占锁后，先完成驱动探测，再同步执行[确定性启动自愈恢复](execution-recovery.md)，恢复完成后才开始监听 HTTP 并启动后台调度器。启动器按代码目录和服务地址在用户私有状态目录（默认 `~/.amadeus/instances`，可用 `AMADEUS_STATE_DIR` 隔离）登记实例，核对 `/health` 返回的 PID 确实来自本次启动的子进程后才通知 `amadeus up` 就绪。停止请求（`amadeus down`）同样核对实例归属与控制令牌，地址上有未归属服务应答时报错。[守护进程装配](../../packages/server/src/daemon.ts) · [生命周期集成测试](../../tests/integration/lifecycle.e2e.test.ts) · [目录快照](http.md#快照与通知)

同一实例收到重复的停止请求，只执行一次关闭。子进程正常退出后，启动器清理本次实例登记，调用方确认启动器退出后报告停止完成。状态记录同时保存启动器进程身份（`launcherBootId` 与 `launcherStartTime`，分别采集 Linux `/proc`、macOS `kern.bootsessionuuid` + `ps lstart`、Windows `GetProcessTimes` 创建时间）：当控制通道不可达且检测到跨重启、启动时间不匹配或权限归属不匹配（`EPERM` / `ACCESS_DENIED`）时，`amadeus up` 与 `amadeus down` 绝不向复用该 PID 的无关进程发送信号，而是安全清理陈旧登记完成自愈；未携带身份字段的旧记录或身份匹配的同进程启动器则保持等待与保护。[实例控制测试](../../apps/cli/src/instance-control.test.ts)

## 数据库归属

本机存储基于 `@effect/sql-sqlite-node` 与 Node.js 24 内置 `node:sqlite`（零 C++ 编译依赖）。打开数据库时启用 `PRAGMA locking_mode = EXCLUSIVE`、`PRAGMA journal_mode = WAL`、`PRAGMA foreign_keys = ON`、`PRAGMA busy_timeout = 5000`、`PRAGMA application_id = 0x414D4442`（`AMDB`）与 `PRAGMA user_version = 1`，并在启动期执行初始写事务以持有 OS 级排他文件锁；进程异常退出时锁由操作系统自动释放，无需独立 `.lock` 文件。[SQLite 初始化](../../packages/server/src/db/sqlite.ts) · [Schema 定义](../../packages/domain/src/db/schema.ts) · [事务与通知总线](../../packages/domain/src/db/transactor.ts)

打开既有非空文件前先以只读模式（`DatabaseSync(..., { readOnly: true })`）预检 `application_id`、`user_version` 与表结构，拒绝打开旧版开发库或非 Amadeus 数据库且不触碰其字节或热日志。开发期间结构变更后，通过 `database` 指定新文件路径即可保留原数据并初始化空库。[SQLite 测试](../../packages/server/src/db/sqlite.test.ts) · [开发期数据库版本](../../.agents/notes/implemented/architecture/2026-11-23-pre-release-database-version.md)

正常停机时，服务按固定顺序收尾：(1) 标记停机拒绝新外部请求、暂停调度器（`Scheduler.pause`）停止新派发并关闭 SSE 推送，同时保持回环 `/internal/tools/*` 对在途 Run 可达；(2) 主动中止全部在途 Run（`Scheduler.shutdown`），确认子进程树清空并将未达终态的在途 Run 保留会话进度结算为 `interrupted` 同时写入 `released_at`；(3) 关闭 Node HTTP 服务（宽限期后对剩余连接调用 `closeAllConnections()`）；(4) 最后关闭守护进程 Effect `Scope` 释放驱动、临时工作区与数据库排他锁。前台 `serve` 收到第二次 `SIGINT`/`SIGTERM` 时允许强制退出。若进程遭遇强制终止（如 `SIGKILL`），下次启动时由[启动自愈恢复](execution-recovery.md)自动完成清理与解锁，并在 `WorkspaceManager` 初始化时清扫残留的 `invocations` 与 `router` 临时目录。[守护进程装配](../../packages/server/src/daemon.ts)

## 目录授权

本机配置中的 `execution.roots` 决定本实例允许使用的项目目录范围（默认包含启动目录与用户主目录），`execution.workspaceRoot` 指定 Thread 工作区存储根目录，`execution.maxConcurrent` 控制最大并发模型执行槽位，`execution.gitBin` 指定 Git 程序。`WorkspaceManager` 在启动、绑定项目目录以及准备或使用工作区时均通过 `realpath` 核验路径位于授权根目录内并满足目录唯一归属。[工作区管理器](../../packages/execution/src/workspace-manager.ts) · [工作区使用条件](../domain/execution/workspaces.md)
