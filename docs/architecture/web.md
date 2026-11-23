# Web 协作状态

修改 Thread 页面、草稿、提交响应合并或工作状态反馈时读本文。Web 经 HTTP 读取和提交协作记录，控制面保存正式 Post、工作区和 Work 的权威状态。Web 管理浏览器内尚未提交的输入、请求进度和当前页面投影。[协作记录与 HTTP 接口](control-plane/thread-posts.md#读取与-http-入口) · [Web 请求封装](../../apps/web/src/api.ts)

## 登录与会话

Web 加载时先读取当前会话，确认用户后挂载协作界面。业务请求收到 `401` 时显示登录页，保留当前 URL 的 Thread 路由。退出和会话失效会卸载协作界面、清理草稿和目录，并取消该会话尚未结束的请求。旧响应无法更新后来登录用户的界面。[控制面会话接口](control-plane/accounts.md#会话与请求身份) · [Web 会话入口](../../apps/web/src/Session.tsx)

## 草稿与提交身份

ThreadPages 在内存中维护一份新建 Thread 草稿，并按 Thread ID 分开保存回复草稿。切换页面或 Thread 时仍可找到这些草稿，整页重新载入时重新初始化。草稿分别保存正文、选定的提及目标、版本、clientId、提交中标记和错误。

首次提交某一版本时生成 clientId。原正文和提及目标重试沿用这一身份，编辑正文、更换或移除目标会推进草稿版本并清除旧身份。Web 允许在回复待确认时继续编辑，当前提交结束后才能再次提交。同版本的成功响应清空草稿，失败响应保留正文和目标并展示对应错误。旧版本的响应只清除草稿的提交中标记，保留新内容。切换 Thread 后，旧回复的响应只更新其原 Thread 的草稿。

新建 Thread 的表单在发送期间禁用。成功返回后清空新建草稿，并在用户仍停留于新建页时跳转到对应 Thread。服务端如何按 clientId 判定重放见 [创建 Thread](control-plane/thread-posts.md#创建-thread) 和 [Post 发布](control-plane/thread-posts.md#post-发布)。[页面与草稿实现](../../apps/web/src/Threads.tsx)

Thread 创建者可在发帖表单中输入 `@` 或点选 `@` 按钮，展开本人注册和当前 Thread 参与者候选。选中目标后可在正文上方查看或移除，客户端将目标的类型和 ID 单独发给控制面。正文中的普通 `@名字` 随正文保存，其他成员的回复也沿用普通文本输入。已发布的用户 Post 以存储的提及目标展示对应名字。[提及选择入口](../../apps/web/src/PostComposerField.tsx) · [Thread 参与者与会话](control-plane/thread-posts.md#thread-参与者与会话)

## 详情刷新与写入响应

详情按 Thread ID 挂载，进入页面立即读取，随后每两秒轮询。普通轮询期间已有读取就跳过这一轮，强制刷新会取消旧读取。读响应只有在页面仍活跃、请求是最新一次、读取启动时的写入版本仍匹配时才应用。卸载页面时取消读取。

发帖成功时先推进写入版本。页面若缺少该 Post，则按 ID 插入并按 sequence 排列。页面若已有同一 Post，则保留现有记录及其 Work。迟到的发帖响应即使仍带 queued，也不会覆盖详情已经读到的 completed、failed 或 cancelled。随后强制刷新详情。普通详情响应按前述请求守卫更新快照，工作区另按下一节的规则合并。

Web 渲染正式 Post 的 Markdown 段落、列表和代码，并跳过原始 HTML。Post 身份与当前 Work 的读取规则见 [控制面 Thread 详情](control-plane/thread-posts.md#读取与-http-入口)。[详情与写入合并](../../apps/web/src/Threads.tsx)

## 工作区与工作反馈

Thread 创建者可使用自己的 Agent 发起 Work。详情逐节点显示工作区准备。项目目录准备失败时可前往项目设置处理，Thread 工作区失败时提交节点 ID 和失败 commandId 重试。新旧响应属于同一命令时，Web 优先采用更靠后的准备阶段，同阶段按 updatedAt 比较。不同命令直接关联本次重试时，保留后继尝试。其余情况按保留纳秒精度的 updatedAt 比较。ready 后隐藏首 Post 下该节点的准备反馈。[控制面工作区重试](control-plane/workspace.md#失败重试)

取消或停止响应只合并到同一 Thread 中匹配 Work ID 的 Post。页面已经看到 completed 时保留该状态。较新的 cancelled 或带 stopId 的 failed 优先于旧 stopping 响应，之后重新读取详情。Web 根据 Work 所用节点的连接和工作区状态提示等待原因。正在执行的 Work 或在线节点上更早排队的 Work 会显示为顺序等待的原因。[控制面工作停止](control-plane/execution.md#单项取消与当前工作停止)

## 项目和 Agent 目录

Web 并行读取 /api/state、/api/engines 和 /api/agents，作为项目、节点和 Agent 的页面投影。新增项目或 Agent 成功时按 ID 合并并推进目录版本，早于该写入启动的轮询结果不能覆盖更新。项目位置与授权见 [项目和节点接口](control-plane/project-node-binding.md#接口)，引擎可用性与注册配置见 [Agent 注册](agent-registration.md#注册如何进入执行)。[目录刷新](../../apps/web/src/App.tsx)

项目列表显示共享的远程仓库地址。打开项目的工作目录设置时，页面按当前用户轮询该项目的目录配置，所选节点对应一份设置和准备状态。刷新状态不会覆盖已编辑目录的输入。保存配置和重试按节点应用回执，同命令已显示的更后阶段会保留。新增项目时也可随项目提交一份本地设置。Agent 注册表单列出本人节点，允许选择离线节点。[项目和节点接口](control-plane/project-node-binding.md#接口) · [项目页面](../../apps/web/src/Projects.tsx)

修改迟到响应、跨 Thread 草稿或停止反馈时，用 [浏览器回归](../../README.md#测试与验收) 验证。现有用例会延迟发帖响应，等详情展示较新的 Work 状态，再释放旧响应并检查状态与草稿。[迟到发帖响应](../../scripts/browser/post-response.mjs) · [协作交互回归](../../scripts/browser/collaboration.mjs)
