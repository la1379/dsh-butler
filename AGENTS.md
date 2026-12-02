# dsh-butler

DSH web 插件 + 配套 CLI，用一份 `board.json` 管项目进度。

- 插件源码 `src/dsh-butler/`：`index.js` 服务端、`client.js` 面板、`panel.html` 启动壳
- CLI 两份逐字相同：`scripts/butler.mjs`（本仓库开发用）、`src/dsh-butler/butler-cli.mjs`（发布到 npm 那份）。`test/cli-portable.mjs` 盯着它们不许分叉
- 测试 `test/`

## 跑测试

```bash
node test/all.mjs
```

一条命令跑完，最后一行是「N 套全绿，共 M 条断言」。直接放进 `test/` 的 `.mjs` 会被自动收进来。

## 改代码

改插件源码分两步，缺一不生效：

1. 改 `src/dsh-butler/` 和 `test/`
2. `& '.\scripts\sync-plugin.ps1'` 同步到 DSH profile，然后逐个比 SHA256

前端（`client.js`、`panel.html`）是每次请求现读磁盘，同步完刷新页面就行。`index.js` 是服务端代码，**必须整进程重启 DSH**——只 touch 文件不生效。

## 硬约束

1. 绝不用 `process.exit()`，只设 `process.exitCode`。测试成败靠退出码，提前 exit 会吞掉后面的断言。
2. 写 profile 的 JSON 一律用 Node。PowerShell 5.1 会加 UTF-8 BOM，DSH 起不来（崩在读 profile 清单时的 U+FEFF）。
3. `scripts/sync-plugin.ps1` 必须带 UTF-8 BOM。用编辑工具改它会把 BOM 去掉，PS 5.1 按 GBK 读会整篇解析失败。
4. 命令行传长中文会 GBK 炸：写文件再读，或用 `--file`。
5. `board.json` 是单一真相。程序改它走 `withFileLock()`（`src/dsh-butler/board-lock.js`）；手改先备份。
6. 新卡用 `nextId()` 发号（`src/dsh-butler/card-ids.js`）。别自己找最小空号位——规则是「所有前缀的最大号 + 1」。
7. 测试不许依赖仓库根的真 `board.json`：用 `test/_lib/real-board.mjs` 的 `loadRealBoard()`，没有真板时降到 `board.example.json` 或 skip。

## 派卡

用这个插件管项目时，开工先看三样：`node scripts/butler.mjs board`（板上有什么）、`handoff/` 最新那份（下一步）、`project.md` 的「踩坑与教训」（以前踩过什么）。

- 卡分四段：做什么 / 已知什么 / 走哪条路 / 怎么验收。`prompt` 写 400~700 字最好用，超过 1500 字工人容易逐项试一遍然后跑偏。
- `scope` 是白名单，列这张卡允许改的路径。临时脚本目录也要写进去，否则会被报越界。
- 卡在 `doing` 期间别动它 `scope` 里的文件。工人在跑的时候改地板，它会把你的改动当成自己弄坏的，然后花几十步查错。
- 别信工人自己说「做完了」。查三样：文件时间戳、`git status`、交付物在不在。对不上就当没做完。

## 更多

设计取舍、踩坑记录见 `project.md`；用法见 `README.md`。
