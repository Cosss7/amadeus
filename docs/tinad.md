# tinad 执行服务

配置或修改节点接入、执行资源、引擎和本机权限时读取本文。系统边界见 [架构入口](architecture.md)；消息定义见 [执行协议](execution-protocol.md)，引擎操作语义见 [适配契约](engine-adapter-contract.md)。

tinad 执行已授权的 Agent 请求，管理本机资源与执行事实，不持有项目业务库。Router 和 Worker 使用相同的接入方式。

## 内部结构

```mermaid
flowchart TB
  LINK["控制面连接<br/>注册、命令、回传与对账"] <--> M["执行与会话管理"]
  M <--> J[("命令账本与待回传事实")]
  M --> REG["引擎定义与工厂注册表"]
  REG --> F["fake 适配模块"]
  REG --> D["dsh 适配模块"]
  REG -. "按需扩展" .-> X["其他协议模块或外置 SDK 宿主"]
  D --> PROC["公共进程监管<br/>启动、退出观察、进程树清理"]
  D <-->|"原生 stdio 协议"| DSH["dsh 引擎进程"]
  PROC --> DSH
```

连接层接收控制面的执行命令，并回传带稳定身份的事实。执行管理检查本机授权与容量，选择会话实例并记录命令；注册表按引擎类型选择工厂，公共进程监管负责 tinad 持有的进程与工具工作负载。

工厂、会话和原生句柄的职责及复用规则见 [适配契约的注册与复用](engine-adapter-contract.md#2-注册与复用)。

## 本机授权与配置

配置包含 nodeId、name、url（ws/wss 执行端点）、私有 token、database、maxConcurrent、roots，以及本机允许的 agents（id/projectId/role/engineId）。token 只用于本机私有配置与握手 Authorization 头，不进入注册消息或普通日志。

请求中的工作目录经真实路径解析后，必须处于 roots 内；Agent、项目及引擎绑定必须匹配本机清单。roots 限制工作目录选择，工具进程仍以当前操作系统用户身份运行。

控制面保存 Agent 的项目角色和执行绑定，本机配置保存机器所有者授予的执行权限。注册时两者必须匹配，登记流程见 [控制面身份登记](control-plane.md#节点身份与执行绑定)。

```json
{
  "nodeId": "server-1", "name": "Server Worker",
  "url": "ws://CONTROL_HOST:7801/ws/tinad",
  "token": "REPLACE_WITH_PRIVATE_RANDOM_TOKEN_32_CHARS_OR_LONGER",
  "database": "/var/lib/tina/tinad.db", "maxConcurrent": 2,
  "roots": ["/srv/work"],
  "agents": [{"id": "worker-proj-website", "projectId": "proj-website", "role": "worker", "engineId": "fake"}]
}
```

roots 和 agents 的文件变更会热更新并重新注册，已授权活动继续执行；身份、连接或引擎启动配置变化需要重启。CLI 的 autoProjects 选项负责同步本机项目授权，其使用方式见 [本地运行](../README.md#本地运行)。独立 tinad 按明确配置的清单接收请求。

Windows CLI 从 `.build` 读取构建产物，在 `%LOCALAPPDATA%/Tina/runtime/` 按规范化仓库身份和二进制内容哈希生成运行快照。通过新文件写入程序字节，避免将仓库继承的 Low 完整性标签复制到运行镜像；已有快照在运行前核对文件类型与内容哈希。CLI 检查启动者完整性，并用快照中的 tinad 检查实际执行身份，然后启动控制面和节点。非 Windows 保留原构建路径。

`tinad -check-environment` 仅检查操作系统执行身份，不读取私有配置或创建引擎；Windows 低完整性返回明确错误。直接启动带真实 dsh 配置的 tinad 时也进行检查。上述检查不修改令牌或仓库权限。

## 持久执行与连接恢复

执行数据库与控制面库独立，以 TINJ application_id 标识归属，保存 command 与 outbox 两类记录。独占文件锁防止多个 tinad 同时拥有同一份日志。

命令身份在创建会话或提交输入之前持久登记。outbox 中的消息保留稳定 ID，控制面持久确认后才删除；命令账本继续保留，用于后续去重。线协议的重复投递及确认规则见 [执行协议](execution-protocol.md#5-重复断连与恢复规则)。

连接的生命周期独立于引擎活动：断连时暂存执行事实，重连后补传。服务重启后，缺少终态的旧命令记录为 unknown，并保留待核查容量；对账机制见 [重复、断连与恢复规则](execution-protocol.md#5-重复断连与恢复规则)。

引擎原生转录留在引擎自己的持久目录，执行数据库只维护命令与事实关联。恢复会话使用原生句柄，身份与生命周期见 [适配契约](engine-adapter-contract.md#3-身份与持久句柄)。

## 任务工作区与交付

带 workspace 的 Worker 派发以 config.cwd 指定已授权 Git 仓库根目录。tinad 在执行账本中先保存工作区资源，再在仓库 `.tina/worktrees/` 下按项目和任务的稳定散列创建 detached worktree，记录初始 HEAD。资源记录和实际目录、Git 公共目录均须匹配；缺失或被重定向的旧工作区明确拒绝，不覆盖既有文件。

每次 Run 使用独立 `.tina/deliveries/` 子目录保存输出，实际 worktree 和输出目录追加到引擎输入。后续重做使用同一个 worktree，可在新会话继续，也可按原生能力恢复。任务工作区与未确认执行的容量约束独立于进程是否仍在线。

依赖准备属于 Worker 在实际工作区中的按需执行步骤。Router 的建议随任务背景进入输入，Worker 结合仓库已有约定和验证需要决定复用或安装，准备与验证工具进程沿用同一监管与事实回传路径。tinad 不为每个 worktree 固定运行包安装命令，不要求专用项目配置；各任务保留自己的安装布局，本地源码链接必须指向本工作区，可使用包管理器共享缓存。

引擎及工具清理确认后，tinad 使用临时 Git index 收集相对初始 HEAD 的累计 diff，包含新增、删除、已提交与未提交改动，不改变执行者原 index。`.tina` 输出目录不进入补丁。仅收集本次输出目录中的普通 UTF-8 txt/log/md/json、PNG/JPEG；拒绝链接和错误图片类型。diff 与文件合计不超过 2 MiB、最多 16 个文件，采集问题以 Delivery.diagnostic 明示。

Delivery 作为执行事实与原始模型 output 分开，保存在命令与 outbox 中，随 Result 可靠回传。repository 保留原 dispatch.config.cwd 标识供控制面对照，cwd 记录实际任务目录；本机路径授权和 Git 归属按规范化路径验证。无法确认停止时保留交付不完整诊断，既不采集稳定快照，也不解锁未知执行。

Git 可执行文件可通过本机 `TINA_GIT_BIN` 绝对路径指定。Windows 默认优先使用标准 Git for Windows 的 `Git/cmd/git.exe`，否则从 PATH 查找；Git 命令以独立参数执行。

## 停止与资源管理

取消命令独立登记，并指向确切的活动和执行实例。构造会话期间收到取消会阻止后续提交输入；取消回执在目标活动结果持久保存后返回。停止证据及终态竞争遵循 [接受、终态与取消](execution-protocol.md#4-接受终态与取消)。

退出时先停止本机活动、持久保存结果，在控制面连接仍可用时最多补传 3 秒；未确认的数据保留到重连。CLI 通过私有配置的 stopping 标志触发这一关闭流程。

CLI up 为每次启动保存 `.tina/instances/` 下的私有实例身份和本机控制通道。其他终端的 `tina down --addr HOST:PORT`（仓库内为 `pnpm stop --addr HOST:PORT`）按当前代码目录和地址定位，经鉴权请求原启动器执行停止流程；默认地址为 127.0.0.1:7801，`pnpm stop` 使用该默认值。启动器等待其所持有的 tinad 退出，再停止控制面；`--no-node` 只关闭其控制面。命令确认进程退出后才报告完成，不依赖进程名称或重新猜测 node-config 路径。

实例记录的回收、发布与删除按地址互斥。若进程在修改记录时异常中断并留下锁，命令会给出锁路径并报错；确认没有启动器在修改记录后，手工移除该锁再重试。

支持 turn 取消的会话可在中断后保留有限数量的空闲实例，后续输入继续使用原实例。配置变化或空闲实例释放后，使用原生句柄恢复。关闭运行时与删除历史的区别见 [适配契约](engine-adapter-contract.md#6-取消与资源释放)。

公共进程监管在 Windows 上先挂起创建引擎，加入带 kill-on-close 的 Job Object 后再恢复执行，使工具后代从启动起处于同一受管范围。停止后分别观察根进程与 Job 的活跃进程数。Unix 使用独立进程组并观察组退出。

## 引擎接入

### fake

fake 提供可人工控制的会话和 scripted 演示模式。每个会话独立维护状态，支持 turn 中断和同一 Driver 内的原生句柄恢复；新 Driver 不持有旧的内存历史。fake 没有 OS 子进程，对应进程证据为 not_applicable。

### dsh

dsh 适配模块直接驱动原生 stdio JSON-RPC，每个会话使用独立引擎进程。本机配置的 dsh.command 是可执行文件与独立参数数组，可设置 profile/provider/model/home；控制面请求不能替换可执行文件或凭据。

原生事件确认会话后，适配器发布真实句柄。恢复调用 session/resume，同时核对原持久目录与工作目录。初始化时使用缺少必要参数的请求检查方法是否存在，该请求不创建会话或发送输入：0.2.0-rc.2 缺少该方法，句柄记录 resume=false；0.2.2-rc.1 提供该方法。

dsh 适配器发布 process 取消能力：先尝试原生 shutdown，再用公共进程监管确认引擎及工具退出。历史保留，运行实例被释放，续跑需要恢复原生会话。交互回复等操作按会话实际能力开放。

sdk-minimal profile 的凭据服务与会话压缩配置由本机 dsh 管理。需要读取 DSH_HOME/.credentials.yaml 时，在对应 profile 的 cordis.patch.yml 配置 `@deepseek-ai/dsh-credentials-local`，或使用原生支持的环境变量认证。持久目录中的历史压缩格式需要与 profile 匹配。启动环境变量和配置示例见 [使用真实 dsh](../README.md#使用真实-dsh)。
