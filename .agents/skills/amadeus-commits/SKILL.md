---
name: amadeus-commits
description: 为 Amadeus 选择 Git 提交标题的类型和模块，并撰写提交说明。用于拟定提交说明或创建提交时。
---

# Amadeus 提交标题

用 `type(module): 简述改动`。括号里写主要改动所属的模块。随实现一起提交的测试和文档沿用该模块名。提交正文说明为什么改、怎么改。

| 类型 | 用途 |
| --- | --- |
| `feat` | 新增或扩展功能 |
| `fix` | 修复错误行为 |
| `refactor` | 重构实现 |
| `perf` | 优化性能 |
| `docs` | 更新文档或协作指引 |
| `test` | 单独改进测试或验收 |
| `build` | 更新构建或打包流程 |
| `chore` | 其他仓库维护 |

| 模块 | 范围 |
| --- | --- |
| `contract` | `packages/contract` 的共享数据模型、错误类型与 HTTP API 契约 |
| `app` | `packages/domain` 的领域状态机、协作规则、调度恢复及应用配置 |
| `amadeusd` | `packages/execution` 与 `packages/server` 的本机守护进程、HTTP/SSE 服务、SQLite 基础设施与工作区/进程管理 |
| `agents` | `packages/drivers` 的 Agent 驱动接入、适配及专项验收（涵盖 Codex、dsh、fake 与后续驱动） |
| `cli` | `apps/cli` 的命令、启动器、演示脚本、Worker 工具命令与实例控制 |
| `webui` | `apps/web` 的前端界面、状态订阅与交互 |

仓库级改动，以及拆分后仍无单一主模块的清单内跨模块改动，用 `type: 简述改动`。提交涉及清单之外的模块时，向维护者说明改动归属和建议模块名，由维护者定夺后再创建该提交。
