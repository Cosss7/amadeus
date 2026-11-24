# 账号与登录会话

控制面在协作数据库中持有用户账号和 Web 登录会话。用户账号的稳定 ID 用于业务归属。登录名以 ASCII 小写保存并唯一，显示名可重名。密码记录保存 Argon2id 的随机盐、成本参数和摘要。[数据库与 HTTP 约定](../control-plane.md) · [账号存储](../../../services/amadeusd/internal/collaboration/project/accounts.go)

## 账号开通

管理员在控制面主机通过[本机 CLI](../cli.md#开通账号)运行开户命令。控制面二进制根据部署配置连接同一份 SQLite，单次插入创建账号。提交成功后命令输出登录名、显示名、用户 ID 和随机密码。运行中的控制面从 SQLite 读取账号，开户后即可登录。重名和无效输入返回错误，由数据库的唯一约束保证并发重名不会覆盖已有账号。

## 会话与请求身份

登录验证通过后，控制面用 SCS 生成随机令牌并写入 `account_session`。SCS 的 SQLite 适配器在同一数据库保存令牌摘要、应用数据和到期时间。浏览器 Cookie 使用 `HttpOnly`、`SameSite=Lax` 和 `/api` 路径，按本机端口区分实例。普通请求仅读取会话。会话在登录后七天到期，退出立即删除当前会话，重启仍可校验已保存的记录。[会话处理](../../../services/amadeusd/internal/collaboration/accounts.go)

用户业务入口从会话读取账号，将经验证的用户 ID 和显示名传给相应处理器。无效会话返回 `401`。浏览器写操作还检查请求来源。节点候选查询、连接和登记使用各自的入口。[Web 登录状态](../web.md#登录与会话) · [节点身份与接口](project-node-binding.md#接口)

| 入口 | 行为 |
|---|---|
| `POST /api/session` | 接收 `{login,password}`，验证通过后写会话 Cookie 并返回 `{userId,displayName}`。凭据错误时返回统一错误。 |
| `GET /api/session` | 返回当前会话的 `{userId,displayName}`。 |
| `DELETE /api/session` | 撤销当前会话，并清除浏览器 Cookie。 |
