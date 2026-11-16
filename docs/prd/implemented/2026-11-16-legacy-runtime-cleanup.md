# 清理旧执行实现与兼容分支

类型：技术需求

属于 [首版 Thread 协作核心重构](../proposed/2026-11-16-thread-core-refactor.md) 的第 1 阶段。

## 解决的问题

构建和启动已经使用 Go 控制面与 Go tinad，旧 TypeScript node-runtime、engine-port、engine-fake 仍被专用测试引用，当前 Go/CLI 的系统测试也放在旧运行时目录中。H0 数据导入、v1 协议读取及历史指纹升级增加了已不需要的维护范围。

项目初期不考虑任何迁移兼容性，不保留旧数据。本阶段删除上述历史实现，为后续 Thread 业务模型重建准备清晰的代码与测试边界。

## 需求描述

删除三个旧 TypeScript 包及其专用测试和场景配置，删除 H0 导入实现、启动参数和 migration 建表。执行协议仅接受当前版本，命令指纹和同一消息 ID 的事实直接按当前编码比较，删除旧版本读取与规范化逻辑。本阶段验收时协议为 v2；后续 2A 的节点授权改造升为 v3。

将 control-plane、demo、execution、offline、shutdown、startup、thread、web 八份 Go/CLI 系统测试迁至 `tests/integration/`，修正相对路径并纳入 TypeScript 检查。更新 pnpm 工作区与锁文件，文档说明随实际实现更新。

当前版本的重复投递、同一执行事实使用不同消息 ID 回传时的去重、身份冲突、取消、重启核实，以及数据库归属检查继续生效。后续阶段负责新的 Thread 业务模型与协作行为，本阶段保留现有系统测试的业务断言。

## 验收条件

1. 构建和测试不再引用三个旧 TypeScript 包，工作区与锁文件不再包含它们。
2. H0 导入实现和启动入口、migration 建表、旧数据导入测试均已删除；数据库归属及当前格式检查仍通过测试。
3. 协议拒绝非当前版本；当前版本的字段校验、workspace/delivery 编解码仍通过测试。
4. 八份系统测试在新目录运行通过，TypeScript 检查覆盖新目录，Node 测试入口自动发现它们。
5. 当前版本的重放、冲突、取消与恢复测试通过，清理兼容分支不破坏这些行为。
6. `pnpm format`、`pnpm run format:check`、`pnpm verify` 和 `git diff --check` 通过。

## 验收记录

2026-11-16 完成实现与验收。完整 `pnpm verify` 通过，覆盖格式与文档检查、Web 与 Go 构建、类型检查、Go 测试及 Node 测试。迁出的八份系统测试已在新目录运行通过。
