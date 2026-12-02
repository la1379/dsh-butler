// c54 的离线测试：board 命令把 watch（盯梢）数据显示到主视图，外加会话 id 显示代号的修复。
//
// 验的是两条：
//   一、盯梢进主视图 —— doing 的卡：out-of-scope 打「[越界] + 文件名」、stalled 打
//       「[空转] + 静默分钟」、ok 不打；老卡（没有 watch 字段）、watch 是乱值、
//       非 doing 的卡，一律不显示也不崩。board 只是读，一个字节都不许写盘。
//   二、会话 id 显示代号 —— 会话 id 是 `session-<uuid>`，`session-` 前缀正好 8 个字符，
//       直接 slice(0, 8) 只会剩一个裸的「session-」，认不出是谁。shortSessionId 抹掉
//       前缀再截 8 位；它只管显示，板里存的值和 --as 比对一律还是完整 id。
//
// 只在临时目录造板；真实 board.json 跑完比一次 sha256，证明没被写。
import {
  closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { boardSummary, isButlerCall, shortSessionId, watchBadge } from '../scripts/butler.mjs'
import { checkRealBoardUnchanged, loadRealBoard } from './_lib/real-board.mjs'

const failures = []
const check = (label, ok, extra = '') => {
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + (extra ? '  ' + extra : ''))
  if (!ok) failures.push(label)
}

// —— 真实 board 的指纹：跑完再比一次，证明没被写 ——
const REAL_BOARD = loadRealBoard()

const FULL_ID = 'session-272aa4ce-4f76-4c6c-90c7-09ff9a5a44cc'

/** 造一块板；cards 原样塞进去，别的字段给最小可用值。 */
const makeBoard = (cards, extra = {}) => ({
  project: '盯梢测试',
  mainline: '把 watch 放到 board 上',
  butler: { sessionId: FULL_ID, claimedAt: '2026-11-10T04:56:27.107Z' },
  cards,
  proposals: [],
  ...extra,
})

// ——————— 一、watchBadge：四档 + 三道盾 ———————

// 1. out-of-scope：把文件名摊出来（人得知道它碰了哪个不在 scope 里的文件）
{
  const card = {
    id: 'c1', title: '跑偏的活', status: 'doing', sessionId: 'session-watch1',
    scope: ['scripts/butler.mjs'],
    watch: { at: '2026-11-10T05:00:00.000Z', idleMin: 3, level: 'out-of-scope', outOfScope: ['src/dsh-butler/index.js', 'board.json'], recentTools: ['write'] },
  }
  const badge = watchBadge(card)
  check('越界角标：[越界] 三个字在', badge.includes('[越界]'), badge)
  check('越界角标：列出越界文件名（第一个）', badge.includes('src/dsh-butler/index.js'), badge)
  check('越界角标：列出越界文件名（第二个）', badge.includes('board.json'), badge)
  check('越界角标：out-of-scope 原样字面量不直接上屏', !badge.includes('out-of-scope'), badge)
}

// 2. stalled：静默分钟要报出来（不然「空转」两个字没法判断严重程度）
{
  const card = {
    id: 'c1', title: '空转的活', status: 'doing',
    watch: { at: '2026-11-10T05:00:00.000Z', idleMin: 42, level: 'stalled', outOfScope: [], recentTools: ['read', 'grep'] },
  }
  const badge = watchBadge(card)
  check('空转角标：[空转] 三个字在', badge.includes('[空转]'), badge)
  check('空转角标：带上静默分钟', badge.includes('42'), badge)
  check('空转角标：写清单位是分钟', badge.includes('分钟'), badge)
}

// 3. dead：日志和派出都静了 2 小时以上，会话可能已经没了。
//    文案必须跟 stalled 分得开——两者的处置完全相反：stalled 再等等，dead 得去看会话还在不在。
{
  const card = {
    id: 'c1', title: '可能已经没了的活', status: 'doing',
    watch: { at: '2026-11-10T05:00:00.000Z', idleMin: 137, idleWriteMin: 140, level: 'dead', outOfScope: [], recentTools: [] },
  }
  const badge = watchBadge(card)
  check('已死角标：[可能已死] 五个字在', badge.includes('[可能已死]'), badge)
  check('已死角标：带上静默分钟', badge.includes('137'), badge)
  check('已死角标：写清单位是分钟', badge.includes('分钟'), badge)
  check('已死角标：不把 dead 这个字面量打上屏', !badge.includes('dead'), badge)
  check('已死角标：跟空转分得开（不出现 [空转]）', !badge.includes('[空转]'), badge)
}

// 3b. dead 但拿不到静默分钟：只说结论，别写一个假的 0
for (const idleMin of [undefined, null, 'x', NaN]) {
  const card = { id: 'c1', status: 'doing', watch: { level: 'dead', idleMin } }
  const badge = watchBadge(card)
  check('已死角标：idleMin 是 ' + String(idleMin) + ' 时退化成 [可能已死]',
    badge === '  [可能已死]', JSON.stringify(badge))
}

// 3c. 优先级：idleWriteMin 也超线，但 level 已经定成 dead，就不许被空转抢走
{
  const card = {
    id: 'c1', status: 'doing',
    watch: { level: 'dead', idleMin: 137, idleWriteMin: 200, outOfScope: [], recentTools: [] },
  }
  const badge = watchBadge(card)
  check('已死优先于空转：出 [可能已死]', badge.includes('[可能已死]'), badge)
  check('已死优先于空转：不出 [空转]', !badge.includes('[空转]'), badge)
}

// 4. ok：不报平安，一个字都不加（正常干活不该刷版面）
{
  const card = { id: 'c1', title: '老实干活', status: 'doing', watch: { level: 'ok', outOfScope: [], idleMin: 0 } }
  check('ok 不显示角标', watchBadge(card) === '', JSON.stringify(watchBadge(card)))
}

// 4. 老卡没有 watch 字段：不崩、不编
{
  const old = { id: 'c1', title: 't44 之前派出去的卡', status: 'doing', sessionId: 'session-old' }
  check('没有 watch 字段时不崩', watchBadge(old) === '', JSON.stringify(watchBadge(old)))
  check('没有 watch 字段时 board 照样出', boardSummary(makeBoard([old])).includes('t44 之前派出去的卡'))
}

// 5. watch 是旧格式乱值 / 空对象 / 数组：都不许炸
for (const junk of ['old-junk', 42, null, [], {}, { level: 'unknown-level' }]) {
  let got = null
  let crashed = false
  try {
    got = watchBadge({ id: 'c1', status: 'doing', watch: junk })
  } catch {
    crashed = true
  }
  check('watch 是乱值不崩：' + JSON.stringify(junk), !crashed && got === '', String(got))
}

// 6. 非 doing 的卡不显示：watch 是「这一次跑」的读数，卡结算之后它就过期了
for (const status of ['review', 'done', 'todo', 'blocked']) {
  const card = { id: 'c1', status, watch: { level: 'out-of-scope', outOfScope: ['别的/地方.mjs'] } }
  check('非 doing 不显示角标：' + status, watchBadge(card) === '', JSON.stringify(watchBadge(card)))
}

// 7. 越界文件列表里有脏项（空串 / 非字符串）：跳过去，别把 undefined 打上屏
{
  const card = { id: 'c1', status: 'doing', watch: { level: 'out-of-scope', outOfScope: ['', 42, '真越界.mjs'], idleMin: 1 } }
  const badge = watchBadge(card)
  check('越界列表的脏项被跳过', badge.includes('真越界.mjs') && !badge.includes('42') && !badge.includes('undefined'), badge)
}

// 8. 只读：watchBadge 不许改卡上任何字段
{
  const card = {
    id: 'c1', title: '不许被改', status: 'doing',
    watch: { at: '2026-11-10T05:00:00.000Z', idleMin: 7, level: 'out-of-scope', outOfScope: ['a.mjs'], recentTools: ['write'] },
  }
  const before = JSON.stringify(card)
  watchBadge(card)
  check('watchBadge 不写卡（调用前后一致）', JSON.stringify(card) === before)
}

// ——————— 二、board 主视图里真的看得见 ———————
{
  const board = makeBoard([
    { id: 'c1', title: '跑偏的活', status: 'doing', sessionId: 'session-aaa11111-x', scope: ['a'], watch: { level: 'out-of-scope', outOfScope: ['src/x.js'], idleMin: 2 } },
    { id: 'c2', title: '空转的活', status: 'doing', sessionId: 'session-bbb22222-y', scope: ['a'], watch: { level: 'stalled', outOfScope: [], idleMin: 33 } },
    { id: 'c3', title: '老实的活', status: 'doing', sessionId: 'session-ccc33333-z', scope: ['a'], watch: { level: 'ok', outOfScope: [], idleMin: 0 } },
    { id: 'c4', title: '没 watch 的老卡', status: 'doing' },
    { id: 'c5', title: '可能已经没了的活', status: 'doing', sessionId: 'session-ddd44444-w', scope: ['a'], watch: { level: 'dead', idleMin: 137, idleWriteMin: 140, outOfScope: [] } },
  ])
  const text = boardSummary(board)
  const lineOf = (id) => text.split('\n').find((line) => line.startsWith('  ' + id + ' ')) ?? ''
  check('board：越界卡那一行带 [越界]', lineOf('c1').includes('[越界]'), lineOf('c1'))
  check('board：越界卡那一行带文件名', lineOf('c1').includes('src/x.js'), lineOf('c1'))
  check('board：空转卡那一行带 [空转]', lineOf('c2').includes('[空转]'), lineOf('c2'))
  check('board：空转卡那一行带 33 分钟', lineOf('c2').includes('33') && lineOf('c2').includes('分钟'), lineOf('c2'))
  check('board：ok 的卡没有 [越界]/[空转]', !lineOf('c3').includes('[越界]') && !lineOf('c3').includes('[空转]'), lineOf('c3'))
  check('board：没有 watch 的卡那一行照常出、不带角标',
    lineOf('c4').includes('没 watch 的老卡') && !lineOf('c4').includes('[越界]') && !lineOf('c4').includes('[空转]'), lineOf('c4'))
  check('board：角标不把状态标签挤掉', lineOf('c1').includes('[在做]'), lineOf('c1'))
  check('board：已死的卡那一行带 [可能已死]', lineOf('c5').includes('[可能已死]'), lineOf('c5'))
  check('board：已死的卡那一行带静默分钟', lineOf('c5').includes('137'), lineOf('c5'))
  check('board：整块板里只出现两次角标（一越界一空转）',
    (text.match(/\[越界\]/g) ?? []).length === 1 && (text.match(/\[空转\]/g) ?? []).length === 1, text)
  check('board：整块板里只出现一次已死角标', (text.match(/\[可能已死\]/g) ?? []).length === 1, text)
}

// ——————— 三、会话 id 显示代号 ———————
// 这是这轮顺手修的显示 bug：`session-` 前缀本身 8 个字符，slice(0, 8) 只剩裸的「session-」。
{
  check('shortSessionId 完整 id → 前缀 + uuid 前 8 位',
    shortSessionId(FULL_ID) === 'session-272aa4ce', shortSessionId(FULL_ID))
  check('shortSessionId 结果不是裸的「session-」', shortSessionId(FULL_ID) !== 'session-', shortSessionId(FULL_ID))
  check('shortSessionId 结果比裸前缀长', shortSessionId(FULL_ID).length > 'session-'.length, String(shortSessionId(FULL_ID).length))
  check('shortSessionId 短 id 不补也不炸', shortSessionId('session-abc') === 'session-abc', shortSessionId('session-abc'))
  check('shortSessionId 空值 → 空串', shortSessionId('') === '' && shortSessionId(null) === '' && shortSessionId(undefined) === '', JSON.stringify([shortSessionId(''), shortSessionId(null), shortSessionId(undefined)]))
  check('shortSessionId 非 session- 开头的老格式退回截 8 位', shortSessionId('abcdefghijkl') === 'abcdefgh', shortSessionId('abcdefghijkl'))

  // board 顶部「管家：」那一行
  const text = boardSummary(makeBoard([{ id: 'c1', title: 'x', status: 'doing' }]))
  const butlerLine = text.split('\n').find((line) => line.startsWith('管家：')) ?? ''
  check('board 管家行带能认人的代号', butlerLine.includes('session-272aa4ce'), butlerLine)
  check('board 管家行不是裸的「session-」', !/^管家：session-$/.test(butlerLine), butlerLine)

  // 卡行上的「会话 xxx」
  const cardText = boardSummary(makeBoard([{ id: 'c1', title: '带会话的卡', status: 'doing', sessionId: FULL_ID }]))
  const cardLine = cardText.split('\n').find((line) => line.startsWith('  c1 ')) ?? ''
  check('board 卡行的会话代号能认人', cardLine.includes('session-272aa4ce'), cardLine)
  check('board 卡行不是裸的「session-」', !/会话 session-\s*$/.test(cardLine), cardLine)
}

// ——————— 四、只改显示，不改存的值 ———————
{
  const board = makeBoard([{ id: 'c1', title: '派出去的活', status: 'doing', sessionId: FULL_ID }])
  boardSummary(board)
  check('boardSummary 不改 butler.sessionId', board.butler.sessionId === FULL_ID, board.butler.sessionId)
  check('boardSummary 不改 card.sessionId', board.cards[0].sessionId === FULL_ID, board.cards[0].sessionId)
  // --as / isButlerCall 一律拿完整 id 比：代号不能被当成身份
  check('isButlerCall 认完整 id', isButlerCall(board, FULL_ID) === true)
  check('isButlerCall 不认显示代号', isButlerCall(board, shortSessionId(FULL_ID)) === false, shortSessionId(FULL_ID))
}

// ——————— 五、真跑一次 board 命令（子进程，stdio 走临时文件）———————
// Windows 沙箱禁管道 stdio（EPERM），所以照 archive-cli 的做法写文件句柄。
{
  const root = mkdtempSync(join(tmpdir(), 'butler-board-watch-'))
  mkdirSync(join(root, 'scripts'), { recursive: true })
  const scriptPath = join(root, 'scripts', 'butler.mjs')
  writeFileSync(scriptPath, readFileSync(new URL('../scripts/butler.mjs', import.meta.url)), 'utf8')
  const boardPath = join(root, 'board.json')
  writeFileSync(boardPath, JSON.stringify(makeBoard([
    { id: 'c1', title: '跑偏的活', status: 'doing', sessionId: FULL_ID, scope: ['scripts/butler.mjs'], watch: { level: 'out-of-scope', outOfScope: ['board.json'], idleMin: 5, at: '2026-11-10T05:00:00.000Z' } },
    { id: 'c2', title: '空转的活', status: 'doing', watch: { level: 'stalled', outOfScope: [], idleMin: 12, at: '2026-11-10T05:00:00.000Z' } },
    { id: 'c3', title: '老实的活', status: 'doing', watch: { level: 'ok', outOfScope: [], idleMin: 0, at: '2026-11-10T05:00:00.000Z' } },
  ]), null, 2) + '\n', 'utf8')
  const before = readFileSync(boardPath)
  const outFile = join(root, 'cli.out')
  const errFile = join(root, 'cli.err')
  const fo = openSync(outFile, 'w')
  const fe = openSync(errFile, 'w')
  let status = null
  try {
    const result = spawnSync(process.execPath, [scriptPath, 'board'], { cwd: root, stdio: ['ignore', fo, fe] })
    status = result.status
  } finally {
    closeSync(fo)
    closeSync(fe)
  }
  const stdout = readFileSync(outFile, 'utf8')
  const stderr = readFileSync(errFile, 'utf8')
  const lineOf = (id) => stdout.split('\n').find((line) => line.startsWith('  ' + id + ' ')) ?? ''
  check('CLI board：退出码 0', status === 0, 'code=' + status + ' ' + stderr.trim().split('\n').pop())
  check('CLI board：越界卡上屏带 [越界]', lineOf('c1').includes('[越界]'), lineOf('c1'))
  check('CLI board：越界卡上屏带文件名', lineOf('c1').includes('board.json'), lineOf('c1'))
  check('CLI board：空转卡上屏带 [空转] + 分钟', lineOf('c2').includes('[空转]') && lineOf('c2').includes('12'), lineOf('c2'))
  check('CLI board：ok 的卡没有角标', !lineOf('c3').includes('[越界]') && !lineOf('c3').includes('[空转]'), lineOf('c3'))
  check('CLI board：管家行显示能认人的代号', stdout.includes('session-272aa4ce'), stdout.split('\n').find((line) => line.startsWith('管家：')) ?? '')
  check('CLI board：管家行不是裸的「session-」', !/管家：session-\s*$/m.test(stdout), '')
  check('CLI board：一个字节都没写盘', readFileSync(boardPath).equals(before))
  rmSync(root, { recursive: true, force: true })
}

// ——————— 六、收尾：真实 board 一个字节没动 ———————
checkRealBoardUnchanged(REAL_BOARD, check)

console.log(failures.length ? `\n${failures.length} 项失败` : '\n全绿')
process.exitCode = failures.length ? 1 : 0
