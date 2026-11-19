# 项目统一命名为 Amadeus

类型：技术需求

## 解决的问题

项目名称需要在产品界面、开发入口、运行配置、源码和仓库位置中保持一致，避免用户操作与维护时混用不同标识。

## 需求描述

产品显示名统一为 Amadeus，技术名称使用 amadeus。CLI 命令为 `amadeus`，执行服务为 `amadeusd`，工作目录为 `.amadeus/`，环境变量使用 `AMADEUS_` 前缀，包名使用 `@amadeus/*`。Windows 运行快照保存在 `%LOCALAPPDATA%/Amadeus/runtime/`。

同步更新 Go 模块与导入、构建和验收脚本、测试数据、日志、接口路径和请求头、文档与链接；执行服务源码位于 `services/amadeusd/`。控制库与节点库的 application_id 分别使用 AMAD 与 AMAJ。GitHub 仓库名更新为 `Cosss7/amadeus`，本地代码目录更新为 `C:/Users/cosss/code/ai/amadeus`。[执行服务文档](../../architecture/amadeusd/README.md)

本次直接采用新名称、配置和数据标识，不提供旧命令、环境变量、目录、接口或数据库的兼容与迁移。已有的人名和第三方标识按各自含义保留。

## 验收条件

1. 项目名称在界面、CLI、源码、运行配置和文档中一致，文档链接有效；GitHub 仓库与本地目录均使用新名称。
2. 在新目录执行 `pnpm format`、`pnpm run format:check`、`pnpm verify` 通过，常规验收保持离线。
3. `pnpm test:browser` 使用 Chrome 与 Go fake 通过，覆盖 Thread 创建、邀请、接续、主动发帖及取消停止；320px 与 375px 宽度下页头导航保持完整可读。
4. 使用新目录和默认配置完成本机启动、停止与重复停止，数据、节点配置和实例记录使用 `.amadeus/`；Windows 运行快照使用 Amadeus 目录。

## 实施状态

源码、配置、文档、GitHub 仓库及本地目录已完成改名，Git remote 已更新。改名代码已独立提交；新目录中暴露的 demo 整体超时和并发停止误报由[离线演示提速与并发停止回归修复](2026-11-17-offline-demo-and-stop-regressions.md)处理。

在 `C:/Users/cosss/code/ai/amadeus` 执行格式、文档、构建、类型、Go 与 Node 完整离线检查及浏览器回归均通过。默认配置在新目录下的隔离副本中验证了启动、节点就绪、默认数据路径、Windows 运行快照、数据库标识、停止与重复停止。
