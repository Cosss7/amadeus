# Web 协作状态

修改 Thread 页面、草稿、写入后刷新或工作状态反馈时读本文。Web 经本机 HTTP 服务读取和提交协作记录。amadeusd 的协作服务保存正式 Post、工作区和 Work 的权威状态。Web 管理浏览器内尚未提交的输入、请求进度和当前页面投影。[协作记录与 HTTP 接口](app/thread-posts.md#读取与-http-入口) · [Web 请求封装](../../apps/web/src/api.ts)

## 本机入口

Web 加载后根据 URL 的片段打开 Thread 列表、详情、新建页面或设置页。服务端使用本机身份处理协作请求。协作目录在应用启动时读取，Thread 列表和 Thread 详情在进入对应页面时读取。它们共用每两秒一次的轮询，跳过前一次读取尚未完成的轮次，仍在等待的读取会在十秒后取消。强制刷新会替换未完成的读取，离开页面会取消读取。只有当前读取能更新快照。读取失败会显示错误，后续轮询仍可恢复。Thread 详情收到 `404` 时清除其快照。 [轮询实现](../../apps/web/src/use-polling-snapshot.ts) · [本机 HTTP 接口](app.md#http-api) · [Thread 读取接口](app/thread-posts.md#读取与-http-入口) · [Web 路由](../../apps/web/src/thread-route.ts)

## 草稿与提交身份

ThreadPages 在内存中维护一份新建 Thread 草稿，并按 Thread ID 分开保存回复草稿。切换页面或 Thread 时仍可找到这些草稿，整页重新载入时重新初始化。草稿分别保存正文、选定的提及或回答目标、版本、clientId、提交中标记和错误。

首次提交某一版本时生成 clientId。原正文和提及目标重试沿用这一身份，编辑正文、更换或移除目标会推进草稿版本并清除旧身份。Web 允许在回复待确认时继续编辑，当前提交结束后才能再次提交。同版本的成功响应清空草稿，失败响应保留正文和目标并展示对应错误。旧版本的响应只清除草稿的提交中标记，保留新内容。切换 Thread 后，旧回复的响应只更新其原 Thread 的草稿。

新建 Thread 的表单在发送期间禁用。成功返回后清空新建草稿，并在用户仍停留于新建页时跳转到对应 Thread。服务端如何按 clientId 判定重放见 [创建 Thread](app/thread-posts.md#创建-thread) 和 [Post 发布](app/thread-posts.md#post-发布)。[页面与草稿实现](../../apps/web/src/Threads.tsx)

用户可在发帖表单中输入 `@` 或点选 `@` 按钮，展开本机注册和当前 Thread 参与者候选。选中目标后可在正文上方查看或移除，客户端单独提交目标的类型和 ID。正文中的普通 `@名字` 随正文保存。已发布的用户 Post 以存储的提及目标展示对应名字。[提及选择入口](../../apps/web/src/PostComposerField.tsx) · [Thread 参与者与会话](app/thread-posts.md#thread-参与者与会话)

## 详情刷新与写入响应

详情按 Thread ID 挂载。成功的发帖或工作区重试会强制刷新，取消或停止请求结束后也会刷新。详情以最新 GET 返回的 Thread、Post、Work 和工作区快照为准。发帖响应确认提交并启动刷新，刷新返回前继续显示当前快照。如果轮询已读到终态，随后到达的原始排队响应只触发刷新，页面继续显示该终态。

Web 渲染正式 Post 的 Markdown 段落、列表和代码，并跳过原始 HTML。Post 身份与当前 Work 的读取规则见 [Thread 详情接口](app/thread-posts.md#读取与-http-入口)。[详情与写后刷新](../../apps/web/src/Threads.tsx)

## 首页待处理与回答

首页按服务端顺序渲染列表。有待处理问题的卡片显示原 Post 摘要，链接指向该 Thread 的具体 Post。详情加载后定位到原帖。用户从原问题选择「回答」时，回复草稿记录对应的 Post ID。用户可取消这次关联。提交以 `replyToPostId` 交给服务端指定原参与者，通过详情刷新更新待处理状态和排队反馈。 [问题发布、回答与状态投影](app/thread-posts.md#待处理问题)

## 工作区与工作反馈

首 Post 下显示 Thread 工作区准备进展。项目目录准备失败时可前往项目设置处理，Thread 工作区失败时提交失败的 commandId 重试。重试成功后从详情快照读取新命令和准备状态。工作区就绪后隐藏准备反馈。[工作区重试](app/workspace.md#失败重试)

取消和停止动作按原 Work ID 提交。后续的详情读取更新其所在 Post 的状态。Web 对每份 Thread 快照汇总未就绪的工作区、尚未结束的 Work 和最早的排队 Work，为排队项显示等待原因。[工作停止](app/execution.md#单项取消与当前工作停止)

## 项目和 Agent 目录

Web 通过 `GET /api/state` 一次读取项目及本机目录准备状态、引擎状态和注册 Agent。新增项目或 Agent 成功后会替换在途读取，并刷新目录快照。项目位置与授权见 [项目接口](app/project-node-binding.md#接口)，引擎可用性与注册配置见 [Agent 注册](agent-registration.md#注册如何进入执行)。[目录刷新](../../apps/web/src/App.tsx)

新增项目时提交名称和已有本机目录的绝对路径。项目列表用协作目录快照展示当前路径、准备状态和失败原因。打开项目工作目录设置时，编辑中的输入独立于读取快照。保存或重试后立即刷新协作目录，刷新成功后再使用最新的目录值。Agent 注册表单显示引擎探测状态，提交注册名、引擎和可选配置。 [保存项目与目录准备](app/project-node-binding.md#保存项目) · [项目页面](../../apps/web/src/Projects.tsx)

修改迟到响应、跨 Thread 草稿或停止反馈时，用 [浏览器回归](../../README.md#测试与验收) 验证。现有用例会延迟发帖响应，等详情展示较新的 Work 状态，再释放旧响应并检查状态与草稿。[迟到发帖响应](../../scripts/browser/post-response.mjs) · [协作交互回归](../../scripts/browser/collaboration.mjs)
