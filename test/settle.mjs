// 执行结算（t32）的离线测试：临时目录造 board + 造会话日志，绝不碰真实 board.json / 真实 ~/.dsh。
//
// 验的是「会话跑完自动把卡从在做推到待验收」这条闭环：
//   1. turn/end + reason.kind 决定卡去哪（completed→review，error/aborted/interrupted→todo）
//   2. 判活闸门：最后一条是 turn/start（没配对 turn/end）→ 一个字段都不许动
//   3. 日志缺失 / 损坏 → 不崩、不结算
//   4. 只碰 doing 且带 sessionId 的卡，别的状态一概不摸
//   5. mtime 兜底：日志久不动又找不到 turn/end → 认作中断
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import zlib from 'node:zlib'
import { apply, encodeCwd, findLastTurnEvent, parseQueuedInputAfterTurnEnd, readSessionVerdict, setSettleRoundImplForTest } from '../src/dsh-butler/index.js'
import { checkRealBoardUnchanged, loadRealBoard } from './_lib/real-board.mjs'

const failures = []
const check = (label, ok, extra = '') => {
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + (extra ? '  ' + extra : ''))
  if (!ok) failures.push(label)
}

// —— 真实 board 的指纹：跑完再比一次，证明没被写 ——
const REAL_BOARD = loadRealBoard()

const WS = 'C:\\fake\\butler-settle-ws'

/**
 * 造一条会话日志：多帧 zstd 拼接（跟真日志一个形状），每帧里塞几条 jsonl 记录。
 * 每帧单独压缩再拼起来，正好覆盖「必须按魔数切帧逐帧解」那个坑。
 */
function makeLog(records, { frames = 4 } = {}) {
  const lines = records.map((record) => JSON.stringify(record))
  const chunks = []
  const per = Math.max(1, Math.ceil(lines.length / frames))
  for (let i = 0; i < lines.length; i += per) {
    const slice = lines.slice(i, i + per).join('\n') + '\n'
    chunks.push(zlib.zstdCompressSync(Buffer.from(slice, 'utf8')))
  }
  return Buffer.concat(chunks)
}

/** 造一套假 home + sessions + board，返回 {root, home, sessionsRoot, boardPath, cleanup} */
function makeSandbox(cards, { log = null, logBytes = null, sessionId = 'session-settle1' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'butler-settle-'))
  const home = join(root, 'dsh')
  const sessionsRoot = join(home, 'sessions')
  const boardPath = join(root, 'board.json')
  const sessionDir = join(sessionsRoot, encodeCwd(WS), sessionId)
  mkdirSync(sessionDir, { recursive: true })
  mkdirSync(join(home, 'storages'), { recursive: true })
  writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({ unit: 'v1', global: {}, tables: {} }), 'utf8')
  const logFile = join(sessionDir, 'session.v4.jsonl.zstd')
  const bytes = logBytes ?? (log ? makeLog(log) : null)
  if (bytes) writeFileSync(logFile, bytes)
  writeFileSync(boardPath, JSON.stringify({ project: '结算测试', cards }, null, 2) + '\n', 'utf8')
  return { root, home, sessionsRoot, boardPath, logFile, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

/**
 * 起一次宿主（只取 apply 里注册的路由），用假 home。
 *
 * DSH_HOME 必须**整段**有效（apply + 后面所有 hit），不能设完 apply 就还原：
 * settleCandidateBoardPaths 会读 $DSH_HOME/storages/workspace.json 找别的板，
 * 提前还原就会去读真实的 ~/.dsh，把真实工作区的板卷进来（第一次跑就这么踩的）。
 * 所以这里返回一个 restore()，由调用方在 box.cleanup() 前后自己收尾。
 */
function makeHost(sandbox, extraConfig = {}) {
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = sandbox.home
  const routes = []
  const disposers = []
  const ctx = {
    connection: { requestRejection: () => undefined },
    effect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    webServer: { register: (route) => { routes.push(route); return { dispose() {} } } },
  }
  apply(ctx, {
    boardPath: sandbox.boardPath,
    workspaceCwd: WS,
    sessionsRoot: sandbox.sessionsRoot,
    // 测试里不要起真定时器：靠手动打 /butler/api/settle 驱动。
    settleIntervalMs: 0,
    ...extraConfig,
  })
  const restore = () => {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
  }
  const route = routes.find((item) => item.kind === 'prefix' && item.path === '/butler/api')
  const hit = async (path, body, method = 'POST') => {
    let raw = ''
    const res = { statusCode: 0, setHeader() {}, end(text) { raw = String(text) } }
    const req = {
      method,
      url: '/butler/api/' + path,
      on(event, fn) {
        if (body && event === 'data') fn(Buffer.from(JSON.stringify(body)))
        if (event === 'end') fn()
      },
    }
    await route.handler(req, res)
    return { status: res.statusCode, data: JSON.parse(raw) }
  }
  return { hit, disposers, restore }
}

/** 每段测试的固定收尾：还原 DSH_HOME，再把临时目录删掉 */
const done = (host, box) => {
  host.restore()
  box.cleanup()
}

const readBoard = (path) => JSON.parse(readFileSync(path, 'utf8'))
const cardOf = (path, id) => readBoard(path).cards.find((card) => card.id === id)

// 一条正常跑完的轮次
const turnRecords = (kind, turn = 1) => [
  { type: 'session', seq: 0, data: { origin: 'main' } },
  { type: 'turn/start', seq: 4, time: 1792828504889, data: { turn } },
  { type: 'step/start', seq: 5, time: 1792828505000, data: { step: 1 } },
  { type: 'user/message', seq: 6, time: 1792828506000, data: { content: [{ type: 'text', text: '干活' }] } },
  { type: 'assistant/message', seq: 7, time: 1792828600000, data: { content: [] } },
  { type: 'step/end', seq: 8, time: 1792828660000, data: { step: 1 } },
  ...(kind ? [{ type: 'turn/end', seq: 9, time: 1792828669580, data: { turn, reason: { kind } } }] : []),
]

// —— 1. completed → review ——
{
  const box = makeSandbox([{ id: 'c1', title: '派出去的活', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 'session-settle1' }], {
    log: turnRecords('completed'),
  })
  const host = makeHost(box)
  const r = await host.hit('settle')
  check('settle 路由返回 ok', r.data?.ok === true, JSON.stringify(r.data))
  check('completed 结算成 1 张', r.data?.settled?.length === 1, JSON.stringify(r.data?.settled))
  const card = cardOf(box.boardPath, 'c1')
  check('completed 卡落 review', card.status === 'review', card.status)
  check('写了 settledAt', typeof card.settledAt === 'string' && !Number.isNaN(Date.parse(card.settledAt)), card.settledAt)
  check('写了 settleReason=completed', card.settleReason === 'completed', card.settleReason)
  check('note 没被污染', card.note === undefined, String(card.note))
  done(host, box)
}

// —— 2. error / aborted / interrupted → todo ——
for (const kind of ['error', 'aborted', 'interrupted']) {
  const box = makeSandbox([{ id: 'c1', title: '派出去的活', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 'session-settle1' }], {
    log: turnRecords(kind),
  })
  const host = makeHost(box)
  await host.hit('settle')
  const card = cardOf(box.boardPath, 'c1')
  check(kind + ' 卡落 todo', card.status === 'todo', card.status)
  check(kind + ' 记了 settleReason', card.settleReason === kind, card.settleReason)
  done(host, box)
}

// —— 3. blocked（实测多出来的第五种）→ blocked ——
{
  const box = makeSandbox([{ id: 'c1', title: '派出去的活', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 'session-settle1' }], {
    log: turnRecords('blocked'),
  })
  const host = makeHost(box)
  await host.hit('settle')
  const card = cardOf(box.boardPath, 'c1')
  check('blocked 卡落 blocked', card.status === 'blocked', card.status)
  check('blocked 记了 settleReason', card.settleReason === 'blocked', card.settleReason)
  done(host, box)
}

// —— 4. 判活闸门：最后一条是 turn/start（没配对 turn/end）→ 不结算 ——
{
  const box = makeSandbox([{ id: 'c1', title: '还在跑', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 'session-settle1' }], {
    log: [
      ...turnRecords('completed', 1),
      // 第二轮开始了但没结束：这一轮还在跑
      { type: 'turn/start', seq: 20, time: Date.now(), data: { turn: 2 } },
      { type: 'step/start', seq: 21, time: Date.now(), data: { step: 1 } },
    ],
  })
  const host = makeHost(box)
  const r = await host.hit('settle')
  const card = cardOf(box.boardPath, 'c1')
  check('还在跑的卡不结算（仍 doing）', card.status === 'doing', card.status)
  check('还在跑的卡没写 settledAt', card.settledAt === undefined, String(card.settledAt))
  check('还在跑的卡没写 settleReason', card.settleReason === undefined, String(card.settleReason))
  check('跳过原因点名「最后一轮」', String(r.data?.skipped?.[0]?.why ?? '').includes('最后一轮'), JSON.stringify(r.data?.skipped))
  done(host, box)
}

// —— 5. 日志文件不存在 → 不崩、不结算 ——
{
  const box = makeSandbox([{ id: 'c1', title: '会话没了', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 'session-settle1' }])
  const host = makeHost(box)
  const r = await host.hit('settle')
  const card = cardOf(box.boardPath, 'c1')
  check('日志不存在时路由不崩', r.data?.ok === true, JSON.stringify(r.data))
  check('日志不存在时卡不结算', card.status === 'doing', card.status)
  check('日志不存在时点了原因', String(r.data?.skipped?.[0]?.why ?? '').includes('找不到会话'), JSON.stringify(r.data?.skipped))
  done(host, box)
}

// —— 6. 日志损坏（乱码）→ 不崩、不结算 ——
{
  const box = makeSandbox([{ id: 'c1', title: '日志坏了', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 'session-settle1' }], {
    logBytes: Buffer.from('这不是 zstd，是一堆乱码'.repeat(50), 'utf8'),
  })
  const host = makeHost(box)
  const r = await host.hit('settle')
  const card = cardOf(box.boardPath, 'c1')
  check('日志损坏时路由不崩', r.data?.ok === true, JSON.stringify(r.data))
  check('日志损坏时卡不结算', card.status === 'doing', card.status)
  done(host, box)
}

// —— 7. 没有 sessionId 的 doing 卡 → 不管 ——
{
  const box = makeSandbox([{ id: 'c1', title: '台账卡', status: 'doing', prompt: '把这件事干完，干完写交接。' }], { log: turnRecords('completed') })
  const host = makeHost(box)
  const r = await host.hit('settle')
  const card = cardOf(box.boardPath, 'c1')
  check('没 sessionId 的 doing 卡不动', card.status === 'doing', card.status)
  check('没 sessionId 的卡不写结算字段', card.settledAt === undefined && card.settleReason === undefined)
  check('没 sessionId 的卡不进 settled', r.data?.settled?.length === 0, JSON.stringify(r.data?.settled))
  done(host, box)
}

// —— 8. 不是 doing 状态的卡 → 不摸（todo/done/blocked 一律不动）——
// 注：review 卡在 c142 之后会走「补结算」——会话确实结束、结论是 completed 时
// 只补 settledAt/settleReason/settledNotifiedAt 并推一次结算通知，status 仍是 review。
{
  const box = makeSandbox([
    { id: 'c1', title: '待验收', status: 'review', prompt: '把这件事干完，干完写交接。', sessionId: 'session-settle1' },
    { id: 'c2', title: '未开', status: 'todo', prompt: '把这件事干完，干完写交接。', sessionId: 'session-settle1' },
    { id: 'c3', title: '已收', status: 'done', prompt: '把这件事干完，干完写交接。', sessionId: 'session-settle1', approvedAt: '2026-01-01T00:00:00.000Z' },
    { id: 'c4', title: '卡住', status: 'blocked', prompt: '把这件事干完，干完写交接。', sessionId: 'session-settle1' },
  ], { log: turnRecords('completed') })
  const host = makeHost(box)
  await host.hit('settle')
  const after = readBoard(box.boardPath)
  check('review 卡没被改状态', after.cards[0].status === 'review', after.cards[0].status)
  check('todo 卡没被改', after.cards[1].status === 'todo', after.cards[1].status)
  check('done 卡没被改', after.cards[2].status === 'done', after.cards[2].status)
  check('blocked 卡没被改', after.cards[3].status === 'blocked', after.cards[3].status)
  check('todo/done/blocked 三张卡没写结算字段',
    [after.cards[1], after.cards[2], after.cards[3]].every((card) => card.settledAt === undefined),
    JSON.stringify([after.cards[1], after.cards[2], after.cards[3]].map((c) => c.settledAt)))
  check('done 卡的 approvedAt 还在', after.cards[2].approvedAt === '2026-01-01T00:00:00.000Z', after.cards[2].approvedAt)
  done(host, box)
}

// —— 8b. 结算自纠：settleReason 说「被中断」、status 却是 review 的卡 ——
// 实测矛盾（c40）：settleReason=interrupted、settledAt=06:17，status=review。
// 工人拿到结果后自己 move 到 review，结算那轮只写了 settleReason 没纠正 status；
// 下一轮它已经不在 doing，被「只处理 doing」那段整段跳过，于是永远是错的。
{
  const oldUpdatedAt = '2026-01-02T03:04:05.000Z'
  const box = makeSandbox([
    // 矛盾卡：interrupted + review → 应纠成 todo
    { id: 'c1', title: '被中断却挂在待验收', status: 'review', prompt: '把这件事干完，干完写交接。', sessionId: 'session-settle1', settleReason: 'interrupted', settledAt: '2026-01-02T06:17:00.000Z', updatedAt: oldUpdatedAt },
    // completed + review 本来就是对的 → 不动
    { id: 'c2', title: '正常待验收', status: 'review', prompt: '把这件事干完，干完写交接。', sessionId: 'session-settle1', settleReason: 'completed', settledAt: '2026-01-02T06:17:00.000Z' },
    // 人工设的 blocked → 不动（blocked 是报警态，结算不许改）
    { id: 'c3', title: '人工标了卡住', status: 'blocked', prompt: '把这件事干完，干完写交接。', sessionId: 'session-settle1', settleReason: 'interrupted' },
    // 没有 settleReason 的 review → 不动（人工推到待验收的卡）
    { id: 'c4', title: '人工推到待验收', status: 'review', prompt: '把这件事干完，干完写交接。', sessionId: 'session-settle1' },
  ])
  const host = makeHost(box)
  const r = await host.hit('settle')
  const after = readBoard(box.boardPath)
  const [c1, c2, c3, c4] = after.cards
  check('自纠：interrupted+review 纠成 todo', c1.status === 'todo', c1.status)
  check('自纠：同步更新了 updatedAt', c1.updatedAt !== oldUpdatedAt && typeof c1.updatedAt === 'string', c1.updatedAt)
  check('自纠：completed+review 不动', c2.status === 'review', c2.status)
  check('自纠：人工设的 blocked 不动', c3.status === 'blocked', c3.status)
  check('自纠：没 settleReason 的 review 不动', c4.status === 'review', c4.status)
  check('自纠：result.corrected 记了 {id, from, to}',
    Array.isArray(r.data?.corrected)
      && r.data.corrected.length === 1
      && r.data.corrected[0]?.id === 'c1'
      && r.data.corrected[0]?.from === 'review'
      && r.data.corrected[0]?.to === 'todo',
    JSON.stringify(r.data?.corrected))
  done(host, box)
}


// 默认阈值（30 分钟）下，刚写出来的日志绝不能被判中断——这条是「宁严勿松」的底线。
{
  const box = makeSandbox([{ id: 'c1', title: '跑没影了', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 'session-settle1' }], {
    log: [...turnRecords(null), { type: 'turn/start', seq: 20, time: 1, data: { turn: 2 } }],
  })
  const host = makeHost(box)
  const r = await host.hit('settle', undefined, 'POST')
  const card1 = cardOf(box.boardPath, 'c1')
  check('默认阈值下刚写的日志不判中断', card1.status === 'doing', card1.status)
  check('默认阈值下确实跳过了', r.data?.skipped?.length === 1, JSON.stringify(r.data?.skipped))
  done(host, box)
}

// —— 9b. staleMs 给负值：同一毫秒写出来的日志也立刻算「久不动」（兜底路径本身能跑通）——
// 注意不能用 staleMs:1：日志是刚写出来的，mtime 和 nowMs 的差可能就是 0～1ms，
// 卡在边界上会飘。给负值等于「任何 mtime 都算过期」，测的是这条路径通不通，
// 不是阈值准不准——阈值准不准由第 9 段（默认 30 分钟不误伤）保证。
//
// 为什么是 -1000 不是 -1：NTFS 的 mtime 精度比 Date.now() 细，实测写完之后
// stat 出来的 mtime 能比 Date.now() 大 0.5～1ms（nowMs - mtimeMs 是负的）。
// 用 -1 的话这个负数有可能「不小于 -1」，判定退回 running，这条就偶尔红一次
//（第一次跑这套就撞上了）。留 1 秒余量，这个方向再飘也不会翻。
const STALE_MS_ALL = -1000
{
  const box = makeSandbox([{ id: 'c1', title: '跑没影了', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 'session-settle1' }], {
    log: [...turnRecords(null), { type: 'turn/start', seq: 20, time: 1, data: { turn: 2 } }],
  })
  const verdict = await readSessionVerdict(box.logFile, { staleMs: STALE_MS_ALL })
  check('过期阈值下判成 stale', verdict.state === 'stale', JSON.stringify(verdict))
  check('stale 的原因写 interrupted', verdict.reason === 'interrupted', verdict.reason)
  // 走完整路由也验一遍：真的把卡从 doing 推到 todo。
  // 路由走的是 config.settleStaleMs（settleNow 不带 options），所以在这里配。
  const host = makeHost(box, { settleStaleMs: STALE_MS_ALL })
  await host.hit('settle')
  const card = cardOf(box.boardPath, 'c1')
  check('stale 兜底把卡推回 todo', card.status === 'todo', card.status)
  check('stale 兜底记 settleReason=interrupted', card.settleReason === 'interrupted', card.settleReason)
  done(host, box)
}

// —— 10. 一段 turn 事件都没有（空日志 / 只有 header）→ 不猜 ——
{
  const box = makeSandbox([{ id: 'c1', title: '啥也没写', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 'session-settle1' }], {
    log: [{ type: 'session', seq: 0, data: { origin: 'main' } }],
  })
  const host = makeHost(box)
  await host.hit('settle')
  const card = cardOf(box.boardPath, 'c1')
  check('没有轮次事件时不结算', card.status === 'doing', card.status)
  done(host, box)
}

// —— 11. 认不出的 reason.kind → 不猜，保持 doing ——
{
  const box = makeSandbox([{ id: 'c1', title: '新原因', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 'session-settle1' }], {
    log: turnRecords('teleported'),
  })
  const host = makeHost(box)
  await host.hit('settle')
  const card = cardOf(box.boardPath, 'c1')
  check('认不出的 kind 不结算', card.status === 'doing', card.status)
  check('认不出的 kind 不写结算字段', card.settledAt === undefined)
  done(host, box)
}

// —— 12. 多帧拼接 + turn/end 在最后一帧：证明读的是尾部而不是头部 ——
{
  // 前面塞很多帧无关记录，把 turn/end 顶到文件末尾
  const filler = []
  for (let i = 0; i < 400; i += 1) {
    filler.push({ type: 'tool/result', seq: 100 + i, time: 1792828000000 + i, data: { text: 'x'.repeat(200) } })
  }
  const box = makeSandbox([{ id: 'c1', title: '尾巴上的结算', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 'session-settle1' }], {
    log: [...turnRecords(null), ...filler, { type: 'turn/end', seq: 999, time: 1792828669580, data: { turn: 1, reason: { kind: 'completed' } } }],
    frames: 20,
  })
  const host = makeHost(box)
  await host.hit('settle')
  const card = cardOf(box.boardPath, 'c1')
  check('末尾帧里的 turn/end 也读得到', card.status === 'review', card.status)
  done(host, box)
}

// —— 13. findLastTurnEvent 单元：只认 turn/start 和 turn/end 的先后 ——
{
  const text = [
    JSON.stringify({ type: 'turn/start', data: { turn: 1 } }),
    JSON.stringify({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }),
    JSON.stringify({ type: 'turn/start', data: { turn: 2 } }),
  ].join('\n')
  const last = findLastTurnEvent(text)
  check('findLastTurnEvent 认出最后是 start', last?.kind === 'start', JSON.stringify(last))
  check('findLastTurnEvent 保留 turn 号', last?.turn === 2, String(last?.turn))
  check('空文本返回 null', findLastTurnEvent('') === null)
  check('没有 turn 事件返回 null', findLastTurnEvent(JSON.stringify({ type: 'step/start' })) === null)
  check('坏行不炸', findLastTurnEvent('{这不是 json\n' + JSON.stringify({ type: 'turn/end', data: { reason: { kind: 'error' } } }))?.reason === 'error')
}

// —— 14b. 重新派卡会清掉上一次的结算戳（不然面板挂着过期的「自动结算」）——
// dispatch 需要 sessionController，这里给个假的：create 返回一个 id、prompt 不做事。
// rename 也记下来：派卡之后要把会话改名成「卡id · 卡标题」（t43）。
{
  const box = makeSandbox([
    { id: 'c1', title: '要重派的活', status: 'todo', prompt: '把这件事干完，干完写交接。', sessionId: 'session-settle1', settledAt: '2026-01-01T00:00:00.000Z', settleReason: 'completed' },
  ], { log: turnRecords('completed') })
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = box.home
  const routes = []
  const renames = []
  const ctx = {
    connection: { requestRejection: () => undefined },
    effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
    webServer: { register: (route) => { routes.push(route); return { dispose() {} } } },
    sessionController: {
      create: async () => ({ sessionId: 'session-redispatch' }),
      prompt: async () => {},
      rename: async (sessionId, label) => { renames.push({ sessionId, label }); return { title: label } },
    },
  }
  apply(ctx, { boardPath: box.boardPath, workspaceCwd: WS, sessionsRoot: box.sessionsRoot, settleIntervalMs: 0 })
  const route = routes.find((item) => item.kind === 'prefix' && item.path === '/butler/api')
  let raw = ''
  const res = { statusCode: 0, setHeader() {}, end(text) { raw = String(text) } }
  const req = {
    method: 'POST',
    url: '/butler/api/dispatch',
    on(event, fn) {
      if (event === 'data') fn(Buffer.from(JSON.stringify({ cardId: 'c1' })))
      if (event === 'end') fn()
    },
  }
  await route.handler(req, res)
  const r = JSON.parse(raw)
  check('重新派卡成功', r?.ok === true, JSON.stringify(r))
  const card = cardOf(box.boardPath, 'c1')
  check('重新派卡后 settledAt 被清掉', card.settledAt === undefined, String(card.settledAt))
  check('重新派卡后 settleReason 被清掉', card.settleReason === undefined, String(card.settleReason))
  check('重新派卡后 status 是 doing', card.status === 'doing', card.status)
  // t43：派完卡顺手把会话改名，标题 = 卡id · 卡标题
  check('派卡后调了一次 rename', renames.length === 1, JSON.stringify(renames))
  check('rename 打在新会话上', renames[0]?.sessionId === 'session-redispatch', String(renames[0]?.sessionId))
  check('rename 的标题就是「卡id · 卡标题」', renames[0]?.label === 'c1 · 要重派的活', String(renames[0]?.label))
  check('返回值带上标题', r?.title === 'c1 · 要重派的活', String(r?.title))
  check('rename 成功时 renameError 是 null', r?.renameError === null, JSON.stringify(r?.renameError))
  if (prev === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = prev
  box.cleanup()
}

// —— 14c. rename 抛错不影响派卡：会话已经建好、任务已经发出去，
// 标题没改成只是列表不好看，不能让一次成功的派卡变成失败（t43）——
{
  const box = makeSandbox([{ id: 'c2', title: '改标题会炸的活', status: 'todo', prompt: '把这件事干完，干完写交接。' }])
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = box.home
  const routes = []
  let promptSent = 0
  const ctx = {
    connection: { requestRejection: () => undefined },
    effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
    webServer: { register: (route) => { routes.push(route); return { dispose() {} } } },
    sessionController: {
      create: async () => ({ sessionId: 'session-boom' }),
      prompt: async () => { promptSent += 1 },
      rename: async () => { throw new Error('宿主拒绝改名') },
    },
  }
  apply(ctx, { boardPath: box.boardPath, workspaceCwd: WS, sessionsRoot: box.sessionsRoot, settleIntervalMs: 0 })
  const route = routes.find((item) => item.kind === 'prefix' && item.path === '/butler/api')
  let raw = ''
  const res = { statusCode: 0, setHeader() {}, end(text) { raw = String(text) } }
  const req = {
    method: 'POST',
    url: '/butler/api/dispatch',
    on(event, fn) {
      if (event === 'data') fn(Buffer.from(JSON.stringify({ cardId: 'c2' })))
      if (event === 'end') fn()
    },
  }
  await route.handler(req, res)
  const r = JSON.parse(raw)
  check('rename 抛错时 dispatch 仍返回 ok:true', r?.ok === true, JSON.stringify(r))
  check('rename 抛错时任务照样发出去了', promptSent === 1, String(promptSent))
  check('rename 抛错时 sessionId 照样返回', r?.sessionId === 'session-boom', String(r?.sessionId))
  check('rename 抛错时 title 是 null', r?.title === null, JSON.stringify(r?.title))
  check('rename 抛错时错误原因带回来', typeof r?.renameError === 'string' && r.renameError.includes('宿主拒绝改名'), String(r?.renameError))
  // 最要紧的一条：卡不能停在 todo——那样用户会以为没派出去，又派一次。
  const card = cardOf(box.boardPath, 'c2')
  check('rename 抛错时卡照样推到 doing', card.status === 'doing', card.status)
  check('rename 抛错时卡上照样记了 sessionId', card.sessionId === 'session-boom', String(card.sessionId))
  if (prev === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = prev
  box.cleanup()
}

// —— 14d. 标题太长要截断，而且不能切出半个汉字 ——
// 宿主自己的标题字段也会再截一次，截在哪儿不由我们定；所以这里先按字节截到
// 59B 以内（跟交接轴同一个预算），保证最终落进宿主的限制里。
{
  const longTitle = '这是一张标题特别特别长的卡'.repeat(4)
  const box = makeSandbox([{ id: 'c9', title: longTitle, status: 'todo', prompt: '把这件事干完，干完写交接。' }])
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = box.home
  const routes = []
  const renames = []
  const ctx = {
    connection: { requestRejection: () => undefined },
    effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
    webServer: { register: (route) => { routes.push(route); return { dispose() {} } } },
    sessionController: {
      create: async () => ({ sessionId: 'session-long' }),
      prompt: async () => {},
      rename: async (sessionId, label) => { renames.push(label); return { title: label } },
    },
  }
  apply(ctx, { boardPath: box.boardPath, workspaceCwd: WS, sessionsRoot: box.sessionsRoot, settleIntervalMs: 0 })
  const route = routes.find((item) => item.kind === 'prefix' && item.path === '/butler/api')
  let raw = ''
  const res = { statusCode: 0, setHeader() {}, end(text) { raw = String(text) } }
  const req = {
    method: 'POST',
    url: '/butler/api/dispatch',
    on(event, fn) {
      if (event === 'data') fn(Buffer.from(JSON.stringify({ cardId: 'c9' })))
      if (event === 'end') fn()
    },
  }
  await route.handler(req, res)
  const r = JSON.parse(raw)
  const label = renames[0] ?? ''
  check('长标题：派卡成功', r?.ok === true, JSON.stringify(r))
  check('长标题：rename 还是调了', renames.length === 1, JSON.stringify(renames))
  check('长标题：截到 59 字节以内', Buffer.byteLength(label, 'utf8') <= 59, Buffer.byteLength(label, 'utf8') + 'B')
  check('长标题：开头还是「卡id · 」', label.startsWith('c9 · '), label)
  check('长标题：没被切成半个字（解码回来和原文一致）', Buffer.from(label, 'utf8').toString('utf8') === label, label)
  check('长标题：确实截短了', label.length < ('c9 · ' + longTitle).length, label.length + ' vs ' + ('c9 · ' + longTitle).length)
  if (prev === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = prev
  box.cleanup()
}

// —— 13b. 队列闸门：turn/end 之后还有排队的输入 → 不许结算 ——
//
// 真实日志的顺序是 turn/end → agent/inbox/spliced →（窗口）→ 新的 turn/start。
// 窗口里最后一条**轮次**事件还是 turn/end，只认轮次事件的判活会把这段误判成「这一轮结束了」，
// 卡被误推到待验收，可工人马上要接着干。实测 46 个这样的窗口，中位 73.7 秒、26 个超过 60 秒。
//
// spliced 的 data 形状按真日志抄（c58 那条）：
//   {target:'next-turn'|'next-step', start:0, inserted:[{content:[{type:'text',text:'继续'}],source:{kind:'user'},role:'user',id:'...'}]}
const spliced = (target, seq = 10) => ({
  type: 'agent/inbox/spliced',
  seq,
  time: 1792828670000,
  data: {
    target,
    start: 0,
    inserted: [{
      content: [{ type: 'text', text: '继续' }],
      source: { kind: 'user' },
      role: 'user',
      id: 'id-' + target + '-' + seq,
    }],
  },
})

// a. turn/end{completed} → spliced{next-turn}，没有新的 turn/start → running
{
  const box = makeSandbox([{ id: 'c1', title: '马上接着干', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 'session-settle1' }], {
    log: [...turnRecords('completed'), spliced('next-turn', 10)],
  })
  const verdict = await readSessionVerdict(box.logFile)
  check('next-turn 排队时不判结束', verdict.state === 'running', JSON.stringify(verdict.state))
  check('next-turn 排队的理由写清楚', String(verdict.why ?? '').includes('队列里还有活'), String(verdict.why))
  // 字段形状跟别的 running 返回值一致：liveness / text / idleMs / lastActivityAt 一个都不能漏
  check('next-turn 排队时 liveness 是 session-running',
    verdict.liveness?.determined === true && verdict.liveness?.alive === true && verdict.liveness?.reason === 'session-running',
    JSON.stringify(verdict.liveness))
  check('next-turn 排队时 text 带回来了', typeof verdict.text === 'string' && verdict.text.length > 0, String(verdict.text?.length))
  check('next-turn 排队时 idleMs 是数字', Number.isFinite(verdict.idleMs), String(verdict.idleMs))
  check('next-turn 排队时 lastActivityAt 是数字', Number.isFinite(verdict.lastActivityAt), String(verdict.lastActivityAt))
  // 走完整结算路由：卡必须留在 doing，绝不能进 review
  const host = makeHost(box)
  await host.hit('settle')
  const card = cardOf(box.boardPath, 'c1')
  check('next-turn 排队时卡留在 doing', card.status === 'doing', card.status)
  check('next-turn 排队时不写 settledAt', card.settledAt === undefined, String(card.settledAt))
  done(host, box)
}

// b. 同样形状但 target 是 next-step（steer）→ 也必须 running
{
  const box = makeSandbox([{ id: 'c1', title: '中途纠方向', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 'session-settle1' }], {
    log: [...turnRecords('completed'), spliced('next-step', 11)],
  })
  const verdict = await readSessionVerdict(box.logFile)
  check('next-step 排队时不判结束', verdict.state === 'running', JSON.stringify(verdict.state))
  check('next-step 排队的理由写清楚', String(verdict.why ?? '').includes('队列里还有活'), String(verdict.why))
  const host = makeHost(box)
  await host.hit('settle')
  check('next-step 排队时卡留在 doing', cardOf(box.boardPath, 'c1').status === 'doing', cardOf(box.boardPath, 'c1').status)
  done(host, box)
}

// c. turn/end{completed}，之后什么都没有 → 仍然 ended，别把正常结算弄坏
{
  const box = makeSandbox([{ id: 'c1', title: '真干完了', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 'session-settle1' }], {
    log: turnRecords('completed'),
  })
  const verdict = await readSessionVerdict(box.logFile)
  check('没有排队时照常判结束', verdict.state === 'ended', JSON.stringify(verdict.state))
  check('没有排队时 reason 还是 completed', verdict.reason === 'completed', String(verdict.reason))
  const host = makeHost(box)
  await host.hit('settle')
  const card = cardOf(box.boardPath, 'c1')
  check('没有排队时卡照常落 review', card.status === 'review', card.status)
  done(host, box)
}

// d. turn/end → spliced → 新的 turn/start → 老逻辑就是 running（最后一条是 start），回归保护
{
  const box = makeSandbox([{ id: 'c1', title: '下一轮已经起来了', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 'session-settle1' }], {
    log: [...turnRecords('completed'), spliced('next-turn', 10), { type: 'turn/start', seq: 12, time: 1792829000000, data: { turn: 2 } }],
  })
  const verdict = await readSessionVerdict(box.logFile)
  check('spliced 之后起了新轮还是 running', verdict.state === 'running', JSON.stringify(verdict.state))
  check('起了新轮时理由走老那条', String(verdict.why ?? '') === '最后一轮还没结束', String(verdict.why))
  done(makeHost(box), box)
}

// e. 只有 turn/end，spliced 在它**之前** → 不算排队（那属于上一段的历史，不是现在的活）
{
  const box = makeSandbox([{ id: 'c1', title: '排过但又干完了', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 'session-settle1' }], {
    log: [
      { type: 'session', seq: 0, data: { origin: 'main' } },
      { type: 'turn/start', seq: 4, time: 1792828504889, data: { turn: 1 } },
      spliced('next-step', 5),
      { type: 'turn/end', seq: 9, time: 1792828669580, data: { turn: 1, reason: { kind: 'completed' } } },
    ],
  })
  const verdict = await readSessionVerdict(box.logFile)
  check('spliced 在 turn/end 之前不算排队', verdict.state === 'ended', JSON.stringify(verdict.state))
  done(makeHost(box), box)
}

// f. 空 inserted = 队列里的东西被取走了（真日志里带 removedCount），不能当成「还有活」
{
  const box = makeSandbox([{ id: 'c1', title: '取走了就该结束', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 'session-settle1' }], {
    log: [...turnRecords('completed'), { type: 'agent/inbox/spliced', seq: 13, time: 1792828671000, data: { target: 'next-step', start: 0, removedCount: 1, inserted: [] } }],
  })
  const verdict = await readSessionVerdict(box.logFile)
  check('inserted 为空的 spliced 不算排队', verdict.state === 'ended', JSON.stringify(verdict.state))
  done(makeHost(box), box)
}

// g. 纯函数单元：坏行不炸、空文本不炸、after 只数 turn/end 之后的
{
  const text = [
    JSON.stringify({ type: 'turn/start', data: { turn: 1 } }),
    JSON.stringify({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }),
    '{这不是 json',
    JSON.stringify({ type: 'agent/inbox/spliced', seq: 21, data: { target: 'next-turn', inserted: [{ role: 'user' }] } }),
    JSON.stringify({ type: 'agent/inbox/spliced', seq: 22, data: { target: 'next-step', inserted: [{ role: 'user' }] } }),
  ].join('\n')
  const q = parseQueuedInputAfterTurnEnd(text)
  check('纯函数：数出 2 条排队', q.queued === true && q.count === 2, JSON.stringify(q))
  check('纯函数：两种 target 都收', JSON.stringify(q.targets) === JSON.stringify(['next-turn', 'next-step']), JSON.stringify(q.targets))
  check('纯函数：记住最后一条的 seq', q.lastSeq === 22, String(q.lastSeq))
  check('纯函数：坏行被跳过', parseQueuedInputAfterTurnEnd('{坏行\n' + JSON.stringify({ type: 'agent/inbox/spliced', data: { target: 'next-turn', inserted: [{}] } })).count === 1)
  check('纯函数：空文本不炸', parseQueuedInputAfterTurnEnd('')?.queued === false)
  check('纯函数：不传参也不炸', parseQueuedInputAfterTurnEnd()?.queued === false)
  check('纯函数：没有轮次事件时全算排队', parseQueuedInputAfterTurnEnd(JSON.stringify({ type: 'agent/inbox/spliced', data: { target: 'next-turn', inserted: [{}] } })).queued === true)
}

// —— 14e. 执行历史 card.executions（t15）——
//
// 一张卡会被派不止一次，card.sessionId 只留最后一次。executions 记每一轮的
// 会话 id / 开始时刻 / 结算结果，只留最近 20 条。
//
// 起宿主的写法照 14b/14c：给个假 sessionController，create 按顺序返回会话 id。
function dispatchHost(sandbox, ids) {
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = sandbox.home
  const routes = []
  let seq = 0
  const ctx = {
    connection: { requestRejection: () => undefined },
    effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
    webServer: { register: (route) => { routes.push(route); return { dispose() {} } } },
    sessionController: {
      create: async () => ({ sessionId: ids[Math.min(seq, ids.length - 1)] ?? 'session-settle1' }),
      prompt: async () => { seq += 1 },
      rename: async (sessionId, label) => ({ title: label }),
    },
  }
  apply(ctx, { boardPath: sandbox.boardPath, workspaceCwd: WS, sessionsRoot: sandbox.sessionsRoot, settleIntervalMs: 0 })
  const route = routes.find((item) => item.kind === 'prefix' && item.path === '/butler/api')
  const hitDispatch = async (cardId) => {
    let raw = ''
    const res = { statusCode: 0, setHeader() {}, end(text) { raw = String(text) } }
    const req = {
      method: 'POST',
      url: '/butler/api/dispatch',
      on(event, fn) {
        if (event === 'data') fn(Buffer.from(JSON.stringify({ cardId })))
        if (event === 'end') fn()
      },
    }
    await route.handler(req, res)
    return JSON.parse(raw)
  }
  const restore = () => {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
  }
  return { hitDispatch, restore }
}

// a. 派一次：追加一条，startedAt 跟 dispatchedAt 同一个时间串，result 还是空串
{
  const box = makeSandbox([{ id: 'c1', title: '第一次派', status: 'todo', prompt: '把这件事干完，干完写交接。' }])
  const host = dispatchHost(box, ['session-settle1'])
  const r = await host.hitDispatch('c1')
  check('执行历史：派卡成功', r?.ok === true, JSON.stringify(r))
  const card = cardOf(box.boardPath, 'c1')
  check('执行历史：派一次只有 1 条', card.executions?.length === 1, JSON.stringify(card.executions))
  check('执行历史：startedAt 等于 dispatchedAt', card.executions?.[0]?.startedAt === card.dispatchedAt, card.executions?.[0]?.startedAt + ' vs ' + card.dispatchedAt)
  check('执行历史：记了新会话 id', card.executions?.[0]?.sessionId === 'session-settle1', String(card.executions?.[0]?.sessionId))
  check('执行历史：result 还没回填（空串）', card.executions?.[0]?.result === '', JSON.stringify(card.executions?.[0]?.result))
  check('执行历史：settledAt 还是空串', card.executions?.[0]?.settledAt === '', JSON.stringify(card.executions?.[0]?.settledAt))
  host.restore()
  box.cleanup()
}

// b. 结算完成：那条被回填 result='review' / settleReason='completed' / settledAt 有值
{
  const box = makeSandbox([{ id: 'c1', title: '跑完的活', status: 'todo', prompt: '把这件事干完，干完写交接。' }], { log: turnRecords('completed') })
  const dispatch = dispatchHost(box, ['session-settle1'])
  await dispatch.hitDispatch('c1')
  dispatch.restore()
  const host = makeHost(box)
  await host.hit('settle')
  const card = cardOf(box.boardPath, 'c1')
  check('执行历史：结算后卡落 review', card.status === 'review', card.status)
  check('执行历史：回填 result=review', card.executions?.[0]?.result === 'review', JSON.stringify(card.executions?.[0]?.result))
  check('执行历史：回填 settleReason=completed', card.executions?.[0]?.settleReason === 'completed', JSON.stringify(card.executions?.[0]?.settleReason))
  check('执行历史：回填 settledAt 有值', typeof card.executions?.[0]?.settledAt === 'string' && !Number.isNaN(Date.parse(card.executions[0].settledAt)), String(card.executions?.[0]?.settledAt))
  check('执行历史：executions 还是一条', card.executions?.length === 1, String(card.executions?.length))
  done(host, box)
}

// c. 同一张卡派第二次：长度 2，第一条内容没被第二次覆盖
{
  const box = makeSandbox([{ id: 'c1', title: '修两轮', status: 'todo', prompt: '把这件事干完，干完写交接。' }])
  const host = dispatchHost(box, ['session-first', 'session-second'])
  await host.hitDispatch('c1')
  const first = cardOf(box.boardPath, 'c1').executions?.[0]
  await host.hitDispatch('c1')
  const card = cardOf(box.boardPath, 'c1')
  check('执行历史：派两次有 2 条', card.executions?.length === 2, JSON.stringify(card.executions))
  check('执行历史：第一条还是第一轮的会话', card.executions?.[0]?.sessionId === 'session-first', String(card.executions?.[0]?.sessionId))
  check('执行历史：第一条内容没被覆盖', JSON.stringify(card.executions?.[0]) === JSON.stringify(first), JSON.stringify(card.executions?.[0]))
  check('执行历史：第二条记第二轮会话', card.executions?.[1]?.sessionId === 'session-second', String(card.executions?.[1]?.sessionId))
  check('执行历史：card.sessionId 仍是最后一次', card.sessionId === 'session-second', String(card.sessionId))
  host.restore()
  box.cleanup()
}

// d. 派 22 次：只留最近 20 条，最旧两条没了
{
  const ids = Array.from({ length: 22 }, (_, i) => 'session-n' + (i + 1))
  const box = makeSandbox([{ id: 'c1', title: '派了 22 次', status: 'todo', prompt: '把这件事干完，干完写交接。' }])
  const host = dispatchHost(box, ids)
  for (let i = 0; i < 22; i += 1) await host.hitDispatch('c1')
  const card = cardOf(box.boardPath, 'c1')
  check('执行历史：22 次只留 20 条', card.executions?.length === 20, String(card.executions?.length))
  check('执行历史：最旧两条被丢掉', card.executions?.[0]?.sessionId === 'session-n3', String(card.executions?.[0]?.sessionId))
  check('执行历史：最新一条还在', card.executions?.[19]?.sessionId === 'session-n22', String(card.executions?.[19]?.sessionId))
  host.restore()
  box.cleanup()
}

// e. 老卡（不带 executions）结算：不崩、不凭空生成空数组
{
  const box = makeSandbox([{ id: 'c1', title: '老卡', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 'session-settle1' }], {
    log: turnRecords('completed'),
  })
  const host = makeHost(box)
  const r = await host.hit('settle')
  const card = cardOf(box.boardPath, 'c1')
  check('执行历史：老卡结算不崩', r.data?.ok === true, JSON.stringify(r.data))
  check('执行历史：老卡照常落 review', card.status === 'review', card.status)
  check('执行历史：老卡没长出 executions 字段', card.executions === undefined, JSON.stringify(card.executions))
  done(host, box)
}

// —— 14. 结算后的板能被 state 正常读出来（不破坏已有结构）——
{
  const box = makeSandbox([
    { id: 'c1', title: '派出去的活', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 'session-settle1', note: '用户写的备注' },
    { id: 'c2', title: '别的卡', status: 'todo', prompt: '把这件事干完，干完写交接。' },
  ], { log: turnRecords('completed') })
  const host = makeHost(box)
  await host.hit('settle')
  const after = readBoard(box.boardPath)
  check('结算后卡数没变', after.cards.length === 2, String(after.cards.length))
  check('用户备注还在', after.cards[0].note === '用户写的备注', after.cards[0].note)
  check('别的卡没被碰', after.cards[1].status === 'todo' && after.cards[1].settledAt === undefined)
  check('板顶层字段没丢', after.project === '结算测试', after.project)
  check('板写了 updated', typeof after.updated === 'string', after.updated)
  const s = await host.hit('state', undefined, 'GET')
  check('结算后 state 还能读', s.data?.ok === true, JSON.stringify(s.data?.error))
  done(host, box)
}

// —— 15. 定时器能卸载：ctx.effect 的 dispose 真把 interval 清掉 ——
{
  const box = makeSandbox([{ id: 'c1', title: 'x', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 'session-settle1' }])
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = box.home
  const disposers = []
  const ctx = {
    connection: { requestRejection: () => undefined },
    effect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    webServer: { register: () => ({ dispose() {} }) },
  }
  apply(ctx, {
    boardPath: box.boardPath,
    workspaceCwd: WS,
    sessionsRoot: box.sessionsRoot,
    settleIntervalMs: 50,
  })
  check('定时器注册了 dispose', disposers.length >= 1, 'disposers=' + disposers.length)
  // 卸载：把所有 dispose 都跑一遍，不该抛
  let threw = null
  try {
    for (const dispose of disposers) dispose()
  } catch (error) {
    threw = error
  }
  check('dispose 不抛错', threw === null, String(threw?.message ?? ''))
  // 定时器真被清掉：等 200ms（4 个周期）后不该还有 tick 在跑。
  // 直接验「卸载后没有新写入」——给一张 doing 卡配一条已完成日志，
  // 定时器要是还活着，200ms 后卡就变成 review 了。
  writeFileSync(box.logFile, makeLog(turnRecords('completed')), 'utf8')
  await new Promise((resolve) => setTimeout(resolve, 200))
  check('卸载后定时器不再结算', cardOf(box.boardPath, 'c1').status === 'doing', cardOf(box.boardPath, 'c1').status)
  if (prev === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = prev
  box.cleanup()
}

// —— 16. 无板工作区：不结算也不建板 ——
{
  const root = mkdtempSync(join(tmpdir(), 'butler-settle-noboard-'))
  const home = join(root, 'dsh')
  const sessionsRoot = join(home, 'sessions')
  mkdirSync(join(home, 'storages'), { recursive: true })
  const boardPath = join(root, 'board.json')
  const host = makeHost({ home, sessionsRoot, boardPath, cleanup: () => rmSync(root, { recursive: true, force: true }) })
  const r = await host.hit('settle')
  check('无板时 settle 不崩', r.data?.ok === true, JSON.stringify(r.data))
  check('无板时没建 board.json', !readBoardSafe(boardPath), '')
  host.restore()
  rmSync(root, { recursive: true, force: true })
}

function readBoardSafe(path) {
  try {
    readFileSync(path)
    return true
  } catch {
    return false
  }
}

// —— 17. 巡卡提醒跟结算同轮跑，互不干扰（2026-12-07）——
// 巡卡那一套（ensurePatrolReminder）在 settleRound 的锁外、每块板跑一次。
// 这里只验「它插进来没把结算弄坏」，细节在 test/patrol.mjs。
//   a) 宿主没有 schedule 服务（settle.mjs 的假 ctx 就没有）：结算照旧，patrol 里留一条 skipped
//   b) 有 schedule：结算照旧，patrol 里 action 是 created，两个字段同时在响应里
{
  const box = makeSandbox([{ id: 'c1', title: '派出去的活', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 'session-settle1' }], {
    log: turnRecords('completed'),
  })
  // makeSandbox 的板默认不带 butler；补上，才能真的走到「没有 schedule 服务」那条路
  // （ensurePatrolReminder 先判 butler，板上没管家就提前返回了，验不到后一条）。
  const seeded = readBoard(box.boardPath)
  seeded.butler = { sessionId: 'session-butler1' }
  writeFileSync(box.boardPath, JSON.stringify(seeded, null, 2) + '\n', 'utf8')
  const host = makeHost(box)
  const r = await host.hit('settle')
  check('巡卡：没有 schedule 服务时结算照旧', cardOf(box.boardPath, 'c1').status === 'review',
    cardOf(box.boardPath, 'c1').status)
  check('巡卡：响应里有 patrol 数组', Array.isArray(r.data?.patrol), JSON.stringify(r.data?.patrol))
  check('巡卡：没有 schedule 服务时那条是 skipped',
    r.data?.patrol?.[0]?.action === 'skipped', JSON.stringify(r.data?.patrol?.[0]))
  done(host, box)
}

{
  // 有 schedule 的宿主：给 makeHost 的假 ctx 补一个 inject 支起来。
  // 板上得有 butler.sessionId，否则 ensurePatrolReminder 直接跳过（那是另一个用例）。
  const box = mkdtempSync(join(tmpdir(), 'butler-settle-patrol-'))
  const home = join(box, 'dsh')
  mkdirSync(join(home, 'storages'), { recursive: true })
  const boardPath = join(box, 'board.json')
  writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({ unit: 'v1', global: {}, tables: {} }), 'utf8')
  writeFileSync(boardPath, JSON.stringify({
    project: '结算+巡卡',
    butler: { sessionId: 'session-butler1' },
    cards: [{ id: 'c1', title: '派出去的活', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 'session-settle1' }],
  }, null, 2) + '\n', 'utf8')
  const created = []
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const routes = []
  const ctx = {
    connection: { requestRejection: () => undefined },
    effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
    webServer: { register: (route) => { routes.push(route); return { dispose() {} } } },
    inject: (deps, callback) => {
      const filled = {}
      if (deps.includes('schedule')) {
        filled.schedule = {
          list: async () => [],
          create: async (sessionId, request) => {
            created.push({ sessionId, request })
            return { id: 'schedule-1', sessionId, ...request }
          },
          delete: async (arg) => ({ id: arg?.id, deleted: true }),
        }
      }
      callback(filled)
      return () => {}
    },
  }
  apply(ctx, {
    boardPath,
    workspaceCwd: WS,
    sessionsRoot: join(home, 'sessions'),
    settleIntervalMs: 0,
  })
  const route = routes.find((item) => item.kind === 'prefix' && item.path === '/butler/api')
  let raw = ''
  const res = { statusCode: 0, setHeader() {}, end(text) { raw = String(text) } }
  const req = { method: 'POST', url: '/butler/api/settle', on(event, fn) { if (event === 'end') fn() } }
  await route.handler(req, res)
  let data = null
  try { data = JSON.parse(raw) } catch { /* 留 null */ }
  check('巡卡：有 schedule 时结算照旧返回 ok', data?.ok === true, JSON.stringify(data).slice(0, 160))
  check('巡卡：有 schedule 时建了一条提醒', created.length === 1, 'create=' + created.length)
  check('巡卡：create 第一个参数是管家会话', created[0]?.sessionId === 'session-butler1',
    String(created[0]?.sessionId))
  check('巡卡：patrol 里记成 created', data?.patrol?.[0]?.action === 'created',
    JSON.stringify(data?.patrol?.[0]))
  if (prev === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = prev
  rmSync(box, { recursive: true, force: true })
}

// —— 18. 结算失败留痕（settle-health）：一轮失败在 settle/state 两边都看得见 ——
// 定时器里以前是空 catch，板被锁住时连着几小时什么都不做而面板全绿。这里用
// setSettleRoundImplForTest 把 settleRound 换成一个必抛的假实现，走真路由验接线：
//   a) 失败那一轮：settleNow 的 settleHealth.consecutiveFailures 是 1、recent 里有那句错
//   b) 同一份状态从 state() 也读得到（面板 10 秒轮询看的就是它）
//   c) 撤掉假实现后再结算一次 → 计数归零，但 lastError / recent 留着
{
  const box = makeSandbox([{ id: 'c1', title: '派出去的活', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 'session-settle1' }], {
    log: turnRecords('completed'),
  })
  const host = makeHost(box)
  const BOOM = '这块板被别的进程锁住了'
  const warns = []
  const prevWarn = console.warn
  console.warn = (...args) => { warns.push(args.join(' ')) }
  let settleFailed = null
  try {
    setSettleRoundImplForTest(async () => { throw new Error(BOOM) })
    settleFailed = await host.hit('settle')
  } finally {
    setSettleRoundImplForTest(null)
    console.warn = prevWarn
  }
  check('留痕：失败那轮 settle 不抛（ok:false）', settleFailed?.data?.ok === false, JSON.stringify(settleFailed?.data?.error))
  const health = settleFailed?.data?.settleHealth
  check('留痕：settle 返回里带 settleHealth', health && typeof health === 'object', JSON.stringify(health))
  check('留痕：consecutiveFailures 是 1', health?.consecutiveFailures === 1, String(health?.consecutiveFailures))
  check('留痕：lastError 是造出来的那句', health?.lastError === BOOM, String(health?.lastError))
  check('留痕：recent[0].message 是造出来的那句', health?.recent?.[0]?.message === BOOM,
    JSON.stringify(health?.recent?.[0]))
  check('留痕：失败那轮 console.warn 打了一行带 [butler] 的',
    warns.some((line) => line.includes('[butler]') && line.includes(BOOM)), JSON.stringify(warns))
  check('留痕：失败那轮卡没被结算（仍 doing）', cardOf(box.boardPath, 'c1').status === 'doing',
    cardOf(box.boardPath, 'c1').status)

  // state 那边：面板轮询走的就是这条（只读闭包里的现成值）
  const s = await host.hit('state', undefined, 'GET')
  check('留痕：state 返回里带 settleHealth', Boolean(s?.data?.settleHealth), JSON.stringify(s?.data?.settleHealth))
  check('留痕：state 的 consecutiveFailures 也是 1', s?.data?.settleHealth?.consecutiveFailures === 1,
    String(s?.data?.settleHealth?.consecutiveFailures))
  check('留痕：state 的 recent[0].message 是造出来的那句', s?.data?.settleHealth?.recent?.[0]?.message === BOOM,
    JSON.stringify(s?.data?.settleHealth?.recent?.[0]))

  // 撤掉假实现，真结算一轮 → 计数归零，历史留着
  const back = await host.hit('settle')
  check('留痕：恢复后结算 ok', back?.data?.ok === true, JSON.stringify(back?.data?.error))
  check('留痕：恢复后 consecutiveFailures 归零', back?.data?.settleHealth?.consecutiveFailures === 0,
    String(back?.data?.settleHealth?.consecutiveFailures))
  check('留痕：恢复后 lastError 还留着', back?.data?.settleHealth?.lastError === BOOM,
    String(back?.data?.settleHealth?.lastError))
  check('留痕：恢复后 recent 还有那条', back?.data?.settleHealth?.recent?.length === 1,
    JSON.stringify(back?.data?.settleHealth?.recent))
  check('留痕：恢复后卡照常落 review', cardOf(box.boardPath, 'c1').status === 'review',
    cardOf(box.boardPath, 'c1').status)
  done(host, box)
}

// —— 收尾：真实 board 一个字节没动 ——
checkRealBoardUnchanged(REAL_BOARD, check)

console.log(failures.length ? `\n${failures.length} 项失败` : '\n全绿')
process.exit(failures.length ? 1 : 0)
