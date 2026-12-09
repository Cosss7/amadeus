# 执行适配器

`packages/drivers` 通过统一的 `Driver` 接口（[driver.ts](../../packages/execution/src/driver.ts)）与双向 stdio JSON-RPC 引擎（[json-rpc.ts](../../packages/drivers/src/json-rpc.ts)）封装三套驱动：`fake`、`dsh` 与 `codex`。执行器按 `driverId` 从 `DriverRegistry` 获取驱动、执行启动探测与配置校验，并在每轮 Run 中调用 `executeTurn`。[驱动注册表](../../packages/drivers/src/registry.ts) · [执行契约](execution-protocol.md)

## 驱动装配与可用性

守护进程启动时加载 YAML 与环境变量配置，并由 `DriverRegistryLive` 构造驱动实例并发执行一次启动探测（`probe`），将结果供 `/api/state` 目录、Agent 注册校验与调度器共享。默认生产模式仅注册真实驱动 `[codex, dsh]`，不暴露内置 `fake`；`fake` 仅在 `pnpm demo`、传入 `fakeController` 的测试或显式设置 `AMADEUS_ENABLE_FAKE_DRIVER=1` 时启用。[配置解析](../../packages/server/src/config.ts) · [驱动注册表测试](../../packages/drivers/src/registry.test.ts)

部署文件在顶层 `drivers.dsh` 与 `drivers.codex` 下配置驱动，遇到未知字段报错并指出行号。未显式配置命令且未开启 `AMADEUS_DISABLE_DRIVER_DISCOVERY=1` 时，驱动按 `PATH` 自动查找入口（Windows 仅匹配绝对 `PATH` 目录中可直接启动的 `.com`/`.exe`/`.bat`/`.cmd`，跳过无扩展名脚本与 `.ps1` 等，且 `ProcessSupervisor` 会将标准 npm/pnpm `.cmd` 垫片直接解包为 `node.exe` / 目标 `.exe`，其余 `.cmd`/`.bat` 经 `ComSpec` 安全包装启动；Unix 查找可执行文件）。启动探测只核验本机入口与目录配置，网络与模型认证在实际执行时验证。

新增 Worker 或设置 Christina 时，先检查驱动启动可用性，再按角色校验 `model` 与 `options`。驱动失去可用性后，已有注册仍可查询并在界面展示不可用诊断；重送 Christina 当前已保存配置在原驱动不可用时亦保持幂等返回。[Agent 管理实现](../../packages/domain/src/agents.ts) · [注册界面](../../apps/web/src/App.tsx)

## fake

内置离线驱动（[fake/driver.ts](../../packages/drivers/src/fake/driver.ts)），无需外部依赖，生产默认不注册；常规回归、浏览器回归与 `pnpm demo` 通过 `AMADEUS_DISABLE_DRIVER_DISCOVERY=1` 关闭真实驱动自动发现，并显式传入 `fakeController` 或 `AMADEUS_ENABLE_FAKE_DRIVER=1` 启用 `fake`。

- 支持编程式 `FakeDriverController`（供单元与集成测试注入回复、写文件、调用 Router 工具、模拟失败与停止竞态）。
- 在守护进程子进程中默认支持确定性测试指令（如 `test/fail-once`、`test/wait`、`test/handoff/你` 与 Router `[fake:edit_post ...]`），用于离线浏览器回归端到端覆盖。
- 原生会话保存在内存中，守护进程重启后尝试接续旧 `fake` 原生句柄会返回 `session_open_failed` 诊断。

[fake 驱动测试](../../packages/drivers/src/fake/driver.test.ts)

## dsh

Amadeus 通过 stdio JSON-RPC 连接 dsh 的 SDK profile（[dsh/driver.ts](../../packages/drivers/src/dsh/driver.ts) · [dsh CLI 帮助](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/cli-help.zh.md#dsh-sdk)）。dsh 自行决定最大输出 Token 数，注册与初始化均不暴露该项。

- **Profile 发现**：新注册 Worker 默认使用 `sdk`，只读扫描有效 home 下的 profile 清单发现自定义 SDK profile（[dsh/profiles.ts](../../packages/drivers/src/dsh/profiles.ts)）。`sdk-minimal` 已退出新注册与部署选项，已有注册仍可按原 profile 执行。
- **目录与模型解析**：启动探测通过只读插件（[catalog.mjs](../../packages/drivers/assets/dsh/catalog.mjs)）获取各 profile 与 `amadeus-router` 的模型及推理强度目录（[dsh/catalog.ts](../../packages/drivers/src/dsh/catalog.ts)）。未显式选择模型时依次回退至 profile 默认模型、目录首项或 `deepseek-official` 下的 `deepseek-flash`。
- **Christina 隔离运行**：Christina 使用专用 `amadeus-router` profile 与隔离临时 home（[dsh/router.ts](../../packages/drivers/src/dsh/router.ts)、[router.cordis.patch.yml](../../packages/drivers/assets/dsh/router.cordis.patch.yml)、[router-tool.mjs](../../packages/drivers/assets/dsh/router-tool.mjs)），启动时复制 `.credentials.yaml` / `.env` 至临时目录、核对工具就绪标记、将原生历史持久化到 `router-history` 并在 `Scope` 关闭时自动清理临时目录。
- **环境变量覆盖**：支持 `AMADEUS_DSH_BIN`、`AMADEUS_DSH_HOME`（或 `DSH_HOME`）、`AMADEUS_DSH_PROFILE`、`AMADEUS_DSH_PROVIDER`。[dsh 配置](../../packages/drivers/src/dsh/config.ts) · [dsh 驱动测试](../../packages/drivers/src/dsh/driver.test.ts)

## Codex

默认从 `PATH` 查找 `codex` 并以 `app-server` 参数启动，可通过 `drivers.codex.command` 覆盖，认证由本机 Codex home（`drivers.codex.home`、`CODEX_HOME` 或 `~/.codex`）处理（[codex/driver.ts](../../packages/drivers/src/codex/driver.ts) · [codex/config.ts](../../packages/drivers/src/codex/config.ts) · [Codex App Server](https://learn.chatgpt.com/docs/app-server)）。

- **模型目录与接续**：启动探测通过 App Server 查询可用模型与推理强度（[codex/models.ts](../../packages/drivers/src/codex/models.ts)）。每轮执行拉起独立 App Server 实例，保存并复用原生 `threadId` 接续历史（`thread/resume` 开启 `excludeTurns: true` 避免回传冗余全量历史），按本轮 `turnId` 收集终态输出并由 `ProcessSupervisor` 确认进程树退出。
- **Worker 协作工具与网络策略**：Codex 驱动声明 `workerCollaborationMode: 'dynamic_tools'`，`drivers.codex.networkAccess` 为布尔配置，默认 `false`。默认断网沙箱下，Codex Worker 回合通过 App Server 动态工具提供 `post` 与 `read_thread`（经 stdio JSON-RPC 回调，不依赖回环网络），且不向子进程环境与 `shell_environment_policy.set` 注入 `AMADEUS_INVOCATION_FILE` 或 `amadeus` PATH 垫片，避免模型误调断网不可达的 CLI；仅当 `networkAccess: true`（或未启用动态工具）时才一并注入 CLI 垫片与 `0600` 凭证文件。
- **Christina 只读沙箱与动态工具**：Christina 回合启用只读沙箱、关闭命令网络，禁用 Shell、网页搜索、应用、插件与 Hooks，读取 `config/read` 逐项禁用继承的 MCP 服务器，并注册 9 项 Amadeus 协作动态工具（[codex/router.ts](../../packages/drivers/src/codex/router.ts)）。完成 `prepare_worker_context` 或带 `finalBody` 的 `close_thread` 后允许无额外回复文本静默完成。[Codex 驱动测试](../../packages/drivers/src/codex/driver.test.ts) · [stdio 集成测试](../../tests/integration/drivers-stdio.e2e.test.ts)

## 原生历史与跨重启接续

协作层在 `sessions.native_session_id` 保存逻辑会话对应的原生历史句柄：

- `dsh` 与 `codex` 将原生会话持久化在各自磁盘历史目录中，守护进程重启后只要原历史与工作区目录仍可用即可直接接续。
- `fake` 仅在内存中保存会话，进程重启后原句柄不再存在，再次接续会明确报告失败，邀请新 Worker 仍可复用已持久化的 Thread 工作区。
