# 更新记录

本文件按 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 格式写，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [0.1.0] - 2026-12-02

### 新增

- 看板小窗：读 `board.json` 显示项目主线、卡片状态、认领会话的标题/代号/体量/活跃时间/压缩次数，10 秒轮询。
- 派卡：在面板或 CLI 里派一张卡，建真实会话并把卡的 `prompt` + `scope` + 工人守则拼成正文下发。
- 认领管家：一个工区只有一个管家，面板「任命为管家」或 CLI `butler <会话id>` 认领。
- 开张：对空会话一次做完建板、认领管家、推送开机词三件事，板子只写一次。
- 盯卡提醒：结算每 60 秒扫一次派出去的卡，看 `scope` 越界和长时间只读不写（空转）两类信号，异常写进卡的 `watch` 字段并推提醒给管家。
- 派卡前预览：点「派出去」先摊开工人实际会收到的那段话，改完点「通过并派出去」才真派；预览这一步不写盘、不建会话。
- 交接档：`handoff` 生成七段式交接记录（头部 / 现状 / 已完成 / 在途 / 下一步 / 待拍板 / 路径速查），写盘前过禁写粗筛，写前过三道闸门（去重 / 速率 / 无下一步）。
- CLI：`butler-cli.mjs` 提供 board / mainline / add / move / archive / unarchive / note / claim / unclaim / propose / accept / drop / handoff / log / butler / token / dispatch / say / abort 等命令，随插件包发布，不必每个工区各存一份副本。
- 多工作区数据目录：数据按 `<dshHome>/butler/workspaces/<编码>/` 落到各工区自己的目录，编码是「8 位哈希前缀 + 可读后缀」，同一路径的四种写法（正斜杠 / 反斜杠 / 带尾斜杠 / 小写盘符）落到同一个目录。
- 零路径配置：默认不写 `workspaceCwd` / `boardPath`，插件按 `DSH_WORKSPACE` → 进程工作目录 → `$DSH_HOME` 自行推导要读哪块板，推导结果在 `/butler/api/state` 的 `config` 字段里可查（`derived: true`）。

[0.1.0]: https://github.com/la1379/dsh-butler/releases/tag/v0.1.0
