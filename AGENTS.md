# AGENTS.md

Tina 是一个以 Thread 为核心的人机协作平台：人与 Agent 围绕共同的项目背景，跨任务和工作会话持续协作。

评估、编写或实现任何新增或变更需求前，以及进行文档工作时，先读 [文档与需求规则](docs/AGENTS.md)，按其中要求读取产品愿景，并核对产品需求对应的用户故事。修改控制面、tinad、共享协议或引擎接入前读 [docs/architecture.md](docs/architecture.md)。

## Commands

```sh
make up         # 构建并启动持久化控制面 + 本机 Go tinad（默认 fake）
make demo       # 完整的离线演示，数据隔离在 .build
make format     # Go 用 gofmt，前端、脚本与配置用 Prettier
make verify     # 格式与文档检查、构建、类型检查和离线测试
```

## 提交前检查

修改代码后、提交前必须执行 `make format`，并确保 `make format-check` 通过；格式化产生的改动必须一并提交。统一使用仓库锁定的 Prettier 与 Go 自带的 gofmt，具体规则见 `.prettierrc.json` 和 `.prettierignore`。

`make verify` 包含格式检查；格式不符合要求时不得提交或合并。GitHub CI 暂停自动触发，仅保留手动运行。
