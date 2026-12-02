# Worker 会话的首轮输入

类型：产品需求
对应用户故事：[US-001](../../vision.md#us-001)、[US-003](../../vision.md#us-003)

## 解决的问题

此前，用户在已有讨论中 `@` 注册 Agent 时，新 Worker 会话会收到领取工作时 Thread 中的所有 Post，触发 Post 也会在输入中出现两次。US-001 的交办需要让 Worker 清楚哪条发言是当前任务。US-003 的新会话评审需要从已有讨论中取得相关依据，尤其是用户只发出短指令的时候。[首版背景规则](../implemented/2026-11-16-thread-execution.md#每轮工作的背景)

## 需求描述

### 新会话的输入

每次通过 `@RegisteredAgent` 创建新 ThreadAgent 和 Session，首轮都以触发交办的 Post 为必带内容。该 Post 使用初次发布的版本，在输入中出现一次。项目、Thread、工作目录和工具说明提供执行所需的定位信息。用户再次提及同一个注册名时，新会话也适用首轮规则。`@ThreadAgent` 是向已具名的参与者交办，由其原 Session 接续。[邀请与会话绑定](../implemented/2026-11-16-thread-agent-sessions.md) · [Post 修订](../implemented/2026-11-26-christina-post-revisions.md)

Christina 为新 Worker 的交办准备上下文。她收到原触发 Post 和提及指定的目标，可以按需读取讨论。她可以选择本 Thread 的相关 Post、附一段简短说明、两者都加，或者明确选择什么都不加。每条引用指定 Post ID 和正文版本。Amadeus 校验引用，将选中的正文版本和说明固定到原 Work，再派发给原提及所选的 Worker。Christina 自己发帖交办时，可随发帖提交同样的选择。

上下文准备是原 Work 的派发前置条件。Christina 为准备工作使用项目 Session，Worker 等准备工作释放执行权且工作区可用后领取。Amadeus 从交办发布起为准备工作保留两分钟。准备超时会停止该活动。Christina 不可用，或准备失败、超时且尚无有效选择时，Worker 依据触发 Post 开始。迟到的选择不得改变已确定的输入。同一 Work 在输入尚未被驱动接收时重试，沿用已确定的选择和版本。Session 仅在驱动确认接收后登记实际收到的 Post，后续补充讨论时据此判断，避免把选中 Post 之前的未读内容视为已经交付。

### 读取讨论与 Post 格式

ThreadAgent 可通过已有的 `read-thread --thread-id <id>` 按需读取本 Thread 的讨论。工具按发表顺序分页，返回读取时的最新正文。[读取工具的权限与分页](../../../services/amadeusd/internal/app/project/thread_tool.go#L56)

读取结果增加正文版本号，供 Christina 引用。Amadeus 在 Work 中记录所选版本，用于固定正文。

Worker 收到的提示词用自然语言说明如何处理本轮交办，用 XML 标签标出 Post 和补充说明。触发 Post 放在 `<trigger_post>`。Christina 选中的 Post 按发表顺序放在 `<context_posts>` 内，每条用 `<post>` 标出，每个 Post ID 最多出现一次。Christina 的说明放在 `<router_note>`。两个补充区块各自在有内容时出现。[Anthropic 提示词最佳实践](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/claude-prompting-best-practices#structure-prompts-with-xml-tags) · [OpenAI 提示词指南](https://developers.openai.com/api/docs/guides/prompt-engineering#message-formatting-with-markdown-and-xml)

每条 Post 的标签带有 `id`、作者类型 `author_kind`（`user` 或 `agent`）和作者显示名 `author`。历史 Post 的正文是已编辑的版本时，另带编辑者类型 `edited_by_kind` 和编辑者显示名 `edited_by`。有明确回复对象时加 `reply_to_post_id`，便于回查。Thread ID 随整轮输入提供一次。标签内保留 Markdown 正文的换行和代码块，属性和正文按 XML 规则转义。下例是 Christina 选择什么都不加时，提示词中与 Post 有关的部分。

```text
请处理触发帖中的交办。需要更多讨论时，可以读取本 Thread。

<trigger_post id="post-12" author_kind="user" author="你">
@codex 请评审这个改动。

重点看失败后能否重试。
</trigger_post>
```

## 验收条件

1. 在已有讨论的 Thread 中邀请注册 Agent。Christina 明确选择什么都不加后，排队期间又新增了 Post，并编辑了触发 Post。Worker 首轮只有一个 `<trigger_post>` 区块，正文为初版，且输入中省略 `<context_posts>` 和 `<router_note>`。在同一 Thread 再次邀请同一注册名，会创建独立会话并遵循同一规则。
2. Christina 为评审选择一条已编辑的交接 Post 并附上说明。Worker 实际收到原触发 Post、指定版本的交接 Post 和可辨认的 Christina 说明。交接 Post 同时标记原作者和所选版本的编辑者。选择后再编辑交接 Post，已确定的输入使用原选择的版本。Worker 按需读取讨论时得到最新正文，包括未选中的发言。
3. Christina 先于 Worker 完成上下文准备。选择为空、准备失败或超时时，Worker 在资源可用后按触发 Post 开始。重复交付或迟到的结果不会创建第二个 Worker 或修改本次输入。Christina 直接发帖交办时，可以同时提交选择。
4. 用户通过 `@ThreadAgent` 接续原 Session。即使首轮选中的背景包含较晚的 Post，下一轮仍能补充此前未送达的较早 Post。
5. 核对驱动实际收到的提示词，触发 Post 和选中的 Post 使用相同的属性及正文格式。用户与 Agent 同名时，可按 `author_kind` 区分。Christina 仅附说明时，输入包含 `<router_note>` 并省略 `<context_posts>`。Post 带有回复目标时，可按 ID 回查。正文包含 Markdown 代码块及形似结束标签的文本时，保持原有换行和代码围栏，正文仍完整位于对应的 Post 区块内。
