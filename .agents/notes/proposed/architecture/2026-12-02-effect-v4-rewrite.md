# 使用 TypeScript 与 Effect v4 完全重写 Amadeus

## 问题

Amadeus 已明确转向本机优先的单机形态（见[本机优先部署与执行形态](../../implemented/architecture/2026-11-24-local-first-deployment.md)），但早期基于 Go 实现的服务端与协议层仍保留着以下历史包袱：

- **技术栈割裂**：服务端与工具链使用 Go，前端、CLI 与验收脚本使用 TypeScript/Node.js，HTTP 契约与领域类型在两端手工维护双份，工程脚本混用 `.mjs` 与 `.ts`。
- **分布式协议税**：旧实现从“远端控制面 + WebSocket 执行节点”演化而来，在单机进程内仍保留双账本（`execution_run` 与 `executor.command`）、进程内 outbox 重放、body digest 去重以及“重启后待核实（limbo）”的僵局状态，带来数千行非必要复杂度，并在崩溃重启后阻塞 Thread/Session/Workspace。
- **平台包装成本**：为绕过 Windows 下 Go 本地 `.exe` 的 Low Integrity 与覆盖冲突，CLI 需要维护运行镜像拷贝与 Go 工具链构建步骤。

需要决定：是否彻底移除 Go 工具链与旧持久化/协议包袱，以统一技术栈从第一性原理重写 Amadeus。

## 拟议方案

采用 **Node.js 24+、TypeScript 与 Effect v4** 完全重写服务端、执行层、驱动层、CLI 与前端数据层，保持 100% 产品需求对齐，同时按单机优先架构做出四项核心决策：

### 1. 全栈 TypeScript + Effect v4 分层 Monorepo

- 划分为 `packages/contract`、`packages/domain`、`packages/execution`、`packages/drivers`、`packages/server` 与 `apps/cli`、`apps/web`。
- 以 Effect v4 `Schema`、`Schema.TaggedError` 与 `HttpApi` 作为唯一契约来源：服务端通过 `HttpApiBuilder` 实现，React 19 前端直接派生强类型 `HttpApiClient`，实时刷新通过 `/api/events` SSE 失效通知与快照重读完成。
- 用 `Context.Service`、`Layer`、`Scope`、`Fiber`、`Queue`、`PubSub` 与 `Semaphore` 统一管理并发与资源释放；统一工程脚本为 Node 24+ 原生执行的纯 TypeScript，测试统一使用 Vitest + `@effect/vitest`。
- 单一 `amadeus` CLI 收归 `up` / `down` / `serve` / `demo` / `post` / `read-thread`，移除 Windows 运行镜像拷贝与 Low Integrity 检查。

### 2. SQLite 规范化表结构与排他独占锁（`node:sqlite`）

- 使用 `@effect/sql-sqlite-node`（底层 Node.js 内置 `node:sqlite`，零 C++ 编译依赖），以规范化关系表替代旧版大 JSON blob 存储。
- 打开数据库时启用 `PRAGMA locking_mode = EXCLUSIVE`、`PRAGMA journal_mode = WAL`、`PRAGMA foreign_keys = ON`、`PRAGMA busy_timeout = 5000`、`PRAGMA application_id = 0x414D4442`（`AMDB`）与 `PRAGMA user_version = 1`，并在启动期执行初始写事务以持有 OS 级排他锁；进程崩溃后由操作系统自动释放，不再自维护 `.lock` 文件。
- 事务内收集视图失效范围，仅在事务成功提交后向 SSE `PubSub` 发布通知。

### 3. 跨平台 OS 级进程树隔离（`koffi` Job Object + Unix PGID）

- **Windows**：仅在 `win32` 按需动态加载 `koffi` 调用 `kernel32.dll` Job Object API（`CreateJobObjectW`、`SetInformationJobObject(KILL_ON_JOB_CLOSE)`、`AssignProcessToJobObject`、`QueryInformationJobObject` 校验 `ActiveProcesses === 0`、`TerminateJobObject`、`CloseHandle`），子进程创建后、发送首个输入前即绑定，句柄交由 Effect `Scope` 托管。
- **Unix（macOS / Linux）**：以 `detached: true` 创建独立进程组，持久化 `pgid`；停止时按 `-pgid` 发送 `SIGTERM`/`SIGKILL` 并确认 `ESRCH`。

### 4. 单账本与确定性启动自愈恢复

- 移除双账本、进程内 outbox 重放协议以及“重启后待核实”阻塞态，全系统只维护唯一执行账本 `runs`，并用 SQLite 部分唯一索引（`WHERE released_at IS NULL`）强制 Thread、Session 与 Workspace 的独占不变量。
- 只持久化三个决定正确性的关键事实：`native_session_id`、`delivered_post_seq` 与 `terminal_output`。
- 启动监听 HTTP 前同步执行确定性自愈恢复：Unix 兜底清理遗留 `os_pgid`（Windows 由 `KILL_ON_JOB_CLOSE` 保障）；已有 `terminal_output` 但未发表的 Run 幂等补发并释放锁；未到终态的 Run 保留已落盘会话进度（`claimed` 阶段则重排原 Work），标记 `interrupted` 并立即写入 `released_at` 自动解除占用。
- `Executor` 保持为独立 `Context.Service` 边界，不让单机实现承担分布式复杂度，同时保留未来替换为远程执行节点的扩展面。

## 考虑过的方案

- **继续在 Go `amadeusd` 上渐进重构**：无需一次性重写，但双语言栈、手工同步前后端契约以及旧分布式状态机的包袱难以彻底清除，长期维护成本更高。
- **使用 Elixir / OTP 重写**：具备强并发与监督树语义，但仍会引入独立运行时与语言边界，无法与前端 React/TypeScript 及本机 CLI 共享类型与契约。
- **保留 Node.js 默认 `child_process.kill` 或调用 `taskkill`**：在 Windows 下无法保证父进程异常退出时自动回收孙进程，也难以精确确认进程树清空；通过 `koffi` 直接绑定预构建 FFI 调用 Job Object 可零编译依赖实现与 Go 版等价的 OS 级保障。
- **继续保留重启后待核实（limbo）状态**：在单机实例下不存在“远端执行节点可能仍在运行”的不确定性，保留 limbo 只会在崩溃后制造不必要的人工介入阻塞。

## 风险

- **Effect v4 处于活跃演进阶段**：4.x 模块路径与不稳定子包 API 可能随小版本调整，通过锁定 `@effect/*` 同版本并在 `packages/contract` 与服务边界收口依赖以控制升级面。
- **`koffi` FFI 绑定与平台差异**：Windows 结构体内存布局（尤其是 64 位对齐）出错会导致运行期异常，需在 Windows 上用真实子孙进程树测试验证 Job Object 分配、强杀与 `ActiveProcesses === 0` 轮询。
- **完全重写期间的过渡状态**：在各里程碑完成前，旧 CLI 与部分文档/浏览器回归尚未迁移；每个里程碑都通过 `pnpm verify` 保持仓库持续可验证，待全部里程碑完成后将本提案迁入 `implemented/`。
