---
name: amadeus-patch-series
description: Use before implementing a coding task to plan and commit each independently verifiable change, or to organize existing work into a patch series.
---

# Amadeus 提交拆分

## 目标

### 任务划分

在开始代码任务前，参考**如何达到目标**中的规则规划每个 git commit 要做的事，每完成一个规划后就提交修改。

不用提交的任务不遵循这里的规则。

用户对提交另有明确要求时，遵循用户的要求。

### 整理已有改动

把已有 commits、uncommitted changes 或两者共同整理成符合 Linux kernel 普通贡献者要求的 patch series。整理前后的最终 tracked-file tree 必须一致。

## 如何达到目标

- 完整阅读 [普通贡献者要求原文](references/ordinary-contributor-requirements.md)，并将其直接作为 patch series 的验收标准，不用摘要替代。另行遵守仓库指令、`MAINTAINERS` 和相关 subsystem 的提交规则。
- 确定 base 和完整 change set，从最终代码的 logical structure 出发整理 commits，而不是保留 development chronology。每个 changed hunk 只归属一个 patch，并为 commits 编写适合作为永久 kernel history 的 message。
- 重写 history 前建立能够恢复 staged、unstaged 和 untracked changes 的 snapshot。已 published、reviewed 或被其他 branch 使用的 commits，必须得到用户明确授权后才能改写。
- 保留 authorship 和有依据的 trailers。只有用户确认署名者可以签署 Developer's Certificate of Origin 后，才添加 `Signed-off-by`；不得捏造 review 或 test trailers。
- 对每个 commit 运行适用的 builds 和 tests，并验证每个 boundary。没有实际执行的 build、boot、hardware test 或 configuration 必须标记为 unverified。
