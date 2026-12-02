# 明确未创建原生会话后的首次启动

类型：技术需求

支持 [邀请与会话接续](../implemented/2026-11-16-thread-agent-sessions.md) 和 [工作执行与接续](../implemented/2026-11-16-thread-execution.md) 中尚未开始的故障恢复。

## 解决的问题

节点按同一逻辑 Session 的先前记录判断原生会话是否已经存在，没有区分原生会话创建前的确定拒绝。容量或授权恢复后，即使原生会话从未创建，新命令仍被 session_exists 拒绝，原名字无法首次开工。工具环境准备失败和驱动明确报告 BeforeOpen 的路径也需要保持两端判断一致。

## 需求描述

只有明确未创建原生会话的拒绝记录才不构成已有原生会话的证据。判断须同时核对拒绝阶段和来源、未开始、无实例及原生句柄、无 Result/ObservedResult，以及原派发没有 Resume。覆盖 admitted 阶段的 capacity、node_shutdown、local_policy，以及 opening 阶段的 workspace_unavailable、tool_environment 和显式 BeforeOpen 对应的 session_not_opened。

BeforeOpen 使用驱动内部的显式未构造标记，节点保存为明确失败类别；FailedOpen 不设置此标记。不能仅凭空句柄、无实例或停止证明猜测未创建。控制面据明确分类释放本次未接纳占用；只有原派发无 Resume、没有原生观测或接受/开始证据、此前不可能存在会话且没有句柄时，才清除本次派发增加的保守存在标记。

按同一 Session 的全部历史逐条核对，一次未开工拒绝不能抹除更早的真实原生历史。已有句柄、工厂可能已经执行、Unknown、提交不确定等情况继续要求恢复或核实。已有 SessionNotCreated 取消证明仍按原规则处理，不为接纳前拒绝补造结果。

原 Participant、逻辑 Session 与注册绑定保持。容量及关闭拒绝仍按原策略自动等待重试；授权与工作区的明确失败由用户修复后提及原名字继续。不改变控制面重排策略或执行协议，不增加迁移兼容。

## 验收条件

1. 正式测试先复现 capacity/local_policy 拒绝在工厂调用为零时仍阻止重试，再验证恢复后以原逻辑 Session 首次真正开工。
2. node_shutdown 重启和工作区准备故障恢复后，原名字可继续首次启动；原命令重复投递仍去重，新尝试使用新命令。
3. 没有显式 BeforeOpen 证明的工厂失败、已有原生历史、句柄、实例、输入开始或 Unknown 证据时，不允许以无 Resume 的新建替代历史；较早真实会话不因后来拒绝而被忽略。
4. 明确 SessionNotCreated 的取消后首次启动，以及已有原生句柄恢复路径保持通过。
5. 真实 Go/fake 进程覆盖授权、工作区故障恢复与原名字接续，核对相同 Participant/Session、首次无 Resume、真实 nativeId、未接受输入游标及后续队列推进。完成格式和全仓检查。
