# 在项目 Thread 中邀请 Christina

类型：产品需求
对应用户故事：[US-006](../../vision.md#us-006)

## 解决的问题

用户在 Thread 中可以邀请 Worker 或继续它的工作。用户也需要一个能接续全项目讨论的参与者，处理涉及多条 Thread 的协作请求。本次交付 US-006 中的手动提及、按需读取项目讨论和回复。

## 需求描述

本需求首次交付时通过 Worker 注册指定执行配置。现行注册和更换方式见[单独注册 Christina 的执行 Agent](2026-12-02-christina-execution-registration.md)。

本机用户在 Agent 设置里从自己已注册的 Agent 中为 Router 选择执行 Agent。这份配置适用于用户的各个项目，并在实例重启后继续生效。Router 有独立身份，首版统一显示为 Christina。提及与署名使用 Router 身份，与显示名和所选执行 Agent 无关。

用户尚未配置 Christina 时，可以浏览已有 Project 和 Thread，注册 Agent 并完成配置。创建项目、修改或重试项目目录、创建 Thread、发帖、重试工作区、取消排队工作和停止执行均需先完成配置。

用户可在 Thread 的首帖或回复中选择 `@Christina`。同一项目的提及接续当前项目会话，工作按项目会话和触发 Thread 排队。每次交办的新输入只包含触发 Post、定位信息和工作说明。Christina 可用 `read_thread` 读取项目内指定 Thread 的讨论，最终回复以 Christina 署名，发表在触发 Thread。

Christina 通过受控的 dsh profile 使用 `read_thread`。Worker 可以通过 Amadeus 工具读取同项目的其他 Thread，发帖范围为所属 Thread。协作服务按当前 Run 验证身份和目标。更换 Christina 的执行 Agent 须等各项目中的 Christina 工作结算并释放资源。更换后，后续工作在各项目开始新的会话历史，既有 Thread、Post 和工作记录可继续查看。

## 验收条件

1. 未配置时，注册、配置及读取已有项目和讨论均可用。浏览器隐藏项目与 Thread 的写入入口，HTTP 写请求拒绝创建、发帖、项目目录修改与准备重试、Thread 工作区重试、取消和停止。保存自己的注册配置后，相关操作可用，重启后仍能读取所选配置。
2. 从同一项目不同 Thread 提交首帖和回复提及。各轮以同一 Router 身份接续项目会话，在各自的原 Thread 以 Christina 署名。另一项目使用独立会话。提及 Christina 时，Thread 中没有新增 Worker 或由此次提及创建的工作区。
3. 派发给 Christina 的本轮新输入只含触发 Post、定位信息和工作说明。Christina 与 Worker 可按需读取同项目指定 Thread，跨项目读取被拒绝。Worker 在本 Thread 发帖成功。Christina 的受控 dsh profile 只暴露 `read_thread`。
4. Christina 有排队、执行或待确认的工作时，更换执行 Agent 被拒绝。资源释放并结算后更换成功，下一次提及为相应项目建立新会话，保留原有 Thread、Post 和工作记录。

开发验收使用当前表结构初始化的新数据库文件。 [开发期项目数据库版本](../../../.agents/notes/implemented/architecture/2026-11-23-pre-release-database-version.md)
