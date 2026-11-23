# Agent Note: 用户身份系统选型

Status: implemented

## Problem

Amadeus 此前以固定的本地用户处理协作请求。为支持多人在同一实例协作并为将来部署到公网打基础，控制面需要从登录确定实际操作人，并据此保存协作记录和检查项目权限。首批账号由实例管理员开通。选型需要权衡当前的部署成本，以及将来更换登录方式时对已有用户和协作记录的影响。 [账号与登录](../../../../docs/prd/implemented/2026-11-20-multi-user-accounts.md)

## Decision

Go 控制面维护本地账号和密码登录，使用 SCS 与其官方 SQLite 适配器管理应用会话，沿用控制面的 SQLite 驱动和数据库。退出时由服务端撤销当前会话。有效会话可在重启后继续使用。 [账号开通和会话实现](../../../../docs/architecture/control-plane/accounts.md) · [SCS](https://github.com/alexedwards/scs) · [SQLite 适配器](https://pkg.go.dev/github.com/alexedwards/scs/sqlite3store)

Amadeus 为每个用户分配稳定的内部 `user_id`。登录模块处理登录名和凭据。业务入口接收经服务端验证的用户 ID，Thread 创建身份、Post 作者和 Agent 注册所有者使用该 ID。项目成员授权也以该 ID 为输入，按项目访问隔离需求落地。 [项目访问隔离](../../../../docs/prd/proposed/2026-11-20-multi-user-project-access.md)

## Alternatives considered

**在控制面自行实现会话。** 直接用 SQLite 保存会话也能达到持久化和撤销要求。SCS 已提供令牌、Cookie、存储和撤销机制，复用这些能力可以减少控制面维护的认证代码。

**使用 Authboss。** 它提供更完整的 Go 登录和找回密码模块，仍需接入账号存储、服务端会话和现有 JSON 接口。当前管理员开通账号的流程较小，SCS 已覆盖需要复用的会话机制。 [Authboss 集成要求](https://github.com/aarondl/authboss#integration-requirements)

**部署 Keycloak、ZITADEL 或 Casdoor。** 独立的开源身份服务提供登录界面、账号管理和自助流程，可用标准协议接入。采用它们需要增加一套服务及其配置和运维。首版在现有控制面内开通和验证本地账号，待实际部署需要更完整的账号流程时再评估。 [Keycloak](https://www.keycloak.org/) · [ZITADEL](https://zitadel.com/docs/self-hosting/deploy/overview) · [Casdoor](https://casdoor.ai/docs/overview/)

**使用 Auth0 托管身份。** 托管服务可以承担身份系统运维，同时引入供应商、费用和账号数据托管的选择。首版在现有部署中自持账号，保留日后接入托管服务的路径。 [Auth0 用户管理](https://auth0.com/docs/manage-users/user-accounts)

**运行 Better Auth 认证服务。** 它提供现成的 TypeScript 账号流程。在当前 Go 控制面架构中需要额外运行 TypeScript 后端，并接通两边的身份验证。首版复用 Go 会话组件即可完成本地登录。 [Better Auth 安装](https://better-auth.com/docs/installation)

**采用 PocketBase。** 它已有 SQLite、账号管理界面和密码登录，但内置认证使用无状态令牌，逐会话退出仍需在应用侧实现。引入整套后端的收益有限。 [PocketBase 认证](https://pocketbase.io/docs/authentication/)

## Consequences

账号和会话共用控制面的现有部署。密码验证及开户由 Amadeus 维护。扩大公网准入范围涉及账号恢复、停用或自助管理时，根据届时需求评估完整身份服务。接入外部登录可以把验证过的外部身份关联到已有的内部用户 ID，保留应用会话、协作归属和项目成员引用。供应商和账号迁移方式在实际接入时确定。

集成回归覆盖实际开户命令、身份归属、旧 Cookie 重放和控制面重启。浏览器回归用两个独立会话核对登录和退出。会话到期由控制面测试推进时钟验证。 [账号集成回归](../../../../tests/integration/accounts.e2e.test.ts) · [浏览器回归](../../../../README.md#测试与验收)
