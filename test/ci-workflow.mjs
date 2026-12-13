// ci-workflow：盯住 .github/workflows/test.yml（c110）。
//
// 这条流水线在 GitHub 上跑，本地起不了；所以把它「能错的地方」在本地钉住：
//   1. 文件在、非空
//   2. 工作流里跑的命令和本地实际跑的逐字相同（写成别的等于没跑）
//   3. 平台 / Node 版本 / 触发方式 / 超时都还在
//   4. 没有 npm install / npm ci / npm test（仓库零依赖，出现说明照抄了别的模板）
//   5. README 徽章 URL 指的 workflow 文件真的存在（URL 写错不报错，只会永远灰）
//   6. uses: 引用的每个 action 都带合规的大版本号（不许 @master / @latest / 不写）
//   7. 把工作流里每条 run: 命令抽出来，在本地真跑一遍（CI 里的命令在本机是绿的）
//
// 第 7 条有一个递归要防：本套自己会被 test/all.mjs 收进去。如果是 all.mjs 在跑本套，
// 「工作流里的命令」此刻正是外层那条进程，再起一层就无限递归——所以那种情况下跳过执行
// （跳得响，原因写在 SKIP 行里）。单跑 `node test/ci-workflow.mjs` 时才是真执行。
//
// YAML 不解析：仓库里没有 yaml 解析器，也不为这个加依赖、不联网 npx。
// 这里只做串级断言 + 缩进一致性检查，不自己写 YAML 解析器。
import { spawnSync } from 'node:child_process'
import {
  closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createReporter } from './_lib/assert.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const WORKFLOW_FILE = join(ROOT, '.github', 'workflows', 'test.yml')
const README_FILE = join(ROOT, 'README.md')
const REPO_SLUG = 'la1379/dsh-butler'

const { check, skip, finish } = createReporter()

// CI 里唯一有意义的动作。改这里要同步改 .github/workflows/test.yml。
const CI_COMMAND = 'node test/all.mjs'

const lines = (text) => text.split(/\r?\n/)
const top = (text) => text.split(/\r?\n/)

// —— 0. 文件在、非空 ——
let yml = ''
if (existsSync(WORKFLOW_FILE)) {
  yml = readFileSync(WORKFLOW_FILE, 'utf8')
  check('.github/workflows/test.yml 存在且非空', yml.trim().length > 0, '文件只有空白')
} else {
  check('.github/workflows/test.yml 存在且非空', false, WORKFLOW_FILE + ' 不存在')
}

// —— 1. CI 命令与本地实际跑的逐字相同 ——
// 只认单行写法 `run: <命令>`；写成 `run: |` 多行块时抽出来的是 `|`，下面的逐字断言会红。
const runCommands = lines(yml).map((line) => {
  const m = /^\s*(?:-\s*)?run:\s*(.+?)\s*$/.exec(line)
  return m ? m[1].trim() : null
}).filter(Boolean)
check(`工作流里有 run: ${CI_COMMAND}（逐字相同）`, runCommands.includes(CI_COMMAND),
  JSON.stringify(runCommands))

// —— 2. 平台 / Node 版本 / 触发 / 超时 / 并发 ——
check('runs-on: windows-latest', /^\s*runs-on:\s*windows-latest\s*$/m.test(yml), '')
check("node-version: '24'（单双引号都接受）", /^\s*node-version:\s*['"]24['"]\s*$/m.test(yml), '')
for (const event of ['push', 'pull_request', 'workflow_dispatch']) {
  check(`触发里有 ${event}`, new RegExp('^\\s*' + event + ':\\s*(#.*)?$', 'm').test(yml), '')
}
const timeoutMatch = /^\s*timeout-minutes:\s*(\d+)\s*$/m.exec(yml)
check('timeout-minutes 有值且 ≤ 30', Boolean(timeoutMatch) && Number(timeoutMatch[1]) > 0 && Number(timeoutMatch[1]) <= 30,
  timeoutMatch ? timeoutMatch[1] : '没写')
check('concurrency 配了 cancel-in-progress: true（同分支连推不排队）',
  /^\s*concurrency:/m.test(yml) && /^\s*cancel-in-progress:\s*true\s*$/m.test(yml), '')

// —— 3. 不许出现 npm install / npm ci / npm test ——
const npmHits = ['npm install', 'npm ci', 'npm test'].filter((word) => yml.includes(word))
check('工作流没有 npm install / npm ci / npm test', npmHits.length === 0, npmHits.join('、') || '无')

// —— 4. README 徽章指向的 workflow 文件真的存在 ——
// 徽章形如 [![test](<svg URL>)](<页面 URL>)，两个 URL 里都带 /actions/workflows/<文件名>。
const readmeLines = lines(existsSync(README_FILE) ? readFileSync(README_FILE, 'utf8') : '')
const badgeIndex = readmeLines.findIndex((line) => /\[!\[[^\]]*\]\(https:\/\/github\.com\/[^)\s]+\/badge\.svg\)/.test(line))
const badgeLine = badgeIndex >= 0 ? readmeLines[badgeIndex] : ''
const badgeUrls = Array.from(badgeLine.matchAll(/\((https:\/\/github\.com\/[^)\s]+)\)/g)).map((m) => m[1])
const badgeFiles = badgeUrls.map((url) => {
  const m = /\/actions\/workflows\/([^/\s]+?)(?:\/badge\.svg)?\/?$/.exec(url)
  return m ? m[1] : ''
})
const badgeRepo = badgeUrls.length ? (/^https:\/\/github\.com\/([^/]+\/[^/]+)\//.exec(badgeUrls[0])?.[1] ?? '') : ''
check(`README 顶部（前 6 行内）有徽章`, badgeIndex >= 0 && badgeIndex < 6, badgeIndex >= 0 ? `在第 ${badgeIndex + 1} 行` : '没找到')
check('README 徽章的仓库名跟远程一致（' + REPO_SLUG + '）', badgeRepo === REPO_SLUG, badgeRepo || '无')
check('README 徽章的 SVG 链接和页面链接指的是同一个 workflow 文件',
  badgeFiles.length === 2 && badgeFiles[0] !== '' && badgeFiles[0] === badgeFiles[1], JSON.stringify(badgeFiles))
check('README 徽章 URL 指的 workflow 文件存在（.github/workflows/ 下）',
  badgeFiles.length === 2 && badgeFiles[0] !== '' && existsSync(join(ROOT, '.github', 'workflows', badgeFiles[0])),
  badgeFiles[0] ? '.github/workflows/' + badgeFiles[0] : '没解析出文件名')
check('README 徽章指的就是 test.yml（跟被测的 workflow 是同一个文件）',
  badgeFiles.length === 2 && badgeFiles[0] === 'test.yml', JSON.stringify(badgeFiles))

// —— 5. uses: 的版本号写法合规 ——
const usesRefs = lines(yml).map((line) => {
  const m = /^\s*(?:-\s*)?uses:\s*(\S+)\s*$/.exec(line)
  return m ? m[1] : null
}).filter(Boolean)
const badRefs = usesRefs.filter((ref) => !/^[\w.-]+\/[\w.-]+@v\d+$/.test(ref))
check('工作流里至少有一个 uses:', usesRefs.length > 0, String(usesRefs.length))
check('uses: 全部带合规大版本号（形如 actions/checkout@v7，不许 @master / @latest / 不写版本）',
  usesRefs.length > 0 && badRefs.length === 0, badRefs.join('、') || '全部合规')

// —— 6. 同一 job 下各步骤以 `- ` 开头对齐 ——
const stepIndents = lines(yml)
  .filter((line) => /^\s*-\s*(name|uses|run):/.test(line))
  .map((line) => line.match(/^\s*/)[0].length)
check('各步骤以 `- ` 开头且缩进一致', stepIndents.length > 0 && stepIndents.every((n) => n === stepIndents[0]),
  JSON.stringify(stepIndents))

// —— 7. 把工作流里的 run 命令在本地真跑一遍 ——
// 抽出来的命令里只要含 npm 就跳过执行（本地不为这个装依赖），只保留上面的存在性断言。
// 子进程 stdio 走临时文件：Windows 沙箱禁管道 stdio（spawn 会 EPERM），跟 all.mjs 同一个做法。
if (!runCommands.length) {
  skip('本地执行工作流命令', '工作流里没抽出任何 run 命令')
} else if (runCommands.some((cmd) => /(^|\s)npm(\s|$)/.test(cmd))) {
  skip('本地执行工作流命令', '抽出来的命令含 npm，本地只断言它存在：' + JSON.stringify(runCommands))
} else if (process.env.BUTLER_TEST_REPORT === '1') {
  skip('本地执行工作流命令', '本套正被 test/all.mjs 跑着，外层就是这条命令本身，再起一层会无限递归')
} else {
  const scratch = mkdtempSync(join(tmpdir(), 'butler-ci-workflow-'))
  for (const cmd of runCommands) {
    const [name, ...args] = cmd.split(/\s+/)
    const exe = name === 'node' ? process.execPath : name
    const outFile = join(scratch, 'out.txt')
    const errFile = join(scratch, 'err.txt')
    const fo = openSync(outFile, 'w')
    const fe = openSync(errFile, 'w')
    let result
    try {
      result = spawnSync(exe, args, {
        cwd: ROOT,
        stdio: ['ignore', fo, fe],
        timeout: 10 * 60 * 1000,
        env: { ...process.env, BUTLER_TEST_REPORT: '' },
      })
    } finally {
      closeSync(fo)
      closeSync(fe)
    }
    const tail = (readFileSync(outFile, 'utf8') + readFileSync(errFile, 'utf8')).trim().split('\n').slice(-2).join(' | ')
    check(`工作流里的命令「${cmd}」在本地跑通（退出码 0）`, result.status === 0, `exit=${String(result.status)} ${tail}`)
  }
  try {
    rmSync(scratch, { recursive: true, force: true })
  } catch {
    // 删不掉不算测试失败：Windows 偶尔会被杀毒锁住，留着也无害。
  }
}

finish()
