# 浏览器客户端

前端基于 React 19 + Vite（`apps/web`），数据层直接由 `@amadeus/contract` 的 `AmadeusApi` 派生强类型 Effect `HttpApiClient`（[api.ts](../../apps/web/src/api.ts)），不再手工维护第二份前后端类型或手写 JSON 编解码。

协作服务保存正式发言、待回答问题和 Work 进度。浏览器在当前标签页中分别保存新建 Thread 草稿与每条 Thread 的回复草稿，切换讨论时正文、提及对象和正在回答的原帖随所属草稿保留。[讨论视图与草稿](../../apps/web/src/Threads.tsx) · [待回答问题](../domain/collaboration/threads.md#提问与回答)

## 提交确认

浏览器为发送时的草稿分配 `clientId`。响应丢失后，原样重试沿用同一 `clientId`，编辑草稿后再发送则生成新 `clientId`。发帖请求在途期间仍可继续编辑新草稿；成功响应仅清除与该次提交版本匹配的草稿，并触发详情快照强制重读（中止更早的在途读请求），不会用发帖响应中的旧排队状态覆盖页面上已经更新的 Work 进度或清空新输入的草稿。[HTTP 提交契约](http.md#配置与提交) · [发帖确认与新草稿的回归用例](../../scripts/browser/post-response.ts)

Thread 详情显示 Post 的最新正文与「由 Christina 编辑」折叠标记。展开时调用 `listPostRevisions` 读取原始发布与全部修订历史，且打开的版本视图跟随所属 Thread 的变更通知自动刷新。[Post 版本接口](http.md#post-版本) · [Post 修订回归用例](../../scripts/browser/post-revisions.ts)

## 视图刷新

目录、Thread 列表与打开的 Thread 详情共享当前标签页的 `/api/events` SSE 订阅（[workspace-changes.ts](../../apps/web/src/workspace-changes.ts)）。首次连接和断线重连后自动重读当前所需快照；收到 `change` 通知后仅刷新受影响的视图；若一次读取尚在途时再次收到同一视图的变更通知，会在本次读取结束后立即补读一次，避免错过并发更新。[快照与通知](http.md#快照与通知) · [快照钩子](../../apps/web/src/use-live-snapshot.ts) · [API 单元测试](../../apps/web/src/api.test.ts) · [在途更新与断线重连用例](../../scripts/browser/thread-sync.ts)
