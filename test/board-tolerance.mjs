// board.json 读盘分层容错（c103）的离线测试。
//
// 为什么要有这套：以前读板是全有或全无——`JSON.parse` 一抛，20 多个接口一起
// 报「读不到 board.json」，手改时少一个括号整块看板就空了。现在分三层：
//   1. 整份不是合法 JSON          → 空板 + console.error，missing 仍为 false，corrupt=true
//   2. 不是对象 / cards 不是数组  → 同上
//   3. 单张卡坏了（null / id 不是非空字符串）→ 只扔这张，其余照常
//   4. status 认不出（未来版本的值 / 缺字段）→ 落回 'todo'，卡留着
//
// 断言全打在一个纯函数 normalizeBoard(raw) 上，坏 JSON 那条走真实临时文件过
// readBoardOrBlank，因为 JSON.parse 抛错只有到那一层才看得见。
// 全程只用 mkdtemp 造的假板，绝不碰仓库根的 board.json。
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { blankBoard, normalizeBoard, readBoardOrBlank } from '../src/dsh-butler/index.js'
import { createReporter } from './_lib/assert.mjs'
import { checkRealBoardUnchanged, loadRealBoard } from './_lib/real-board.mjs'

const { check, skip, finish } = createReporter({ title: 'board tolerance' })

// 真实 board 的指纹：本套只读，跑完再比一次 SHA256 证明一个字节都没写。
// 本机没有真板时降级（loadRealBoard 会说明用的是 example 还是 none）。
const REAL = loadRealBoard()

/**
 * 临时把 console.error 换成收集器，跑完一定换回去。
 * 容错不能静默，所以要能证明「降级时确实喊了一声」，同时不让这些喊声
 * 混进测试输出里干扰看结果。
 */
async function captureErrors(fn) {
  const real = console.error
  const lines = []
  console.error = (...args) => {
    lines.push(args.map((item) => (typeof item === 'string' ? item : String(item))).join(' '))
  }
  try {
    return { value: await fn(), lines }
  } finally {
    console.error = real
  }
}

/** 造一个只有 board.json 的临时目录，返回 { dir, boardPath, raw(写进去的原文), cleanup } */
function makeSandboxContent(text) {
  const dir = mkdtempSync(join(tmpdir(), 'butler-board-tolerance-'))
  const boardPath = join(dir, 'board.json')
  if (text !== null) writeFileSync(boardPath, text, 'utf8')
  return { dir, boardPath, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

/** 卡片列表里所有 status（按原顺序），给「状态没被改动」用。 */
const statuses = (cards) => cards.map((card) => card.status)

// —— 1. 合法板：原样读出，一张卡不少、字段不变 ——
{
  const raw = {
    schemaVersion: 1,
    project: '容错测试',
    mainline: '主线一句',
    butler: { sessionId: 'session-x', claimedAt: '2026-01-01T00:00:00.000Z' },
    cards: [
      { id: 'c1', title: '甲', status: 'todo', note: '备注', prompt: '提示词' },
      { id: 'c2', title: '乙', status: 'doing', sessionId: 'session-y' },
      { id: 'c3', title: '丙', status: 'done' },
    ],
    proposals: [{ id: 'p1', title: '提议', status: 'pending' }],
    updated: '2026-01-02T00:00:00.000Z',
  }
  const { value, lines } = await captureErrors(() => normalizeBoard(raw))
  check('合法板：不走降级（corrupt 为假）', value.corrupt === false, 'corrupt=' + String(value.corrupt))
  check('合法板：三张卡一张不少', value.board.cards.length === 3, '实得 ' + value.board.cards.length)
  check('合法板：卡片字段与内容逐字不变', JSON.stringify(value.board.cards) === JSON.stringify(raw.cards))
  check(
    '合法板：顶层字段与内容逐字不变',
    JSON.stringify(value.board) === JSON.stringify(raw),
  )
  check('合法板：不喊 console.error', lines.length === 0, lines.length ? '喊了 ' + lines.length + ' 次' : '')
}

// —— 2. 少一个大括号的坏 JSON：降级成空板，但 missing 不能变成 true ——
{
  const broken = '{"project":"x","cards":[{"id":"c1","status":"todo"}'
  const box = makeSandboxContent(broken)
  const { value, lines } = await captureErrors(() => readBoardOrBlank(box.boardPath))
  box.cleanup()
  check('坏 JSON：降级成空板（cards 是空数组）', Array.isArray(value.board.cards) && value.board.cards.length === 0)
  check('坏 JSON：missing 仍是 false（板上确实有文件）', value.missing === false, 'missing=' + String(value.missing))
  check('坏 JSON：corrupt 为 true', value.corrupt === true, 'corrupt=' + String(value.corrupt))
  check('坏 JSON：喊了一声 console.error', lines.length === 1, '实得 ' + lines.length + ' 条')
  const said = lines[0] ?? ''
  check('坏 JSON：日志说清是「不是合法 JSON」', /不是合法 JSON/.test(said), said.slice(0, 120))
  check('坏 JSON：日志带上原始错误信息', /Expected|Unexpected|JSON/.test(said), said.slice(0, 120))
}

// —— 2b. 没有 board.json（ENOENT）：missing=true、corrupt 假、不喊错 ——
{
  const box = makeSandboxContent(null)
  const { value, lines } = await captureErrors(() => readBoardOrBlank(box.boardPath))
  box.cleanup()
  check('无板：missing 为 true', value.missing === true, 'missing=' + String(value.missing))
  check('无板：corrupt 为假（没文件不算坏文件）', value.corrupt === false, 'corrupt=' + String(value.corrupt))
  check('无板：不喊 console.error', lines.length === 0)
}

// —— 3. 顶层不是对象：数组 `[]` / null / 字符串 都降级 ——
{
  const { value, lines } = await captureErrors(() => normalizeBoard([]))
  check('顶层数组：降级成空板', value.board.cards.length === 0 && value.board.project === '')
  check('顶层数组：corrupt 为 true', value.corrupt === true)
  check('顶层数组：喊了一声 console.error', lines.length === 1, '实得 ' + lines.length + ' 条')

  const nullCase = await captureErrors(() => normalizeBoard(null))
  check('顶层 null：降级成空板且 corrupt 为 true', nullCase.value.corrupt === true && nullCase.value.board.cards.length === 0)
  check('顶层 null：喊了一声 console.error', nullCase.lines.length === 1)

  const strCase = await captureErrors(() => normalizeBoard('{"cards":[]}'))
  check('顶层字符串：降级成空板且 corrupt 为 true', strCase.value.corrupt === true && strCase.value.board.cards.length === 0)
}

// —— 4. cards 不是数组：字符串 / 数字 都降级 ——
{
  const strCase = await captureErrors(() => normalizeBoard({ project: 'p', cards: 'c1,c2' }))
  check('cards 是字符串：降级成空板', strCase.value.board.cards.length === 0)
  check('cards 是字符串：corrupt 为 true', strCase.value.corrupt === true)
  check('cards 是字符串：喊了一声 console.error', strCase.lines.length === 1, '实得 ' + strCase.lines.length + ' 条')

  const numCase = await captureErrors(() => normalizeBoard({ project: 'p', cards: 3 }))
  check('cards 是数字：降级成空板且 corrupt 为 true', numCase.value.corrupt === true && numCase.value.board.cards.length === 0)

  const missCase = await captureErrors(() => normalizeBoard({ project: 'p' }))
  check('cards 缺失：降级成空板且 corrupt 为 true', missCase.value.corrupt === true && missCase.value.board.cards.length === 0)
}

// —— 5. 坏单张卡只扔那一张，不连坐整板 ——
{
  const { value, lines } = await captureErrors(() => normalizeBoard({
    project: 'p',
    cards: [
      { id: 'c1', title: '甲', status: 'todo' },
      null,
      { id: 'c3', title: '丙', status: 'doing' },
    ],
  }))
  check('中间一张 null：返回另外两张', value.board.cards.length === 2, '实得 ' + value.board.cards.length)
  check('中间一张 null：留下的是 c1 和 c3', value.board.cards.map((card) => card.id).join(',') === 'c1,c3')
  check('中间一张 null：整板不算坏（corrupt 为假）', value.corrupt === false)
  check('中间一张 null：扔卡时喊了一声 console.error', lines.length >= 1, '实得 ' + lines.length + ' 条')
}

// —— 6. id 不是非空字符串：空串 / 数字 / 纯空白 / 缺失 都扔掉 ——
{
  const { value } = await captureErrors(() => normalizeBoard({
    cards: [
      { id: '', title: '空串', status: 'todo' },
      { id: 42, title: '数字', status: 'todo' },
      { id: 'c3', title: '合法', status: 'done' },
    ],
  }))
  check('坏 id：只留合法那张', value.board.cards.length === 1, '实得 ' + value.board.cards.length)
  check('坏 id：留下的是 c3', value.board.cards[0]?.id === 'c3')

  const more = await captureErrors(() => normalizeBoard({
    cards: [
      { id: '   ', title: '纯空白' },
      { title: '没 id' },
      { id: 'c9', title: '合法' },
    ],
  }))
  check('纯空白 id / 缺 id：都扔掉，只留 c9', more.value.board.cards.length === 1 && more.value.board.cards[0]?.id === 'c9')
  check('坏 id：卡全扔掉也不把整板判坏（corrupt 为假）', more.value.corrupt === false)
}

// —— 7. status 认不出：落回 todo，卡留着 ——
{
  const { value } = await captureErrors(() => normalizeBoard({
    cards: [
      { id: 'c1', title: '未来状态', status: 'archived' },
      { id: 'c2', title: '正常', status: 'doing' },
    ],
  }))
  check('未来状态 archived：卡留着', value.board.cards.length === 2, '实得 ' + value.board.cards.length)
  check('未来状态 archived：status 落回 todo', value.board.cards[0]?.status === 'todo', '实得 ' + String(value.board.cards[0]?.status))
  check('未来状态 archived：标题不受影响', value.board.cards[0]?.title === '未来状态')
  check('未来状态 archived：别的卡状态不动', value.board.cards[1]?.status === 'doing')
}

// —— 8. 缺 status：补成 todo，卡留着（和 archived 分开验，少字段是另一种坏法）——
{
  const { value } = await captureErrors(() => normalizeBoard({
    cards: [
      { id: 'c1', title: '没写状态' },
      { id: 'c2', title: '状态是 null', status: null },
      { id: 'c3', title: '状态是大写', status: 'DONE' },
    ],
  }))
  check('缺 status：三张卡都留着', value.board.cards.length === 3, '实得 ' + value.board.cards.length)
  check('缺 status：补成 todo', value.board.cards[0]?.status === 'todo', '实得 ' + String(value.board.cards[0]?.status))
  check('status 是 null：补成 todo', value.board.cards[1]?.status === 'todo')
  check('status 大写 DONE：不认，落回 todo（合法值只有小写五个）', value.board.cards[2]?.status === 'todo')
}

// —— 9. 五个合法状态一个都不许被改掉 ——
{
  const legal = ['todo', 'doing', 'review', 'done', 'blocked']
  const { value } = await captureErrors(() => normalizeBoard({
    cards: legal.map((status, index) => ({ id: 'c' + (index + 1), status })),
  }))
  check('五个合法状态原样保留', JSON.stringify(statuses(value.board.cards)) === JSON.stringify(legal), statuses(value.board.cards).join(','))
}

// —— 10. 空白板形状：降级出来的必须是 blankBoard() 那个形状，不能少字段 ——
{
  const { value } = await captureErrors(() => normalizeBoard([]))
  const blank = blankBoard()
  check('降级结果与 blankBoard() 逐字相同', JSON.stringify(value.board) === JSON.stringify(blank))
}

// —— 11. 真实 board.json：只读，卡数与状态都不许被改动 ——
if (REAL.source === 'none') {
  skip('真 board.json 的卡数与状态', '本机没有 board.json，也没有 board.example.json')
} else {
  const raw = REAL.board
  const before = Array.isArray(raw?.cards) ? raw.cards.length : 0
  const { value, lines } = await captureErrors(() => normalizeBoard(raw))
  const after = value.board.cards.length
  check(
    '真板（' + REAL.source + '）：卡数一张不少',
    after === before,
    '原 ' + before + ' 张 → 读出 ' + after + ' 张',
  )
  check('真板：整板不判坏（corrupt 为假）', value.corrupt === false)
  check('真板：每张卡的状态都没被改动', JSON.stringify(statuses(value.board.cards)) === JSON.stringify(statuses(raw.cards ?? [])))
  check('真板：不喊 console.error（说明数据本身干净）', lines.length === 0, lines.length ? lines[0].slice(0, 120) : '')
}

// —— 收尾：真实 board.json 的指纹再比一次，证明本套一个字节都没写 ——
checkRealBoardUnchanged(REAL, check)

finish()
