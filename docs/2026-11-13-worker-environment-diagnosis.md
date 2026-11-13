# Worker 执行环境诊断

本次诊断服务于 [Worker 执行环境准备与验证](prd/implemented/2026-11-13-worker-execution-environment.md)。已定位两项独立问题：仓库根目录上的 Windows Low 完整性标签被本机构建产物继承，使这些镜像及其子进程以 Low 运行；旧任务 worktree 缺少实际消费包所需的 workspace 依赖链接。随后完成运行镜像修复和按任务准备依赖的行为调整，两条真实验收均通过，结果见下文。

## 对比方法与结果

在上轮真实任务的同一个 worktree 内运行同一份 Node 探针，检查可执行路径、必要环境项、进程身份、MSYS2 启动、缓存写入和项目包导入。写入检查只创建独有的小文件并清理，不修改目录权限或现有内容。

Go 启动器分别使用普通 `exec.Command` 和生产代码中的 [process.Start](../services/tinad/internal/process/process.go)，以区分普通子进程启动与 Job Object 监管。dsh 对比通过已安装 SDK 的真实工具执行器调用持久 pwsh 终端，经过相同的 BashTerminalBackend、LocalSubprocessRuntime 和 node-pty/ConPTY 路径，没有提交模型输入。

| 执行路径 | 观测完整性 | MSYS2 Bash / Git | 默认缓存与临时目录写入 |
|---|---|---|---|
| 普通终端直接运行 Node 探针 | Medium | 成功 | 成功 |
| Go 普通子进程运行探针 | Low | 失败 | 失败 |
| Go 受管子进程运行探针 | Low | 失败 | 失败 |
| Node 直接启动 dsh 工具链 | Medium | 成功 | 成功 |
| Go 受管进程启动 dsh 工具链 | Low | 失败 | 失败 |

前三组的白名单环境项完全相同。两组 dsh 的实际解析策略均为 `danger-full-access`。Git for Windows 的原生 Git 在五组中都能读取工作区；MSYS2 Git 与 Bash 在 Low 路径下的 stderr 记录 `NtCreateDirectoryObject` 返回 `0xC0000022`，进程退出码为 `0xC0000142`，两者不能混作同一个错误码。

无法写入的默认位置为 MSYS2 临时目录、Go 构建缓存、Go 模块缓存和 pnpm operation-lock 目录。相同位置在 Medium 路径中可写。

## 已定位的原因

### 本机可执行文件继承了 Low 完整性标签

只读查询得到以下证据：

1. 仓库根目录具有显式 `Mandatory Label\Low Mandatory Level:(OI)(CI)(NW)`，其父目录没有该显式标签。
2. `.build`、`control-plane.exe`、`tinad.exe` 和诊断启动器均继承了 Low 标签；安装在仓库之外的 Node、Go 可执行文件没有该显式低标签。
3. 诊断时的控制面和 tinad 进程完整性为 `S-1-16-4096`（Low），它们的 Node 父进程为 `S-1-16-8192`（Medium）。用户 SID 相同，令牌的 restricted 标志均为 false。
4. 发生写入失败的默认缓存和临时目录没有显式完整性标签。

[微软 Mandatory Integrity Control 文档](https://learn.microsoft.com/en-us/windows/win32/secauthz/mandatory-integrity-control)说明，启动进程的完整性取用户与可执行文件完整性的较低者；无标签对象按 Medium 处理，Low 进程不能向 Medium 对象写入，即使普通访问权限允许。

文件标签、进程令牌和受控对比结果共同定位了这次权限下降：从仓库构建出的低标签镜像启动后以 Low 运行，并影响其子进程。差异在 dsh 和 Job Object 之前已经出现；[dsh 适配器](../services/tinad/internal/engine/dsh/dsh.go)继承启动环境，[Windows 进程监管](../services/tinad/internal/process/process_windows.go)设置生命周期约束，这两处没有显式修改令牌完整性。

仓库标签由谁、何时设置，现有证据无法确定。本次没有更改 ACL、完整性标签、全局配置或现有服务的启动位置。

### worktree 缺少项目依赖准备

最初五组探针都曾从 worktree 根目录导入 `@tina/engine-port` 并得到 `ERR_MODULE_NOT_FOUND`。根 package.json 没有声明该依赖，因此这不是有效的依赖就绪判据；该失败在正确安装后也可能出现，不能用它证明缺少依赖。

补查以声明了该依赖的 `packages/engine-fake`、`packages/node-runtime` 为上下文：旧任务 worktree 两处均解析失败，缺少对应 node_modules 链接及根 `.modules.yaml`；新验收 worktree 安装后，两处均解析到自身的 `packages/engine-port/src/index.ts`。独立结果保存在 `workspace-dependencies.json`。

[工作区代码](../services/tinad/internal/workspace/workspace.go)建立并核对 Git worktree；[运行时准备流程](../services/tinad/internal/runtime/runtime.go)设置执行目录、输出目录和任务说明。任务进入自己的工作区后，由 Worker 结合验证需要检查和准备依赖。

## 实现与验收

[Windows CLI 运行快照](../apps/cli/src/runtime.ts)在 `%LOCALAPPDATA%/Tina/runtime/` 按仓库与内容哈希新写程序字节，再运行控制面和 tinad。相同二进制字节从该目录启动后，受管探针观测为 Medium，MSYS2 和默认缓存写入恢复。仓库 Low 标签保留。启动者与 tinad 检查实际执行身份，Low 情况给出明确诊断。

任务准备采用 Router 建议、Worker 现场判断的分工：[提示词](../services/control-plane/internal/project/outcome.go)要求 Router 在已有拆任务阶段给出准备与验证建议，Worker 读取仓库现有约定，在实际 worktree 中按任务需要准备或复用依赖。各 worktree 保留独立依赖布局并复用包缓存，仓库无需额外的必填 Tina 配置。

真实验收使用隔离数据库和端口，经过 Router 计划、批准、Worker 执行和交付采集：

- 无 package.json、无 Tina 配置的纯文档仓库：Worker 以 3 次工具调用完成修改和文本验证，没有安装依赖或创建 node_modules，报告 done。
- Tina 新 worktree：Worker 自行运行 `pnpm install --frozen-lockfile`，73 个包全部复用、下载 0、耗时约 1.9 秒；两个消费包均解析到本 worktree 的 engine-port。随后真实执行 `make format`、完整 `make verify`，Go 全通过，Node 38/38，原始日志保留退出码 0，报告 done。

Tina 验收 worktree 基于 `main@49cf075`，本轮实现的离线检查另在开发工作区通过全部 Go 测试及 40 项 Node 测试，1 项非 Windows 用例在 Windows 跳过。两类检查的版本与来源分别保留。

## 诊断材料与核查

本机材料保存在 Git 忽略目录 `.build/worker-environment-diagnostics/`：

- `probe.mjs`、`launch-dsh-probes.mjs`、`dsh-tool-probe.mjs`：共享探针、dsh 对比启动器和工具调用入口。
- `host.json`、`plain.json`、`managed.json`、`dsh-host.json`、`dsh-managed.json`：五组实际结果；dsh 同名 `.tool.json` 保存工具结果与生效策略。
- `windows-tokens.json`、`windows-file-labels.json`、`windows-parent-cache-labels.json`、`windows-observations.json`：进程令牌、文件标签、目录与启动链证据。
- `matrix.json`、`workspace-dependencies.json`：权限对比与消费包依赖检查；Go 诊断启动器源码位于 `services/tinad/.build/environment-probe/main.go`。
- `staging-experiment.json`、`staged-managed.json`、`runtime-preflight-result.json`：相同程序字节在正常用户目录运行及 Low 身份拒绝的结果。

真实任务材料保存在 `.build/worker-environment-acceptance-1794568136066/`，包含两项计划、原始执行事实、工具结果、diff、validation.txt 和安装与验证日志。隔离 CLI 正常退出 0，7801 保存项目已通过新启动入口恢复。

最终两组 dsh 探针均以 0 退出，受管路径确认 `root=exited`、`workload=exited`。首次诊断入口因保留 stdin 句柄而未自行退出，修正入口收尾后复验通过。写入探针文件均已清理。现有任务工作区仍仅有此前的 CSS 修改；7801 服务仍可访问，节点保持就绪。
