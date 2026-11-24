# Amadeus 产品愿景

本文是 Amadeus 产品目标、原则和用户故事的依据。

## 已确定的产品方向

当用户同时推进多件事时，人与 Agent 需要围绕同一份项目背景持续协作。任务和工作会话发生变化后，已有背景与协作仍能接续，用户能够及时处理需要判断的事。

用户交互以 Thread 为核心。任务通过 Thread 维护和呈现，人与 Agent 通过 `@` 参与协作。

Agent 既接受用户输入，也接受事件输入。用户的主动要求与发生的事件都可以推动协作。

用户可以直接在本机创建项目，使用本机的 Agent 工作。用户也可以在同一个应用里登录云端，创建或加入云项目，与项目成员共享 Thread 和 Post。云项目可以使用成员授权的本机执行设备和 Agent。每个本地项目的记录由本机保存，每个云项目的共享记录由云端保存。

<a id="us-001"></a>

## US-001：提出项目需求并邀请 Agent 工作

我想到一个关于项目 A 的新需求 x，打开 Amadeus，新建一条 Thread。我写下需求描述，关联到项目 A，并打上恰当的 tag，方便以后分类和搜索。在描述最后，我 `@` 自己注册的 Agent，例如 `codex` 和 `dsh`。

创建完成后，Amadeus 在项目 A 创建 worktree。被我 `@` 的 Agent 在这条 Thread 中获得临时名字，例如 `dsh-worker-anna`。它读取我在 Thread 中的 Post，以这个 worktree 为工作目录开始执行，最后把输出写到 Thread 中，作为一条回复。

<a id="us-002"></a>

## US-002：从首页处理提问并接续工作

我打开 Amadeus，首页显示所有与我相关的 Thread。需要我处理的排在最上面，其他按回复的时间顺序排序。

我点开需求 x 的 Thread，看到 `dsh-worker-anna` 在回复中 `@` 我，向我提问。我在下面 `@dsh-worker-anna`，回复我的回答，随后它继续工作。

<a id="us-003"></a>

## US-003：邀请新的 Agent 会话进行评审

我再次打开 Amadeus，发现需求 x 的 Thread 有新回复。进入后，我看到 `dsh-worker-anna` 报告工作已经完成，于是在下面回复 `@dsh /code-review`。

`@dsh` 会创建一个新的 dsh Agent 会话，使用 `code-review` 技能开始工作。这个新会话在同一条 Thread 中获得临时名字，例如 `dsh-reviewer-bruce`。需要继续原来的工作时，则通过 `@dsh-worker-anna` 找到此前的参与者。

<a id="us-004"></a>

## US-004：验收、合并并关闭 Thread

我打开 Amadeus，发现需求 x 的 Thread 有新回复。`dsh-reviewer-bruce` 已经写出评审结果，我阅读后认为需求通过了验收，于是在下面回复：`@dsh-worker-anna 工作通过验收，可以合并到主分支`。

随后，`dsh-worker-anna` 将分支合入主分支并删除 worktree。全部完成后，它回复这条 Thread，说明工作已完成，并关闭 Thread。

Thread 关闭后禁止回复，可以手动重新打开。

<a id="us-005"></a>

## US-005：从 GitHub issue 事件发起工作

有人在项目的 GitHub 仓库创建了一条 issue，Amadeus 收到创建 issue 的事件，交给 Router Agent 处理，再根据它的要求自动创建一条 Thread。如果未处理的 Thread 已超过限制数量，则只记录事件，不创建 Thread。

创建 Thread 时，由大模型生成标题并打 tag。Router Agent 决定直接 `@` Worker Agent 开始执行任务，或者 `@` 我进行决断。

<a id="us-006"></a>

## US-006：筛选积压的 issue 并补建 Thread

积压的 issue 太多，我想让 Amadeus 帮我筛选。我新建一条 Thread，`@Christina`，并选择 `codex` 作为 Christina 的 Agent，写下“帮我筛选 3 个最有价值的 issue”。

Christina 是我给 Router Agent 起的名字。Agent 的权限按角色区分：只有 Router Agent 有权限修改其他 Thread；Worker Agent 只能修改自己当前的 Thread，可以读取其他 Thread。

Christina 读取已经创建的 issue Thread 和尚未创建 Thread 的 issue 事件，完成筛选后回复在这条 Thread 中。

我继续回复 `@Christina 对你筛选出的 issue 创建 Thread`。Christina 为筛选结果中尚未有 Thread 的 issue 创建 Thread，并在回复中贴出这 3 个 issue 对应的 Thread 链接。我点击链接，就可以打开对应的 Thread，继续后续工作。

<a id="us-007"></a>

## US-007：把工作交给同项目的其他用户

我在云项目的一条 Thread 下 `@` 同一项目的用户 `alice`，回复“请你完成这项工作”。`alice` 会在自己的首页看到这条 Thread。

`alice` 的 Router Agent 自动分析这项工作，判断需要 `alice` 介入，还是可以直接 `@` `alice` 注册的 Worker Agent 开始工作。

<a id="us-008"></a>

## US-008：创建云项目、注册执行节点并共享 Agent

我打开本机的 Amadeus，登录云端，把这台电脑注册为云端执行节点，并选择要用于云项目的本机 Agent。本地项目仍可在同一个应用里独立使用。

我在应用里创建一个云项目，填写项目名称，也可以填写远程仓库地址。我选择让这台电脑执行该项目的工作，可以在创建时或之后选择已有的本地目录，未选择时使用默认目录。如果填了远程仓库地址，但没有指定本地仓库，Amadeus 会把远程仓库克隆到这个目录下。

我把 Bob 加入项目。他在自己的 Amadeus 里打开这个云项目，可以创建 Thread、发表回复，也可以 `@` 自己注册的 Agent，或我授权他在这个项目中使用的 Agent。比如，我先在一条 Thread 里请自己的 Agent 拟一份方案，Bob 读到回复后，可以在同一条 Thread 里 `@` 这个 Agent，请它调整方案。我的 Agent 在我的节点上工作，节点仍由我管理。
