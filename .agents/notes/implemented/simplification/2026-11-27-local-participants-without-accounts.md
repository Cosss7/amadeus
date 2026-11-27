# 单机协作使用固定的人类参与者

## 问题

单机版曾把固定的 `local-user` 写入数据库，并给每个协作 HTTP 请求注入同一身份。项目、Thread、Agent 注册和 Router 配置都按这个身份查询。Worker 的提示词只展示 Post 作者名称，无法区分同名的用户和 Agent。 [单机与云端部署](../architecture/2026-11-24-local-first-deployment.md#决定)

## 决定

本机实例直接持有项目、Thread、Agent 注册和一份 Christina 的执行配置。删除固定账号表、请求身份和所有者过滤。用户发帖时，协作服务记录固定的人类作者 `local-user`，显示名为「你」。Agent 署名由原 Run 确定。Thread 的创建者仍根据首帖作者记录，交办人也可以从触发 Post 确定。待答记录指向具体的发问 Post，在对应 Thread 回答后接续原会话。 [协作存储](../../../../services/amadeusd/internal/app/project/store.go) · [作者与提交](../../../../docs/domain/collaboration/threads.md)

Worker 提示词沿用现有 XML 区块，以 `author_kind` 区分人类和 Agent。引用已编辑的 Post 版本时，另外标记编辑者类型和显示名。协作服务依据原 Run、Project、Thread 和 Session 校验 Agent 工具操作。 [Worker 提示词](../../../../docs/reference/execution-protocol.md#命令与执行身份) · [Agent 协作权限](../../../../docs/domain/collaboration/agents.md#协作权限)

云端协作按既有部署决定推进。独立部署的云端服务负责账号、云项目的共享记录和成员授权。获授权的 `amadeusd` 执行设备接收云项目派发，并在本机核对项目与目录授权。 [单机与云端部署](../architecture/2026-11-24-local-first-deployment.md#决定)

## 考虑过的方案

保留固定账号和所有者过滤，可以沿用账号式查询。单机路由为每次请求提供同一个身份，这些查询的用户维度只有一个值。云项目成员和设备授权由独立的云端服务负责。

## 收益与代价

本机协作直接按实例取得项目和注册配置，Post 继续说明发言来自谁。原 Run 和项目、Thread、Session 的关联仍有具体的权限和接续用途。创建 Thread 和发帖重试继续使用原提交身份及原参数。应用会拒绝带旧本机身份表的开发库，开发者可指定新的数据库路径以保留原数据库文件。 [重试与接续规则](../../../../docs/domain/collaboration/threads.md#发布与重试) · [开发库切换](../../../../docs/reference/local-instance.md#数据库归属)
