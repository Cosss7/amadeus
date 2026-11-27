# 本机 HTTP API 使用 Go 标准库

## 问题

单机版由 `amadeusd` 一起提供 Web 页面和本机 HTTP API。维护接口时，需要决定路由与 handler 怎样组织，以及何时值得引入独立的接口规范。 [单机交付决策](2026-11-24-local-first-deployment.md) · [本机 HTTP 接口](../../../../docs/reference/http.md)

## 决定

沿用 `net/http` 的 `ServeMux`。只需解码请求、调用服务并写回响应的 handler 就地注册，例如 `POST /api/threads`。需要读取并组装多组数据的 handler 使用具名方法，例如 `GET /api/state` 使用 `a.state`。请求身份、请求体读取时限和写入前置条件由路由封装处理。HTTP 层负责解析请求和返回响应，`project` 服务负责项目归属、发布首帖和交办等协作规则。 [路由与 handler](../../../../services/amadeusd/internal/app/api.go) · [创建 Thread](../../../../services/amadeusd/internal/app/project/thread.go)

## 考虑过的方案

- **统一使用具名 handler。** 可以把路由集中成列表。对当前只做一次业务调用的接口，阅读完整请求处理会多一次跳转，具名方法更适合有独立处理逻辑的接口。
- **以 OpenAPI 规范生成类型和接口。** 可以为多个客户端提供共同的契约，同时引入规范维护和代码生成流程。当前本机服务与 Web 一起交付，接口改动可以在同一仓库同步完成。

## 收益与代价

简单的 HTTP 处理可以和路由一起阅读，复杂的响应组装有独立入口。服务端和 Web 客户端分别维护请求类型，修改接口时要同步核对两边。出现独立发布的客户端、确实需要共享和版本化接口契约时，再评估 OpenAPI。 [Go 请求类型](../../../../services/amadeusd/internal/app/project/model.go) · [Web 请求类型](../../../../apps/web/src/api.ts)
