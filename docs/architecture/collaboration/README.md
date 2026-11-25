# 本机协作

协作服务维护项目的讨论历史、参与者和工作归属。客户端向它提交发言、读取讨论和工作进展。Runtime 向它报告执行事实，由协作服务决定哪些结果可以发表，哪些工作可以继续。[工作与执行尝试](work.md) · [执行契约](../interfaces/execution.md)

## 协作记录

每条 Thread 属于一个项目，与首条 Post 一起建立。Post 记录作者和发言在 Thread 中的顺序。一条 Post 可以只记录交流，也可以交办一项 Work 或提出一个待回答问题。Post 与它产生的 Work 或待回答问题一起提交。同一次发表请求成功后，重试会得到原来的 Post。[发言提交](../../../services/amadeusd/internal/app/project/thread.go) · [发言与工作的一致性](../../../services/amadeusd/internal/app/project/thread_agents_test.go)

用户交办工作时，协作服务以提交时明确选择的 Agent 为目标。Agent 在执行中发帖或给出最终回复时，协作服务根据原 Run 确定 Thread 和作者，并用本轮派发时固定的可提及对象解释正文。若 Agent 的正文含有多个提及，或提及的名字无法唯一确定目标，协作服务拒绝发表整条 Post。[Agent 发言的发布判断](../../../services/amadeusd/internal/app/project/agent_post.go) · [正文中的提及](../../../services/amadeusd/internal/app/project/post_body.go) · [运行中发帖的交付](../interfaces/execution.md)

## 注册与会话

RegisteredAgent 保存本机用户为某个执行端选定的引擎和会话配置。多份注册可以使用同一引擎。该引擎暂时不可用时，协作服务仍可接受合法注册，使用它的工作要等到执行端报告引擎可用才具备派发条件。[注册校验](../../../services/amadeusd/internal/app/project/service.go) · [工作领取](../../../services/amadeusd/internal/app/project/execution.go)

每当一条新 Post 邀请 RegisteredAgent，协作服务就在这条 Thread 中创建一个新的 ThreadAgent，并为它分配独立的逻辑 Session。ThreadAgent 在所属 Thread 中有唯一的名字。提及已有 ThreadAgent 时，后续 Work 交回同一参与者并沿用其 Session。同一 Thread 的不同参与者在同一执行端共用工作区，各自有独立的会话进度。[参与者与会话绑定](../../../services/amadeusd/internal/app/project/thread_agents.go) · [会话进度](work.md#执行证据) · [Thread 工作区](directories.md#thread-工作区)

## 待回答问题

Agent 发表的 Post 显式提及本机用户时，协作服务将这条 Post 登记为该用户的待回答问题。用户在同一 Thread 中明确回答原 Post 后，协作服务记录回答，结清这一个问题，并为原提问的 ThreadAgent 在原 Session 中登记新的 Work。这些变化一起生效。查看问题或发表普通回复时，已有问题仍然待答。[回答的归属与提交](../../../services/amadeusd/internal/app/project/thread.go) · [指定问题与会话接续](../../../services/amadeusd/internal/app/project/questions_test.go)

Thread 列表根据当前用户的待回答问题决定优先级。有问题待答的 Thread 优先，按各自最早待答问题的发表顺序排列，并向客户端提供这条问题的摘要。其他 Thread 按最近发言从新到旧排列。若同一条 Thread 有两个问题，答完第一个后，第二个成为列表中的待回答问题。[列表查询](../../../services/amadeusd/internal/app/project/thread.go)
