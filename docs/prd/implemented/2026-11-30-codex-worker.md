# 使用 Codex 作为本机 Worker

类型：产品需求
对应用户故事：[US-001](../../vision.md#us-001)、[US-002](../../vision.md#us-002)

## 解决的问题

用户可以把 Thread 中的工作交给本机 Codex，在 Thread 中收到正式回复，并通过同一参与者的名字继续原会话。工作期间仍由 Amadeus 管理项目工作区、输入和正式发帖。

## 需求描述

本机实例在启动时检查 Codex App Server 的启动入口。显式命令优先，未指定时从 `PATH` 发现入口。检查通过后，用户可以为 Worker 选择 Codex，保存注册名、模型和推理强度。注册界面使用 Codex 报告的模型和推理强度选项。Codex 使用本机配置的默认模型、认证和历史目录。Christina 的独立配置见[单独注册 Christina 的执行 Agent](2026-12-02-christina-execution-registration.md)。

执行时，Codex 在 Thread 工作区中接收冻结的本轮输入。执行器把 Codex 的最终回答交给 Thread，按原活动处理停止和资源释放。用户可以在同一 Thread 中继续提及原参与者，服务重启后仍可接续原生历史。

## 验收条件

1. 启动探测确认 Codex 启动入口可用时，用户可以为 Worker 选择 Codex。查询到模型目录时，注册表单显示 Codex 报告的模型和推理强度。查询失败时，用户仍可手动填写。
2. 用户邀请已注册 Codex Worker 后，Codex 在对应工作区执行，最终回答作为原参与者的回复发表。
3. 服务重启后，提及同一参与者会接续原生会话和工作区，保留上轮工作内容。
4. 提交后的传输中断保留已取得的接收证据，无法确认接收时不自动重发。工作区在原执行实例及其进程释放后才可交接。

[适配器实现参考](../../reference/engines.md) · [离线执行和续接回归](../../../tests/integration/codex.e2e.test.ts)
