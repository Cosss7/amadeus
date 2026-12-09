# Amadeus

以 Thread 为核心的人机协作平台。在本机选择一个项目目录，围绕同一条 Thread 发帖并邀请 Agent 工作。每次邀请会建立一个 Thread 中的 Agent（ThreadAgent），之后可提及它在这条 Thread 中的名字来接续会话。项目和 Thread 记录保存在本机。[产品愿景](docs/vision.md) · [领域模型](docs/domain/README.md) · [系统架构](docs/ARCHITECTURE.md)

## 本地运行

准备 **Node.js 24+** 和 **pnpm 12**，并让 `node` 与 `git` 可从 `PATH` 找到。支持 Windows 原生终端、macOS 和 Linux。首次安装依赖需要联网，运行和构建无需本地 C++/Go 编译器。

```sh
pnpm install
pnpm start
```

服务默认运行在 <http://127.0.0.1:7801>

```sh
pnpm stop
pnpm stop --addr 127.0.0.1:7801
```

停止命令按地址联系当前代码目录的启动器，等待本次守护进程退出。已停止时可以重复执行。另一个地址运行的实例独立停止。

### 本机配置与数据

`pnpm start` 先构建前端静态资源，再通过 `amadeus up` 启动单个 TypeScript + Effect v4 本机守护进程，默认读取启动目录下的 `.amadeus/config.yaml`。默认配置文件缺失时使用默认值。可通过 `--config FILE` 指定配置文件，直接运行 `amadeus serve` 也使用同一参数。YAML 覆盖默认值，环境变量覆盖 YAML。YAML 中的相对路径以配置文件所在目录为基准，未知字段会在启动期报错并指出行号。

```yaml
addr: 127.0.0.1:7801
database: projects.db
execution:
  roots:
    - 'C:/code'
```

默认只监听本机环回地址，允许使用启动目录或当前系统用户主目录下的项目。用 `execution.roots` 配置允许范围。配置在启动时读取，修改后重启生效。服务只读配置文件。驱动和工具以运行守护进程的系统用户权限执行。

本机执行器通过 `execution` 设置授权目录、工作区存储根目录（`workspaceRoot`）、并发上限（`maxConcurrent`）和 Git 程序（`gitBin`）。各驱动的启动配置按驱动 ID 放在顶层 `drivers` 下。[驱动配置参考](docs/reference/drivers.md)

数据库使用 Node.js 24 内置 `node:sqlite`（WAL + 排他锁 + 外键约束）。结构变化或从旧版升级时，用 `database` 指定新的开发库文件。

```sh
pnpm start -- --config .amadeus/work.yaml
pnpm build     # 构建 Web 静态资源至 .build/web
pnpm demo      # 使用 .build/demo-* 下的独立仓库和数据进行离线演示
pnpm clean     # 清理前端构建产物
pnpm amadeus --help  # 查看统一 CLI（up / down / serve / demo / post / read-thread）
```

演示使用独立的环回端口、状态目录、Git 仓库和数据库，通过正式 `amadeus up` / `amadeus down` 启停流程，用内置离线 `fake` 驱动发布回复并接续同一个 Agent 的会话。演示数据保存在 `.build/demo-*`。

统一 CLI 入口位于 [apps/cli/src/main.ts](apps/cli/src/main.ts)。前端由 [scripts/build-web.ts](scripts/build-web.ts) 构建到 `.build` 下的临时目录，完成后原子替换 `.build/web` 中的静态资源；构建失败时仍保留上一次成功构建的资源。

## 使用真实 dsh

`pnpm start` 默认使用 `PATH` 中第一个匹配的 dsh 启动入口（Windows 按 `PATHEXT` 顺序查找可启动的 `dsh.exe`/`dsh.cmd` 等，macOS 和 Linux 查找 `dsh`）。启动探测通过后，可在 Agent 设置中选择 `dsh`。Worker 默认使用 `sdk`，也可在注册时选择已发现的自定义 SDK profile。注册界面按实际使用的 dsh profile 提供模型和推理强度。实际执行需要可用的 profile 和认证。[dsh 驱动配置](docs/reference/drivers.md)

需要指定启动入口、profile 或原生历史目录时，在 `.amadeus/config.yaml` 中配置 `drivers.dsh`。

```yaml
drivers:
  dsh:
    command:
      - 'C:/Program Files/nodejs/node.exe'
      - 'C:/path/to/node_modules/@deepseek-ai/dsh/lib/bin.js'
    home: 'C:/path/to/dsh-sdk-home'
    profile: sdk
```

`command` 使用 `node` 加脚本路径时，脚本的相对路径以配置文件所在目录为基准。启动探测检查 Node 和脚本文件。

部署配置中原先指定的 `sdk-minimal` 可改为 `sdk`。已有 Worker 继续使用注册时保存的 profile。

`AMADEUS_DSH_BIN` 可临时指定 JavaScript 入口并覆盖 `command`，服务用 `PATH` 中的 Node.js 执行该入口。`AMADEUS_DSH_PROFILE`、`AMADEUS_DSH_PROVIDER` 和 `AMADEUS_DSH_HOME` 分别覆盖对应字段。`home` 还可从 `DSH_HOME` 读取，默认使用 `~/.dsh`。

## 使用 Codex

`pnpm start` 默认从 `PATH` 查找 `codex` 并使用 `app-server` 参数（Windows 按 `PATHEXT` 顺序查找可启动的 `codex.exe`/`codex.cmd` 等）。需要指定其他入口或参数时，配置 `drivers.codex.command`。Windows 可填 `codex.exe` 或 `codex.cmd` 的完整路径。

```yaml
drivers:
  codex:
    command: [codex, app-server]
```

启动探测通过后，在 Agent 设置中可以将 Codex 用于 Christina，也可以单独注册 Codex Worker。注册时可按 Codex 提供的模型目录选择模型和推理强度。在本机完成 Codex 登录后，通过 `@Christina` 交办项目讨论的协调工作，通过 `@注册名` 邀请对应的 Worker。[Codex 配置与工具](docs/reference/drivers.md#codex)

## 测试与验收

| 入口 | 内容 | 使用时机 |
| --- | --- | --- |
| `pnpm verify` | 格式、文档、TypeScript 类型检查、前端构建和全套离线 Vitest 单元/集成测试 | 常规回归 |
| `pnpm test:browser` | 构建后以 Chrome 和内置 `fake` 驱动验证本机界面协作 | 涉及界面交互时 |
| `pnpm test:real:dsh` | 使用显式配置运行真实 dsh 场景 | 主动按需运行 |

`pnpm verify` 依次执行 `format:check`、`docs:check`、`typecheck`、`build:web` 和 `vitest run`（覆盖 `packages/*/src/**/*.test.ts`、`apps/*/src/**/*.test.ts`、`scripts/**/*.test.ts` 与 `tests/integration/*.test.ts`）。默认显示步骤和结果，失败时输出相关诊断；可用 `pnpm verify --verbose` 查看完整日志。常规回归和离线演示均自动设置 `AMADEUS_DISABLE_DRIVER_DISCOVERY=1` 并剥离终端残留的真实模型变量。可单独运行 `pnpm run docs:check` 检查文档链接与 PRD 规范。GitHub CI 仅保留手动运行。[提交前检查](AGENTS.md#提交前检查)

浏览器回归入口（[scripts/browser-regression.ts](scripts/browser-regression.ts)）从本机启停和创建项目开始，覆盖 Christina 门禁与注册、`dsh` 目录发现与不可用诊断、Thread 生命周期、Post 版本修订、SSE 同步与断线重连、迟到响应与草稿保留、邀请/接续/取消/停止/失败、待答问题排序与重启持久化。脚本查找系统安装的 Chrome/Chromium，也可用 `AMADEUS_CHROME_BIN` 指定可执行文件的绝对路径。结果、日志和 320px/375px 截图保存在 `.build/browser-regression-*`，结束时自动停止所有自启进程。

真实 dsh 验收（[scripts/real-dsh/main.ts](scripts/real-dsh/main.ts)）使用显式提供的本机私有配置。参照 [无凭据示例](tests/fixtures/real-dsh.example.json) 填写可执行命令参数数组、已配置认证的 SDK home、两份 Agent 注册配置以及 Bash 或 PowerShell 7 的绝对路径。

```sh
pnpm test:real:dsh --list
pnpm build
pnpm test:real:dsh --config .amadeus/real-dsh.json --check
pnpm test:real:dsh --config .amadeus/real-dsh.json --scenario posting
```

`--list` 直接查看场景。`--check` 预检配置、路径和已有构建产物，不启动驱动或读取凭据。执行场景前自动构建前端静态资源。可选场景为 `collaboration`（独立注册、共享文件和重启接续）、`posting`（发帖、错误反馈和提问接续）、`stop-resume`（工具退出、文件保留和原名接续）；不指定场景时依次运行三项。

真实场景失败后由使用者决定是否重跑。结果和进程日志保存在 `.build/real-dsh-*`，驱动原生历史保留在显式配置的 home。常规回归和真实模型运行分别报告。
