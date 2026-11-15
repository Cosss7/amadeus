# Tina

以任务看板为中心的人机协作平台。Go 控制面保存项目与审批，Go tinad 在本机或服务器承载 Router/Worker。架构图见 [docs/architecture.md](docs/architecture.md)。

## 本地运行

准备 Node.js 24+、pnpm 12、Go 1.24+ 和 make；Windows 使用 MSYS2 Bash，并让 Go、Node.js 可从 PATH 找到。首次下载依赖需要联网：

```sh
pnpm install
go -C services/control-plane mod download
go -C services/tinad mod download
make up
```

浏览器打开 <http://127.0.0.1:7801>。默认 fake 引擎可体验建卡、Router 拆卡、批计划、派 Worker、报告和终审。它输出固定演示内容；真实 dsh 需要下面的本机配置。第二张演示任务依赖第一张，先终审第一张才能派发第二张。

在另一个终端停止本机实例：

```sh
make down
# 自定义端口的实例
node apps/cli/src/main.ts down --addr 127.0.0.1:7802
```

`down` 默认停止当前代码目录启动的 7801 实例，也支持 `up --no-node`。它联系原启动器，等待该次控制面和 tinad 退出后报告结果；不需要重新构建。已经停止时可重复执行。旧版启动器没有实例记录时，需要先用原终端或原节点配置停止，再使用新版 up 启动。

点开卡片可在任务 Thread 中留言，选择 `@Agent` 请本项目的 Agent 回应。消息、回复、交付和人工决定持续保留，后续讨论与执行会带入这些背景。Agent 忙碌或离线时，请求显示等待状态；已完成的任务也可以继续讨论。默认 fake 的回应为固定演示文本。

```sh
make demo      # 自动演示完整闭环；数据保留在输出的 .build/demo-* 目录
make format    # 格式化 Go、前端、脚本与配置；提交前执行
make verify    # 格式检查、构建、类型检查和离线测试，不调用模型
```

完整验证统一使用 `make verify`。GitHub CI 暂停 push 和 PR 自动触发，仅保留手动运行。格式化要求见 [AGENTS.md](AGENTS.md)。

日常启动默认使用 `.tina/control-plane.db` 保存项目、`.tina/tinad.json` 保存本机私有授权、`.tina/tinad.db` 保存执行命令和待回传事实；原终端 Ctrl+C 或其他终端 `make down` 停止，下次启动保留数据。`.tina/instances/` 保存启动器的私有实例记录，用于选择停止对象；正常退出后移除。清理 `.build` 不会删除默认项目库。

Windows 上的 CLI 将构建产物按仓库与内容保存到 `%LOCALAPPDATA%/Tina/runtime/` 后启动，避免运行镜像继承仓库的 Low 完整性标签。启动入口和 tinad 检查实际执行身份；低完整性启动者会收到具体诊断。运行快照只写入程序字节，保留仓库权限设置。可用 `tinad.exe -check-environment` 单独检查某个运行镜像的执行身份。

```sh
# 构建后自定义启动；每个独立环境使用独立数据库和节点配置
node apps/cli/src/main.ts up --addr 127.0.0.1:7801 --db .tina/work.db --work-dir C:/code/my-project
# 只启动控制面；项目管理与已有审批仍可用，模型请求等待执行节点
node apps/cli/src/main.ts up --no-node
```

CLI 创建的本机配置默认 `autoProjects: true`，自动把未绑定 Agent 配置到当前节点，并将新项目的具体授权同步到本机清单。它不会迁移已绑定其他节点的 Agent。手工维护授权时设为 false；独立 tinad 不自行扩大授权。roots 约束请求工作目录，工具仍以当前操作系统用户权限运行。

## 使用真实 dsh

将 dsh 可用的 SDK profile、模型认证与原生持久目录准备在本机。示例为 MSYS2 Bash，`TINA_DSH_BIN` 指向实际安装的 `lib/bin.js`：

```sh
TINA_ENGINE=dsh \
TINA_DSH_BIN='C:/path/to/node_modules/@deepseek-ai/dsh/lib/bin.js' \
TINA_DSH_HOME='C:/path/to/dsh-sdk-home' \
make up
```

默认 profile 为 sdk-minimal，provider 为 deepseek-official，model 为 deepseek-flash，分别可由 `TINA_DSH_PROFILE`、`TINA_DSH_PROVIDER`、`TINA_DSH_MODEL` 覆盖。这些启动选项会保存到本机 tinad 配置；不要把 token 或模型密钥提交到 Git。也可直接编辑 `dsh.command` 参数数组，接入其他本机启动器。

SDK profile 必须能读取自己的认证配置。原生 SDK 的凭据插件和会话压缩配置随版本变化；配置建议与已验收版本见 [docs/tinad.md](docs/tinad.md)。当前 dsh 取消采用进程级降级，恢复能力由原生方法检查收窄。

### 真实仓库任务

将 Worker 的工作目录配置为已授权 Git 仓库的根目录。批准计划后执行任务，tinad 从仓库当前已提交的 HEAD 创建独立 worktree，位置在仓库的 `.tina/worktrees/`。原目录的未提交修改不复制。任务打回或重试后继续使用同一工作区；更换节点或仓库会被拒绝，以免丢失已有成果。

Router 在任务描述中给出准备与验证建议。Worker 读取仓库已有约定，在实际 worktree 中检查依赖，按任务需要复用或安装，并可根据现场事实修正建议；仓库无需额外提供 Tina 配置。各 worktree 使用自己的依赖布局与本地源码链接，包内容缓存由包管理器复用。

Worker 可读取、修改文件并运行验证。每次输入都带有本次交付输出目录；将准备或复用的判断依据、实际命令、工作目录、退出码和结果保存为 `validation.txt`，UI 任务保存 `desktop.png`、`mobile.png`。支持 UTF-8 文本（txt/log/md/json）、PNG 和 JPEG；diff 与文件合计不超过 2 MiB，最多 16 个文件。工具停止确认后，tinad 采集相对任务初始版本的累计 diff 和本次文件，控制面保存快照。

在任务当前或历史报告中可查看 diff、下载补丁、阅读验证日志和查看截图。已保存文件可在节点离线时继续读取，后续执行不覆盖历史交付。采集失败或超限会显示交付不完整及原因。工作区保留供重做，最终通过人工终审；合并改动另行执行。

任务详情布局的浏览器验收入口如下，使用已安装的 Chrome（可由 `TINA_CHROME_BIN` 指定路径），启动隔离 fake 后端并保存截图和检查结果：

```sh
node scripts/accept-task-detail.mjs --workspace /path/to/task-worktree --output /path/to/run-output
```

## 导入已有 H0 文件库

先停止旧执行服务及其工具进程，再显式导入一个新的控制面库。下面的确认参数由执行操作的人负责；工具不会停止任意旧进程，也不自动导入个人历史数据。

```sh
.build/control-plane -db .tina/imported.db -import-h0 /path/to/h0.db -h0-stopped
node apps/cli/src/main.ts up --db .tina/imported.db
```

Windows 二进制带 `.exe`。导入前生成包含已提交 WAL 的快照，输出备份路径；来源保持只读。重复导入同一快照无副作用，项目冲突回滚。ID、依赖、报告、审批、人工覆盖和原事件顺序保留；旧活跃 Run 记录为迁移中断并提示核查外部效果，绝不自动重跑。历史 Agent ID 保留，新执行前在任务详情选择本项目的 Worker。

已有 H0 只有内存库时没有文件可导入。回退使用旧版本和 H0 快照；新控制面库不能交给旧节点写入。更多 API、远程节点配置及故障处理见 [控制面服务](docs/control-plane.md)、[tinad](docs/tinad.md) 和 [迁移验收报告](docs/architecture-migration-report.md)。
