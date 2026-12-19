// doc-cli：文档让工人做的事，CLI 必须真的支持。
//
// 起因（2026-11-04）：另一个工区的一张卡跑到最后一步推不动——旧版 butler.mjs 的
// STATUS 里根本没有 review，而开机词和工人守则都写着「干完推 review」。
// 工人没违规，是工具和文档对不上，卡停在 blocked，谁也不知道为什么。
//
// 这类错很容易复发：改文档的人不知道 CLI 支持什么，改 CLI 的人不知道文档要求什么。
// 所以把它做成断言——两边对不上，测试直接红。
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const CLI = join(ROOT, 'scripts/butler.mjs')

let pass = 0
let fail = 0
const check = (label, cond, detail = '') => {
  if (cond) {
    pass += 1
    console.log('PASS  ' + label + (detail ? '  ' + detail : ''))
  } else {
    fail += 1
    console.log('FAIL  ' + label + (detail ? '  ' + detail : ''))
  }
}

// —— 1. 抓出 CLI 真正实现的命令 ——
const cliSrc = readFileSync(CLI, 'utf8')
const commands = new Set([...cliSrc.matchAll(/case '([a-z][a-z-]*)':/g)].map((m) => m[1]))
check('CLI 抓到了命令（说明解析没坏）', commands.size >= 15, 'n=' + commands.size)

// —— 2. 抓出 STATUS 支持的状态 ——
const statusMatch = /const STATUS = new Set\(\[([^\]]*)\]\)/.exec(cliSrc)
check('找得到 STATUS 定义', Boolean(statusMatch))
const statuses = new Set(
  (statusMatch?.[1] ?? '')
    .split(',')
    .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
    .filter(Boolean),
)
check('STATUS 里有 review（验收闸要推的状态）', statuses.has('review'), [...statuses].join(','))

// —— 3. STATUS_LABEL 要覆盖 STATUS 的每个值 ——
// 少一个的话，面板/CLI 打出来是原始英文，用户看不懂「review」是什么。
const labelMatch = /const STATUS_LABEL = \{([^}]*)\}/.exec(cliSrc)
check('找得到 STATUS_LABEL 定义', Boolean(labelMatch))
const labels = new Set(
  [...(labelMatch?.[1] ?? '').matchAll(/([a-z]+)\s*:/g)].map((m) => m[1]),
)
const missingLabel = [...statuses].filter((s) => !labels.has(s))
check('STATUS_LABEL 覆盖 STATUS 的每个值', missingLabel.length === 0, missingLabel.join(',') || '无缺')

// —— 4. 文档里提到的命令必须存在 ——
// 只查「会让工人真去敲」的地方：开机词和工人守则（c97 起守则分通用层 + 本仓库层，两份都查）。
// project.md 是历史记录，里面提到已删除的命令（setphase）是正常的，不查它。
const DOCS = [
  'src/dsh-butler/管家开机词.md',
  'src/dsh-butler/工人守则.md',
  'src/dsh-butler/工人守则.local.md',
  'src/dsh-butler/butler-workflow.md',
]

const missingCmd = []
for (const rel of DOCS) {
  const abs = join(ROOT, rel)
  if (!existsSync(abs)) {
    check('文档存在：' + rel, false)
    continue
  }
  const text = readFileSync(abs, 'utf8')
  for (const m of text.matchAll(/butler\.mjs\s+([a-z][a-z-]*)/g)) {
    const cmd = m[1]
    if (cmd === 'help') continue
    if (!commands.has(cmd)) missingCmd.push(rel + ' → ' + cmd)
  }
}
check('文档要求的命令 CLI 都有', missingCmd.length === 0, missingCmd.join('；') || '无缺')

// —— 4b. 文档里写的 --flag 必须是 CLI 真读的 ——
// 文档让工人/管家敲 --prompt-file，CLI 里却没有这个 flag，等于文档教了个不存在的动作。
// 只查「跟 butler-cli.mjs / butler.mjs 在同一行」的 --flag，别把正文里的 markdown / 中文引号算进来。
// 少数文档里出现的 --flag 不是 CLI 参数（举例、泛指），放进白名单并写明原因。
const NON_CLI_FLAGS = new Set([
  'skip', // 工人守则「删测试/跳过」的举例，不是 CLI 参数
])
const cliFlags = new Set()
for (const m of cliSrc.matchAll(/flags\.([a-zA-Z][a-zA-Z0-9-]*)/g)) cliFlags.add(m[1])
for (const m of cliSrc.matchAll(/flags\[['"]([a-zA-Z][a-zA-Z0-9-]*)['"]\]/g)) cliFlags.add(m[1])
// prompt / prompt-file 是 add/update 才用的，但上面已经直接读 flags.prompt / flags['prompt-file']
check('CLI 抓到了 flags（说明解析没坏）', cliFlags.size >= 8, 'n=' + cliFlags.size)
const missingFlag = []
for (const rel of DOCS) {
  const abs = join(ROOT, rel)
  if (!existsSync(abs)) continue
  const text = readFileSync(abs, 'utf8')
  for (const line of text.split(/\r?\n/)) {
    if (!/butler(?:-cli)?\.mjs/.test(line)) continue
    for (const m of line.matchAll(/--([a-z][a-z-]+)/g)) {
      const flag = m[1]
      if (NON_CLI_FLAGS.has(flag)) continue
      if (!cliFlags.has(flag)) missingFlag.push(rel + ' → --' + flag)
    }
  }
}
check('文档让敲的 --flag CLI 都有（白名单外）', missingFlag.length === 0, missingFlag.join('；') || '无缺')

// —— 5. 文档要求工人推的状态必须存在 ——
// 2026-11-04 那个 bug 就是这个：守则写 move <卡> review，STATUS 里没有 review。
const missingStatus = []
for (const rel of DOCS) {
  const abs = join(ROOT, rel)
  if (!existsSync(abs)) continue
  const text = readFileSync(abs, 'utf8')
  for (const m of text.matchAll(/(?:move\s+<卡id>|<卡id>\s+review|move\s+<[^>]*>\s+)([a-z]+)/g)) {
    const st = m[1]
    if (/^[a-z]+$/.test(st) && !statuses.has(st)) missingStatus.push(rel + ' → ' + st)
  }
}
check('文档要求的状态 CLI 都支持', missingStatus.length === 0, missingStatus.join('；') || '无缺')

// —— 6. 文档提到的 butler.mjs 路径要真实存在 ——
// 有一段时间 AGENTS.md 写着 scripts/sync-plugin.ps1 用 pwsh 跑，但 PATH 里没有 pwsh。
// 这条只验脚本文件本身在不在，不验解释器。
for (const script of ['scripts/butler.mjs', 'scripts/sync-plugin.ps1']) {
  check('脚本存在：' + script, existsSync(join(ROOT, script)))
}

// —— 7. 反证：这些检查能抓到真问题 ——
// 造一个假的 CLI 内容，确认解析逻辑对「缺 review」会判失败。
const fakeCli = "const STATUS = new Set(['todo', 'doing', 'done', 'blocked'])"
const fakeStatuses = new Set(
  (/const STATUS = new Set\(\[([^\]]*)\]\)/.exec(fakeCli)?.[1] ?? '')
    .split(',')
    .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
    .filter(Boolean),
)
check('反证：旧版 STATUS（无 review）会被判失败', !fakeStatuses.has('review'), [...fakeStatuses].join(','))

console.log('')
if (fail === 0) {
  console.log('全绿（共 ' + pass + ' 条断言）')
} else {
  console.log(fail + ' 条失败 / 共 ' + (pass + fail) + ' 条')
  process.exitCode = 1
}
