# 本机 HTTP 接口

协作服务通过回环地址向浏览器和其他本机客户端提供 HTTP 接口。服务以本机用户的身份处理请求，核对目标资源的归属，并确定用户发言的作者。[本机身份](../../../services/amadeusd/internal/app/local.go) · [协作服务](../collaboration/README.md)

## 身份与提交

写请求成功表示协作事务已经提交。若操作还需要 Runtime 执行，执行结果由资源的后续状态反映。创建 Thread 或追加用户 Post 时，客户端为提交分配稳定身份。响应丢失后用原身份和原内容重试会取得原记录，同一身份提交不同内容会产生冲突。[提交与重放](../../../services/amadeusd/internal/app/project/thread.go) · [执行中停止的提交](../../../services/amadeusd/internal/app/project/stop.go)

## 快照与通知

读接口提供目录、Thread 列表或详情的当前快照。目录快照区分已保存的执行端身份和当前连接的就绪状态，并同时提供已保存的 Agent 注册（`agents`）、各引擎的可用状态及不可用原因（`engines`）。[查询入口](../../../services/amadeusd/internal/app/api.go)

服务在协作变更提交后发出通知，指出哪些资源需要重读。通知允许合并，客户端通过重新读取快照取得当前值，包括重连期间发生的变化。[提交后通知](../../../services/amadeusd/internal/app/project/store.go) · [浏览器客户端](../browser.md)
