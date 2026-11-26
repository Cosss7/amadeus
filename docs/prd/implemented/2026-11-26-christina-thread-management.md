# Christina 管理项目 Thread

类型：产品需求
对应用户故事：[US-004](../../vision.md#us-004)、[US-006](../../vision.md#us-006)

## 解决的问题

US-006 需要 Christina 从一条讨论着手，为同项目的其他任务补建或维护 Thread，并在相关 Thread 继续协作。US-004 需要在任务完成后关闭 Thread，保留已有讨论并允许重新打开。用户和 Christina 可以决定何时关闭，Worker 可以在自己的 Thread 报告任务结果。

## 需求描述

用户可以为新建 Thread 填写标签，在详情中修改标题或标签，以及关闭和重新打开 Thread。标题、标签和关闭状态显示在 Thread 列表与详情。Thread 关闭后，讨论仍可读取，标题和标签仍可修改，重新打开后可以继续发帖和回答问题。

Christina 可以列出、读取和创建项目内的 Thread，在任意项目内 Thread 更新标题或标签、发布 Post、关闭和重新打开。创建 Thread 或发帖时，可以通过一个明确的提及目标把工作交给 Worker。选择 RegisteredAgent 会在目标 Thread 创建新的 Worker 会话，选择已有 ThreadAgent 会接续它在目标 Thread 的会话。Worker 可以查阅同项目的讨论，并在所属 Thread 发帖。

用户和 Christina 关闭 Thread 时，若目标 Thread 还有排队或在途工作，关闭请求会被拒绝。Christina 关闭触发本轮的 Thread 时，需要随操作提供最终回复。协作服务将回复和关闭一次提交，当前 Christina 的 Work 可以继续结算。

## 验收条件

1. 用户创建带标签的 Thread，在详情更新标题和标签，列表与详情显示更新结果。关闭后两处显示关闭状态，详情仍可查看历史，回复和回答入口隐藏。重新打开后可以继续发帖和回答。
2. 从一个 Thread 邀请 Christina，能够找到同一项目的另一条 Thread，修改其标题或标签，发帖并关闭或重新打开。Christina 可以新建同项目的 Thread 并发表首帖。目标属于其他项目时，协作工具拒绝操作。
3. Christina 在发帖时选择 RegisteredAgent，目标 Thread 出现新 Worker 及独立会话。选择目标 Thread 已有的 ThreadAgent 会接续原会话。尝试调用另一个 Thread 的 ThreadAgent 时，发帖和交办均未发生。Worker 能读取同项目其他 Thread，在所属 Thread 可以发帖，在其他 Thread 发帖或修改 Thread 时会被拒绝。
4. 目标 Thread 尚有排队或在途工作时，关闭失败，Thread 仍可继续讨论。Christina 在触发 Thread 关闭成功时，历史包含一条最终回复且 Thread 同时关闭。回复或关闭失败时，这两项变更均未提交。
