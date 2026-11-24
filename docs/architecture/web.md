# Web 协作状态

修改 Thread 页面、草稿、提交响应合并或工作状态反馈时读本文。Web 经本机 HTTP 服务读取和提交协作记录。amadeusd 的协作服务保存正式 Post、工作区和 Work 的权威状态。Web 管理浏览器内尚未提交的输入、请求进度和当前页面投影。[协作记录与 HTTP 接口](control-plane/thread-posts.md#读取与-http-入口) · [Web 请求封装](../../apps/web/src/api.ts)

## 本机入口

Web 加载后根据 URL 的片段打开 Thread 列表、详情、新建页面或设置页。服务端使用本机身份处理协作请求。目录在应用启动时读取，Thread 列表和详情在进入对应页面时读取。三者随后每两秒轮询，跳过前一次读取尚未完成的轮次，仍在等待的读取会在十秒后取消。读取失败会显示错误，后续轮询仍可恢复。详情收到 `404` 时清除该 Thread 的页面快照。 [本机 HTTP 接口](control-plane.md#http-api) · [Thread 读取接口](control-plane/thread-posts.md#读取与-http-入口) · [Web 路由](../../apps/web/src/thread-route.ts)

## 草稿与提交身份

ThreadPages 在内存中维护一份新建 Thread 草稿，并按 Thread ID 分开保存回复草稿。切换页面或 Thread 时仍可找到这些草稿，整页重新载入时重新初始化。草稿分别保存正文、选定的提及目标、版本、clientId、提交中标记和错误。

首次提交某一版本时生成 clientId。原正文和提及目标重试沿用这一身份，编辑正文、更换或移除目标会推进草稿版本并清除旧身份。Web 允许在回复待确认时继续编辑，当前提交结束后才能再次提交。同版本的成功响应清空草稿，失败响应保留正文和目标并展示对应错误。旧版本的响应只清除草稿的提交中标记，保留新内容。切换 Thread 后，旧回复的响应只更新其原 Thread 的草稿。

新建 Thread 的表单在发送期间禁用。成功返回后清空新建草稿，并在用户仍停留于新建页时跳转到对应 Thread。服务端如何按 clientId 判定重放见 [创建 Thread](control-plane/thread-posts.md#创建-thread) 和 [Post 发布](control-plane/thread-posts.md#post-发布)。[页面与草稿实现](../../apps/web/src/Threads.tsx)

用户可在发帖表单中输入 `@` 或点选 `@` 按钮，展开本机注册和当前 Thread 参与者候选。选中目标后可在正文上方查看或移除，客户端单独提交目标的类型和 ID。正文中的普通 `@名字` 随正文保存。已发布的用户 Post 以存储的提及目标展示对应名字。[提及选择入口](../../apps/web/src/PostComposerField.tsx) · [Thread 参与者与会话](control-plane/thread-posts.md#thread-参与者与会话)

## 详情刷新与写入响应

详情按 Thread ID 挂载。成功的发帖或工作区重试会强制刷新，取消或停止请求结束后也会刷新。强制刷新会取消旧读取。读响应只有在页面仍活跃、请求是最新一次、读取启动时的写入版本仍匹配时才应用。卸载页面时取消读取。

发帖成功时先推进写入版本。页面若缺少该 Post，则按 ID 插入并按 sequence 排列。页面若已有同一 Post，则保留现有记录及其 Work。迟到的发帖响应即使仍带 queued，也不会覆盖详情已经读到的 completed、failed 或 cancelled。随后强制刷新详情。普通详情响应按前述请求守卫更新快照，工作区另按下一节的规则合并。

Web 渲染正式 Post 的 Markdown 段落、列表和代码，并跳过原始 HTML。Post 身份与当前 Work 的读取规则见 [控制面 Thread 详情](control-plane/thread-posts.md#读取与-http-入口)。[详情与写入合并](../../apps/web/src/Threads.tsx)

## 工作区与工作反馈

首 Post 下显示 Thread 工作区准备进展。项目目录准备失败时可前往项目设置处理，Thread 工作区失败时提交本机执行 ID 和失败 commandId 重试。新旧响应属于同一命令时，Web 优先采用更靠后的准备阶段，同阶段按 updatedAt 比较。不同命令直接关联本次重试时，保留后继尝试。其余情况按保留纳秒精度的 updatedAt 比较。工作区就绪后隐藏准备反馈。[工作区重试](control-plane/workspace.md#失败重试)

取消或停止响应只合并到同一 Thread 中匹配 Work ID 的 Post。页面已经看到 completed 时保留该状态。较新的 cancelled 或带 stopId 的 failed 优先于旧 stopping 响应，之后重新读取详情。Web 根据工作区状态和同一 Thread 中未完成的 Work 提示等待原因。[工作停止](control-plane/execution.md#单项取消与当前工作停止)

## 项目和 Agent 目录

Web 并行读取 `/api/state`、`/api/engines` 和 `/api/agents`，获得项目、本机执行 ID、引擎状态和 Agent。新增项目或 Agent 成功时按 ID 合并并推进目录版本，早于该写入启动的轮询结果不能覆盖更新。项目位置与授权见 [项目接口](control-plane/project-node-binding.md#接口)，引擎可用性与注册配置见 [Agent 注册](agent-registration.md#注册如何进入执行)。[目录刷新](../../apps/web/src/App.tsx)

新增项目时提交已有本地目录的绝对路径。创建响应返回项目记录，目录准备进度通过项目的目录接口另行读取。打开工作目录设置时，页面轮询本机目录和准备状态。刷新状态不会覆盖已经编辑的目录输入。保存或重试后，同一命令已显示的同级或更后阶段会保留。Agent 注册表单选择本机引擎，并显示探测状态。 [保存项目与目录准备](control-plane/project-node-binding.md#保存项目) · [项目页面](../../apps/web/src/Projects.tsx)

修改迟到响应、跨 Thread 草稿或停止反馈时，用 [浏览器回归](../../README.md#测试与验收) 验证。现有用例会延迟发帖响应，等详情展示较新的 Work 状态，再释放旧响应并检查状态与草稿。[迟到发帖响应](../../scripts/browser/post-response.mjs) · [协作交互回归](../../scripts/browser/collaboration.mjs)
