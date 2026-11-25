# 本机协作

协作服务维护项目中的讨论历史，记录每项工作由谁交办、由谁承担，以及工作进展。Runtime 报告本机的执行事实，协作服务据此更新 Work，并决定哪些内容可以作为正式 Post 写入 Thread。[工作与执行尝试](work.md) · [执行契约](../interfaces/execution.md)

## 协作记录

每条 Thread 属于一个项目，和首帖一起建立。Post 记录发言的作者和它在 Thread 中的顺序。由发言交办的 Work、需要用户回答的问题都指向原 Post，并与该 Post 一起提交。对于 Agent 的发言，Runtime 确认它来自哪次活动，协作服务根据原 Run 确定发言的 ThreadAgent，保存发布决定。[发言提交](../../../services/amadeusd/internal/app/project/thread.go) · [Agent 发言归属](../../../services/amadeusd/internal/app/project/agent_post.go)

## 注册与会话

RegisteredAgent 是本机用户通过注册保存的配置，记录注册名、所选引擎、模型和引擎选项。同一引擎可以供多个 Agent 注册使用。引擎当前不可用时，协作服务仍接受合法的注册配置。派发工作时，协作服务要求目标执行端报告所选引擎可用。[注册校验与保存](../../../services/amadeusd/internal/app/project/service.go) · [工作派发](../../../services/amadeusd/internal/app/project/execution.go) · [引擎可用性](../runtime/engines.md#驱动装配与可用性)

一份注册配置可以被多个 ThreadAgent 引用。每个 ThreadAgent 属于一条 Thread，在其中有唯一的名字，并拥有自己的逻辑 Session。同一 ThreadAgent 的多项 Work 可以使用同一个 Session，同一 Thread 的多个 Agent 则可以共用工作区。[身份与会话绑定](../../../services/amadeusd/internal/app/project/thread_agents.go) · [Thread 工作区](directories.md#thread-工作区)

协作服务保存 Session 已确认的讨论进度，以及指向引擎原生历史的句柄。Runtime 持有实际执行的引擎实例。实例可以退出，ThreadAgent 与 Session 的身份仍然保留。[会话进度](work.md#执行证据) · [引擎适配器](../runtime/engines.md)
