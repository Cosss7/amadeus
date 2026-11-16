# Tina

以 Thread 为核心的人机协作平台。产品目标、原则和用户故事以 [产品愿景](docs/vision.md) 为准。

当前程序仍包含看板和 Router/Worker 固定流程，下文说明其现有用法。当前技术结构见 [架构入口](docs/architecture.md)。

## 本地运行

准备 Node.js 24+、pnpm 12 和 Go 1.24+，并让 Go、Node.js 可从 PATH 找到。以下命令支持 Windows 原生终端、macOS 和 Linux。首次下载依赖需要联网：

```sh
pnpm install
go -C services/control-plane mod download
go -C services/tinad mod download
pnpm start
```

浏览器打开 <http://127.0.0.1:7801>。默认 fake 引擎可体验建卡、Router 拆卡、批计划、派 Worker、报告和终审。它输出固定演示内容；真实 dsh 需要下面的本机配置。第二张演示任务依赖第一张，先终审第一张才能派发第二张。

在另一个终端停止本机实例：

```sh
pnpm stop
# 自定义端口的实例
pnpm stop --addr 127.0.0.1:7802
```

`pnpm stop` 默认停止当前代码目录启动的 7801 实例，也支持 `pnpm start --no-node` 启动的实例。它联系原启动器，等待该次控制面和 tinad 退出后报告结果；不需要重新构建。已经停止时可重复执行。

点开卡片可在任务 Thread 中留言，选择 `@Agent` 请本项目的 Agent 回应。消息、回复、交付和人工决定持续保留，后续讨论与执行会带入这些背景。Agent 忙碌或离线时，请求显示等待状态；已完成的任务也可以继续讨论。默认 fake 的回应为固定演示文本。

```sh
pnpm build     # 构建前端、控制面和 tinad
pnpm demo      # 构建并自动演示完整闭环；数据保留在输出的 .build/demo-* 目录
pnpm format    # 格式化 Go、前端、脚本与配置；提交前执行
pnpm test      # 运行各 Go 模块测试和 Node 测试
pnpm verify    # 格式与文档检查、构建、类型检查和离线测试，不调用模型
```

Go/CLI 系统测试位于 `tests/integration/`，由 Node 测试入口自动发现。单独运行 `pnpm test` 前先执行 `pnpm build`，端到端测试需要 Go 构建产物；`pnpm verify` 会自动完成构建。

完整验证统一使用 `pnpm verify`，默认显示当前检查步骤和最终结果，失败时输出诊断；`pnpm verify --verbose` 实时显示完整检查与测试日志。可用 `pnpm run docs:check` 单独检查文档链接、故事编号与产品需求关联。GitHub CI 暂停 push 和 PR 自动触发，仅保留手动运行。格式化要求见 [AGENTS.md](AGENTS.md)。

日常启动默认使用 `.tina/control-plane.db` 保存项目、`.tina/tinad.json` 保存本机私有授权、`.tina/tinad.db` 保存执行命令和待回传事实；原终端 Ctrl+C 或其他终端 `pnpm stop` 停止，下次启动保留数据。`.tina/instances/` 保存启动器的私有实例记录，用于选择停止对象；正常退出后移除。`pnpm clean` 清理构建产物，不会删除默认项目库。

Windows 上的 CLI 将构建产物按仓库与内容保存到 `%LOCALAPPDATA%/Tina/runtime/` 后启动，避免运行镜像继承仓库的 Low 完整性标签。启动入口和 tinad 检查实际执行身份；低完整性启动者会收到具体诊断。运行快照只写入程序字节，保留仓库权限设置。可用 `tinad.exe -check-environment` 单独检查某个运行镜像的执行身份。

```sh
# 自定义启动；每个独立环境使用独立数据库和节点配置
pnpm start --addr 127.0.0.1:7801 --db .tina/work.db --work-dir C:/code/my-project
# 只启动控制面；项目管理与已有审批仍可用，模型请求等待执行节点
pnpm start --no-node
```

CLI 创建的本机配置默认 `autoProjects: true`，自动把未绑定 Agent 配置到当前节点，并将新项目的具体授权同步到本机清单。它不会迁移已绑定其他节点的 Agent。手工维护授权时设为 false；独立 tinad 不自行扩大授权。roots 约束请求工作目录，工具仍以当前操作系统用户权限运行。

## 使用真实 dsh

将 dsh 可用的 SDK profile、模型认证与原生持久目录准备在本机。示例为 MSYS2 Bash，`TINA_DSH_BIN` 指向实际安装的 `lib/bin.js`：

```sh
TINA_ENGINE=dsh \
TINA_DSH_BIN='C:/path/to/node_modules/@deepseek-ai/dsh/lib/bin.js' \
TINA_DSH_HOME='C:/path/to/dsh-sdk-home' \
pnpm start
```

默认 profile 为 sdk-minimal，provider 为 deepseek-official，model 为 deepseek-flash，分别可由 `TINA_DSH_PROFILE`、`TINA_DSH_PROVIDER`、`TINA_DSH_MODEL` 覆盖。这些启动选项会保存到本机 tinad 配置；不要把 token 或模型密钥提交到 Git。也可直接编辑 `dsh.command` 参数数组，接入其他本机启动器。

SDK profile 必须能读取自己的认证配置。原生 SDK 的凭据插件和会话压缩配置随版本变化；配置建议与已验收版本见 [docs/tinad.md](docs/tinad.md)。当前 dsh 取消采用进程级降级，恢复能力由原生方法检查收窄。
