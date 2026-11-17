# amadeusd 执行服务

配置或修改节点接入、执行资源、引擎和本机权限时读取本文。系统边界见 [架构入口](architecture.md)；消息定义见 [执行协议](execution-protocol.md)，引擎操作语义见 [适配契约](engine-adapter-contract.md)。

amadeusd 管理本机引擎、项目仓库授权与执行资源，不持有项目业务库。当前控制面已接通 Thread/Post、工作区、派发、会话绑定、执行事实持久确认、断线重启核实、最终回复、活动发帖及当前工作停止。发布校验修正沿用原生句柄，以原 Work 下的新 Run/Activity 提交；停止请求绑定原活动，恢复连接后继续处理原命令。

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

连接层实现登记、心跳、工作区准备、派发与事实回传。执行管理检查本机授权与容量，选择会话实例并记录命令；注册表按引擎类型选择工厂，公共进程监管负责 amadeusd 持有的进程与工具工作负载。

工厂、会话和原生句柄的职责及复用规则见 [适配契约的注册与复用](engine-adapter-contract.md#2-注册与复用)。

## 本机授权与配置

配置包含 nodeId、name、url（ws/wss 执行端点）、私有 token、database、maxConcurrent、roots，以及本机允许的 projects（id/repository）。token 只用于本机私有配置与握手 Authorization 头，不进入注册消息或普通日志。

派发的 projectId 必须在 projects 中，config.cwd 经真实路径解析后必须与该项目授权仓库指向同一目录，并处于 roots 内；同一 roots 下的其他仓库不能借用该项目授权。引擎必须已在节点登记且可用。注册 Agent ID 不进入本机授权清单；工具进程仍以当前操作系统用户身份运行。

控制面保存用户注册的独立 Agent 配置，以及项目仓库和执行位置；本机配置保存机器所有者授予的项目仓库执行权限。登记只报告节点身份、引擎探测结果和项目授权，不创建或改写注册 Agent，见 [控制面项目服务](control-plane.md)。

```json
{
  "nodeId": "server-1", "name": "Server",
  "url": "ws://CONTROL_HOST:7801/ws/amadeusd",
  "token": "REPLACE_WITH_PRIVATE_RANDOM_TOKEN_32_CHARS_OR_LONGER",
  "database": "/var/lib/amadeus/amadeusd.db", "maxConcurrent": 2,
  "roots": ["/srv/work"],
  "projects": [{"id": "proj-website", "repository": "/srv/work/website"}]
}
```

roots 和 projects 的文件变更会热更新并重新注册，已授权活动继续执行；身份、连接或引擎启动配置变化需要重启。CLI 的 autoProjects 选项负责将绑定本机的项目仓库同步到本机授权清单，不写入 Agent 注册配置，使用方式见 [本地运行](../README.md#本地运行)。独立 amadeusd 使用明确配置的清单。

Windows CLI 从 `.build` 读取构建产物，在 `%LOCALAPPDATA%/Amadeus/runtime/` 按规范化仓库身份和二进制内容哈希生成运行快照。通过新文件写入程序字节，避免将仓库继承的 Low 完整性标签复制到运行镜像；已有快照在运行前核对文件类型与内容哈希。CLI 检查启动者完整性，并用快照中的 amadeusd 检查实际执行身份，然后启动控制面和节点。非 Windows 保留原构建路径。

`amadeusd -check-environment` 仅检查操作系统执行身份，不读取私有配置或创建引擎；Windows 低完整性返回明确错误。直接启动带真实 dsh 配置的 amadeusd 时也进行检查。上述检查不修改令牌或仓库权限。

## 持久执行与连接恢复

执行数据库与控制面库独立，以 AMAJ application_id 和 user_version=6 标识当前格式，保存 command、outbox、workspace、workspace_command 和 agent_post 记录，不提供旧库升级。独占文件锁防止多个 amadeusd 同时拥有同一份日志。

命令身份在创建会话或提交输入之前持久登记。已确认的原生句柄先保存到命令记录，再提交输入，并随最早可用的回执、SessionOpened 或核实快照回传；构造失败也保留已知句柄和真实停止证据。outbox 中的消息收到控制面持久确认的 ack 后才删除，命令账本继续用于去重。同一事实被重新封装为不同消息时，控制面仍按事实身份去重。线协议的规则见 [执行协议](execution-protocol.md#5-重复断连与恢复规则)。

原生终态由当前会话的采集流程持有，依次保存 ObservedResult 检查点、清理证据及最终事实。保存失败时释放全局锁并退避重试，成功后才推进；已完成的 Close 和快照不因保存重试再次执行。每次重读最新账本，保留并发停止写入的可靠证明和原生身份。尚未落盘的终态在本进程对账中保持待核实，不冒充继续运行；停止已放行后续实例时，旧结果跳过可能变化中的工作区快照。

首次无 Resume 的派发逐条核对同一逻辑 Session 的历史。只有来源及阶段明确证明尚未创建、没有开始/实例/句柄/结果且原派发也无 Resume 的拒绝，才不构成已有原生会话的证据；容量、授权、工作区、工具环境或明确的 BeforeOpen 故障修复后可完成原名字的首次启动。普通工厂失败、Unknown 或较早已有真实历史时仍要求恢复或核实，一次未开工拒绝不会清除已有绑定。

连接的生命周期独立于引擎活动：断连时暂存执行事实，重连后补传。对账响应保留 requestId，分帧时不改变轮次或原结果身份。running 仅报告本进程仍持有且已开始的原实例，queued 仅报告本进程尚未提交的活动；服务重启后的未决旧命令及查无记录返回 unknown，保留待核查容量，不重新输入。对账机制见 [重复、断连与恢复规则](execution-protocol.md#5-重复断连与恢复规则)。

引擎原生转录留在引擎自己的持久目录，执行数据库只维护命令与事实关联。恢复会话使用原生句柄，身份与生命周期见 [适配契约](engine-adapter-contract.md#3-身份与持久句柄)。

## 工作中的发帖工具

amadeusd 提供仅监听 loopback 的活动网关，并为实际执行提供 `AMADEUS_POST_COMMAND` 与 `AMADEUS_INVOCATION_FILE`。前者为本机 amadeusd 可执行文件，后者为含活动调用身份的私有配置路径。引擎适配器通过 OpenOptions.ToolEnvironment 提供这些位置，不改写控制面冻结的 Submit；dsh 子工具保留这些环境变量，调用时不需要节点登记凭据。

Agent 执行 `amadeusd post --id STABLE --body TEXT`；`--body -` 从标准输入读取。成功返回持久发布结果，校验拒绝返回具体 failure，结果待确认要求保留原 ID 和正文重试。修改被拒正文时使用新的操作 ID。CLI 输出通过原生工具结果回到当前会话，适配器不解析普通助手文字为主动 Post。

网关只在原命令正在执行的作用域内接受新操作，并核对实例、活动、取消和已观测终态；已登记操作可以在结束后重放原决定。操作按原命令和 CLI ID 派生稳定 requestId，请求与 outbox 先保存，再沿已认证执行连接发送。匹配发布结果保存后才移除待传请求，普通 ack 不移除；节点重启后待决请求继续补传，旧活动作用域不恢复成可新发帖的身份。

## 任务工作区与交付

独立 workspace.prepare 指定项目、节点、仓库和稳定 workspace ID；控制面使用 Thread ID 作为该身份。准备不要求 Engine、Session、Run 或输入，不占用模型执行容量。amadeusd 沿用项目仓库真实路径与 roots 授权，先保存命令，再固定准备时 HEAD 和工作区资源，最后在仓库 `.amadeus/worktrees/` 下按项目和 workspace ID 的稳定散列创建 detached worktree。

同一资源的准备串行核实；不同工作区可独立准备。workspace.prepared 保存 ready 的 cwd/baseRevision，或 failed 的明确原因，与稳定 outbox 消息一并持久保存。失败原因按准备步骤解释需要检查的环境，完整命令与底层错误保存在本机 workspace_command 的 diagnostic，不直接作为页面提示。相同命令重投返回原结果；失败后新命令沿用原资源重试。关闭中断的准备保持 pending，重投后核实原资源。资源记录和实际目录、Git 公共目录均须匹配；缺失或被重定向的已准备工作区明确拒绝，不覆盖既有文件。

Thread 每轮使用完整 Dispatch，config.cwd 指定授权仓库，workspace 选择稳定工作区；节点映射实际 worktree 后打开或恢复会话。已释放实例使用 Resume 句柄，旧 Input 路径也保留原仓库、工作区与实际配置的区别，不把 worktree 误作项目授权仓库。

底层快照仍可从按 runId 区分的 `.amadeus/deliveries/` 子目录采集文件，但不会要求 Agent 写入该目录。相同项目和 workspace ID 复用既有 worktree；会话能否恢复取决于真实句柄。工作区与未确认执行的容量约束独立于进程是否仍在线。

控制面保存的冻结输入与实际 Submit 文本一致，runtime 不追加旧报告、验证文件或截图要求。环境准备由执行者结合仓库约定处理，不为每个 worktree 固定运行包安装命令；首版没有交付详情界面。

引擎及工具清理确认后，amadeusd 使用临时 Git index 收集相对初始 HEAD 的累计 diff，包含新增、删除、已提交与未提交改动，不改变执行者原 index。`.amadeus` 输出目录不进入补丁。仅收集本次输出目录中的普通 UTF-8 txt/log/md/json、PNG/JPEG；拒绝链接和错误图片类型。diff 与文件合计不超过 2 MiB、最多 16 个文件，采集问题以 Delivery.diagnostic 明示。

Delivery 作为执行事实与原始模型 output 分开，保存在命令与 outbox 中，随 Result 回传。repository 保留原 dispatch.config.cwd 标识供接收端对照，cwd 记录实际工作目录；本机路径授权和 Git 归属按规范化路径验证。无法确认停止时保留交付不完整诊断，既不采集稳定快照，也不解锁未知执行。当前产品没有 Delivery 查询或展示入口。

Git 可执行文件可通过本机 `AMADEUS_GIT_BIN` 绝对路径指定。Windows 默认优先使用标准 Git for Windows 的 `Git/cmd/git.exe`，否则从 PATH 查找；Git 命令以独立参数执行。

## 停止与资源管理

取消命令独立登记，并指向确切的活动和执行实例。构造会话期间收到取消会阻止后续提交输入。已获得可靠停止证据时，即使原 Result 尚未产生，也在同一事务保存目标命令的 stopped/cleanup、取消命令和回执 outbox，再释放容量；保存失败或证据不明时保持占用。重启根据持久停止标记释放已停止目标，不把缺少原 Result 的未知执行当作停止。停止证据及终态竞争遵循 [接受、终态与取消](execution-protocol.md#4-接受终态与取消)。

取消早于原 Dispatch 到达时保留原目标的取消意图，之后收到该 Dispatch 不启动工厂。明确未打开原生会话时回传 SessionNotCreated；工厂已打开或已有恢复绑定时不能声明未创建。重复取消沿用同一命令，旧取消只处理原活动和实例。

工作区派发在前一活动释放后沿原生句柄打开新实例，隔离旧终态采集与后续工作。已经开始采集的工作区先完成原结果；若独立停止证明先放行、原 Result 更晚到达，旧采集不能关闭后来实例或读取后来工作中的不稳定快照，原结果保留相应诊断。

退出时先停止本机活动、持久保存结果，在控制面连接仍可用时最多补传 3 秒；未确认的数据保留到重连。CLI 通过私有配置的 stopping 标志触发这一关闭流程。

待存终态和关闭时新取得的清理证据使用独立于活动取消的排空预算。保存超过预算仍失败时返回 ErrUnpersistedFacts，amadeusd 以非零状态退出；退出通知仍有界消费，避免引擎关闭因事件通道背压卡住。在途数据库操作仍受既有超时约束。已保存检查点继续通过日志恢复；任何终态记录尚未落盘前被强杀时保持 Unknown，不推定结果或重交原输入。

CLI up 为每次启动保存 `.amadeus/instances/` 下的私有实例身份和本机控制通道。其他终端的 `amadeus down --addr HOST:PORT`（仓库内为 `pnpm stop --addr HOST:PORT`）按当前代码目录和地址定位，经鉴权请求原启动器执行停止流程；默认地址为 127.0.0.1:7801，`pnpm stop` 使用该默认值。启动器等待其所持有的 amadeusd 退出，再停止控制面；`--no-node` 只关闭其控制面。命令确认进程退出后才报告完成，不依赖进程名称或重新猜测 node-config 路径。

实例记录的回收、发布与删除按地址互斥。若进程在修改记录时异常中断并留下锁，命令会给出锁路径并报错；确认没有启动器在修改记录后，手工移除该锁再重试。

不带工作区的 turn 取消会话可在中断后保留有限数量的空闲实例，后续输入继续使用原实例。配置变化、空闲实例释放或工作区派发需要隔离旧采集时，使用原生句柄恢复新实例。关闭运行时与删除历史的区别见 [适配契约](engine-adapter-contract.md#6-取消与资源释放)。

公共进程监管在 Windows 上先挂起创建引擎，加入带 kill-on-close 的 Job Object 后再恢复执行，使工具后代从启动起处于同一受管范围。停止后分别观察根进程与 Job 的活跃进程数。Unix 使用独立进程组并观察组退出。

## 引擎接入

### fake

fake 提供可人工控制的会话和 scripted 演示模式，默认返回普通 Thread 文本。离线验收通过 model=test/slow、test/fail-once、test/wait 选择慢结果、同一原生会话首轮失败和持续运行场景；test/correct-twice 连续两次输出非法提及后给出合法回复，test/handoff/目标名 与 test/handoff-author 分别邀请指定对象和交回触发 Post 的 Agent 作者。test/post-collaboration/目标名 和 test/post-retry 实际启动本机发帖 CLI，验证进展、错误回传、交接和离线重试，不增加调试 HTTP。

每个会话独立，支持同一 Driver 内的句柄恢复；新 Driver 不持有旧历史。普通 fake 活动没有 OS 进程，停止证据为 not_applicable；发帖场景的真实 CLI helper 作为工作负载管理，Close/Interrupt 先取消并等待任务及 helper 退出，观察到退出时记录 workload=exited，无法证明时保持 unproven。

### dsh

dsh 适配模块直接驱动原生 stdio JSON-RPC，每个会话使用独立引擎进程。本机配置的 dsh.command 是可执行文件与独立参数数组，可设置 profile/provider/model/home；控制面请求不能替换可执行文件或凭据。

节点启动时调用各驱动的 Probe，把 available、version、capabilities 和 diagnostic 放入引擎登记。dsh 未配置命令或找不到启动程序时报告不可用；Probe 成功只证明启动程序等基本条件，并说明认证与模型访问仍需在实际执行时验证，不能把配置保存或节点上线当作完整引擎执行验收。

原生事件确认会话后，适配器发布真实句柄。恢复调用 session/resume，同时核对原持久目录与工作目录。初始化时使用缺少必要参数的请求检查方法是否存在，该请求不创建会话或发送输入；方法缺失时，真实句柄记录 resume=false，后续恢复明确拒绝。

session/prompt 的 messageId 确认原生 Session 已创建并接纳输入，适配器随回执持久回传句柄。后台调用 session/wait 等待根会话及受管理子任务空闲；stdio 按顺序接收通知，在读到该响应时冻结最后根会话终态和助手文本。最后一条助手消息为空时清空旧文本，子会话与响应之后的通知不能覆盖本轮结果。等待失败或缺少可核实终态时保留 Unknown 与资源占用，不据查询错误重交输入或伪造结果。

3D 使用官方发布 `dsh-v0.2.2-rc.1` 验证真实模型、三名参与者及两份独立注册配置，正常释放实例和节点重启后均沿用原生历史。结束边界对照该版本的 [session/wait 实现](https://github.com/deepseek-ai/deepseek-harness/blob/66491b05e3f05ad35bcdd4f6cd7ed26041d9e3db/packages/sdk/server/src/server.ts#L367)，不以首个 turn/end 代替整个工作结束。

dsh 适配器发布 process 取消能力：先尝试原生 shutdown，再用公共进程监管确认引擎及工具退出。历史保留，运行实例被释放，续跑需要恢复原生会话。交互回复等操作按会话实际能力开放。

sdk-minimal profile 的凭据服务与会话压缩配置由本机 dsh 管理。需要读取 DSH_HOME/.credentials.yaml 时，在对应 profile 的 cordis.patch.yml 配置 `@deepseek-ai/dsh-credentials-local`，或使用原生支持的环境变量认证。持久目录中的历史压缩格式需要与 profile 匹配。启动环境变量和配置示例见 [使用真实 dsh](../README.md#使用真实-dsh)。
