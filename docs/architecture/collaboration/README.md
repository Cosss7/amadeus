# 本机协作

协作服务维护项目的讨论历史、参与者和工作归属。客户端向它提交发言、读取讨论和工作进展。Runtime 向它报告执行事实，由协作服务决定哪些结果可以发表，哪些工作可以继续。[工作与执行尝试](work.md) · [执行契约](../interfaces/execution.md)

## 协作记录

每条 Thread 属于一个项目，与首条 Post 一起建立。Post 记录作者和发言在 Thread 中的顺序。一条 Post 可以只记录交流，也可以交办一项 Work 或提出一个待回答问题。Post 与它产生的 Work 或待回答问题一起提交。同一次发表请求成功后，重试会得到原来的 Post。[发言提交](../../../services/amadeusd/internal/app/project/thread.go) · [发言与工作的一致性](../../../services/amadeusd/internal/app/project/thread_agents_test.go)

用户交办工作时，协作服务以提交时明确选择的 Agent 为目标。Agent 给出最终回复时，协作服务根据原 Run 确定 Thread 和作者。Worker 主动发帖或给出最终回复时，协作服务用本轮派发时固定的可提及对象解释正文。若 Worker 的正文含有多个提及，或提及的名字无法唯一确定目标，协作服务拒绝发表整条 Post。Christina 的最终回复作为触发 Thread 的普通 Post 发布。 [Agent 发言的发布判断](../../../services/amadeusd/internal/app/project/agent_post.go) · [正文中的提及](../../../services/amadeusd/internal/app/project/post_body.go) · [运行中发帖的交付](../interfaces/execution.md)

## Post 版本

Post 的初次发布是提交重放、提及、回复引用及 Work 归属的依据。Router 在本项目内编辑已发 Post 时，协作服务将新正文、编辑者和编辑时间登记为后续版本。编辑保留原作者、发布时间和发表位置，开放及关闭的 Thread 都适用。 [版本登记](../../../services/amadeusd/internal/app/project/post_revision.go) · [编辑授权](../../../services/amadeusd/internal/app/project/router_thread_tools.go)

Thread 详情、列表摘要与讨论读取工具按当前版本呈现正文。用户读取版本历史时，协作服务按初次发布、后续编辑的顺序返回各版本。已交办的 Work 继续以原触发 Post 为执行输入。 [讨论详情与列表](../../../services/amadeusd/internal/app/project/thread.go) · [讨论读取](../../../services/amadeusd/internal/app/project/thread_tool.go) · [派发使用的版本](work.md#工作与尝试)

## Thread 状态

用户和 Router 可以更新 Thread 的标题与标签。关闭 Thread 后仍可浏览讨论和修改标题与标签，重新打开后可以继续发帖和回答问题。协作服务在事务内核对目标 Thread 的排队工作和未释放资源，确认都已结算才允许关闭。Router 从触发 Thread 内关闭时，须随调用提供最终回复。服务允许当前 Router Work 继续结算，并在同一事务提交回复、关闭状态及该 Run 的最终 Post 归属。 [更新与关闭](../../../services/amadeusd/internal/app/project/thread_management.go) · [Router 关闭](../../../services/amadeusd/internal/app/project/router_thread_tools.go)

## 注册与会话

RegisteredAgent 保存本机用户为某个执行端选定的引擎和会话配置。多份注册可以使用同一引擎。该引擎暂时不可用时，协作服务仍可接受合法注册，使用它的工作要等到执行端报告引擎可用才具备派发条件。[注册校验](../../../services/amadeusd/internal/app/project/service.go) · [工作领取](../../../services/amadeusd/internal/app/project/execution.go)

每当一条新 Post 邀请 RegisteredAgent，协作服务就在这条 Thread 中创建一个新的 ThreadAgent，并为它分配独立的逻辑 Session。ThreadAgent 在所属 Thread 中有唯一的名字。提及已有 ThreadAgent 时，后续 Work 交回同一参与者并沿用其 Session。同一 Thread 的不同参与者在同一执行端共用工作区，各自有独立的会话进度。[参与者与会话绑定](../../../services/amadeusd/internal/app/project/thread_agents.go) · [会话进度](work.md#执行证据) · [Thread 工作区](directories.md#thread-工作区)

本机用户可以选择自己的一份 RegisteredAgent 配置用于 RouterAgent。RouterAgent 的身份由用户确定，显示为 Christina。触发提及时，协作服务从触发 Thread 确定 Project，并建立或接续该项目当前的 Router Session。协作服务在所有 Router Work 都已结算并释放资源后接受更换注册。更换会解除当前项目会话绑定，既有 Session 仍归属于原 Work，后续提及建立新的当前 Session。 [Router 配置与会话](../../../services/amadeusd/internal/app/project/router_agent.go) · [提及与 Work 登记](../../../services/amadeusd/internal/app/project/thread.go)

## 协作工具权限

协作服务从已派发的 Run 确定角色、项目和触发 Thread。Router 与 Worker 都可以读取同项目的 Thread。Worker 可在所属 Thread 调用发帖工具，目标 Thread 和作者由服务确定。Router 可以在项目内创建、更新、关闭和重开 Thread，向项目内的开放 Thread 发帖，以及编辑已发 Post 的正文。这些权限约束适用于 Amadeus 协作工具。Worker 的本机工具按其执行环境的资源权限运行。 [读取授权](../../../services/amadeusd/internal/app/project/thread_tool.go) · [Worker 发帖授权](../../../services/amadeusd/internal/app/project/agent_post.go) · [Router 操作授权](../../../services/amadeusd/internal/app/project/router_thread_tools.go)

Router 列出项目 Thread 时，可以获得可交办的 RegisteredAgent 身份。读取一条 Thread 时，可以获得该 Thread 的参与者身份。Router 发布的首帖或回复可以带一个结构化提及目标。RegisteredAgent 的 ID 指定要新建的 Worker 会话，ThreadAgent 的 ID 指定目标 Thread 中要接续的会话。协作服务一起提交 Post 和交办的 Work。 [工具读取结果](../../../services/amadeusd/internal/app/project/thread_tool.go) · [提及与发帖](../../../services/amadeusd/internal/app/project/router_thread_tools.go) · [协作工具执行契约](../interfaces/execution.md#执行期间的协作工具)

## 待回答问题

Agent 发表的 Post 显式提及本机用户时，协作服务将这条 Post 登记为该用户的待回答问题。用户在同一 Thread 中明确回答原 Post 后，协作服务记录回答，结清这一个问题，并为原提问的 ThreadAgent 在原 Session 中登记新的 Work。这些变化一起生效。查看问题或发表普通回复时，已有问题仍然待答。[回答的归属与提交](../../../services/amadeusd/internal/app/project/thread.go) · [指定问题与会话接续](../../../services/amadeusd/internal/app/project/questions_test.go)

Thread 列表优先展示有待回答问题的开放 Thread，按各自最早待答问题的发表顺序排列，并向客户端提供这条问题的摘要。其他 Thread 按最近发言从新到旧排列。关闭会暂停显示该 Thread 的待答状态，重新打开后可以继续回答已有问题。若同一条开放 Thread 有两个问题，答完第一个后，第二个成为列表中的待回答问题。 [列表与详情查询](../../../services/amadeusd/internal/app/project/thread.go)
