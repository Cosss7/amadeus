# Amadeus

以 Thread 为核心的人机协作平台。产品目标和用户故事见 [产品愿景](docs/vision.md)，当前结构见 [架构入口](docs/architecture/architecture.md)。

当前可以创建关联项目的 Thread、发布 Post，并通过提及邀请参与者或接续原会话。Thread 在执行节点上准备独立工作区，在目录和引擎就绪后执行。正常最终回复自动成为参与者的 Post，提及校验失败时反馈原会话继续修正。

Agent 也能在工作中通过发帖工具发布进展、问题或交接，校验错误直接返回当前工具调用供其修正。问题用普通正文提出；Agent 正常结束本轮后让其他排队工作继续，你通过原参与者名字回答即可接续原会话。

## 本地运行

准备 Node.js 24+、pnpm 12 和 Go 1.24+，并让 Go、Node.js 可从 PATH 找到。支持 Windows 原生终端、macOS 和 Linux。首次下载依赖需要联网：

```sh
pnpm install
go -C services/control-plane mod download
go -C services/amadeusd mod download
pnpm start
```

在控制面所在机器的另一个终端开通账号。命令成功时输出登录名、用户 ID 和随机密码。

```sh
pnpm amadeus account create --login alice --display-name Alice
```

启动实例时如果指定了 `--config` 或 `--db`，开户命令使用相同参数。打开 <http://127.0.0.1:7801>，用生成的密码登录。先到“项目”创建项目，再从 Thread 入口填写标题、所属项目和首条 Post。创建后可以从列表或直接链接重新进入，继续补充背景。正文支持段落、列表和代码块。

项目创建者自动成为成员，可以在项目页按登录名添加成员。成员共享项目 Thread 和回复。实例管理员可以在控制面主机上使用 `pnpm amadeus project member add|remove --project-id ID --login LOGIN` 管理成员。 [项目成员与权限](docs/architecture/control-plane/project-node-binding.md#项目成员)

注册 Agent 时选择自己的节点。注册入口支持默认名 dsh，也可以用 helper 注册另一份独立配置。模型与引擎选项可选，保存后只提供查看。首 Post 和回复的“插入 @”入口分别列出注册 Agent 与当前 Thread 参与者：提及注册名邀请新参与者，提及参与者名继续原绑定。

每条 Post 最多一个实际提及，多个或未知目标会明确报错并保留输入；邮箱、代码中的普通 `@` 可以保留。触发 Post 下显示实际参与者名字及等待、处理、失败或待核实反馈，刷新或重启后绑定不变。最终回复修正期间继续显示处理；发布成功且执行资源释放后移除提示，队列中的下一项开始执行。

尚在控制面排队的单项工作可在原 Post 旁取消，原正文与参与者保留。离线或工作区未就绪时也可取消；其他排队项保持原顺序。

当前工作可在原 Post 旁停止，等待回复修正时也可操作。请求保存后显示停止待确认；节点离线时等待连接。确认 Agent 和工具停止后才继续下一项，已有 Post、文件和会话历史保留，之后提及原名字可接续。

Thread 第一次在某个节点发起 Agent 工作时，节点在项目工作目录下准备独立工作区。Git 项目使用基于当前 HEAD 的 worktree，普通目录使用以 Thread ID 命名的子目录。同一 Thread 在同一节点上的后续工作复用该目录。节点离线或目录未就绪时，工作等待，Thread 仍可继续讨论。同一 Thread 一次执行一项工作，在线节点可以先处理已就绪的工作。准备失败时可在首 Post 下查看原因并重试。

在要执行工作的电脑上登录 Web，打开「节点」，填写名称并下载配置。用构建产物 `amadeusd -config FILE` 在该电脑启动节点。如果节点与控制面同机，可将下载文件中的 `node` 配置并入部署 YAML，再由 `pnpm start` 托管启动。 [节点配置与授权](docs/architecture/amadeusd/configuration.md#节点配置与授权)

项目可以只填名称，也可以保存共享的远程仓库地址。创建项目时和之后都可以为自己的节点配置工作目录。留空时，节点在首个允许目录下按项目名分配工作目录。填写远程地址后，选定节点会克隆仓库，也可以指定并复用已有本地仓库。只有一个本人节点时，创建带远程地址的项目会默认在该节点准备仓库。其他项目成员可在自己的节点独立配置工作目录。

注册引擎当前不可用时仍可保存合法配置，页面显示具体原因。引擎基础检查通过只表示节点具备对应启动条件，模型认证与实际工作在后续执行时核实。

在另一个终端停止当前代码目录启动的实例：

```sh
pnpm stop
pnpm stop --addr 127.0.0.1:7802
```

停止命令联系原启动器，等待本次控制面与 amadeusd 退出，不需要重新构建。已停止时可重复执行，也支持 `pnpm start --no-node` 启动的实例。

```sh
pnpm build     # 构建前端、Go 控制面和 amadeusd
pnpm demo      # 演示重复邀请、原名接续、交接、发帖修正与取消停止；仓库和数据隔离在 .build
pnpm format    # 格式化 Go、前端、脚本与配置
```

长期设置放在 `.amadeus/config.yaml`，也可用 `pnpm start --config FILE` 指定。配置按默认值、YAML、环境变量、显式命令行参数依次按字段覆盖。YAML 中的相对路径以文件所在目录为基准。省略文件即可用默认配置启动 fake。

默认 `.amadeus/control-plane.db` 保存账号、登录会话、个人节点、Agent 注册、项目及 Thread/Post。开发期数据库结构变化时，使用 `--db` 指向新路径启动并开通账号。节点执行账本由 `node.database` 指定，节点重启时复用部署 YAML 中的身份和凭据。`.amadeus/instances/` 保存本次启动器的私有记录，正常退出后移除。`pnpm clean` 只清理构建产物。

Windows CLI 在 `%LOCALAPPDATA%/Amadeus/runtime/` 按仓库身份与二进制内容保存运行快照，避免运行镜像继承仓库 Low 完整性标签。启动入口与 amadeusd 检查实际执行身份，低完整性启动者收到诊断；可以用 `amadeusd.exe -check-environment` 单独检查。

```sh
pnpm start --addr 127.0.0.1:7802 --db .amadeus/work.db --node-db .amadeus/work-node.db --work-dir C:/code/my-project
# 只启动控制面，节点重连后继续准备目录和执行
pnpm start --no-node
```

节点按 YAML 中的 `node.roots` 检查项目工作目录。启动参数 `--work-dir` 可以为托管节点指定单个允许目录。工具以运行节点的系统用户权限执行。独立部署用法见 [节点配置与授权](docs/architecture/amadeusd/configuration.md#节点配置与授权)。

## 使用真实 dsh

Thread 已验证真实 dsh 的独立注册、多参与者、共享 worktree、最终回复、工作中发帖，以及工具停止后和节点重启后的原生历史接续，验收版本为 `0.2.2-rc.1`。准备可用的 profile、认证和持久目录，在 `.amadeus/config.yaml` 中填写以下节点设置，再运行 `pnpm start`。

```yaml
node:
  engine: dsh
  dsh:
    command:
      - 'C:/Program Files/nodejs/node.exe'
      - 'C:/path/to/node_modules/@deepseek-ai/dsh/lib/bin.js'
    home: 'C:/path/to/dsh-sdk-home'
    profile: sdk-minimal
```

`AMADEUS_DSH_BIN` 可临时指定 JavaScript 入口，CLI 用当前 Node.js 执行该入口。`AMADEUS_DSH_PROFILE`、`AMADEUS_DSH_PROVIDER`、`AMADEUS_DSH_MODEL` 和 `AMADEUS_DSH_HOME` 分别覆盖对应字段。`home` 还可从 `DSH_HOME` 读取，默认使用 `~/.dsh`。`pnpm start --engine fake` 可临时以 fake 模式启动。

启动方式、认证和原生持久目录属于执行环境，用户注册的模型和选项独立保存。认证细节与适配能力见 [dsh 接入](docs/architecture/amadeusd/engines.md#dsh)，私有配置和密钥不提交到 Git。

## 测试与验收

| 入口 | 内容 | 使用时机 |
| --- | --- | --- |
| `pnpm verify` | 格式、文档、构建、类型、Go/协议和离线系统回归 | 常规回归，不调用真实模型 |
| `pnpm test:browser` | 构建后以 Chrome + Go fake 验证界面协作 | 涉及界面交互时，不调用真实模型 |
| `pnpm test:real:dsh` | 构建后通过独立配置运行真实 dsh 端到端验收 | 主动按需运行，不是每次验收的前置条件 |

`pnpm verify` 自动构建，默认显示步骤与结果，失败时输出诊断；`pnpm verify --verbose` 显示完整日志。`pnpm test` 单独执行 Go 与 Node 回归时需先 build，Go/CLI 系统测试位于 `tests/integration/`。常规 verify、test:go 和 test:node 的子进程会移除真实验收环境开关并默认使用 fake，避免终端残留的 dsh 配置误触发真实模型。`pnpm run docs:check` 可单独检查文档。GitHub CI 暂停自动触发，保留手动运行；提交前检查见 [AGENTS.md](AGENTS.md)。

浏览器入口覆盖两个独立会话的登录、退出和失效，保留迟到发帖响应与草稿回归，并覆盖创建/邀请/原名接续、正式回复和列表更新、非法输入拒绝、等待原因、失败、取消和停止。脚本自动查找 Windows、macOS 的常见 Chrome 安装位置，以及 Linux PATH 中的 Chrome/Chromium；也可设置 `AMADEUS_CHROME_BIN` 为可执行文件的绝对路径。结果 JSON、进程日志和 320px/375px 截图保存在 `.build/browser-regression-*`，结束时停止全部自启进程。

真实 dsh 验收以 [无凭据示例](tests/fixtures/real-dsh.example.json) 建立本机私有配置，例如 `.amadeus/real-dsh.json`。填写可执行命令参数数组、已配置 profile/认证的 SDK home、两份不同的注册配置，以及本机 Bash 或 PowerShell 7 的绝对路径。该配置必须通过命令显式提供。

```sh
pnpm test:real:dsh --list
pnpm test:real:dsh --config .amadeus/real-dsh.json --check
# 主动执行选中的真实模型场景
pnpm test:real:dsh --config .amadeus/real-dsh.json --scenario posting
```

`--list` 查看场景，`--check` 只预检配置、路径和构建产物，不启动引擎。可选择 collaboration（独立配置、共享文件及重启恢复）、posting（真实发帖 CLI、错误反馈及提问接续）、stop-resume（受管工具退出、文件保留及原名恢复）；不指定场景时执行三项。预计工作输入分别为 5、2、2 次，工具回合可能产生更多模型 API 请求，二者不等同。

真实场景失败后不自动重跑。结果、进程日志和本次原生证据保存在 `.build/real-dsh-*`，SDK 原生历史留在显式配置的 home；测试不复制认证或历史目录。普通回归通过与本次是否执行真实模型验收分别报告。
