# 使用 TypeScript 与 Effect v4 完全重写 Amadeus

## 问题

Amadeus 已转向本机优先的单机形态（见[本机优先部署与执行形态](2026-11-24-local-first-deployment.md)），但早期基于 Go 实现的服务端与协议层仍保留着以下历史包袱：

- **技术栈割裂**：服务端与工具链使用 Go，前端、CLI 与验收脚本使用 TypeScript/Node.js，HTTP 契约与领域类型在两端手工维护双份，工程脚本混用 `.mjs` 与 `.ts`。
- **分布式协议税**：旧实现从“远端控制面 + WebSocket 执行节点”演化而来，在单机进程内仍保留双账本（`execution_run` 与 `executor.command`）、进程内 outbox 重放、body digest 去重以及“重启后待核实（limbo）”僵局，带来大量非必要复杂度并在崩溃重启后阻塞 Thread/Session/Workspace。
- **平台包装成本**：为处理 Windows 下 Go 本地 `.exe` 的 Low Integrity 与覆盖冲突，CLI 需要维护 `%LOCALAPPDATA%/Amadeus/runtime` 运行镜像拷贝与 Go 工具链构建步骤。

需要决定如何彻底消除历史包袱，以统一技术栈重构本机服务端、执行层、驱动适配器、CLI、前端数据层与工程验收体系。

## 决定

采用 **Node.js 24+、TypeScript 5.9 与 Effect v4.2.0** 完成 Amadeus 全栈重写，100% 对齐已交付产品需求，并落实以下四项架构决策：

### 1. 全栈 TypeScript + Effect v4 分层 Monorepo

- 拆分为 `packages/contract`、`packages/domain`、`packages/execution`、`packages/drivers`、`packages/server` 与 `apps/cli`、`apps/web`。
- 以 Effect v4 `Schema`、`Schema.TaggedError` 与 `HttpApi`（[api.ts](../../../../packages/contract/src/api.ts)）作为唯一前后端契约来源：服务端通过 `HttpApiBuilder`（[http.ts](../../../../packages/server/src/http.ts)）实现，React 19 前端直接派生强类型 `HttpApiClient`（[api.ts](../../../../apps/web/src/api.ts)），实时刷新通过 `/api/events` SSE 失效通知与快照重读完成（[use-live-snapshot.ts](../../../../apps/web/src/use-live-snapshot.ts)）。
- 使用 `Context.Service`、`Layer`、`Scope`、`Fiber`、`Queue`、`PubSub` 与 `Semaphore` 统一管理并发与资源生命周期；所有工程与验收脚本统一为 Node.js 24+ 原生运行的 TypeScript，测试框架统一为 Vitest + `@effect/vitest`。
- 单一 `amadeus` CLI（[main.ts](../../../../apps/cli/src/main.ts)）收归 `up` / `down` / `serve` / `demo` / `post` / `read-thread`，彻底移除 Go 工具链、Windows Low Integrity 检查与运行镜像拷贝。

### 2. SQLite 规范化表结构与排他独占锁（`node:sqlite`）

- 使用 `@effect/sql-sqlite-node`（底层 Node.js 内置 `node:sqlite`，零 C++ 编译依赖），以规范化关系表（[schema.ts](../../../../packages/domain/src/db/schema.ts)）替代旧版大 JSON blob 存储。
- 打开数据库时配置 `PRAGMA locking_mode = EXCLUSIVE`、`PRAGMA journal_mode = WAL`、`PRAGMA foreign_keys = ON`、`PRAGMA busy_timeout = 5000`、`PRAGMA application_id = 0x414D4442`（`AMDB`）与 `PRAGMA user_version = 1`（[sqlite.ts](../../../../packages/server/src/db/sqlite.ts)），并在启动期执行初始写事务以持有 OS 级排他锁；进程崩溃后由操作系统自动释放，不再自维护 `.lock` 文件。
- 通过 `AmadeusDb.transact`（[transactor.ts](../../../../packages/domain/src/db/transactor.ts)）在事务内收集视图变更范围，仅在事务成功提交后向 SSE `PubSub` 发布通知。

### 3. 跨平台 OS 级进程树隔离（`koffi` Job Object + Unix PGID）

- **Windows**：仅在 `win32` 按需动态加载 `koffi` 调用 `kernel32.dll` Job Object API（[win32-job.ts](../../../../packages/execution/src/win32-job.ts)），子进程 `spawn` 后、发送首个输入前即绑定，开启 `KILL_ON_JOB_CLOSE`，停止时调用 `TerminateJobObject` 并轮询 `ActiveProcesses === 0`，句柄由 Effect `Scope` 托管。
- **Unix（macOS / Linux）**：以 `detached: true` 创建独立进程组（[process-supervisor.ts](../../../../packages/execution/src/process-supervisor.ts)），持久化 `os_pgid`、`os_boot_id` 与 `os_pgid_start_time`；停止时按 `-pgid` 发送 `SIGTERM`/`SIGKILL` 并确认 `ESRCH`。

### 4. 单账本与确定性启动自愈恢复

- 移除双账本、进程内 outbox 重放协议以及“重启后待核实”阻塞态，全系统只维护唯一执行账本 `runs`，并用 SQLite 部分唯一索引（`WHERE released_at IS NULL`）强制 Thread、Session 与 Workspace 的独占不变量。
- 只持久化三个决定正确性的最小事实：`native_session_id`、`session_delivered_posts` 与 `terminal_output`；若停机超时中断时尚未确认子进程树清空，保留 `runs.released_at = NULL` 维持独占锁，交由下次启动自愈恢复统一核验清理后再释放。
- 启动监听 HTTP 前同步执行确定性自愈恢复（[recovery.ts](../../../../packages/domain/src/recovery.ts)）：Unix 基于持久化的 `os_boot_id` + `os_pgid_start_time` 核验进程组身份后兜底清理遗留 `os_pgid`（Windows 由 `KILL_ON_JOB_CLOSE` 保障）；已有 `terminal_output` 但未发表的 Run 幂等补发后释放锁；未到终态的 Run 保留已落盘会话进度（`claimed` 阶段重排原 Work），标记 `interrupted`（若曾请求停止则标记 `cancelled`）并在确认进程树清空后写入 `released_at` 自动解除占用。
- `Executor`（[executor.ts](../../../../packages/execution/src/executor.ts)）保持为独立 `Context.Service` 边界，单机实现零分布式税，同时保留未来接入远程执行节点的扩展面。

## 考虑过的方案

- **继续在 Go `amadeusd` 上渐进重构**：无需一次性重写，但双语言栈、手工同步前后端契约以及旧分布式状态机的包袱难以彻底清除，长期维护成本更高。
- **使用 Elixir / OTP 重写**：具备强并发与监督树语义，但仍会引入独立运行时与语言边界，无法与前端 React/TypeScript 及本机 CLI 共享类型与契约。
- **保留 Node.js 默认 `child_process.kill` 或调用 `taskkill`**：在 Windows 下无法保证父进程异常退出时自动回收孙进程，也难以精确确认进程树清空；通过 `koffi` 直接调用 Job Object 可零编译依赖实现 OS 级保障。
- **继续保留重启后待核实（limbo）状态**：在单机实例下不存在“远端执行节点可能仍在运行”的不确定性，保留 limbo 只会在崩溃后制造不必要的人工介入阻塞。

## 收益与代价

- **收益**：彻底统一为 TypeScript + Node.js 24+ 单栈，零本地编译依赖；前后端通过 `@amadeus/contract` 共享强类型契约；单账本 + 确定性启动自愈消除了双账本同步复杂度和重启卡死；Windows/Unix 均具备真实 OS 级进程树强杀与退出确认。
- **代价与约束**：
  - 依赖 Node.js 24+ 内置 `node:sqlite` 与原生 TypeScript 类型剥离运行能力，且数据库在服务运行期间持有排他文件锁（外部检查需在服务停止后读取数据库或通过 HTTP API 访问）。
  - Effect v4 仍处于演进期，升级时需保持 `effect` 与 `@effect/*` 同版本锁定并留意不稳定子包 API 变更。
  - **重新评估时机**：当项目进入云端多节点协作阶段（见[云端协作场景](../../../../docs/vision.md#us-008)）时，需基于保留的 `Executor` 服务边界重新评估远端节点失联时的核实与补偿协议。
