# 本机实例

一个 `amadeusd` 实例在同一进程内提供 Web 页面、本机 HTTP 接口、协作服务与执行器。服务在启动时读取部署配置，处理默认值、环境变量覆盖和路径解析，再把驱动配置交给执行适配器。CLI 可将 `--config FILE` 传给服务。[服务入口](../../services/amadeusd/main.go) · [启动配置](../../services/amadeusd/config.go) · [执行适配器](drivers.md)

托管启动时，服务将配置中的监听地址报告给启动器，收到登记确认后继续初始化。启动器通过关闭 stdin 管道发起正常停机。登记完成前管道关闭时，服务直接退出。[托管入口](../../services/amadeusd/main.go) · [启动器](../../apps/cli/src/main.ts)

## 实例归属

服务先恢复执行账本，再核对协作侧未结的 Run。初始恢复成功后，服务才开始监听 HTTP。启动器按代码目录和服务地址登记实例，核对 `/health` 返回的 PID 确实来自本次启动的子进程后，才报告服务就绪。各驱动的可用性在目录快照中单独报告。停止请求也需要核对本次启动器的身份，地址上有服务应答但归属无法确认时，停止操作报错。[服务启动](../../services/amadeusd/daemon.go) · [健康检查](../../apps/cli/src/main.ts) · [实例身份核对](../../apps/cli/src/instance-control.ts) · [目录快照](http.md#快照与通知)

同一实例收到重复的停止请求，只执行一次关闭。子进程正常退出后，启动器才清理本次实例登记。调用方确认启动器已退出、其登记已清除，才能报告停止完成。[子进程退出与清理](../../apps/cli/src/main.ts) · [并发停止与归属核验用例](../../tests/integration/shutdown.e2e.test.ts)

## 数据库归属

同一数据库路径一次只由一个服务实例占用。协作服务维护讨论和工作记录，执行器维护执行账本。两者共用本机数据库。协作服务接收执行结果时，应用结果和确认接收必须一起成功，失败时原结果仍可重新交付。工作区文件与驱动进程的变化在这次提交之外。[数据库独占](../../services/amadeusd/internal/localdb/database.go) · [结果接收事务](../../services/amadeusd/internal/app/project/pending_result.go)

服务拒绝打开带旧本机身份表（`local_identity`）或旧节点记录的开发库。执行配置和原生会话句柄改用 `driverId` 后，升级前的开发库也需要重新初始化。用 `database` 指定新的数据库文件，原开发库可保存在原路径。[结构检查](../../services/amadeusd/internal/app/project/store.go) · [开发期数据库版本](../../.agents/notes/implemented/architecture/2026-11-23-pre-release-database-version.md)

服务关闭时先暂停派发，再让执行器收尾。已经保存、来不及交付的执行事实可以在重启后补传。若已观察到的终态始终无法保存，服务以失败退出，下次启动依据账本核实原执行。[服务关闭](../../services/amadeusd/daemon.go) · [终态保存失败与重启用例](../../tests/integration/fact-persistence.e2e.test.ts)

## 目录授权

本机配置决定本实例可使用哪些目录。执行器在启动时核实每个授权根目录，配置修改在重启后生效。准备或使用工作区时，即使项目目录早已登记，仍须按本次启动的授权核实真实路径及项目归属。[启动配置](../../services/amadeusd/config.go) · [授权生效与执行前核验](../../services/amadeusd/internal/executor/executor.go) · [工作区使用条件](../domain/execution/workspaces.md)
