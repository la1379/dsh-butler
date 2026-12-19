# 更新记录

本文件按 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 格式写，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### 新增

- **CLI 加卡/改卡补齐**（c143）：`add` 新增 `--prompt-file <文件>`（长中文写文件再传，跟 `say --file` 同一套，读不到就报错不建卡）和 `--permission <档>`（read-only / workspace-write / danger-full-access，非法值报错不建卡），另补 `--scope` 范围白名单；新增 `update <卡id>` 命令，支持 `--prompt` / `--prompt-file` / `--scope` / `--permission` / `--skill`，不传的字段一个不动，`--scope` / `--skill` 给空值会清字段，未知卡报错。空 prompt 的卡建出来派不出去的问题这下能补了。
- **面板顶部计数行拆两行**（c122）：卡数 / 在跑数 / 间隔点留在第一行，模型串（`c119 deepseek-… / c120 qwen…`）下沉成第二行，`whiteSpace:'normal'` 折行完整显示，不再被 ellipsis 截断。
- **审阅区「预设」「模型」默认折叠**（c123）：收起时整块不渲染进树，只留三条警告；真浏览器实测收起省 75px。
- **收起态胶囊能拖走、原位留虚线框**（c124）：拖走后原位渲染 `1px dashed` 锚点，点锚点归位；位置存 `localStorage`，`movedRef` 门闩区分点击开合与拖动。
- **面板提醒区**（c104）：巡卡提醒在面板上能看能改；默认收起、点开才 GET；改间隔 POST `{action:"update",id,everySeconds}`、删提醒 POST `{action:"delete",id}`，成功后重新 GET；<60 秒在前端就拦。
- **主线可改 + 短期目标便签**（c119），后补**多行可编辑**（c121）：主线非空时右侧多一颗「改」；便签读写 `board.notes`（数组 `[{text, at}]`），主线/便签/新增便签三处都是 `textarea`。
- **派卡时看得见、可指定模型**（c115）：`--model` 在建会话之前校验，顺序 `create → selectModel → 还原全局默认 → prompt`。
- **结算失败留痕**（c113）：`state().settleHealth = {consecutiveFailures, lastError, recent[]}`。
- **错误日志补全**（c132）：`audit/<YYYY-MM>.jsonl` 记 `butler_error`（`where/message/cardId/sessionId`，message 截 500 字），`state()` 固定带 `errorsHealth`；写审计失败只 `console.warn` 不抛。
- **board.json schema 版本**（c135）：`schemaVersion: 1`，旧板自动补版本并标 `migrated`，未来版本拒读且不写盘。
- **面板无障碍**（c133）：`aria-label` / `aria-expanded` / `aria-pressed` / `aria-modal` / `role` / `tabIndex` / `onKeyDown`，收起态胶囊可键盘操作。
- **主题变量**（c134）：`THEMES` 六套配色映射成 `--butler-*` CSS 变量（含 alpha 后缀变量），原 hex 与字段名不变。
- **自动打包**（c131）：`.github/workflows/release.yml`，tag push（`v*`）触发 → `release-check.mjs` 校验版本 → 全量测试 → `npm pack` → tar 清单与 `files` 白名单逐项核对 → 发 GitHub Release。
- **插件自带 skill `butler-workflow`**（c137）：聊天入口工作流随插件发布，`src/dsh-butler/butler-workflow.md`。
- **事件推送**（c136）：`/butler/api/events` SSE，写板成功广播 `event: board`，按 `boardPath` 过滤；客户端 `eventsUrl()` + `EventSource` 订阅（独立窗 token 拼 query），10 秒轮询保留兜底。

### 修复

- **打回 / 发消息改内联输入条**（c109/c117）：移除 `window.prompt`（Electron 里必抛），空原因/空消息弹 toast。
- **空正文的卡不许派**（c106/c117）：`canDispatch` 透给面板，空卡上禁用派卡按钮。
- **面板视觉重构**（c116）：四层字号、标签挪到框上方；**审阅区七个可用性缺陷**（c117）。
- **越界写盘记进审计流水**（c112）：`audit/` 记 `out_of_scope_write`。
- **CLI 原子写 rename 重试**（c118 后）：并发 `add` 撞 EPERM 不再丢卡。
- **真浏览器主链路测试**（c111）：`test/panel-e2e.mjs` 真 Edge + CDP 跑加卡 / 打回 / 通过；**prompt 桩改抛错**（c109）。
- **CI**（c110）：`.github/workflows/test.yml`。

### 变更

- **空转按时间判，不按步数**：守则通用层加「开工 45 分钟还没落第一笔写，停下汇报卡在哪」；`butler-workflow` 第五节、巡卡提醒、面板 tooltip 与 CLI 注释里的「连续 8 步 / 连续多步」全部改成「最后一次写文件已超过 15 分钟」，跟插件 `WATCH_STALL_WRITE_IDLE_MS` 的 15 分钟口径对齐。论文页专属的切片 / compress / PDF OCR / L10 模板留在本仓库层，不进通用层。
- **拆 `apply` / `Panel` / `main`**（c118/c125/c126）：`index.js` 九组纯函数搬成九个模块；`Panel()` 抽出 `cardNodeView`/`panelView`；`main()` 612 行拆成 21 个 `cmdXxx`。后续 c127–c130 继续拆 `dispatch`（418→153）、`settleDispatchedCards`（315→134）、`cardNodeView`（821→396）、`panelView`（742→270）。
- **README 对外化**（c120）：六段结构 + 目录导航 + 3 徽章 + 4 张真截图（`docs/shots/`）。

## [0.1.3] - 2026-12-16

这一版是**改名 + 首次真 tag 验 release 流水线**：包名改成带 scope 的 `@la1379/dsh-butler`，同时把发版脚本里写死的 `dsh-butler-<version>.tgz` 改成按 package.json 的 name 推导，`npm pack` 产物现在是 `la1379-dsh-butler-0.1.3.tgz`。

### 变更

- **包名改为 `@la1379/dsh-butler`**（c138）：package.json、cordis.patch.yml、client id、`check-install.mjs` 检查的安装目录、`sync-plugin.ps1` 同步目标全部跟着改；tgz 名称由包名推导（去掉 `@`、`/` 换 `-`），不再在脚本里写死。

## [0.1.2] - 2026-12-12

这一版改的都是**派卡链路上真踩出来的坑**：工人点了没反应的按钮、工人跑飞去找替代材料、工人有 skill 却一次不用。

### 新增

- **卡上点名 skill**（`card.skills`）。工人会话里本来就有完整 skill 清单、也有 `skill` 工具，但卡上不点名它不会主动去读——实测 c107 那张卡的会话日志 135 帧，`skill` 调用是 0 次。现在写进卡的 `skills` 数组，派卡时 `skillsBlockOf` 拼成独立一段下发「动手前先用 `skill` 工具读一遍，它不会自己加载」。CLI 是 `add "标题" --prompt ... --skill coding-skill --skill docx`（也能 `--skill a,b`），面板是派前审阅区最下面那个 skill 框。没写这个字段的卡不拼这段，老卡不受影响。
- **卡上的 `readScope`：只读参考清单**。原来 `scope` 只有一个语义（只允许改哪些路径），想让工人去读别的目录里的参考资料只能写进 `scope`，那就变成「允许改」了。现在 `scopeBlockOf` 渲染两段：`scope` 是「这张卡**只允许改动**下面这些路径」，`readScope` 是「下面这些是**只读参考**，可以读，但一个字节都不许改」。两个都空仍然返回空串。CLI `add --read-scope`（可重复或逗号分隔），面板审阅区多一个只读参考框。
- **`reminder` CLI 子命令**：`reminder [list]` / `reminder set <提醒id> <间隔>` / `reminder rm <提醒id>`。走 `/butler/local/reminders`（`/butler/api/reminders` 过 connection fence，CLI 裸打 403）。`formatEvery(seconds)` 与 `parseEvery(raw)` 两个纯函数都 export：`parseEvery` 认四种写法（`900` / `900s` / `900秒` / `30m` / `2h`），看不懂返回 0 而不是猜。间隔短于 60 秒、看不懂、缺 id 都在本地就退，用户看到的是「间隔不能小于 60 秒」，不是宿主那句 `frequency_too_high`。

### 修复

- **面板「打回」点了没反应**。`client.js` 里打回和发消息都走 `window.prompt`，而 Electron 的渲染进程把它整个拆了——`DeepSeek Harness.exe` 里 `windowSetup` 是 `window.prompt=function(){throw new Error("prompt() is not supported.")}`，**无条件**（`confirm`/`alert` 没被改，所以「通过」能用、「打回」必挂）。更糟的是当时 `const reason = String(window.prompt(...) ?? '').trim(); if (!reason) return` —— 抛错和空返回两条路都是静默 return，一个请求都不发、一个 toast 都不弹。现在打回和发消息都改成卡内联输入条（textarea + 确认/取消）：原因为空 `setToast('打回得写一句原因')`，空消息 `setToast('说点什么呢？空消息没发出去')`。两处 `window.confirm`（删卡、叫停）保留原生，加了 try/catch 兜底。`window.prompt` 在这份 client.js 里现在是 0 次。
- **空正文的卡不许派**。以前 `card.prompt || workerFallbackBody(card)` 会给没写正文的卡编一句「目标是把这个活干完」，看起来像张正常的卡。真实后果：一张卡没写要求，工人为找一个不存在的作业要求跑了 **186 次文件系统枚举**，最后在别的文件夹里撞上一个同名作业的图，照着那个干完了——全程没说过一句。现在 `dispatch` 在建会话之前拦：`ok:false` + 「这张卡没写正文，工人收到的只有一行标题。先把要做的事写进卡里再派。」兜底正文只在预览里用，`canDispatch` 一并透给面板，让「通过并派出去」在空卡上就是禁用的（当场补正文能解禁）。
- **派卡时写 board.json 失败会重试**。Windows 上杀毒和索引器会短暂占住目标文件，`rename` 抛 `EPERM`/`EACCES`/`EBUSY`。`writeJsonAtomic` 现在按 `[20, 40, 80, 160, 320]` 毫秒重试，只重试 rename，别的错误照旧抛。
- **`board.json` 读盘分层容错**。文件不存在 / 内容不是合法 JSON / 结构不对，三种情况分开返回，读错不再全靠异常传递；**读降级、写拒绝**：读的时候尽量降级成空白板并报明原因，写的时候宁可失败也不拿半份数据覆盖。
- **定时巡卡落到插件执行层**。以前「到点回来看板」只是开机词里的一句话，写不写全看管家记不记得。现在结算每轮调一次 `ensurePatrolReminder`：有 doing 卡且没提醒就建、有卡有提醒不动、没 doing 卡就删、都没有就什么都不做。放锁外、`create`/`list` 全 try/catch。宿主 `workspace/session-stop` 会清掉该会话全部提醒，所以靠每轮自愈重建，不能建一次管一辈子。
- **`test/smoke.mjs` 一条从来没跑过的断言**。它还在找工作区根目录的 `titles.json`，但标题缓存早搬到 `~/.dsh/butler/workspaces/<工作区编码>/session-titles.json` 了。以前本机没有 `board.json`，这段整体 skip，所以一直是假绿。改成用 `resolveDataDir()` 算路径，同时保留老路径兼容。

### 变更

- **包名统一回 `dsh-butler`**（去掉 `-board` 后缀）。2026-12-03 那次改名是为了避开 npm 上的重名，但本插件从没发过 npm，改名只换来「目录名与包名不一致」的一串坑：doctor 报 bundle-identity-drift 高危、宿主重扫 `node_modules` 时 import failed、`sync-plugin.ps1` 的硬编码目录名与包名对不上。现在源码目录、仓库名、`insert.id`、导出 `name`、`package.json` 的 `name` 五处完全一致。**装过 0.1.0 / 0.1.1 的人注意**：`node_modules` 里的目录名如果还叫 `dsh-butler-board`，先删掉再装，否则启动崩（`node scripts/check-install.mjs` 会告诉你哪几处对不上）。
- **工人守则拆两层**。通用层（`工人守则.md`，跟着包发给任何项目，压到 1500 字符以内）只写通用边界；项目专属内容放板目录的 `工人守则.local.md`。起因是有 71 张卡带 prompt、平均正文 3460 字节，而守则 3576 字符里 1653 字节（22%）是本机专属的目录清单，那些路径在别的项目一个都不存在，还要求工人「动手前先读 `工作区布局规范.md`」（那份文件也没有）。
- **派卡支持按 agent 预设建会话**。`sessionController.create` 的 `agentPreset` 字段以前从没传过，所有工人都跑 profile 默认的 `standard`，跟卡的用途无关。现在 `--preset` > 卡上 `agentPreset`，校验不在清单里会报「可用预设：…」，空值时**一个键都不带**（行为与改前逐字节相同）。面板有下拉，broken 的预设禁用并标注。
- **收起胶囊的数字改成「正在跑的工人数」**。原来数的是「在板上 + 有会话的卡」，待验收的卡会话还挂着但活已经停了，数进去回答不了「现在有没有人在干活」。现在口径是「在板上 + 在做 + 真有会话」，0 的时候写「空闲」。展开后的卡片区标题同源同数。
- **工人守则新增两条**：缺关键输入时停在卡上留 note 请人补，不许自己出去找替代品顶上；动手前先读卡上点名的 skill。同时把「权限由建卡的人定，不由你申请」补回沙箱那节。
- **管家开机词的定时巡卡落成 `schedule_create` 真提醒**，并加了一段「这张卡要用哪个 skill，派卡时点名」。根目录那份通用模板也同步加了。

### 验证

`node test/all.mjs` → 45 套全绿，3111 条断言。这几张卡各带一套新测试：`test/patrol.mjs`（62 条，巡卡）、`test/fs-atomic.mjs`（32 条，原子写重试）、`test/board-tolerance.mjs`（48 条，读板容错）、`test/cli-reminder.mjs`（31 条，reminder 子命令）。每张卡的闸门都做过反向验证（把闸门拆掉看断言会不会红）。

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

[0.1.2]: https://github.com/la1379/dsh-butler/releases/tag/v0.1.2
[0.1.1]: https://github.com/la1379/dsh-butler/releases/tag/v0.1.1
[0.1.0]: https://github.com/la1379/dsh-butler/releases/tag/v0.1.0
