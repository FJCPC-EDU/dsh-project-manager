# DSH 项目经理

跨工作区派发任务、跟踪会话完成状态，并在侧栏提供永久删除会话入口。

## 安装

在 DSH 插件管理器中从公开插件源安装 `FJCPC-EDU/dsh-project-manager`，或安装本目录/打包后的插件 bundle；重启 Host 使 Host 模块生效，再刷新 Web 界面。插件由 `package.json` 的 `dsh.bundle.patch` 注册。

要求 DSH 支持客户端 slots、`agents`、`sessions`、`sessionPersistence`、`sessionController`、`sessionQuery`、`workspaceRegistry`、`schedule` 服务和 Node.js 内置 `node:sqlite`（DSH 自带 Node 24）。

## 使用

- 侧栏「项目经理」打开派发面板；Host 会创建并持久化一个专属经理会话，点击「打开经理会话」可切入。
- 选择工作区并描述任务。自动匹配只依赖工作区标题与目录路径；唯一高分时自动选中，无法确定时要求选择工作区。
- 「自动续用/必要时新建」使用最近更新的非经理会话；如无会话则新建。「续用已有会话」要求明确选择会话；「新建会话」总是新建。
- 已派发任务显示运行、待输入、完成或失败状态。仅 `turn/end` 的 `reason.kind === 'completed'` 记为完成；同一会话同时只允许有一个正在跟踪的经理任务。
- 会话行尾红色垃圾桶会立即永久删除，不弹确认框，不归档、不备份。先阻止该 ID 的新写入与恢复，发送取消和工作区停止请求、等待空闲，再通过公开的 `AgentHandle.dispose()` 释放运行实例和会话文件句柄，随后清理日志、回退快照、投影缓存、工作区登记、关联定时任务、索引及经理任务状态。共享内容寻址附件不会删除；墓碑仅保存已删除 ID，不保存会话内容。
- 插件必须在会话恢复前加载，才能捕获其公开释放句柄。热加载前已存在的运行实例若没有可用句柄，会明确报错并保留文件；重启 Host 后重试。其他部分失败会显示具体失败项，重试会继续清理墓碑背后的残留数据，不把“已隐藏”当作“已删干净”。

## 数据

- 经理状态：`$DSH_PROFILE_DIR/project-manager/state.json`（未设置 profile 时依次使用 `$DSH_HOME`、`$HOME/.dsh`）。包含经理会话 ID 和最多 500 条派发记录。
- 删除墓碑：`$DSH_HOME/project-manager/deleted-sessions.json`。
- 硬删除需要有效的 `DSH_HOME`，或可查询会话路径的 `sessionPersistence` 服务。

## 验证

```sh
npm test
```

测试在系统临时目录构造隔离数据，不会访问真实 DSH 会话数据。

CI 在 Windows / Linux 的 Node 24 上运行测试并生成 npm 插件包，支持手动触发；构建产物保存在对应 Actions 运行的 Artifacts 中。

## 已知限制

工作区匹配仅用标题/路径的简单词项评分；模糊时要求用户选择，不会检索全部历史消息。完成事件会把捕获到的文本结果回写到经理专属会话，同时保存在任务面板。硬删除使用 DSH 当前公开会话服务之上的 Host 持久化兼容实现；升级 DSH 后应重新运行删除测试并检查 `sessionQuery.listSessions` 仍为有效过滤点。
