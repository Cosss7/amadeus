# 本机实例

`amadeusd` 是本机的部署单元。它在一个进程内提供 Web 和 HTTP 服务，组装协作服务与 Runtime，并持有两者使用的 SQLite 文件。CLI 托管这个进程，管理实例身份和启停。在同一台机器上，每个文件数据库同一时间只能由一个服务实例打开。[服务组装](../../services/amadeusd/local_daemon.go) · [数据库所有权](../../services/amadeusd/internal/localdb/database.go)

## 实例归属

一个托管实例归属于启动它的代码目录和服务地址。启动器登记本次实例身份，持有子进程和专用控制通道。它核对提供 HTTP 服务的确实是自己启动的子进程，才确认就绪。停止也针对同一实例，须确认子进程退出并完成所属实例记录的清理。服务就绪表示这个实例可以接收请求，各引擎的可用状态由 Runtime 报告。[启动与进程托管](../../apps/cli/src/main.ts) · [实例身份与停止确认](../../apps/cli/src/instance-control.ts) · [引擎可用性](runtime/engines.md#驱动装配与可用性)

## 数据库归属

协作服务持有讨论与工作记录，Runtime 持有执行账本。共用数据库使协作服务能够在同一事务中应用已经持久化的执行结果并清除其待交付记录。引擎进程和工作区文件处于这个事务之外，重启后的执行状态取决于 Runtime 留存的证据。[结果接收事务](../../services/amadeusd/internal/app/project/pending_result.go) · [执行契约](interfaces/execution.md)

## 目录授权

服务配置规定本实例可使用的本机目录，Runtime 在准备和使用工作区时核实真实路径及其归属。运行中的实例可更新目录授权；项目与 Thread 如何引用工作区由协作服务管理。[服务授权来源](../../services/amadeusd/launcher.go) · [项目与工作区的归属](collaboration/directories.md) · [Runtime 的工作区](runtime/worktrees.md)
