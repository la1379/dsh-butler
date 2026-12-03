# 更新记录

本文件按 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 格式写，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

（以后的新改动写这里，发布时整段搬到按版本号命名的小节下。）

## [0.1.1] - 2026-12-03

修的是**升级路径**，不是功能：从旧版装上来会直接崩在 web boot。

### 修复

- 老 profile 升级后插件起不来：v0.1.0 把包名从 `dsh-butler` 改成 `dsh-butler-board`，但 `file:` 安装不会给已有的安装目录改名，老 profile 里仍留着 `node_modules/dsh-butler`。宿主按 `cordis.patch.yml` 里 `insert.name`（包名 `dsh-butler-board`）去 `node_modules` 里解析模块，解析不到就报 `web boot: 1 entry did not activate` / `dsh-butler-board: import failed`，界面上只弹「应用无法启动或已意外停止」。全新安装不受影响（装出来就叫 `dsh-butler-board`），坏的只有「留着老目录」这一种情况。README 新增「从旧版升级（会崩，必须先做这一步）」一节：先删老目录再装。
- 本机一直没复现的原因：`scripts/sync-plugin.ps1` 的 exclude 把 `package.json` 和 `cordis.patch.yml` 排除在同步外，本机 profile 里那份 patch 还是老的 `name: dsh-butler`，跟本地目录名一致。这个 exclude 不改。

### 新增

- `scripts/check-install.mjs`：只读检查安装是否一致。读 profile 的 `dsh.profile.bundles`、`node_modules` 下实际存在的本插件目录、本仓库 patch 的 `insert.name` 和 `package.json` 的 `name`，四处摊开比对；对不上打印逐条现状和「删旧目录重装」的命令。退出码：一致 0、不一致 1。用法 `node scripts/check-install.mjs [--profile desktop]`。
- `test/install-name.mjs`：守名字一致性的测试套。patch 的 `insert.name` 与包名逐字相等、`insert.id` 仍是 `dsh-butler`、`files` 白名单覆盖 `index.js` 直接 import 的每个本地模块（`audit-log.js` / `board-lock.js` / `card-ids.js` / `data-dir.js`）并包含 `cordis.patch.yml`、README 里升级说明还在、`check-install.mjs` 在造出的不一致/一致两个假 profile 上分别返回 1 和 0。

## [0.1.0] - 2026-12-03

首发版本。npm 包名 `dsh-butler-board`，仓库名 `dsh-butler`。

### 变更

- 包名从 `dsh-butler` 改为 `dsh-butler-board`：npm 上的 `dsh-butler` 已被 `fegnze/dsh-butler@0.10.4` 占用，是完全无关的另一套东西。仓库名不改；`cordis.patch.yml` 的 `insert.name` 与包名一致，`insert.id` 与导出的 `name` 保持 `dsh-butler`（三者本来就可以不同，同机 `dsh-see-screen` 也是这样）。

### 新增

- 看板小窗：读 `board.json` 显示项目主线、卡片状态、认领会话的标题/代号/体量/活跃时间/压缩次数，10 秒轮询。
- 派卡：在面板或 CLI 里派一张卡，建真实会话并把卡的 `prompt` + `scope` + 工人守则拼成正文下发。
- 认领管家：一个工区只有一个管家，面板「开张」或 CLI `butler <会话id>` 认领。
- 开张：对空会话一次做完建板、认领管家、推送开机词三件事，板子只写一次。
- 盯卡提醒：结算每 60 秒扫一次派出去的卡，看 `scope` 越界、最近一次写文件距今过久（空转）、日志长时间没动静（可能已死）三类信号，异常写进卡的 `watch` 字段并推提醒给管家，同一张卡 30 分钟内不重复报。
- 派卡前预览：点「派出去」先摊开工人实际会收到的那段话，改完点「通过并派出去」才真派；预览这一步不写盘、不建会话。
- 交接档：`handoff` 生成七段式交接记录（头部 / 现状 / 已完成 / 在途 / 下一步 / 待拍板 / 路径速查），写盘前过禁写粗筛，写前过三道闸门（去重 / 速率 / 无下一步）。
- CLI：`butler-cli.mjs` 提供 board / mainline / add / move / archive / unarchive / note / claim / unclaim / propose / accept / drop / handoff / log / butler / token / dispatch / say / abort 等命令，随插件包发布，不必每个工区各存一份副本。
- 多工作区数据目录：数据按 `<dshHome>/butler/workspaces/<编码>/` 落到各工区自己的目录，编码是「8 位哈希前缀 + 可读后缀」，同一路径的四种写法（正斜杠 / 反斜杠 / 带尾斜杠 / 小写盘符）落到同一个目录。
- 零路径配置：默认不写 `workspaceCwd` / `boardPath`，插件按 `DSH_WORKSPACE` → 进程工作目录 → `$DSH_HOME` 自行推导要读哪块板，推导结果在 `/butler/api/state` 的 `config` 字段里可查（`derived: true`）。

### 修复

- 结算判早了：会话一轮跑完但队列里还压着下一条消息时（`agent/inbox/spliced` 紧跟 `turn/end`），不再判「这一轮结束」，卡不会提前退回未开。本机 31 个会话里这种窗口有 46 个，中位 74 秒，最长 8 天。
- 空转误报：原来按「连续 8 步没写文件」判空转，跑一次全量测试就被误报（一步三分钟 vs 读八个文件二十秒，步数和耗时没关系）。改成看「最近一次写文件到现在超过 15 分钟」。
- 提醒节流失效：状态在 `ok` 和 `stalled` 之间来回摆时，`alertedAt` 被丢掉，30 分钟节流变成每轮都报。
- 干净 clone 下来 4 套测试假红：仓库里存的是 LF，Windows Git 默认 `core.autocrlf=true` 会在 checkout 时转成 CRLF，而测试里有几处按行切源码再用 `/\/\/.*$/` 去注释——JS 里 `.` 不匹配 `\r`。加 `.gitattributes` 固定 `eol=lf`。
- `test/smoke.mjs` 依赖本机会话文件：干净 clone 上没有那个工作区的会话目录，四条断言报「会话目录存在 / 扫到会话 / 会话带体量 / titles 落盘」。改成拿不到就跳过，并说明原因。
- 打包漏文件：`package.json` 的 `files` 白名单漏了 `card-ids.js`（`index.js` 直接 import 它），当时 `npm pack` 出来装的插件会起不来。补上，并加断言「扫每个 .js 的相对 import，逐个核 files 覆盖」。
- `ok` 分支写 `card.watch` 时把 `alertedAt` 丢了（同上第二条的伴生问题）。

### 变更

- 面板配色重做：四套深色 + 一套浅色，色相取自七组网页配色方案的视频；删掉原来三套（靛蓝、朱砂、监控）。三层底板（页面 / 卡片 / 顶栏）亮度差拉到 ≥29，文字对比度全部过 4.5:1。
- 面板外观可调：宽度（内嵌 280/330/400，独立窗口 360/420/520，保底 280）、透明度（最低 60%）、按 Esc 收起浮层。
- 卡面直接删卡：未开且没派过会话的卡，右侧有「删除」，不用进编辑条。
- `board` 撞号提示按前缀分组：同前缀标「真撞号」，跨前缀标「历史遗留」。
- 读板的读路径永不建文件：`readBoardOrBlank` 遇到 ENOENT 只回空板 + `missing: true`。

[0.1.1]: https://github.com/la1379/dsh-butler/releases/tag/v0.1.1
[0.1.0]: https://github.com/la1379/dsh-butler/releases/tag/v0.1.0
