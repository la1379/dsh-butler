// 离线验 CLI 的归档命令（t35）：archive / unarchive / board 的归档视角。
//
// 跟 test/handoff.mjs 一个手法：把 scripts/butler.mjs 拷进临时根目录再跑子进程，
// 模块级常量 ROOT / BOARD_PATH 都是 import 那一刻算定的，拷一份进去就全指向临时目录，
// 真实 board.json 一个字节都不碰（所以别人正在改真板的时候这套照样能跑）。
//
// 验的口径跟面板 POST /butler/api/archive 完全对齐（那半在 test/card-edit.mjs 里）：
//   · 只有 done 能归档，doing/blocked/review 都拒，且退出码非 0
//   · 卡不存在 → 明确错误 + 退出码非 0
//   · 重复 archive 幂等，archivedAt 不刷新（刷了就把当初归档的时间点弄丢）
//   · unarchive → archivedAt 消失；没归档的再 unarchive 也幂等成功
//   · board 默认不显示归档卡，--archived 只看归档，--all 一起看
//   · 旧板里残留的 phases / card.phase 不影响任何命令（阶段概念已删）
// 注意：test/archived.mjs 测的是「归档会话」，跟这里「归档卡片」是两码事。
import { createHash } from 'node:crypto'
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const failures = []
let checks = 0
const check = (label, ok, extra = '') => {
  checks += 1
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + (extra ? '  ' + extra : ''))
  if (!ok) failures.push(label)
}

// —— 真实 board 的指纹：跑完再比一次，证明没被写 ——
const REAL_BOARD = new URL('../board.json', import.meta.url)
const realHash = createHash('sha256').update(readFileSync(REAL_BOARD)).digest('hex')

// —— 造临时根：tmp/scripts/butler.mjs + tmp/board.json ——
const tmpRoot = mkdtempSync(join(tmpdir(), 'butler-archive-cli-'))
mkdirSync(join(tmpRoot, 'scripts'), { recursive: true })
const scriptPath = join(tmpRoot, 'scripts', 'butler.mjs')
writeFileSync(scriptPath, readFileSync(new URL('../scripts/butler.mjs', import.meta.url)), 'utf8')
const boardPath = join(tmpRoot, 'board.json')

// 板子：c1 干完了（能归档，字段一堆，验「归档不丢记录」），
// c2 在做、c3 卡住、c4 待验收（都不许归档），c5 另一张干完的（验「不影响别人」）。
// 故意带着老的 phases / card.phase 字段：模拟还没清字段的旧板，所有命令都得照常跑。
const makeBoard = () => ({
  project: '归档 CLI 测试',
  mainline: '把归档做成 CLI 命令',
  butler: { sessionId: '', claimedAt: '' },
  phases: [
    { id: '1', title: '第一阶段', status: 'doing' },
    { id: '2', title: '第二阶段', status: 'todo' },
  ],
  cards: [
    {
      id: 'c1', title: '干完的活', status: 'done', phase: '1',
      sessionId: 'session-done1', note: '干完的备注', prompt: '派活用的提示词',
      dispatchedAt: '2026-10-01T00:00:00.000Z', doneAt: '2026-10-02T00:00:00.000Z',
    },
    { id: 'c2', title: '正在做的活', status: 'doing', phase: '1', sessionId: 'session-doing' },
    { id: 'c3', title: '卡住的活', status: 'blocked', phase: '1' },
    { id: 'c4', title: '等人验收的活', status: 'review', phase: '2' },
    { id: 'c5', title: '另一张干完的活', status: 'done', phase: '2', note: '别人的备注' },
  ],
  proposals: [],
})
const reset = () => writeFileSync(boardPath, JSON.stringify(makeBoard(), null, 2) + '\n', 'utf8')
const readTmp = () => JSON.parse(readFileSync(boardPath, 'utf8'))
const card = (id) => readTmp().cards.find((c) => c.id === id)

// 子进程的 stdout/stderr 走临时文件而不是管道：Windows 沙箱禁管道 stdio（EPERM），
// 文件句柄这条路通，exit code 也照样能拿到。
let runSeq = 0
const runCli = (...args) => {
  runSeq += 1
  const outFile = join(tmpRoot, 'cli-' + runSeq + '.out')
  const errFile = join(tmpRoot, 'cli-' + runSeq + '.err')
  const fo = openSync(outFile, 'w')
  const fe = openSync(errFile, 'w')
  try {
    const result = spawnSync(process.execPath, [scriptPath, ...args], {
      cwd: tmpRoot,
      stdio: ['ignore', fo, fe],
    })
    return {
      status: result.status,
      signal: result.signal,
      stdout: readFileSync(outFile, 'utf8'),
      stderr: readFileSync(errFile, 'utf8'),
    }
  } finally {
    closeSync(fo)
    closeSync(fe)
  }
}

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

try {
  // ——————— 一、archive：正常路径 ———————
  reset()
  const okArch = runCli('archive', 'c1')
  check('archive done 卡：退出码 0', okArch.status === 0, 'code=' + okArch.status)
  check('archive done 卡：stdout 点名卡号', okArch.stdout.includes('c1'), okArch.stdout.trim())
  const firstAt = card('c1')?.archivedAt
  check('archive：archivedAt 落盘', typeof firstAt === 'string' && firstAt.length > 0, String(firstAt))
  check('archive：archivedAt 是 ISO 字符串（不是毫秒数）', ISO_RE.test(String(firstAt)), String(firstAt))
  check('archive：archivedAt 能解析成合法时间', !Number.isNaN(Date.parse(String(firstAt))), String(firstAt))
  // 归档的核心价值：卡还在，记录一个不少
  check('archive：卡还在 board.json 里', card('c1') !== undefined, readTmp().cards.length + ' 张')
  check('archive：note 没丢', card('c1')?.note === '干完的备注', String(card('c1')?.note))
  check('archive：prompt 没丢', card('c1')?.prompt === '派活用的提示词', String(card('c1')?.prompt))
  check('archive：sessionId 没丢', card('c1')?.sessionId === 'session-done1', String(card('c1')?.sessionId))
  check('archive：dispatchedAt 没丢', card('c1')?.dispatchedAt === '2026-10-01T00:00:00.000Z', String(card('c1')?.dispatchedAt))
  check('archive：doneAt 没丢', card('c1')?.doneAt === '2026-10-02T00:00:00.000Z', String(card('c1')?.doneAt))
  check('archive：phase 残留原样保留（不主动删用户数据）', card('c1')?.phase === '1', String(card('c1')?.phase))
  check('archive：状态没被动（还是 done）', card('c1')?.status === 'done', String(card('c1')?.status))
  check('archive：写了 updatedAt', typeof card('c1')?.updatedAt === 'string', String(card('c1')?.updatedAt))
  check('archive：卡没被挪位置（还是第一张）', readTmp().cards[0]?.id === 'c1', String(readTmp().cards[0]?.id))
  check('archive：卡总数没变', readTmp().cards.length === makeBoard().cards.length, readTmp().cards.length + ' 张')
  check('archive：别的卡没被顺手归档', readTmp().cards.filter((c) => c.archivedAt).length === 1,
    JSON.stringify(readTmp().cards.filter((c) => c.archivedAt).map((c) => c.id)))
  check('archive：c5 的 note 原样', card('c5')?.note === '别人的备注', String(card('c5')?.note))

  // ——————— 二、幂等：重复 archive 不刷新时间 ———————
  // 隔一会儿再归档一次，时间戳只要变了就是刷了（同一毫秒内刷了也测不出来，所以先睡一下）。
  const beforeSleep = Date.now()
  while (Date.now() - beforeSleep < 5) { /* 空转几毫秒，保证再刷会得到不同的 ISO */ }
  const againArch = runCli('archive', 'c1')
  check('重复 archive：退出码 0（幂等）', againArch.status === 0, 'code=' + againArch.status)
  check('重复 archive：stdout 说明早就归档了', againArch.stdout.includes('早就归档'), againArch.stdout.trim())
  check('重复 archive：archivedAt 没被刷新', card('c1')?.archivedAt === firstAt,
    String(card('c1')?.archivedAt) + ' vs ' + String(firstAt))

  // ——————— 三、状态白名单：只有 done 能归档 ———————
  for (const [id, label] of [['c2', 'doing'], ['c3', 'blocked'], ['c4', 'review']]) {
    reset()
    const bad = runCli('archive', id)
    check('archive ' + label + ' 卡：退出码非 0', bad.status !== 0, 'code=' + bad.status)
    check('archive ' + label + ' 卡：错误文案点名卡号', String(bad.stderr).includes(id), String(bad.stderr).trim().split('\n').pop())
    check('archive ' + label + ' 卡：错误文案解释「只有干完的卡能归档」',
      String(bad.stderr).includes('干完'), String(bad.stderr).trim().split('\n').pop())
    check('archive ' + label + ' 卡：没写 archivedAt', card(id)?.archivedAt === undefined, String(card(id)?.archivedAt))
    check('archive ' + label + ' 卡：board.json 没被写（updated 没变）', readTmp().updated === undefined, String(readTmp().updated))
  }
  // blocked 那条是故意拦的（blocked 是报警、不是终态）：钉住，别让人以后顺手加进白名单。
  reset()
  const blockedMsg = runCli('archive', 'c3')
  check('archive blocked 卡：文案点出「卡住」', String(blockedMsg.stderr).includes('卡住'), String(blockedMsg.stderr).trim().split('\n').pop())

  // ——————— 四、卡不存在 / 缺参数 ———————
  reset()
  const ghost = runCli('archive', 'c999')
  check('archive 不存在的卡：退出码非 0', ghost.status !== 0, 'code=' + ghost.status)
  check('archive 不存在的卡：错误文案是「没有这张卡」', String(ghost.stderr).includes('没有这张卡'), String(ghost.stderr).trim().split('\n').pop())
  check('archive 不存在的卡：点名卡号', String(ghost.stderr).includes('c999'), String(ghost.stderr).trim().split('\n').pop())
  const noId = runCli('archive')
  check('archive 不带卡号：退出码非 0', noId.status !== 0, 'code=' + noId.status)
  check('archive 不带卡号：打出用法', String(noId.stderr).includes('用法'), String(noId.stderr).trim().split('\n').pop())

  // ——————— 五、unarchive：恢复 ———————
  reset()
  runCli('archive', 'c1')
  const beforeUnarch = card('c1')?.archivedAt
  check('恢复前：c1 确实归档了', typeof beforeUnarch === 'string', String(beforeUnarch))
  const unArch = runCli('unarchive', 'c1')
  check('unarchive：退出码 0', unArch.status === 0, 'code=' + unArch.status)
  check('unarchive：stdout 说回到板上', unArch.stdout.includes('回到板上'), unArch.stdout.trim())
  check('unarchive：archivedAt 消失了', card('c1')?.archivedAt === undefined, String(card('c1')?.archivedAt))
  check('unarchive：archivedAt 这个键真没了（不是空串）', !Object.prototype.hasOwnProperty.call(card('c1') ?? {}, 'archivedAt'),
    JSON.stringify(Object.keys(card('c1') ?? {})))
  check('unarchive：note 还在', card('c1')?.note === '干完的备注', String(card('c1')?.note))
  check('unarchive：prompt 还在', card('c1')?.prompt === '派活用的提示词', String(card('c1')?.prompt))
  check('unarchive：sessionId 还在', card('c1')?.sessionId === 'session-done1', String(card('c1')?.sessionId))
  check('unarchive：状态还是 done', card('c1')?.status === 'done', String(card('c1')?.status))

  // 恢复一张本来就没归档的卡：幂等成功，不报错
  reset()
  const unArchAgain = runCli('unarchive', 'c5')
  check('unarchive 没归档的卡：退出码 0（幂等）', unArchAgain.status === 0, 'code=' + unArchAgain.status)
  check('unarchive 没归档的卡：stdout 说本来就在板上', unArchAgain.stdout.includes('本来就在板上'), unArchAgain.stdout.trim())
  check('unarchive 没归档的卡：c5 照旧没有 archivedAt', card('c5')?.archivedAt === undefined, String(card('c5')?.archivedAt))
  // 恢复不存在的卡：跟 archive 一样要明确报错
  const unArchGhost = runCli('unarchive', 'c999')
  check('unarchive 不存在的卡：退出码非 0', unArchGhost.status !== 0, 'code=' + unArchGhost.status)

  // ——————— 六、board 的三个视角 ———————
  reset()
  runCli('archive', 'c1')
  const plainBoard = runCli('board')
  check('board 默认：退出码 0', plainBoard.status === 0, 'code=' + plainBoard.status)
  check('board 默认：不显示归档卡的标题', !plainBoard.stdout.includes('干完的活的'), plainBoard.stdout.split('\n').filter((l) => l.includes('c1 ')).join(' | '))
  check('board 默认：没有 c1 那一行', !/^\s*c1 \[/m.test(plainBoard.stdout), plainBoard.stdout.split('\n').filter((l) => /^\s*c1 \[/.test(l)).join(' | '))
  check('board 默认：在板上的卡照常显示', plainBoard.stdout.includes('正在做的活'), '')
  check('board 默认：另一张干完的卡也在', plainBoard.stdout.includes('另一张干完的活'), '')
  check('board 默认：末尾提示有几张归档了', plainBoard.stdout.includes('已归档 1 张'), plainBoard.stdout.split('\n').filter((l) => l.includes('已归档')).join(' | '))
  check('board 默认：提示里给了 --archived 的用法', plainBoard.stdout.includes('board --archived'), '')

  const archBoard = runCli('board', '--archived')
  check('board --archived：退出码 0', archBoard.status === 0, 'code=' + archBoard.status)
  check('board --archived：列出归档卡', archBoard.stdout.includes('干完的活'), archBoard.stdout.split('\n').filter((l) => l.includes('c1 ')).join(' | '))
  check('board --archived：归档卡带「已归档」标记', /c1 \[已收\].*已归档 \d{4}-\d{2}-\d{2}/.test(archBoard.stdout), archBoard.stdout.split('\n').filter((l) => l.includes('c1 ')).join(' | '))
  check('board --archived：不列在板上的卡', !archBoard.stdout.includes('正在做的活'), '')
  check('board --archived：不重复打「已归档 N 张」提示', !archBoard.stdout.includes('board --archived 看'), '')

  const allBoard = runCli('board', '--all')
  check('board --all：退出码 0', allBoard.status === 0, 'code=' + allBoard.status)
  check('board --all：归档卡在', allBoard.stdout.includes('干完的活'), '')
  check('board --all：在板上的卡也在', allBoard.stdout.includes('正在做的活'), '')
  check('board --all：归档卡带标记', /c1 \[已收\].*已归档 \d{4}-\d{2}-\d{2}/.test(allBoard.stdout), '')
  check('board --all：在板上的卡不带标记', !/c2 \[在做\].*已归档/.test(allBoard.stdout), allBoard.stdout.split('\n').filter((l) => l.includes('c2 ')).join(' | '))

  // 一张归档都没有的时候：--archived 不能空得让人以为出错
  reset()
  const emptyArch = runCli('board', '--archived')
  check('没有归档卡时 board --archived：说「没有已归档的卡」', emptyArch.stdout.includes('没有已归档的卡'), emptyArch.stdout.trim().split('\n').pop())
  check('没有归档卡时 board 默认：不打印归档提示', !runCli('board').stdout.includes('已归档'), '')

  // ——————— 七、board 输出里没有阶段信息（阶段已删） ———————
  // 旧板里 board.phases 和 card.phase 都还在（makeBoard 故意带着），
  // 但 board 命令一个字都不该提阶段：没有「阶段：」行，卡行末尾也没有「阶段 N」。
  reset()
  const phaseBoard = runCli('board')
  check('board 输出没有「阶段：」那一行', !/^阶段：/m.test(phaseBoard.stdout),
    phaseBoard.stdout.split('\n').filter((l) => l.includes('阶段')).join(' | '))
  check('board 输出里一个「阶段」字都没有', !phaseBoard.stdout.includes('阶段'),
    phaseBoard.stdout.split('\n').filter((l) => l.includes('阶段')).join(' | '))
  check('board 卡行不再带「阶段 N」', !/c1 \[已收\][^\n]*阶段/.test(phaseBoard.stdout),
    phaseBoard.stdout.split('\n').filter((l) => l.includes('c1 ')).join(' | '))
  check('board --all 也不提阶段', !runCli('board', '--all').stdout.includes('阶段'), '')
  // setphase 命令整个删了：再跑会掉进未知命令分支（打 USAGE），不再有任何阶段输出。
  // 未知命令本来就 exit 0（default 只打用法），这是既有行为，这里不去改它。
  reset()
  const goneSetphase = runCli('setphase', '--list')
  check('setphase 命令已经删掉（走未知命令分支，打 USAGE）', goneSetphase.stdout.includes('管家 CLI'),
    goneSetphase.stdout.trim().split('\n')[0])
  check('setphase 删除后没有任何阶段归属输出', !goneSetphase.stdout.includes('阶段归属'),
    goneSetphase.stdout.split('\n').filter((l) => l.includes('阶段')).join(' | '))
  check('USAGE 里不再列 setphase', !goneSetphase.stdout.includes('setphase'), '')
  check('USAGE 里不再列 phase 命令', !/butler\.mjs phase /.test(goneSetphase.stdout), '')
  check('USAGE 里不再有 --phase', !goneSetphase.stdout.includes('--phase'), '')
  check('setphase 删除后 board.json 没被写', readTmp().updated === undefined, String(readTmp().updated))

  // ——————— 八、归档不挡其他命令（别把现有命令搞坏） ———————
  reset()
  runCli('archive', 'c1')
  // move：归档卡也能改状态（archivedAt 跟 status 是两根轴，面板同样允许）
  const moved = runCli('move', 'c5', 'doing')
  check('move 在板上的卡：退出码 0', moved.status === 0, 'code=' + moved.status)
  check('move 在板上的卡：落盘生效', card('c5')?.status === 'doing', String(card('c5')?.status))
  check('move 在板上的卡：不打印归档提醒', !moved.stdout.includes('还归档着'), moved.stdout.trim())
  const movedArch = runCli('move', 'c1', 'doing')
  check('move 归档卡：退出码 0（archivedAt 跟 status 是两根轴）', movedArch.status === 0, 'code=' + movedArch.status)
  check('move 归档卡：状态改了', card('c1')?.status === 'doing', String(card('c1')?.status))
  check('move 归档卡：archivedAt 还在（改状态不等于恢复）', card('c1')?.archivedAt === firstAt || typeof card('c1')?.archivedAt === 'string', String(card('c1')?.archivedAt))
  check('move 归档卡：提醒它还在归档里', movedArch.stdout.includes('还归档着'), movedArch.stdout.trim())
  // add：加卡不受影响，新卡默认不归档，也不写 phase
  const added = runCli('add', '新加的一张', '--status', 'todo')
  check('add：退出码 0', added.status === 0, 'code=' + added.status)
  check('add：新卡不归档', readTmp().cards.at(-1)?.archivedAt === undefined, String(readTmp().cards.at(-1)?.archivedAt))
  check('add：新卡 id 接在 c5 后面', readTmp().cards.at(-1)?.id === 'c6', String(readTmp().cards.at(-1)?.id))
  check('add：新卡不写 phase 字段（阶段已删）', readTmp().cards.at(-1)?.phase === undefined, String(readTmp().cards.at(-1)?.phase))
  // add 的 --phase 参数也删了：传了就当普通参数吃掉，不该写进卡
  reset()
  runCli('add', '带phase参数的一张', '--phase', '2')
  check('add --phase 已删：不写 phase 字段', readTmp().cards.at(-1)?.phase === undefined, String(readTmp().cards.at(-1)?.phase))
  // unarchive 之后 board 默认又能看见它
  runCli('unarchive', 'c1')
  check('unarchive 之后 board 默认又看得见 c1', /^\s*c1 \[/m.test(runCli('board').stdout), '')

  // ——————— 九、交接档 §3 排除归档卡（t36 改的，t35 时这里刻意留了旧行为） ———————
  // t35 当时的判断是「归档不改变卡的状态事实，handoff 按 status 分组就行」，
  // 所以那时候这条断言钉的是「归档卡在 §3 里照旧列出」。
  // t36 推翻：归档的定义是「干完了但想留记录、不占版面」。几十张历史卡把 §3 压满，
  // 正是 t33 在面板上想解决的问题在交接档上重演，所以 §3 的 done 过滤加了 !isCardArchived(c)。
  // 没归档的 done 卡（这里的 c5）必须照旧在，否则就是把「排除归档」做成了「排除已收」。
  reset()
  runCli('archive', 'c1')
  const { handoffMarkdown } = await import(new URL('../scripts/butler.mjs', import.meta.url).href)
  const md = handoffMarkdown(readTmp(), { title: '测试' })
  check('归档后交接档照样能生成（七段都在）',
    ['## 1.', '## 2.', '## 3.', '## 4.', '## 5.', '## 6.', '## 7.'].every((s) => md.includes(s)), '')
  check('归档卡不再进交接档 §3（t36 改了这条，t35 时刻意留的旧行为）', !md.includes('c1 干完的活'), '')
  check('没归档的 done 卡 c5 照旧在 §3', md.includes('c5 另一张干完的活'), '')
} finally {
  rmSync(tmpRoot, { recursive: true, force: true })
}

// —— 收尾：真实 board.json 一个字节没动 ——
const realAfter = createHash('sha256').update(readFileSync(REAL_BOARD)).digest('hex')
check('真实 board.json 没被改', realAfter === realHash)

console.log(failures.length ? `\n${failures.length} 项失败（共 ${checks} 条断言）` : `\n全绿（共 ${checks} 条断言）`)
process.exit(failures.length ? 1 : 0)
