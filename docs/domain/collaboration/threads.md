# Thread、Post 与待回答问题

Thread 是项目里持续讨论一件事的记录。Post 保存原作者、发表顺序和提交时的提及或回答关系。本机用户的发言由协作服务记为「你」，Agent 的发言按原 Run 确定作者。用户和 Agent 看到的讨论正文采用 Post 的当前版本，发帖时形成的交办和待答关系以初次发布为准。[发帖与讨论读取](../../../services/amadeusd/internal/app/project/thread.go) · [Agent 作者](../../../services/amadeusd/internal/app/project/agent_post.go) · [Post 版本](../../../services/amadeusd/internal/app/project/post_revision.go)

## 发布与重试

创建 Thread 与发表首条 Post 一起生效。提及 Agent 的 Post 与交办的 Work 一起生效，向本机用户提出的问题与待答记录一起生效。发帖失败时，本次操作产生的发言、交办或待答记录都不会提交。[发帖和交办](../../../services/amadeusd/internal/app/project/thread.go) · [发言与工作的一致性](../../../services/amadeusd/internal/app/project/thread_agents_test.go)

用户重试已成功的创建或发帖请求时，沿用原提交身份和原参数，取回同一条 Thread 或 Post。创建 Thread 的提交身份在本机实例内唯一，发帖的提交身份按作者和所在 Thread 核对。复用已提交的身份却更换内容、提及或回答目标会产生冲突。首次提交失败时可以继续使用原身份。已发表的 Post 后来被编辑，仍用初次发布的正文核对重试。[提交与重放](../../../services/amadeusd/internal/app/project/thread.go) · [跨 Thread、回滚与重复提交](../../../services/amadeusd/internal/app/project/thread_test.go)

用户交办工作时显式选择提及目标。Worker 运行中请求发帖或给出最终回复时，协作模型依据原 Run 确定作者和 Thread，使用本轮领取时固定的可提及对象解释正文。出现多个提及或无法唯一确定对象时拒绝发表。运行中发帖的拒绝返回给当前活动，最终回复被拒绝的处理见[交办与执行尝试](work.md#结果与占用)。Christina 的最终回复以其署名作为普通发言发表在触发 Thread。[Agent 发言校验](../../../services/amadeusd/internal/app/project/agent_post.go) · [正文中的提及](../../../services/amadeusd/internal/app/project/post_body.go)

## Post 修订

Christina 可以编辑项目内任一 Post 的正文，包括关闭的 Thread。每次编辑新增一个版本，记录编辑者和时间。原作者、发布时间、发表顺序、提及、回答关系及已经交办的 Work 都按原发布记录保存。详情、列表摘要和讨论读取工具展示当前正文，版本历史从初次发布开始依次列出。已经交办的 Work 仍以触发 Post 的初次发布作为任务输入。[版本登记](../../../services/amadeusd/internal/app/project/post_revision.go) · [编辑授权](../../../services/amadeusd/internal/app/project/router_thread_tools.go) · [修订与提交重放](../../../services/amadeusd/internal/app/project/post_revision_test.go)

## 关闭与重开

用户和 Christina 可以修改标题、标签并关闭或重开 Thread。关闭后仍可读取讨论、查看修订历史和修改标题或标签。重新打开后可以继续发帖和回答问题。有排队、未结算或仍占用资源的 Work 时，关闭被拒绝。Christina 从触发本轮工作的 Thread 发起关闭时，需要一并提交最终回复。此时只豁免当前这项 Work，最终回复和关闭一起生效。[关闭判断](../../../services/amadeusd/internal/app/project/thread_management.go) · [Christina 关闭触发 Thread](../../../services/amadeusd/internal/app/project/router_thread_tools_test.go)

## 提问与回答

Worker 发出的 Post 显式提及本机用户时，该 Post 成为用户的待回答问题。用户在同一 Thread 中明确回答原 Post 后，回答、原问题结清以及为原 ThreadAgent 在原 Session 中登记的新 Work 一起生效。查看问题或发普通回复时，问题继续待答。关闭 Thread 会暂停展示它的待答状态，重开后仍可回答原问题。[回答的归属与提交](../../../services/amadeusd/internal/app/project/thread.go) · [指定问题与会话接续](../../../services/amadeusd/internal/app/project/questions_test.go)

首页把有待答问题的开放 Thread 排在前面，并按各自最早待答问题的发表顺序显示。余下 Thread 按最近发言从新到旧排列。如果一条 Thread 有两个待答问题，回答第一个后，第二个成为该 Thread 的问题摘要；全部回答后，恢复按最近发言排列。[待答问题与列表顺序](../../../services/amadeusd/internal/app/project/thread.go) · [关闭与重开待答 Thread](../../../services/amadeusd/internal/app/project/thread_management_test.go)
