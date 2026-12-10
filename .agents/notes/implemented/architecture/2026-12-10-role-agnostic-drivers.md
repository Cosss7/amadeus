# 驱动层去角色化与统一协作工具架构

## 问题

在早期实现中，`Driver`、`DriverRegistry`、Web 状态快照以及两个真实驱动（`codex`、`dsh`）全面按 `worker` / `router` 两种角色分叉：

1. **驱动层提前耦合业务角色**：`Driver` 接口携带 `DriverRole`，为 `router` 与 `worker` 分别暴露 `drivers` / `routerDrivers` 目录；`codex` 为 Router 写死只读沙箱并强制清空用户的 `mcp_servers`、禁用 `apps`/`shell_tool`/`web_search`；`dsh` 为 Router 构造隔离临时 `DSH_HOME`、复制凭据文件、生成硬编码的 `amadeus-router` profile 并调用 `tools.restrict({ allow: [] })` 屏蔽用户原有工具。
2. **协作工具与协议割裂**：Worker 与 Router 使用两套互不兼容的传输与幂等体系——Worker 通过 `worker-shim.ts` 在 `<workspaceRoot>/bin` 生成跨平台 `amadeus` 垫片并调用 `amadeus post` / `amadeus read-thread`（`/internal/tools/worker/*`、`agent_post_operations`），Codex Worker 又因默认 `networkAccess: false` 沙箱不得不额外旁路一套动态工具；Router 则走 `/internal/tools/router/invoke` 与 `router_tool_operations`。
3. **与“复用用户原生配置”的定位冲突**：用户期望各角色在执行时按需获得 Amadeus 的系统提示词和协作工具集，同时完整复用用户本机已有的 Agent 配置（如 `~/.codex/config.toml`、`~/.dsh` 及其自定义 SDK profile），既不修改用户配置文件，也不在现阶段人为阉割 Router 或 Worker 的原生能力。

## 决定

将角色差异完全上移至领域层与契约层，使 `Driver` 成为**角色无关**的执行适配器：

1. **上层统一一套协作工具抽象，服务端按角色鉴权**：
   - 在 [packages/contract/src/tools.ts](../../../../packages/contract/src/tools.ts) 与 [packages/contract/src/models.ts](../../../../packages/contract/src/models.ts) 定义统一的 `CollaborationToolDefinition`、`CollaborationToolInput`、`CollaborationToolResponse` 与单一内部接口 `POST /internal/tools/invoke`。
   - 领域层调度器（[packages/domain/src/scheduler.ts](../../../../packages/domain/src/scheduler.ts)）按当前 Run 角色决定本轮传入的 `systemInstructions` 与 `tools`（Worker 获得 `publish_post` 与 `read_thread`；Christina 获得全部 9 项协作工具）。
   - 工具执行入口（[packages/domain/src/tools.ts](../../../../packages/domain/src/tools.ts)）依据临时令牌绑定的 `ToolTokenGrant`（含 `role`、`projectId`、`threadId`、`runId`）在服务端强制校验权限（如 Worker 仅能向当前触发 Thread 发帖，且禁止传入结构化 `mention` / `workerContext`），所有写入统一按 `(run_id, action, operation_id)` 幂等落盘至单表 `tool_operations`（[schema.ts](../../../../packages/domain/src/db/schema.ts)）。
2. **各驱动走各自最自然的薄适配，不再感知角色**：
   - 从 `Driver`、`DriverRegistry`、`StateView` 与 `apps/web` 中移除 `DriverRole` 与 `routerDrivers`，Worker 与 Christina 共享统一驱动目录与可选配置。
   - **Codex**（[codex/driver.ts](../../../../packages/drivers/src/codex/driver.ts)、[codex/tools.ts](../../../../packages/drivers/src/codex/tools.ts)）：统一使用 `approvalPolicy: 'never'`、`sandbox: 'workspace-write'` 及 `sandboxPolicy: { type: 'workspaceWrite', writableRoots: [cwd], networkAccess: true }`（移除 `drivers.codex.networkAccess` 配置），直接复用用户 `~/.codex/config.toml`；通过 `developerInstructions` 注入 `systemInstructions`，并将 `request.tools` 通用映射为 App Server `dynamicTools` 回调 `toolInvoker`。
   - **`dsh`**（[dsh/driver.ts](../../../../packages/drivers/src/dsh/driver.ts)、[amadeus-tools.mjs](../../../../packages/drivers/assets/dsh/amadeus-tools.mjs)）：移除 `amadeus-router` profile、隔离临时 home、凭据复制与 `router-history`，直接在用户 `DSH_HOME` 与所选 SDK profile 上运行；当 `request.tools` 非空时通过 `--patch` 挂载通用 Cordis 插件，按需注册本次声明的工具而不限制用户 profile 原有工具；首轮通过前置块注入 `systemInstructions` 而不覆盖用户 profile 的 `system-prompt`。
3. **移除过时的 Agent CLI 垫片**：
   - 删除 `packages/execution/src/worker-shim.ts`、`apps/cli/src/post-tool.ts` 及 `amadeus post` / `amadeus read-thread` 子命令，仅保留轻量环境合并工具 [packages/execution/src/env.ts](../../../../packages/execution/src/env.ts)。

## 考虑过的方案

1. **全系统统一使用外部 MCP Server 承载协作工具**：
   - 相比在 Codex 走 `dynamicTools`、在 `dsh` 走 Cordis `--patch`，全系统自建一套 MCP Server 需要额外维护传输协议、生命周期管理与各驱动的临时 MCP 注入机制，且 `codex` App Server 原生支持 `dynamicTools`、`dsh` 原生支持 `--patch` 插件，直接薄适配代码更短、无需在驱动外多挂一层进程或协议转换。
   - 未来若接入仅支持 MCP 的新驱动（如 Claude Code 等），可在该驱动内部对同一套 `request.tools` + `POST /internal/tools/invoke` 适配一个薄 MCP 桥接，无需改动上层领域契约。
2. **继续保留 `amadeus post` / `amadeus read-thread` CLI 作为后备通道**：
   - 当 `codex` 与 `dsh` 均已通过原生结构化工具调用对接 `/internal/tools/invoke` 后，CLI 垫片（跨平台 `amadeus`/`amadeus.cmd` 生成、`PATH` 注入、参数解析与独立测试）不再被任何真实执行路径使用，保留只会增加维护面并制造双轨心智负担，因此直接清理。
3. **在 `codex` 驱动中仅读取用户 `~/.codex/config.toml` 的沙箱与联网配置**：
   - Worker 与 Router 均需要稳定的工作目录写入与联网能力，且不希望受限于 Codex App Server 默认的 `networkAccess: false`；因此在每次 `thread/start`、`thread/resume`、`turn/start` 显式声明 `approvalPolicy: 'never'`、`workspace-write` 与 `networkAccess: true`，同时保留用户在 `config.toml` 中的其余配置（模型、认证、MCP 等）。

## 收益与代价

### 收益

- **架构边界清晰**：`Driver` 只负责“在指定目录运行一次会话、注入系统指令、暴露传入工具并返回终态文本”，角色能力与权限边界集中收口在 `packages/contract` 与 `packages/domain`。
- **完整复用用户本机环境**：用户无需为 Christina 维护第二套认证或被屏蔽工具的隔离环境，Christina 与 Worker 同样可选用用户的 `dsh` 自定义 SDK profile 或 Codex 配置。
- **大幅削减双轨复杂度**：净删减约 1,600+ 行重复代码（隔离 Router home、凭据复制、`codex/router.ts`、`worker-shim.ts`、`post-tool.ts`、双幂等表与双内部接口），测试和文档只需维护一套协作工具语义。

### 代价与重新评估时机

- **权限隔离依赖服务端与提示词约束**：现阶段驱动层不再对 Router 强制禁用终端/文件/MCP 工具，若未来需要为特定角色（如不可信外部输入触发的自动化角色）提供 OS 级只读沙箱或断网隔离，应在执行请求上以**显式能力策略字段**（如 `executionPolicy`）表达，而不是重新在驱动层硬编码 `worker` / `router` 角色枚举。
- **Codex `dynamicTools` 属 App Server 协议特性**：若上游协议变更，只需在 [packages/drivers/src/codex/tools.ts](../../../../packages/drivers/src/codex/tools.ts) 内切换薄适配实现（例如切换为临时 MCP 桥接），不影响上层契约与其余驱动。
