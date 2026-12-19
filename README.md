# dsh-butler（管家）

[![test](https://github.com/la1379/dsh-butler/actions/workflows/test.yml/badge.svg)](https://github.com/la1379/dsh-butler/actions/workflows/test.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![node >= 20](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](src/dsh-butler/package.json)

包名是 `@la1379/dsh-butler`，仓库名是 `dsh-butler`。

DSH web 插件，v0.1.3。在 DSH 界面右下角挂一个小窗，告诉你这个项目做到哪、哪张卡在谁手里、哪些会话该交接了。配套一个命令行工具，用来写卡、改状态、生成交接档。

## 目录

| 想干什么 | 跳到 |
|---|---|
| 装上、第一次跑起来 | [快速开始](#快速开始) |
| 搞清楚它平时怎么用、什么时候该交接 | [工作流程](#工作流程) |
| 照着现成的命令抄 | [使用示例](#使用示例) |
| 查某个命令、某个状态、某个字段 | [参数说明](#参数说明) |
| 装之前必须知道的坑 | [使用前须知](#使用前须知) |
| 它做不到什么 | [已知限制](#已知限制) |

## 它是什么 / 不是什么

是：一个读 `board.json` 的看板小窗。项目主线、卡片状态、卡片认领的会话（标题、代号、体量、多久前活跃、压缩次数）都从这份账本和本机会话日志里来。

是：一套约定。`board.json` 是唯一真相，写入走面板（加卡、改状态、派卡、归档）或 CLI（`src/dsh-butler/butler-cli.mjs`），两边写的是同一份账本。

不是任务管理系统。没有优先级、排期、甘特图、成员权限、评论。它只回答一个问题：这个项目现在做到哪。

不是聊天机器人。不对话、不自动干活、不自动开新会话。派活、验收、写交接档都得有人（或会话）主动做。

也不是工作区的会话管理器。小窗只列被卡片 `claim` 过的会话，同工作区里别的活只在底部报一个数。

适合：一个项目拆成 3～4 个会话接力做，你不想每次翻聊天记录确认进度。

## 快速开始

三步：装插件 → 重启 DSH → 看右下角有没有小窗。装法这一段全部读完再动手，升级老版本的话直接跳到下面「从 0.1.0 / 0.1.1 升级」。

### 装法

插件源码在 `src/dsh-butler/`，装进 DSH 的 desktop profile。

**通常不用改路径。** `src/dsh-butler/cordis.patch.yml` 里 `config` 是空的，插件会自己推导要读哪块板：

```
workspaceCwd：DSH_WORKSPACE  →  进程工作目录  →  $DSH_HOME   （取第一个真实存在的目录）
boardPath   ：<workspaceCwd>/board.json
```

推导结果不是暗箱：`/butler/api/ping` 和 `/butler/api/state` 的 `config` 字段会告诉你在读哪块板、是不是推出来的（`derived: true` 就是推导）。要固定到别的目录，就在 `cordis.patch.yml` 里填绝对路径，填了就不再推导：

```yaml
config:
  workspaceCwd: '<项目目录>'
  boardPath: '<项目目录>/board.json'
```

**装（推荐：一键安装）。** 在仓库根目录跑这一条：

```
node scripts/install-plugin.mjs --profile desktop
```

它会读 `src/dsh-butler/` 的包名和 `cordis.patch.yml`，把旧安装（`dsh-butler` / `dsh-butler-board` 的依赖键、`dsh.profile.bundles` 里的旧条目、`node_modules` 下的旧目录）清掉，整目录拷到 `node_modules/@la1379/dsh-butler`，再用 Node 写 profile 的 `package.json`（`dependencies` 加 `@la1379/dsh-butler`、`bundles` 加同名条目，写前备份 `package.json.bak-install-<时间>`）。**它不会重启 DSH**，装完要你自己重启才生效。

常用选项：

```
node scripts/install-plugin.mjs --profile desktop --dry-run      # 只打印计划，不动盘
node scripts/install-plugin.mjs --profile desktop --source <本地目录 | .tgz>
node scripts/install-plugin.mjs --profile desktop --source @la1379/dsh-butler --dsh <dsh 命令路径>
node scripts/install-plugin.mjs --profile desktop --no-clean     # 只警告，不删旧名字/旧目录
```

`--source @la1379/dsh-butler` 是发布到 npm 后的按包名装法：清完旧东西后委托 `dsh plugin add` 去装（要先 npm login 且包已发布）。`--dsh` 指定 dsh 命令；`--dsh-home` 或环境变量 `DSH_HOME` 可以换数据目录（测试用）。退出码：0 成功、1 安装动作失败、2 参数或输入不对。

**手动装法（旧路径，仍可用）。**

从 GitHub 装：

```
git clone https://github.com/la1379/dsh-butler.git
dsh plugin --profile desktop add file:<clone 下来的目录>/src/dsh-butler
```

用本地已有的源码装：

```
dsh plugin --profile desktop add file:<项目目录>/src/dsh-butler
```

`dsh` 不在 PATH 里的话，用完整路径。Windows 上的位置通常在：

```
<DSH 安装目录>/resources/runtime/cli/bin/dsh.cmd plugin --profile desktop add file:<项目目录>/src/dsh-butler
```

还没发 npm，所以上面都是本地 `file:` 路径装法（profile 里的包键名现在写进 `package.json` 了，是 `@la1379/dsh-butler`，装在 `node_modules/@la1379/dsh-butler`）。将来发布后可以直接按包名装：

```
dsh plugin --profile desktop add @la1379/dsh-butler
```

**重启 DSH。** 装完不重启不生效。

装之前备份 `~/.dsh/profiles/desktop/package.json`。这个文件被写出 UTF-8 BOM 会让 DSH 启动直接崩；要改就用 Node 或 Python 写，别用 PowerShell 的 `ConvertTo-Json` / `Out-File`。

重启后右下角没有小窗，先查 profile 的 `package.json` 里 `dsh.profile.bundles` 有没有这个插件包名——现在是 `@la1379/dsh-butler`，安装目录是 `node_modules/@la1379/dsh-butler`，没有就补一行再重启。

### 从 0.1.0 / 0.1.1 升级（会崩，必须先做这一步）

2026-12-03 到 12-07 之间包名曾经叫 `dsh-butler-board`（v0.1.0 和 v0.1.1 就是这么发的），那会儿装出来的目录叫 `node_modules/dsh-butler-board`。从 0.1.2 起包名统一回 `dsh-butler`，再后来改成 scope 形式 `@la1379/dsh-butler`，而 `file:` 安装**不会**按新包名给旧目录改名，宿主又是按 `cordis.patch.yml` 里 `insert.name`（也就是包名 `@la1379/dsh-butler`）去 `node_modules` 里找模块的——找不到，启动就崩：

```
web boot: 1 entry did not activate
@la1379/dsh-butler: import failed (see console for the import error)
```

界面上只弹一句「应用无法启动或已意外停止」，诊断日志落在 `<DSH 数据目录>\logs\crash-<时间>-web-boot.log`。

所以升级前**必须先删掉旧目录再装**。一键安装脚本会自动干这一步（删旧名字的依赖键、旧 bundles 条目、旧目录），不用手删；手动装的话用 Windows PowerShell：

```
Remove-Item "$HOME\.dsh\profiles\desktop\node_modules\dsh-butler" -Recurse -Force
Remove-Item "$HOME\.dsh\profiles\desktop\node_modules\dsh-butler-board" -Recurse -Force
dsh plugin --profile desktop add file:<clone 下来的目录>/src/dsh-butler
```

profile 不是 `desktop` 就换成你自己的名字；`dsh` 不在 PATH 里就用完整路径（见上面的装法）。

全新装（profile 里从没有过这个插件）不会有这个问题——直接 `add` 装出来就是 `node_modules/@la1379/dsh-butler`，跟 patch 一致，能用。坏的只有「profile 里还留着旧目录」这一种情况。

装完想确认，跑这条只读检查（不改任何文件）：

```
node scripts/check-install.mjs --profile desktop
```

它把 profile 的 `dsh.profile.bundles` 条目名、`node_modules` 里实际存在的目录名、本仓库 patch 的 `insert.name`、`package.json` 的 `name` 摊开比对。全对上打印「一致」，退出码 0；有任何一处对不上打印「不一致」+ 逐条现状 + 该删哪个目录，退出码 1。本机 desktop profile 用一键安装脚本迁移过之后就是「一致」；如果还看到「不一致」（多半是旧目录 `node_modules/dsh-butler` 没清掉），重跑一次 `node scripts/install-plugin.mjs --profile desktop`。

## 工作流程

一句话：**写卡 → 派卡 → 工人干 → 推待验收 → 你点头 → 写交接档**。插件负责把每一步的状态写进 `board.json` 并显示出来，不负责替你走这些步。

### 小窗

默认展开在右下角，距边 16px。装完长这样——最上面一行是主线，下面一排是状态筛选：

![小窗顶部：主线一句话、状态筛选 chip、卡片列表开头](docs/shots/01-顶部.png)

每张卡一行，左边是状态点，右边是标题、状态、认领会话（带 `已压 N 次` 和会话代号）：

![卡片列表：按状态固定排序，每行一张卡，含状态点、标题、备注摘要、卡号和会话](docs/shots/02-卡片列表.png)

- 拖：按住标题栏拖。位置记在 localStorage，重启还在。
- 收：点标题栏的「收起」，缩成右下角一个胶囊，显示「管家」和正在跑的工人数（板上、在做、真有会话的卡；一个都没有就写「空闲」）。点胶囊展开。收起态固定回右下角，不跟着你拖的位置。
- 配色：标题栏右侧显示当前配色名，点一下切下一套。顺序是灰蓝 → 深青 → 暖褐。第四套「监控」只在 `panel.html` 那个独立页里有；内嵌小窗的配色表目前只挂了三套，两边不是同一份。选择存在 localStorage，换主题不会丢。
- 刷新：10 秒轮询一次；页面切到后台就停，切回来立刻补一次。

小窗从上到下：

1. 主线：一句话，现在做到哪。
2. 状态筛选：一排 chip 带张数——`全部 | 在做 | 待验收 | 卡住 | 未开 | 已收 | 已归档`。点一颗只看那类，再点同一颗取消。
3. 卡片：每张一行，状态点 + 标题 + `在做 / 待验收 / 卡住 / 未开 / 已收`，认领会话的还带 `已压 N 次` 和会话代号。**排序固定**：在做 → 待验收 → 卡住 → 未开 → 已收 → 归档，组内保持原顺序。
4. 提议：只有待点头的才显示，带「派卡」「划掉」两个按钮。派卡会真建一个会话并下发任务（等同一次正常对话的额度）。
5. 管家的会话：**列全部会话**（2026-11 改的，原来只列有卡认领的，导致新会话没法任命管家）。每行标题、代号、体量、压缩次数、多久前活跃；有卡认领的打「派过活」小标，当前管家的那颗标「已任命」。区块标题给总数和总大小。
6. toast：操作结果，留在底部，直到下一次操作。

**没有「阶段」了。** 早期版本有个 phase 概念（把卡按大块分组），2026-11-01 整个删掉（净减 527 行），理由是实践下来那套分组一直在过期：新卡不知道该塞哪个阶段，最后全挤在编号最大的几个里。现在只有状态一维。

体量是会话目录的体积（主要是压缩后的日志），不是 token，也不是上下文用量。只能横向比「哪个重」，别当精确数字。

压缩次数 1 次起步显示「已压 N 次」；≥ 8 次（默认）追加灰色「建议交接」，体量 ≥ 4.5MB 追加灰色「较重」——只作提示不强制，不再整行标红。

### 交接档

会话快压满了、或者一张卡干完了，就得写交接档——这是「接力」的唯一凭据，新会话靠它接手。

```
node <插件目录>/butler-cli.mjs handoff --caller root --as <你的会话id>
```

生成 `handoff/<主线名>-<日期>.md`（主线名做净化，超 40 字截断）。

**两个参数都要给**：`--caller root` 放行子代理闸（子代理/非主会话禁止发起交接），`--as` 校验管家身份。缺任一都被拒并记审计。

内容固定**七段**（段标题逐字匹配，是规约不是描述）：

```
## 1. 头部          mainline / source-session / generated-by / relay-id
## 2. 一句话现状
## 3. 已完成（带证据路径）
## 4. 在途 / 待验收
## 5. 下一步        必须是非空的有序列表，否则拒绝接力（fail-closed）
## 6. 待所有者拍板
## 7. 路径速查 + 红线
```

档头固定一行禁写提示：**凭据值 / 内网地址 / 他人隐私 / 会话原文**——只写结论 + 出处。写盘前会做粗筛：命中凭据/私网IP/隐私正则的整行替换成「[已按禁写规则遮蔽]」，打印「已遮蔽 N 行」。（`127.0.0.1` 和 `localhost` 属于回环，合法不遮蔽。）

交接记录进 `audit/<年-月>.jsonl`（只追加），每行 `{ts, event, relayId, mainline, sourceSession, ok, reason}`，是「这次交接发生过没有」的权威源。三类事件：`handoff_written` / `handoff_gate_block` / `handoff_failed`。

写档前过**三道闸门**（任何一道卡住就拒、记 `handoff_gate_block`）：

- **去重闸**：同一源会话在主线下已交接过一次 → 拒「这个源会话已交接过」。
- **速率闸**：同主线（当月+上月）距离上次成功交接 < 20 分钟 → 拒。
- **无下一步闸**：第 5 段无非空有序项 → 只写档、不触发开新会话，记失败。

主线名只走一处归一化：去首尾空白、全角半角冒号归一（`：`→`:`）、大小写不折叠。

什么时候写：

- 任务边界：一张卡干完，或者卡住了，就写。这是主判据。
- 压缩次数 ≥ 8 次：强制写。实测 18 个压缩会话里，≥ 8 次的压缩后日志都从 1.67MB 起步，早期内容只剩摘要；3 次太早。面板现在显示成「建议交接 · 较重」（灰字，弱化提醒，不再强制红字）。
- 体量 ≥ 4.5MB 只提示，不触发交接。

「到点自己跑命令」仍是现状——自动**触发**（到压缩阈值自己写档）没做，做的是「提示 + 工具化」。

## 使用示例

### CLI

在项目根目录跑，无参看帮助。命令全表见 [参数说明](#参数说明)，这里只给日常最常用的几条：

```bash
# 加一张卡，默认 todo
node <插件目录>/butler-cli.mjs add "把装法补进 README"

# 带指令和备注，直接标 doing
node <插件目录>/butler-cli.mjs add "补安装段" --prompt "照着 src 的真实行为写，别抄 project.md" --note "交付前过一遍" --status doing

# 长 prompt 别塞命令行（长中文会 GBK 炸）：写进 UTF-8 文件，用 --prompt-file 指过去
node <插件目录>/butler-cli.mjs add "补安装段" --prompt-file state_tmp/prompt.txt --scope src/dsh-butler/index.js,test/doc-cli.mjs --permission danger-full-access --skill coding-skill

# 改一张已有的卡；不传的字段不动（--scope / --skill 给空值会清掉该字段）
node <插件目录>/butler-cli.mjs update c15 --prompt-file state_tmp/prompt.txt --permission workspace-write

# 改状态
node <插件目录>/butler-cli.mjs move c15 done

# 干完了推待验收（带会话的卡只能到这儿，不能自己标 done）
node <插件目录>/butler-cli.mjs move c15 review

# 把卡绑到一个开着的会话；会同时把状态改成 doing（id 换成你自己的）
node <插件目录>/butler-cli.mjs claim c15 session-xxxxxxxx

# 只写备注，不动状态
node <插件目录>/butler-cli.mjs note c15 "安装段已补，等验收" --as session-xxxxxxxx

# 提一张卡等人点头；出来的 id 是 pN，不是卡
node <插件目录>/butler-cli.mjs propose "面板配色统一成四套" --why "内嵌三套，独立页四套，容易看岔"
```

### 卡片怎么写

CLI 是「读板 → 改 → 写回」，整段在文件锁里（2026-11 加的）。多个写入方并发不会互相覆盖了，但仍然建议串行操作，出错好查。

- `add` 输出 `加了 cN：标题`，id 从现有最大号往上加，不回收。
  两条规则值得知道：
  - **认号不认前缀**。`c9`、`t9`、`k9` 都算「9 号已经用过」，下一个就是 10。这样板上不管以前发过什么前缀，新卡都不会撞出第二个 9 号。
  - **只增不复用**。删卡留下的洞不补——复用号会让某张卡备注里写的「见 c5」指到后来那张新卡上。

  发号在三个入口统一走后端：面板加卡只递一张**没有 id** 的卡，CLI 和第三方脚本 POST `/butler/api/board` 也一样由后端发号。手工起的描述型 id（`s1-bridge`、`example-1`）不参与数字号分配，原样保留。万一撞了号，后端不会拒绝，而是换一个号并在卡上记 `idWas`——面板上那张卡会显示成 `c68` 加一颗「原 c5」的虚线小标签。
- **卡号前缀是有来历的。** 早期没有统一发号规则，一批手工建的卡用了 `t`（t1~t43，
  当时没定含义，现在看是「早期手工批」）；现在的卡统一用 `c`。有些工区还自己定了语义前缀
  （比如聊天工区用 `d` / `m` / `h` / `r` 分类）。**这些都不要再新建了，新卡一律 `c`。**
  因为发号是「认号不认前缀」，`t1~t43` 把 1~43 号位占掉了，所以本工区才 120 张卡、号已到 83。
  老号不会改——卡正文和 `handoff/` 里有一百多处「见 t15」这种引用，改号会全指错人。
  两种撞号要分清：**同前缀**（两个 `c5`）是真撞号，`board` 会排在前面标出来；
  **跨前缀**（`c25` + `t25`）是历史遗留，正常。
- `move` / `add --status` 只认那五个状态，写错直接报错退出，不会改文件。
- `claim` 要完整会话 id，不是面板上截断过的代号。完整 id 在 `~/.dsh/sessions/<工作区编码目录>/` 下的会话目录名里（一串 UUID，可能带 `session-` 前缀）。`claim` 不验证会话存不存在，绑错了小窗就不显示这个会话。
- `propose` 出来的 `pN` 是提议；`accept pN` 才转成卡（`cN`），`drop pN` 划掉。

**`prompt` 要短。** 实测 400~700 字最好用。把它写成 1700 字、塞满「已排除项、现象、对照、验收清单」的，工人会以为要把所有可能性逐项试一遍，于是越跑越远——2026-11-04 一天里栽了两次。写法就四段：

```markdown
一句话说做什么。

已知：
- 三条事实，每条带出处（文件:行 / 实测数字 / commit）

路径：一条建议走法，不要给两个方案让人选。

验收：做到什么算完。
```

### 派卡前先过一眼审阅区

点「派卡」不会立刻发出去，先弹一个审阅区，把这四样摊开给你确认：**正文**（工人实际收到的 prompt）、**可改范围**（`scope`）、**只读参考**（`readScope`）、**点名的 skill**。顶部那行「工人会收到 N 字」是按字数算的，改了正文会跟着变。

![派卡审阅区：正文、可改范围、只读参考、点名的 skill、随卡下发的工人守则，右上角是「通过并派出去」](docs/shots/03-审阅区-有正文.png)

正文空着的时候，同一个按钮会变灰并当场说清为什么点不动，不会让你点了没反应：

![派卡审阅区空正文：按钮禁用，右上角红字写着「正文空着，派不出去」，正文框里是要你写什么](docs/shots/04-审阅区-空正文.png)

## 参数说明

### 命令表

`node <插件目录>/butler-cli.mjs` 无参，打印的就是这张：

```
管家 CLI
  node <插件目录>/butler-cli.mjs board [--archived|--all]      看当前看板
  node <插件目录>/butler-cli.mjs mainline <一句话>               改主线
  node <插件目录>/butler-cli.mjs add <标题> [--prompt X | --prompt-file <文件>] [--note X] [--status doing]
                                                       [--scope 路径] [--permission 档] [--skill 名字] [--preset 预设id]
  node <插件目录>/butler-cli.mjs update <卡id> [--prompt X | --prompt-file <文件>] [--scope 路径] [--permission 档] [--skill 名字]
  node <插件目录>/butler-cli.mjs move <卡id> <status>            改卡状态
  node <插件目录>/butler-cli.mjs archive <卡id>                  归档（只有 done 能归档）
  node <插件目录>/butler-cli.mjs unarchive <卡id>                取消归档
  node <插件目录>/butler-cli.mjs note <卡id> <备注> [--as 会话id]
  node <插件目录>/butler-cli.mjs claim <卡id> <会话id>           把卡绑到一个会话
  node <插件目录>/butler-cli.mjs unclaim <卡id>
  node <插件目录>/butler-cli.mjs propose <标题> [--why X]        提一张卡（等人点头）
  node <插件目录>/butler-cli.mjs accept <提议id>
  node <插件目录>/butler-cli.mjs drop <提议id>
  node <插件目录>/butler-cli.mjs handoff --caller root --as <源会话id>   写交接档
  node <插件目录>/butler-cli.mjs log <一句话>                    往 project.md 更新记录追加
  node <插件目录>/butler-cli.mjs butler [<会话id>]               认领/查看管家
  node <插件目录>/butler-cli.mjs token                          生成本地派卡 token
  node <插件目录>/butler-cli.mjs dispatch <卡id>                 派卡 → 建真实会话并下发任务
  node <插件目录>/butler-cli.mjs say <卡id> <文本> [--queue]      给派出去的会话补一句话
  node <插件目录>/butler-cli.mjs abort <卡id>                    叫停会话
  node <插件目录>/butler-cli.mjs reminder [list]                 看管家名下有哪些提醒
  node <插件目录>/butler-cli.mjs reminder set <提醒id> <间隔>     改间隔（30m / 2h / 900s，下限 60 秒）
  node <插件目录>/butler-cli.mjs reminder rm <提醒id>            删掉一条提醒

status: todo | doing | review | done | blocked
```

### 状态

**状态有五个**，界面显示成 未开 / 在做 / **待验收** / 已收 / 卡住。

`review`（待验收）是验收闸的落点：带 `sessionId` 的卡**不能自己标 done**，只能推到 `review` 等人点通过。这是刻意设计的——执行方不能自己结账。

### 全局选项 `--ws <绝对路径>`：管别的工区

```
node <插件目录>/butler-cli.mjs board --ws "D:/别的项目"
```

不带 `--ws` 就按当前目录推（当前目录有 `board.json` 就是它），其次看 `DSH_WORKSPACE`；都对不上就报错并列出候选，不静默兜底。有了它，**插件包里这一份能管所有工区**，不必每个工区各存一份副本。

> 为什么强调这个：以前每个工区各存一份 CLI 副本，副本一旦存下就再也不会更新。实测过三份分别是 70103 / 40463 / 32221 字节，最旧那份**连 `abort` 和 `say` 都没有**，而文档却让工人用它们。装了新插件的老工区不会得到新命令，也没有任何提示。
>
> 注意 token 是**每个工作区各一份**的（宿主校验时读「板所在目录」的 `.butler-token`），所以 `--ws` 指向别处时用那个工区的 token，不是本工区的。

### 管家身份：统筹命令要显式 `--as`

**管家身份一个关键坑**：CLI 在 shell 里跑时**读不到「当前是哪个会话」**——拿不到 DSH 会话 id。所以受管家专职闸门的统筹命令（`note` / `propose` / `accept` / `drop` / `handoff`）**都要显式传 `--as <你的会话id>`**（形如 `session-xxxxxxxx...`）。不传会被拒：`非管家会话，禁止统筹`。看当前管家是谁：`node <插件目录>/butler-cli.mjs butler`。

`add` / `move` / `claim` / `archive` / `dispatch` / `say` / `abort` **不受这道闸限制**——任何会话都能做。这是故意的（工人会话要能改自己那张卡），代价是它们也能改别人的卡，靠自觉。

### 卡上的 `prompt` / `scope` / `skills`：这是给工人看的

这三个字段是给工人看的，不写不影响老卡。

派卡（`dispatch`）时，下发给工人会话的正文是**四段拼起来**：

```
卡的 prompt        做什么 / 已知什么 / 走哪条路 / 怎么验收
scope（可选）      只允许改哪些路径（readScope 另有一份只读参考清单）
skills（可选）     这张卡点名的 skill，工人动手前先读一遍
工人守则.md        通用边界（边界 / 算完 / 汇报 / 代码规矩）
```

**`scope` 是字符串数组**，列这张卡允许改的路径：

```json
"scope": ["src/dsh-butler/index.js", "test/settle.mjs"]
```

工人拿到的是白名单，不是黑名单——黑名单会让人纠结「那这个算不算」。没写 `scope` 的卡不拼这段，不影响老卡。

改已有卡的 `scope` 用 `update`（不传的字段不动），不必手改 JSON：

```bash
node <插件目录>/butler-cli.mjs update c36 --scope src/dsh-butler/index.js,test/doc-cli.mjs
```

（`board.json` 是单一真相；手改先备份。程序改它走文件锁，手改和程序并发会互相覆盖。）

**`skills` 也是字符串数组**，卡上点名之后，工人动手前会先用 `skill` 工具把那几个 skill 读一遍：

```json
"skills": ["coding-skill", "docx"]
```

工人会话里**本来就有**完整 skill 清单，也有 `skill` 工具——但卡上不点名它不会主动去翻（c107 那张卡的会话日志 135 帧里 `skill` 调用是 0 次）。所以想让这张卡用某个 skill，写在这里，别指望它自己想起来。CLI 是 `add "标题" --prompt-file <文件> --skill coding-skill --skill docx`（也能 `--skill a,b` 逗号一次给），面板是派前审阅区最下面那个 skill 框。没写这个字段的卡不拼这段，不影响老卡。

## 使用前须知

装和用之前，这几条最容易踩：

1. **从 0.1.0 / 0.1.1 升级必须先删旧目录**，不删会启动崩（现象和日志见 [从 0.1.0 / 0.1.1 升级](#从-010--011-升级会崩必须先做这一步)）。
2. **装完必须重启 DSH**，不重启不生效。
3. **profile 的 `package.json` 被写出 UTF-8 BOM 会让 DSH 启动直接崩。** 要改这个文件就用 Node 或 Python 写，别用 PowerShell 的 `ConvertTo-Json` / `Out-File`。
4. **改源码之后。** 跑同步脚本，然后重启 DSH：

   ```
   powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/sync-plugin.ps1
   ```

   几点要注意：

   - **别用 `pwsh`**——很多机器 PATH 里没有，用 `powershell.exe`（或 `& "$PSHOME\powershell.exe"`）。
   - 脚本是**整目录同步**，不是照文件名清单拷。同步完会逐个比 SHA256，不一致就退出码 1。别自己写死文件名列表——2026-11-04 就因为这个漏了两个文件（`board-lock.js`、`工人守则.md`），profile 里的 `index.js` import 一个不存在的模块，插件起不来。
   - 脚本不碰 `package.json` 和 `cordis.patch.yml`；改了两者要走整进程重启（改 `cordis.patch.yml` 得重新 `add` 一次）。
   - 脚本打印的「必须重启 DSH」是真的：它只拷文件、不重启进程，拷完不重启等于没改（见[已知限制](#已知限制)）。

5. **前后端的生效方式不一样。** 改 `client.js` / `panel.html` 同步完刷新页面就行；改 `index.js`（服务端）必须整进程重启 DSH，只 touch 文件不生效。
6. **CLI 的 token 按工区各一份。** 宿主校验时读「板所在目录」的 `.butler-token`，`--ws` 指向别处就得用那个工区的 token。
7. **`handoff` 和改主线（`mainline`）只能走命令行。** 面板能做加卡、改标题、改状态、删卡、归档、派卡、补话、叫停，这两件还没搬进面板。

## 已知限制

1. **面板不是只读了。** 加卡、改标题、改状态、删卡、归档、派卡、补话、叫停都能直接在小窗里做，写的是同一份 `board.json`。还留在命令行那边的只有两件：写交接档（`handoff`）和改主线（`mainline`）。
2. **宿主路由对非浏览器请求返回 403。** 用 curl 之类直接打 `/butler/api/*` 会被挡。CLI 走的是另一条路（`/butler/local/*`，只收 loopback + token），不受这条影响。
3. **改完要重启 DSH 才生效——但分前后端。** 后端（`index.js`，路由和结算逻辑）必须整进程重启：宿主热重载实测不生效，新增的路由会一直 404。前端不一样：`/butler/client.js` 和 `/butler/panel` 是**每次请求现读磁盘**（`src/dsh-butler/index.js:4248`、`:4268`），同步完文件、浏览器刷新一下就见效，不用重启。桌面壳把 `Ctrl+R` 吞了，所以要在面板里另开一个窗口，或直接开 `/butler/panel`。
4. **独立窗口是主路线之一。** `/butler/panel` 本身就是一个能单独打开的完整页面：自带 React 和 `client.js`，页内限宽 420、铺满高度，浏览器直接开 `http://127.0.0.1:<宿主端口>/butler/panel` 就能用，不再需要拿浏览器 `--app` 参数另开一个窗口。小窗标题栏的「弹出」按钮走的就是这条路，带 `?ws=<工作区绝对路径>` 时可以指定看哪块板。
5. **自动写交接档仍然没做，** 做的是「提示 + 工具化」（面板灰字「建议交接」、`audit` 流水、三闸门）。「到点自动写档」需要能判断「源会话该交班了」的宿主侧触发器，还没接。
6. **派出去的卡有人盯，但只看两类信号。** 结算每 60 秒扫一次，看两件事：① 它碰的文件在不在卡的 `scope` 里（越界）；② 最近一次写文件到现在超过 15 分钟（空转，且只在派出满 15 分钟后才判，免得刚开工就误报）。结果写进卡的 `watch` 字段，`butler board` 会在卡号后面显示 `[越界] 文件名` 或 `[空转] 静默 N 分钟` 角标；异常还会主动推一条提醒给管家会话（同一张卡 30 分钟内只提醒一次）。卡结算完也会推一条「平安报」，不用一直刷新看。**它不判断活干得对不对，只看得见「没在写」和「写错地方」。**
7. **巡卡提醒是插件自己建的，不是靠人记得。** 结算轮在发完通知之后顺带看一眼：`doing` 有卡、且管家名下没有自己的提醒，就在宿主里建一条（标题 `巡卡 · c1、c2`，默认每 30 分钟，`patrolIntervalMs` 调）；`doing` 空了就把自己建的那条删掉。**只认自己建的那条**——按标题前缀认领，用户自己建的提醒不动。提醒不是「建一次管一辈子」：宿主在会话停止时会删掉该会话名下所有提醒，所以每轮都自愈重建。`butler reminder list|set|rm` 看、改、删；面板那半还没做。

## 宿主能力边界（调研实证，2026-10-29）

要不要在这台 DSH 上做新功能前先看这条，省得重新挖宿主源码。证据来源：已装第三方插件的真实调用点 + d.ts 宿主镜像（宿主 `app.asar` 是打包归档，没读到源码，只推断接口形状）。

**DSH 插件的宿主能直接做到的：**

- 改会话标题：`sessionTitle.rename(session, title)`，返回 `{title, eventSeq}`，改完钉住防自动再生（cursorlike `index.js:7097`）
- 读会话列表：`sessions.list.getSnapshot().byId[]` 有 `id / displayTitle / running?`（`running` 是**可选字段**，可为空，别当它恒在）
- fork 会话（继承上下文）：`sessions.fork({sessionId, atSeq})` → 新会话
- 建会话 / 发消息：宿主 `sessionController.create({cwd})` → `{sessionId}`、`sessionController.prompt(sessionId, text)`
- 定时轮询：宿主无 cron/timer 服务，但插件进程内 `setInterval` 完全可行（cursorlike 大量在用）

**规格要求、但这台 DSH 不提供（得自己搭或绕）：**

- **权限运行时段回读投影**：会话头只有 `cwd` + `agentPreset` 两个持久字段，**没有** read-only / workspace-write / danger-full-access 的档位可读回；`sessionController.create` 也没有权限参数。所以「建会话后读回它真正继承到的权限」做不到。
- **新会话首条 prompt 注入的现成机制**：要把源会话记忆/日志注入新会话，没有一站式 API，得用 `agents.create({meta, seed})` + `agent.inject` 手搓，且 inject 要权限。
- **事件驱动 / 定时的宿主调度通道**：只能自己 `setInterval` 轮询。

**当前这版 DSH 根本做不到的：**

- `create` 时指定 + 回读具体权限档。会话头只有 `cwd` + `agentPreset` 两个持久字段，客户端也读不到权限投影。**（中性提醒：当前 DSH 未暴露会话权限档位的读写接口；若后续宿主版本新增权限投影/参数，再回来复评「权限不降级」那套安全断言——参考规格 09 篇 §7。此为推测，不承诺 DSH 会加。）**

**多工作区并行（调研实证，2026-10-30，2026-11 补充）**：**DSH 插件是整进程单例**——`apply(ctx, rawConfig)` 只在启动时跑一次，`rawConfig` 是 cordis.patch.yml 里写死的静态 `config:` 块，DSH **不注入**任何工作区字段（`cordis-plugin-loader/src/index.ts` L60+L237、`cordis/lib/index.js` L1067-1072，「工作区是数据层」见 `dsh-workspace/lib/index.js` L210-216）。**所以「每工作区各装一份插件」在 DSH 不存在**（patch 只有一层，塞多份同 id 必撞 route/id）。

现状是**两层解决**：

- **宿主侧**：路由按请求带的 `?ws=` 绝对路径把板/会话/audit/titles 都路由到那个工作区目录（`resolveBoardForReq`），`/butler/api/*` 和 `/butler/local/*` 都支持。结算定时器还会读 `workspace.json` 把「有板的工作区」都扫一遍。
- **CLI 侧**：`--ws <绝对路径>` 让一份 CLI 能管任意工区，token 也按目标工区读。CLI 已在插件包内（`butler-cli.mjs`，c67），工作区不再需要副本。

老工区还按相对路径调 `scripts/butler.mjs`，所以仓库里那份留着，**内容与插件包里的 `butler-cli.mjs` 逐字相同**（`test/cli-portable.mjs:157` 有断言盯着，改 CLI 时两边都要改）。

## 目录里有什么

```
<项目目录>/
├── README.md               本文件
├── AGENTS.md               本工作区规则（覆盖全局 AGENTS.md）
├── project.md              项目记忆中枢 + 踩坑与教训
├── board.json              卡片账本（唯一真相）
├── handoff/                交接档 <主线名>-<日期>.md
├── audit/                  <年-月>.jsonl，只追加的审计流水
├── docs/shots/             README 里的四张面板截图
├── src/dsh-butler/         插件本体
│   ├── package.json        dsh.bundle.patch + dsh.client
│   ├── cordis.patch.yml    挂载行（config 留空，路径由插件推导）
│   ├── index.js            宿主：/butler/api、/butler/local、/butler/panel-data
│   ├── client.js           内嵌小窗
│   ├── panel.html          独立页
│   ├── board-lock.js       跨进程写锁 + 幂等账本
│   ├── data-dir.js         数据目录推导（~/.dsh/butler/workspaces/<编码>/）
│   ├── audit-log.js        audit 流水的读写与轮转
│   ├── butler-cli.mjs      管家 CLI（23 个命令，支持 --ws / --self-check）
│   ├── 管家开机词.md        插件标配：给接手会话的开工说明
│   └── 工人守则.md          插件标配：派卡时随 prompt 下发
├── scripts/
│   ├── butler.mjs          与插件包那份内容相同（老工区按相对路径调它，改要两边一起改）
│   └── sync-plugin.ps1     整目录同步进已装 profile + 哈希校验
├── test/                   63 套测试
```

`titles.json`、`session-titles.json`、`session-compaction.json` 是运行缓存，自动生成，别手改。

### 测试

```
node test/<名字>.mjs
```

63 套，每套自己打印 `PASS/FAIL` 和断言数（`node test/all.mjs` 一次跑完并汇总）：

| 套 | 管什么 |
|---|---|
| `smoke` | 离线冒烟，假 ctx 跑宿主路由 |
| `board-lock` | 跨进程写锁、并发不丢卡、幂等账本 |
| `settle` | 执行结算闭环（读 turn/end 判活） |
| `card-edit` | 面板改卡/加卡/删卡 |
| `card-ids` | 发号规则、撞号检测、前缀沿革 |
| `panel-html` | 独立页渲染 |
| `panel-review` | 内嵌小窗的验收按钮 |
| `watch` / `watch-alert` | 越界与空转判定、提醒节流 |
| `dispatch-preview` | 派卡前预览不写盘 |
| `static-routes` | 三条静态路由 + token 注入 + 403 窄路 |
| `review-gate` | 验收闸（带 sessionId 的卡不能自标 done） |
| `handoff` | 交接档七段 + 三闸门 |
| `doc-cli` | 文档要求的命令/状态，CLI 是否真支持 |
| `cli-portable` | 裸工作区里 CLI 能定位到板、守则不再指向 `scripts/butler.mjs`、`bin` 指向真文件、老副本还能跑 |
| `config-derive` | 零路径推导（`DSH_WORKSPACE` → cwd → `DSH_HOME`） |
| `data-dir` / `path-wiring` | 数据目录编码与三处常量接线 |
| `package-meta` | 发布白名单覆盖所有源码 import、按 pack 清单装起来能 import |
| `readme-nav` | README 的导航锚点、图片路径、徽章、章节顺序（本文件自己不烂） |
| `say` / `archive-cli` / `archived` / `butler-appoint` / `workspace-id` / `no-board` / `plain` / `liveness` / `worker-note` / `note-file` / `panel-*` / `auto-approve` / `card-permission` / `cli-permission` / `workspace-cwd` / `board-watch` / `butler-claim-gate` | 各自对应功能 |

`doc-cli` 是 2026-11-04 新增的：那天发现某个工区的旧 CLI 里 `STATUS` 没有 `review`，而开机词和工人守则都写「干完推 review」，工人推不动、卡停在 `blocked`。现在这条不一致会让测试直接红。

**从远端 clone 下来跑，行为和本机不一样是正常的。** 没有 `board.json` 时板走 `board.example.json`；没有这个工作区的会话目录时，`smoke` 会跳过会话相关几条并打印跳过原因，`panel-review` 的渲染那半也整段跳过。都不算失败。仓库带 `.gitattributes` 写死 `eol=lf`——Windows 版 Git 默认 `core.autocrlf=true`，不写死的话 checkout 出来是 CRLF，测试里有几处按行切源码再用 `//` 去注释的写法会整条不命中，四条回归断言集体假红。

冒烟测试：`node test/smoke.mjs`。用假 ctx 跑宿主路由，不需要启动 DSH；需要本机存在这个工作区的会话目录。有真板时跑完会往 `titles.json` 写一条 `test-session` 的假标题（用示例板时这一步跳过），介意就先备份。
