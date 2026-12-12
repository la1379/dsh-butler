// cli-portable：CLI 搬进插件包之后，它在「没有 scripts/ 目录的工作区」里也要能用（c67）。
//
// 要防的病：以前每个工作区都得存一份 scripts/butler.mjs 副本，副本存下就再不更新，
// 老工区拿不到新命令而且毫无提示。把 CLI 收进插件包之后，如果它还依赖「自己旁边有
// 一个 scripts/ 目录」或者「照着守则抄 node scripts/butler.mjs」，这个病会原地复发。
//
// 所以这里验的不是「代码能跑」，而是三件事：
//   1. 一个只有 board.json 的裸工作区，CLI 能定位到那块板
//   2. 守则/开机词里给出的命令，在裸工作区里照抄就能跑（不再是 scripts/butler.mjs）
//   3. 老工作区那份副本照样能用——升级不应该让老工区直接坏掉
//
// 全程在系统临时目录里造工区，绝不在真实 board.json 上动手。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createReporter } from './_lib/assert.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const CLI_SRC = join(ROOT, 'src', 'dsh-butler', 'butler-cli.mjs')
const LEGACY_COPY = join(ROOT, 'scripts', 'butler.mjs')
const PKG = join(ROOT, 'src', 'dsh-butler', 'package.json')

const { check, finish } = createReporter()

const scratch = mkdtempSync(join(tmpdir(), 'butler-cli-portable-'))
const cleanup = []
const makeDir = (name) => {
  const dir = join(scratch, name)
  mkdirSync(dir, { recursive: true })
  cleanup.push(dir)
  return dir
}

// 造一个「裸工作区」：一个目录 + 一块板，**没有 scripts/**。
// project 字段故意写成可辨认的字串，用来验证读的到底是哪块板。
const makeWorkspace = (name, project) => {
  const dir = makeDir(name)
  writeFileSync(join(dir, 'board.json'), JSON.stringify({
    project,
    mainline: 'cli-portable 造的假板',
    butler: {},
    cards: [{ id: 'c1', title: '假的卡', status: 'todo', created: '2026-01-01T00:00:00.000Z' }],
  }, null, 2), 'utf8')
  return dir
}

// 子进程统一口径：假 DSH_HOME（不碰真实 ~/.dsh）、清掉 DSH_WORKSPACE（让 --ws / cwd 说了算）、
// 断开自动找端口的路径（测试机上 DSH 可能正开着，找到端口反而让输出不稳定）。
const runCli = (script, argv, options = {}) => spawnSync(process.execPath, [script, ...argv], {
  cwd: options.cwd ?? scratch,
  encoding: 'utf8',
  timeout: 60000,
  env: {
    ...process.env,
    DSH_HOME: options.dshHome ?? join(scratch, 'fake-dsh-home'),
    DSH_WORKSPACE: '',
    DSH_PORT: '',
    ...(options.env ?? {}),
  },
})

const out = (r) => String(r.stdout ?? '') + String(r.stderr ?? '')

// —— 1. 裸工作区里跑 --self-check：退得干净，并且认得出那块板 ——
const wsA = makeWorkspace('ws-a', 'A 工区的项目')
const selfCheck = runCli(CLI_SRC, ['--self-check'], { cwd: wsA })
check('--self-check 退出码 0', selfCheck.status === 0, 'exit=' + String(selfCheck.status) + ' ' + out(selfCheck).slice(0, 200))
check('--self-check 打印读的板（指向裸工作区那块）',
  out(selfCheck).includes(join(wsA, 'board.json')),
  out(selfCheck).split('\n').slice(0, 4).join(' | '))
check('--self-check 五行齐（脚本/工作区/读的板/数据目录/token）',
  ['脚本：', '工作区：', '读的板：', '数据目录：', 'token：'].every((k) => out(selfCheck).includes(k)),
  out(selfCheck).split('\n').map((l) => l.split('：')[0]).join(','))

// —— 2. 裸工作区里 board 命令真能读到那块板（不是「没报错」就算过） ——
const boardA = runCli(CLI_SRC, ['board'], { cwd: wsA })
check('裸工作区 board 读到的是 A 工区的板', out(boardA).includes('A 工区的项目'), out(boardA).split('\n').slice(0, 3).join(' | '))

// —— 3. --ws 指向另一个工区：读的是那块板，不是当前目录这块 ——
const wsB = makeWorkspace('ws-b', 'B 工区的项目')
const boardB = runCli(CLI_SRC, ['board', '--ws', wsB], { cwd: wsA })
check('--ws 指向 B 工区时读 B 的板', out(boardB).includes('B 工区的项目') && !out(boardB).includes('A 工区的项目'),
  out(boardB).split('\n').slice(0, 3).join(' | '))

// —— 4. 什么线索都没有时必须报错，且退出码非 0 ——
// 这是最要紧的一条：静默退回到某个默认目录，会把板写到用户看不见的地方。
const emptyDir = makeDir('empty')
const noWs = runCli(CLI_SRC, ['board'], { cwd: emptyDir })
check('无板且无 --ws 时明确报错', /找不到工作区/.test(out(noWs)), out(noWs).slice(0, 200))
check('无板且无 --ws 时退出码非 0', noWs.status !== 0, 'exit=' + String(noWs.status))
check('报错里给出三种给法', ['--ws', 'cd 到有 board.json 的目录', 'DSH_WORKSPACE'].every((k) => out(noWs).includes(k)),
  out(noWs).slice(0, 240))

// —— 5. 守则和开机词里不许再出现 node scripts/butler.mjs ——
// 文档是工人照着抄的。抄一条在新工区不存在的路径，工人会卡在最后一步推不动卡，
// 而且它大概率会把这条当成自己的错（2026-11-04 那张卡就是这么停住的）。
// c97：守则分通用层 + 本仓库层，两份都是工人会照着抄的，约束一样。
const DOCS = ['src/dsh-butler/工人守则.md', 'src/dsh-butler/工人守则.local.md', 'src/dsh-butler/管家开机词.md'].map((rel) => join(ROOT, rel))
const offenders = []
for (const file of DOCS) {
  if (!existsSync(file)) {
    offenders.push(file + '（文件不在）')
    continue
  }
  const text = readFileSync(file, 'utf8')
  for (const line of text.split(/\r?\n/)) {
    if (/node\s+scripts[\\/]butler\.mjs/.test(line)) offenders.push(file.split(/[\\/]/).pop() + ' → ' + line.trim().slice(0, 60))
  }
}
check('守则/开机词不含 node scripts/butler.mjs', offenders.length === 0, offenders.join('；') || '无')
check('守则改用 {{CLI}} 占位符（由 dispatch 换成真实路径）',
  readFileSync(join(ROOT, 'src/dsh-butler/工人守则.md'), 'utf8').includes('{{CLI}}'), '')
check('本仓库层守则也用 {{CLI}} 占位符，不写死本机路径',
  readFileSync(join(ROOT, 'src/dsh-butler/工人守则.local.md'), 'utf8').includes('{{CLI}}')
  && !/node\s+[A-Za-z]:[\\/]/.test(readFileSync(join(ROOT, 'src/dsh-butler/工人守则.local.md'), 'utf8')), '')
check('开机词用 <插件目录> 写，不写死本机路径',
  readFileSync(join(ROOT, 'src/dsh-butler/管家开机词.md'), 'utf8').includes('node <插件目录>/butler-cli.mjs')
  && !/node\s+[A-Za-z]:[\\/]/.test(readFileSync(join(ROOT, 'src/dsh-butler/管家开机词.md'), 'utf8')), '')

// —— 6. package.json 的 bin 指向一个真文件 ——
// bin 是给 npm 安装用的。路径写错时 npm 会装出一个指向空的命令，而插件本身照常加载，
// 所以这个错会一直藏着，直到有人在裸工作区里跑 butler 才发现。
const pkg = JSON.parse(readFileSync(PKG, 'utf8'))
const binTarget = pkg?.bin?.butler
check('package.json 有 bin.butler', typeof binTarget === 'string' && binTarget.length > 0, String(binTarget))
check('bin.butler 指向真实文件', Boolean(binTarget) && existsSync(join(ROOT, 'src', 'dsh-butler', binTarget)), String(binTarget))
check('files 白名单收进了 CLI', Array.isArray(pkg.files) && pkg.files.some((f) => /butler-cli\.mjs$/.test(f)), JSON.stringify(pkg.files))

// —— 7. 老工作区那份副本照样能用 ——
// 升级不应该让老工区直接坏掉：那边 scripts/butler.mjs 还在，谁也不知道它要不要动。
// 这条只验「能动」——把副本当成裸工作区里的脚本跑一次，板读对了就算过。
const wsC = makeWorkspace('ws-c', 'C 老工区的项目')
const legacyDir = join(wsC, 'scripts')
mkdirSync(legacyDir, { recursive: true })
const legacyScript = join(legacyDir, 'butler.mjs')
writeFileSync(legacyScript, readFileSync(LEGACY_COPY), 'utf8')
const legacyRun = runCli(legacyScript, ['board'], { cwd: wsC })
check('老布局副本（<工区>/scripts/）仍能跑', legacyRun.status === 0 && out(legacyRun).includes('C 老工区的项目'),
  'exit=' + String(legacyRun.status) + ' ' + out(legacyRun).slice(0, 160))

// —— 8. 反证：上面这些检查真能抓到问题 ——
// 拿一段还写着 scripts/butler.mjs 的假文本过一遍第 5 条的逻辑，必须被判出来。
const fakeDoc = '用 `node scripts/butler.mjs move c1 review` 推到待验收'
const fakeHit = fakeDoc.split(/\r?\n/).some((line) => /node\s+scripts[\\/]butler\.mjs/.test(line))
check('反证：旧写法会被判出来', fakeHit === true, '')
// 第 6 条的反证：指向不存在的文件必须判失败。
check('反证：bin 指向不存在的文件会判失败', existsSync(join(ROOT, 'src', 'dsh-butler', './nope-cli.mjs')) === false, '')

// —— 9. 两份 CLI 必须逐字相同 ——
// 老工区按 scripts/butler.mjs 这个相对路径调它，插件包里的那份是给新工区用的。
// 因为测试里有若干套会把 scripts/butler.mjs 单独拷到临时目录再跑，那份不能做成
// 「转发壳」（转发壳在临时布局下找不到 ../src/dsh-butler/），只能两份都一样。
// 代价就是改一处要改两处——这条断言就是那个代价的看守。
const cliHash = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')
const packaged = cliHash(CLI_SRC)
const legacy = cliHash(LEGACY_COPY)
check('插件包那份与 scripts/butler.mjs 逐字相同', packaged === legacy,
  packaged.slice(0, 12) + ' vs ' + legacy.slice(0, 12) + '（改了一边，另一边也要改）')

// —— 10. add --read-scope：真跑一次，写进卡的是 readScope 数组 ——
// 只验「帮助里写了」不算数：选项名拼错、值被当成标题吃掉，都是那种
// 「跑起来不报错但卡上什么都没有」的错法，只有读回 board.json 才看得见。
const readScopeBoard = () => JSON.parse(readFileSync(join(wsA, 'board.json'), 'utf8'))
const beforeWsA = readScopeBoard().cards.length
// ① 可重复给
const addRepeat = runCli(CLI_SRC, ['add', '带只读参考的卡', '--read-scope', 'project.md', '--read-scope', 'docs/'], { cwd: wsA })
check('add --read-scope 重复给：退出码 0', addRepeat.status === 0, 'exit=' + String(addRepeat.status) + ' ' + out(addRepeat).slice(0, 200))
check('add --read-scope 重复给：加了一张卡', readScopeBoard().cards.length === beforeWsA + 1, String(readScopeBoard().cards.length))
const newCard = readScopeBoard().cards.at(-1)
check('add --read-scope 重复给：卡上是 readScope 数组，两项都在',
  JSON.stringify(newCard?.readScope) === '["project.md","docs/"]', JSON.stringify(newCard?.readScope))
check('add --read-scope：标题没被选项吃掉', newCard?.title === '带只读参考的卡', String(newCard?.title))
check('add --read-scope：没顺手往 scope 里塞东西', newCard?.scope === undefined, JSON.stringify(newCard?.scope))
// ② 逗号分隔一次给
const addComma = runCli(CLI_SRC, ['add', '逗号分隔的卡', '--read-scope', 'a.md,b/, c.txt'], { cwd: wsA })
check('add --read-scope 逗号分隔：退出码 0', addComma.status === 0, 'exit=' + String(addComma.status))
check('add --read-scope 逗号分隔：拆成三项（含空格也去掉）',
  JSON.stringify(readScopeBoard().cards.at(-1)?.readScope) === '["a.md","b/","c.txt"]',
  JSON.stringify(readScopeBoard().cards.at(-1)?.readScope))
// ③ 不给这个选项：卡上不该长出空数组（没有这个键 = 没有只读参考）
const addPlain = runCli(CLI_SRC, ['add', '没有只读参考的卡'], { cwd: wsA })
check('add 不给 --read-scope：卡上不长 readScope 字段',
  addPlain.status === 0 && readScopeBoard().cards.at(-1)?.readScope === undefined,
  JSON.stringify(readScopeBoard().cards.at(-1)?.readScope))
// ④ 帮助里得写清楚怎么用（可重复 / 逗号都行，且说清它跟 scope 不是一回事）
const helpText = out(runCli(CLI_SRC, ['--help'], { cwd: wsA }))
check('--help 里写了 --read-scope', helpText.includes('--read-scope'), '')
check('--help 说清 --read-scope 可重复或逗号分隔',
  /可重复/.test(helpText) && /逗号/.test(helpText), '')
check('--help 说清 --read-scope 是「能读、不许改」',
  helpText.includes('一个字节都不许改'), '')

// —— 11. add --skill：卡上点名的 skill，工人动手前会先用 skill 工具读一遍 ——
// 跟第 10 条同一个路数：只验帮助不算数，要读回 board.json 看卡上存成了什么。
const skillBoard = () => JSON.parse(readFileSync(join(wsA, 'board.json'), 'utf8'))
// ① 可重复给
const addSkillRepeat = runCli(CLI_SRC, ['add', '点名 skill 的卡', '--prompt', 'y', '--skill', 'coding-skill', '--skill', 'docx'], { cwd: wsA })
check('add --skill 重复给：退出码 0', addSkillRepeat.status === 0, 'exit=' + String(addSkillRepeat.status) + ' ' + out(addSkillRepeat).slice(0, 200))
check('add --skill 重复给：卡上是 skills 数组，两项都在',
  JSON.stringify(skillBoard().cards.at(-1)?.skills) === '["coding-skill","docx"]', JSON.stringify(skillBoard().cards.at(-1)?.skills))
check('add --skill：标题没被选项吃掉', skillBoard().cards.at(-1)?.title === '点名 skill 的卡', String(skillBoard().cards.at(-1)?.title))
// ② 逗号分隔一次给
const addSkillComma = runCli(CLI_SRC, ['add', '逗号分隔的 skill', '--skill', 'coding-skill, docx'], { cwd: wsA })
check('add --skill 逗号分隔：退出码 0', addSkillComma.status === 0, 'exit=' + String(addSkillComma.status))
check('add --skill 逗号分隔：拆成两项（含空格也去掉）',
  JSON.stringify(skillBoard().cards.at(-1)?.skills) === '["coding-skill","docx"]',
  JSON.stringify(skillBoard().cards.at(-1)?.skills))
// ③ 不给这个选项：卡上不该长出空数组
const addSkillPlain = runCli(CLI_SRC, ['add', '没点名 skill 的卡'], { cwd: wsA })
check('add 不给 --skill：卡上不长 skills 字段',
  addSkillPlain.status === 0 && skillBoard().cards.at(-1)?.skills === undefined,
  JSON.stringify(skillBoard().cards.at(-1)?.skills))
// ④ 帮助里得写清楚
check('--help 里写了 --skill', helpText.includes('--skill'), '')
check('--help 说清 --skill 的用途（工人动手前会先用 skill 工具读一遍）',
  helpText.includes('卡上点名的 skill') && helpText.includes('先用 skill 工具读一遍'), '')

// 收尾：临时目录整棵删掉（scratch 下面全是这次造的，不碰别处）。
try {
  rmSync(scratch, { recursive: true, force: true })
} catch {
  // 删不掉不算测试失败：Windows 偶尔会被杀毒锁住，留着也无害。
}

finish()
