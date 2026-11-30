# Amadeus

以 Thread 为核心的人机协作平台。在本机选择一个项目目录，围绕同一条 Thread 发帖并邀请 Agent 工作。每次邀请会建立一个 Thread 中的 Agent（ThreadAgent），之后可提及它在这条 Thread 中的名字来接续会话。项目和 Thread 记录保存在本机。[产品愿景](docs/vision.md) · [领域模型](docs/domain/README.md)

## 本地运行

准备 Node.js 24+、pnpm 12 和 Go 1.27+，并让 Go、Node.js 可从 PATH 找到。支持 Windows 原生终端、macOS 和 Linux。首次安装依赖需要联网。

```sh
pnpm install
pnpm start
```

服务默认运行在 <http://127.0.0.1:7801>

```sh
pnpm stop
pnpm stop --addr 127.0.0.1:7801
```

停止命令按地址联系当前代码目录的启动器，等待本次 `amadeusd` 退出。已停止时可以重复执行。另一个地址运行的实例独立停止。

### 本机配置与数据

`pnpm start` 启动一个 `amadeusd` 服务进程。配置默认从 `.amadeus/config.yaml` 读取，未创建文件时使用默认值。可通过 `--config FILE` 指定文件。设置按默认值、YAML、环境变量、显式命令行参数的顺序覆盖。YAML 中的相对路径以文件所在目录为基准。

```yaml
addr: 127.0.0.1:7801
database: projects.db
execution:
  roots:
    - 'C:/code'
```

默认只监听本机环回地址，允许使用启动目录或当前系统用户主目录下的项目。可用 `execution.roots` 配置允许范围，或用 `--work-dir DIR` 为本次启动指定单个目录。配置在启动时读取，修改后重启生效。服务只读配置文件。引擎和工具以运行 `amadeusd` 的系统用户权限执行。

本机执行器通过 `execution` 设置授权目录、并发上限和 Git 程序。各引擎的启动配置按引擎 ID 放在顶层 `engines` 下。[引擎配置参考](docs/reference/engines.md)

从保存节点记录的开发库更新时，用 `database` 或 `--db` 指定新的开发库文件。

```sh
pnpm start --addr 127.0.0.1:7802 --db .amadeus/work.db --work-dir C:/code/my-project
pnpm build     # 构建嵌入 Web 界面的 amadeusd
pnpm demo      # 使用 .build 下的独立仓库和数据进行离线演示
pnpm clean     # 清理构建产物
```

演示使用独立的环回端口、Git 仓库和数据库，通过正式启动和停止流程，用离线 fake 引擎发布回复并接续同一个 Agent 的会话。演示数据保存在 `.build/demo-*`。

Windows 启动器将构建产物复制到 `%LOCALAPPDATA%/Amadeus/runtime/`，按仓库和二进制内容保存运行镜像。启动器和 amadeusd 都检查实际执行身份，低完整性启动者会收到诊断。可以使用 `amadeusd.exe -check-environment` 单独检查。 [Windows 运行镜像的实现](apps/cli/src/runtime.ts)

前端先构建到 `.build` 下的临时目录，完成后替换 `services/amadeusd/web` 中的嵌入资源。构建失败时仍可使用上一次成功构建的资源。

## 使用真实 dsh

`pnpm start` 默认使用 `PATH` 中第一个匹配的 dsh 启动入口，Windows 查找 `dsh.exe`，macOS 和 Linux 查找 `dsh`。启动探测通过后，可在 Agent 设置中选择 dsh。Worker 默认使用 `sdk`，也可在注册时选择已发现的自定义 SDK profile。注册界面按实际使用的 dsh profile 提供模型和推理强度。实际执行需要可用的 profile 和认证。 [dsh 引擎配置](docs/reference/engines.md)

需要指定启动入口、profile 或原生历史目录时，在 `.amadeus/config.yaml` 中配置 `engines.dsh`。

```yaml
engines:
  dsh:
    command:
      - 'C:/Program Files/nodejs/node.exe'
      - 'C:/path/to/node_modules/@deepseek-ai/dsh/lib/bin.js'
    home: 'C:/path/to/dsh-sdk-home'
    profile: sdk
```

`command` 使用 `node` 加脚本路径时，脚本的相对路径以配置文件所在目录为基准。启动探测检查 Node 和脚本文件。

部署配置中原先指定的 `sdk-minimal` 可改为 `sdk`。已有 Worker 继续使用注册时保存的 profile。

`AMADEUS_DSH_BIN` 可临时指定 JavaScript 入口并覆盖 `command`，CLI 用当前 Node.js 执行该入口。`AMADEUS_DSH_PROFILE`、`AMADEUS_DSH_PROVIDER` 和 `AMADEUS_DSH_HOME` 分别覆盖对应字段。`home` 还可从 `DSH_HOME` 读取，默认使用 `~/.dsh`。

## 使用 Codex

`pnpm start` 默认从 `PATH` 查找 `codex` 并使用 `app-server` 参数。需要指定其他入口或参数时，配置 `engines.codex.command`。Windows 可填 `codex.exe` 的完整路径。

```yaml
engines:
  codex:
    command: [codex, app-server]
```

启动探测通过后，在 Agent 设置中可以将 Codex 用于 Christina，也可以单独注册 Codex Worker。注册时可按 Codex 提供的模型目录选择模型和推理强度。在本机完成 Codex 登录后，通过 `@Christina` 交办项目讨论的协调工作，通过 `@注册名` 邀请对应的 Worker。[Codex 配置与工具](docs/reference/engines.md#codex)

## 测试与验收

| 入口 | 内容 | 使用时机 |
| --- | --- | --- |
| `pnpm verify` | 格式、文档、构建、类型、Go/协议和离线系统回归 | 常规回归 |
| `pnpm test:browser` | 构建后以 Chrome 和 fake 引擎验证本机界面协作 | 涉及界面交互时 |
| `pnpm test:real:dsh` | 使用显式配置运行真实 dsh 场景 | 主动按需运行 |

`pnpm verify` 自动构建，与手工 Go 和 Node 测试共用执行入口。默认显示步骤和结果，测试失败时输出相关诊断。可用 `pnpm verify --verbose` 查看完整日志。单独执行 Go 与 Node 回归前，先运行 `pnpm build`。Go 测试从仓库根模块发现各包，系统测试位于 `tests/integration/`。常规回归和离线演示关闭引擎自动发现，隔离终端残留的真实模型配置。可单独运行 `pnpm run docs:check` 检查文档。GitHub CI 仅保留手动运行。 [提交前检查](AGENTS.md#提交前检查)

浏览器入口从本机启动和创建项目开始，覆盖 Thread 邀请、正式回复、首页待处理、原名接续、草稿、迟到响应、失败、取消和停止。脚本查找系统安装的 Chrome/Chromium，也可用 `AMADEUS_CHROME_BIN` 指定可执行文件的绝对路径。结果、日志和 320px/375px 截图保存在 `.build/browser-regression-*`，结束时停止自启进程。

真实 dsh 验收使用显式提供的本机私有配置。参照 [无凭据示例](tests/fixtures/real-dsh.example.json) 填写可执行命令参数数组、已配置认证的 SDK home、两份 Agent 注册配置以及 Bash 或 PowerShell 7 的绝对路径。

```sh
pnpm test:real:dsh --list
pnpm build
pnpm test:real:dsh --config .amadeus/real-dsh.json --check
pnpm test:real:dsh --config .amadeus/real-dsh.json --scenario posting
```

`--list` 直接查看场景。`--check` 预检配置、路径和已有构建产物。执行场景时先构建服务。可选场景为 collaboration（独立注册、共享文件和重启接续）、posting（发帖、错误反馈和提问接续）、stop-resume（工具退出、文件保留和原名接续）。不指定场景时运行三项。

真实场景失败后由使用者决定是否重跑。结果和进程日志保存在 `.build/real-dsh-*`，引擎原生历史保留在显式配置的 home。常规回归和真实模型运行分别报告。
