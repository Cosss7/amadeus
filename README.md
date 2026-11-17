# Tina

以 Thread 为核心的人机协作平台。产品目标和用户故事见 [产品愿景](docs/vision.md)，当前结构见 [架构入口](docs/architecture.md)。

当前可以创建关联项目的 Thread、发布 Post，并通过提及邀请参与者或接续原会话。Thread 独立准备 worktree，在节点、授权和引擎可用后依次执行；正常最终回复自动成为参与者的 Post，提及校验失败时反馈原会话继续修正。

Agent 也能在工作中通过发帖工具发布进展、问题或交接，校验错误直接返回当前工具调用供其修正。问题用普通正文提出；Agent 正常结束本轮后让其他排队工作继续，你通过原参与者名字回答即可接续原会话。

## 本地运行

准备 Node.js 24+、pnpm 12 和 Go 1.24+，并让 Go、Node.js 可从 PATH 找到。支持 Windows 原生终端、macOS 和 Linux。首次下载依赖需要联网：

```sh
pnpm install
go -C services/control-plane mod download
go -C services/tinad mod download
pnpm start
```

打开 <http://127.0.0.1:7801>。全新环境没有预置数据，先到“项目”创建项目，再从 Thread 入口填写标题、所属项目和首条 Post。创建后可以从列表或直接链接重新进入，继续补充背景；正文支持段落、列表和代码块。

注册入口支持默认名 dsh，也可以用 helper 注册另一份独立配置。模型与引擎选项可选，保存后只提供查看。首 Post 和回复的“插入 @”入口分别列出注册 Agent 与当前 Thread 参与者：提及注册名邀请新参与者，提及参与者名继续原绑定。

每条 Post 最多一个实际提及，多个或未知目标会明确报错并保留输入；邮箱、代码中的普通 `@` 可以保留。触发 Post 下显示实际参与者名字及等待、处理、失败或待核实反馈，刷新或重启后绑定不变。最终回复修正期间继续显示处理；发布成功且执行资源释放后移除提示，队列中的下一项开始执行。

尚在控制面排队的单项工作可在原 Post 旁取消，原正文与参与者保留。离线或工作区未就绪时也可取消；其他排队项保持原顺序。

当前工作可在原 Post 旁停止，等待回复修正时也可操作。请求保存后显示停止待确认；节点离线时等待连接。确认 Agent 和工具停止后才继续下一项，已有 Post、文件和会话历史保留，之后提及原名字可接续。

Thread 保存后自动准备独立 worktree，无提及也会准备。节点离线或授权尚未同步时等待，失败原因显示在首 Post 下；修复仓库环境后点击“重试准备”。准备成功后移除反馈，原 Post、草稿和排队工作保留。worktree 基于准备时已提交的 HEAD，后续复用并保留文件改动。

项目填写名称、执行机器上的仓库绝对路径和执行节点。节点留空时使用 CLI 登记的本机默认值；也可填写离线节点 ID。本机项目位于已配置 roots 内时，CLI 自动同步仓库授权。根外、链接越界和绑定其他节点的项目不会被本机自动授权。

注册引擎当前不可用时仍可保存合法配置，页面显示具体原因。引擎基础检查通过只表示节点具备对应启动条件，模型认证与实际工作在后续执行时核实。

在另一个终端停止当前代码目录启动的实例：

```sh
pnpm stop
pnpm stop --addr 127.0.0.1:7802
```

停止命令联系原启动器，等待本次控制面与 tinad 退出，不需要重新构建。已停止时可重复执行，也支持 `pnpm start --no-node` 启动的实例。

```sh
pnpm build     # 构建前端、Go 控制面和 tinad
pnpm demo      # 演示重复邀请、原名接续、交接、发帖修正与取消停止；仓库和数据隔离在 .build
pnpm format    # 格式化 Go、前端、脚本与配置
pnpm test      # Go 与 Node 测试；先 build
pnpm test:browser # 构建后运行 Chrome 中的发帖响应、工作状态与草稿回归
pnpm verify    # 格式、文档、构建、类型检查和离线测试
```

Go/CLI 系统测试位于 `tests/integration/`，由 Node 自动发现。`pnpm verify` 自动构建，默认显示步骤与结果，失败时输出诊断；`pnpm verify --verbose` 显示完整日志。`pnpm run docs:check` 可单独检查文档。GitHub CI 暂停自动触发，保留手动运行；提交前检查见 [AGENTS.md](AGENTS.md)。

浏览器回归通过 `pnpm test:browser` 单独运行，使用隔离仓库、Go fake 和真实 Chrome。脚本自动查找 Windows、macOS 的常见 Chrome 安装位置，以及 Linux PATH 中的 Chrome/Chromium；也可设置 `TINA_CHROME_BIN` 为可执行文件的绝对路径，找不到时明确报错。结果 JSON、进程日志和 375px 截图保存在 `.build/browser-regression-*`，退出前停止本次启动的控制面、tinad 与 Chrome。

默认 `.tina/control-plane.db` 保存用户注册、项目及 Thread/Post，`.tina/tinad.json` 保存节点私有配置，`.tina/tinad.db` 保存底层执行日志；同一格式下重启保留数据。当前只接受新格式，不提供旧库或旧配置升级。`.tina/instances/` 保存启动器私有身份，正常退出后移除。`pnpm clean` 只清理构建产物。

Windows CLI 在 `%LOCALAPPDATA%/Tina/runtime/` 按仓库身份与二进制内容保存运行快照，避免运行镜像继承仓库 Low 完整性标签。启动入口与 tinad 检查实际执行身份，低完整性启动者收到诊断；可以用 `tinad.exe -check-environment` 单独检查。

```sh
pnpm start --addr 127.0.0.1:7802 --db .tina/work.db --work-dir C:/code/my-project
# 只启动控制面，可离线保存注册和显式指定节点的项目
pnpm start --no-node
```

CLI 新配置默认 `autoProjects:true`，仅将既有 roots 内、绑定本机的项目写入 `projects:[{id,repository}]`，不修改用户注册。手动授权时设为 false。roots 约束工作目录，工具仍以操作系统当前用户权限运行。

## 使用真实 dsh

Thread 已验证真实 dsh 的独立注册、多参与者、共享 worktree、最终回复、工作中发帖，以及工具停止后和节点重启后的原生历史接续，验收版本为 `0.2.2-rc.1`。准备可用 profile、认证和持久目录，MSYS2 Bash 示例：

```sh
TINA_ENGINE=dsh \
TINA_DSH_BIN='C:/path/to/node_modules/@deepseek-ai/dsh/lib/bin.js' \
TINA_DSH_HOME='C:/path/to/dsh-sdk-home' \
pnpm start
```

profile、provider、model 默认分别为 sdk-minimal、deepseek-official、deepseek-flash，可通过 `TINA_DSH_PROFILE`、`TINA_DSH_PROVIDER`、`TINA_DSH_MODEL` 覆盖。也可在私有节点配置中填写 `dsh.command` 参数数组。`TINA_ENGINE` 只选择本机启动配置，不改写用户注册；显式 fake 模式不会使用 dsh 启动配置。

启动方式、认证和原生持久目录属于执行环境，用户注册的模型和选项独立保存。认证细节与适配能力见 [tinad 引擎接入](docs/tinad.md#引擎接入)，私有配置和密钥不提交到 Git。
