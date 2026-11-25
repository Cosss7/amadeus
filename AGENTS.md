# AGENTS.md

Amadeus 是一个以 Thread 为核心的人机协作平台：人与 Agent 围绕共同的项目背景，跨任务和工作会话持续协作。

评估、编写或实现任何新增或变更需求前，以及进行文档工作时，先读 [文档与需求规则](docs/AGENTS.md)，按其中要求读取产品愿景，并核对产品需求对应的用户故事。修改 amadeusd 的协作、执行、共享协议或引擎接入前，从 [架构入口](docs/architecture/architecture.md) 查找相关契约。

评估或修改具有长期影响的设计决策，或准备记录决策时，先读 [决策记录规则](.agents/notes/AGENTS.md) 并查阅相关记录。

## Commands

```sh
pnpm start      # 构建并启动本机 amadeusd（默认 fake）
pnpm stop       # 停止当前代码目录启动的本机实例
pnpm demo       # 完整的离线演示，数据隔离在 .build
pnpm format     # Go 用 gofmt，前端、脚本与配置用 Prettier
pnpm verify     # 格式与文档检查、构建、类型检查和离线测试，不调用真实模型
pnpm test:browser  # Chrome + Go fake 的界面回归
pnpm test:real:dsh --list  # 查看独立、按需运行的真实 dsh 验收场景
```

新增或修改验收入口时，先读 [测试与验收](README.md#测试与验收)。常规回归必须保持离线；真实模型验收仅由独立命令和显式配置启用，不作为每次验收的前置条件，不通过默认测试发现或终端残留变量自动开启。

## Rules

- 设计和修改时，从头设计最佳方案，**不**考虑任何兼容性，**不**从现状出发、妥协

## 提交标题

提交主要改动一个模块时，用 `type(module): 简述改动`，括号里写主要改动的模块。随实现一起提交的测试和文档沿用该模块名。没有单一主模块时，用 `type: 简述改动`。

Web UI 的模块名用 `webui`。

## 提交前检查

修改代码后、提交前必须执行 `pnpm format`，并确保 `pnpm run format:check` 通过；格式化产生的改动必须一并提交。统一使用仓库锁定的 Prettier 与 Go 自带的 gofmt，具体规则见 `.prettierrc.json` 和 `.prettierignore`。

`pnpm verify` 包含格式检查，默认显示当前检查步骤和最终结果，失败时输出诊断；用 `pnpm verify --verbose` 查看完整日志。格式不符合要求时不得提交或合并。GitHub CI 暂停自动触发，仅保留手动运行。
