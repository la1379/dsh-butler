// 盯卡提醒（t25）+ 并发上限的离线测试：临时目录造 board + 造会话日志，
// 绝不碰真实 board.json / 真实 ~/.dsh。
//
// 盯卡提醒验的是「异常不在角标里躺着，要推给管家」这条：
//   1. 越界 → 往管家会话推一条，内容点明是哪张卡、碰了什么
//   2. 正常（level=ok）→ 一条都不推（只报异常，不报平安）
//   3. 同一张卡 30 分钟内只推一次（节流），第二次 settle 不再推
//   4. 没有管家 → 不推，但要说清为什么
//   5. 没有 sessionController → 不推，也不许崩
// 外加（t60）：刚派出去的卡连读不产生 alert，派出满 15 分钟才报空转。
// 并发上限验的是「一次别派太多」：
//   6. 已经派满 3 张 → 第 4 张被拒，错误里点出是哪几张
//   7. 重新派一张正在做的卡不算自己占名额
//   8. maxConcurrentDoing = 0 → 不限
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import zlib from 'node:zlib'
import { apply, encodeCwd } from '../src/dsh-butler/index.js'
import { checkRealBoardUnchanged, loadRealBoard } from './_lib/real-board.mjs'

globalThis.setInterval = () => 0
globalThis.clearInterval = () => {}

const failures = []
let checks = 0
const check = (label, ok, extra = '') => {
  checks += 1
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + (extra ? '  ' + extra : ''))
  if (!ok) failures.push(label)
}

const REAL_BOARD = loadRealBoard()

const WS = 'C:\\fake\\butler-alert-ws'
const IN_SCOPE = ['src/dsh-butler/index.js', 'test/watch.mjs']
const BUTLER = 'session-butler001'

/** 造一条会话日志：多帧 zstd 拼接（跟真日志一个形状）。 */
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

/** 造一套假 home + sessions + board。butler 传 null 就是「这个工区还没管家」。 */
function makeSandbox(cards, { log = null, butler = BUTLER, sessionId = 'session-watch1' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'butler-alert-'))
  const home = join(root, 'dsh')
  const sessionsRoot = join(home, 'sessions')
  const boardPath = join(root, 'board.json')
  const sessionDir = join(sessionsRoot, encodeCwd(WS), sessionId)
  mkdirSync(sessionDir, { recursive: true })
  mkdirSync(join(home, 'storages'), { recursive: true })
  writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({ unit: 'v1', global: {}, tables: {} }), 'utf8')
  const logFile = join(sessionDir, 'session.v4.jsonl.zstd')
  if (log) writeFileSync(logFile, makeLog(log))
  const board = { project: '盯卡提醒测试', cards }
  if (butler) board.butler = { sessionId: butler, claimedAt: '2026-01-01T00:00:00.000Z' }
  writeFileSync(boardPath, JSON.stringify(board, null, 2) + '\n', 'utf8')
  return { root, home, sessionsRoot, boardPath, logFile, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

/**
 * 起一次宿主。withController=false 用来验「宿主没提供 sessionController」那一支。
 * DSH_HOME 整段有效到 restore()：settleCandidateBoardPaths 会读它找别的板。
 */
function makeHost(sandbox, { withController = true, extraConfig = {} } = {}) {
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = sandbox.home
  const routes = []
  const prompts = []
  const creates = []
  const renames = []
  const base = {
    connection: { requestRejection: () => undefined },
    effect: (fn) => {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    webServer: { register: (route) => { routes.push(route); return { dispose() {} } } },
  }
  if (withController) {
    base.sessionController = {
      create: async (arg) => { creates.push(arg); return { sessionId: 'session-created' } },
      prompt: async (request, signal) => { prompts.push({ request, signal }) },
      cancel: async () => ({ accepted: true }),
      rename: async (sessionId, label) => { renames.push({ sessionId, label }); return { title: label } },
    }
  }
  apply(base, {
    boardPath: sandbox.boardPath,
    workspaceCwd: WS,
    sessionsRoot: sandbox.sessionsRoot,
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
  return { hit, restore, prompts, creates, renames }
}

const done = (host, box) => {
  host.restore()
  box.cleanup()
}

const readBoard = (path) => JSON.parse(readFileSync(path, 'utf8'))
const cardOf = (path, id) => readBoard(path).cards.find((card) => card.id === id)

let seq = 0
const nextSeq = () => (seq += 1)

function toolCall(name, args, { step = nextSeq(), time = 1793722355000 + seq * 1000 } = {}) {
  return {
    type: 'tool/call',
    seq: nextSeq(),
    time,
    data: { turn: 3, step, callId: 'call_' + seq, name, arguments: JSON.stringify(args) },
  }
}

/** 一轮还在跑的日志：有 turn/start、没 turn/end —— settle 走 running 分支。 */
function runningLog(calls) {
  return [
    { type: 'session', seq: 0, data: { origin: 'main' } },
    { type: 'turn/start', seq: nextSeq(), time: 1793722350000, data: { turn: 3 } },
    { type: 'step/start', seq: nextSeq(), time: 1793722350100, data: { turn: 3, step: 1 } },
    ...calls,
  ]
}

/** 一轮跑完的日志：有配对 turn/end，reason.kind 决定结算成哪个状态。 */
const turnRecords = (kind, turn = 1) => [
  { type: 'session', seq: 0, data: { origin: 'main' } },
  { type: 'turn/start', seq: 4, time: 1792828504889, data: { turn } },
  { type: 'step/start', seq: 5, time: 1792828505000, data: { step: 1 } },
  { type: 'user/message', seq: 6, time: 1792828506000, data: { content: [{ type: 'text', text: '干活' }] } },
  { type: 'assistant/message', seq: 7, time: 1792828600000, data: { content: [] } },
  { type: 'step/end', seq: 8, time: 1792828660000, data: { step: 1 } },
  ...(kind ? [{ type: 'turn/end', seq: 9, time: 1792828669580, data: { turn, reason: { kind } } }] : []),
]

/** makeSandbox 只建默认那一个会话目录，多卡结算时得自己再补一个。 */
function writeSessionLog(box, sessionId, records) {
  const dir = join(box.sessionsRoot, encodeCwd(WS), sessionId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), makeLog(records))
}

/** 从 host.prompts 里取一条消息的正文。 */
const promptText = (item) => String(item?.request?.content?.[0]?.text ?? '')

/** 派出时刻：相对现在往回推 minutes 分钟。 */
const dispatchedAgo = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString()
/** tool/call 的时间戳：相对现在往回推 minutes 分钟（空转判定看这个，不看步数）。 */
const msAgo = (minutes) => Date.now() - minutes * 60_000

// —— 1. 越界 → 推给管家 ——
{
  const log = runningLog([
    toolCall('edit', { file_path: WS + '\\src\\dsh-butler\\index.js', old_string: 'a', new_string: 'b' }),
    toolCall('write', { file_path: WS + '\\scripts\\butler.mjs', content: 'x' }),
  ])
  const box = makeSandbox([{ id: 'c1', title: '跑偏的活', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 'session-watch1', scope: IN_SCOPE }], { log })
  const host = makeHost(box)
  const r = await host.hit('settle')
  check('越界：路由返回 ok', r.data?.ok === true, JSON.stringify(r.data?.error))
  check('越界：回带一条 alert', Array.isArray(r.data?.alerts) && r.data.alerts.length === 1, JSON.stringify(r.data?.alerts))
  check('越界：alert 指向那张卡', r.data?.alerts?.[0]?.id === 'c1', JSON.stringify(r.data?.alerts?.[0]))
  check('越界：alert 记了 level', r.data?.alerts?.[0]?.level === 'out-of-scope', String(r.data?.alerts?.[0]?.level))
  check('越界：alert 列出越界文件', (r.data?.alerts?.[0]?.outOfScope ?? []).includes('scripts/butler.mjs'), JSON.stringify(r.data?.alerts?.[0]?.outOfScope))
  check('越界：alert 标了发送成功', r.data?.alerts?.[0]?.sent === true, JSON.stringify(r.data?.alerts?.[0]))
  check('越界：真往管家会话推了一条', host.prompts.length === 1, 'got=' + host.prompts.length)
  check('越界：推给的是管家那个会话', host.prompts[0]?.request?.sessionId === BUTLER, String(host.prompts[0]?.request?.sessionId))
  check('越界：用的是 queue（提醒不紧急，排在管家这轮之后）', host.prompts[0]?.request?.mode === 'queue', String(host.prompts[0]?.request?.mode))
  const text = String(host.prompts[0]?.request?.content?.[0]?.text ?? '')
  check('越界：提醒里点了卡号', text.includes('c1'), text.slice(0, 60))
  check('越界：提醒里点了卡标题', text.includes('跑偏的活'), text.slice(0, 60))
  check('越界：提醒里说了越界', text.includes('越界'), text.slice(0, 60))
  check('越界：提醒里给了处置办法（say / abort）', text.includes('say') && text.includes('abort'), text.slice(0, 120))
  check('越界：卡上记了 alertedAt（下一轮据此节流）',
    typeof cardOf(box.boardPath, 'c1').watch?.alertedAt === 'string',
    String(cardOf(box.boardPath, 'c1').watch?.alertedAt))
  check('越界：卡仍 doing（提醒不等于处置）', cardOf(box.boardPath, 'c1').status === 'doing',
    cardOf(box.boardPath, 'c1').status)

  // —— 2. 同一张卡 30 分钟内不再推 ——
  const r2 = await host.hit('settle')
  check('节流：第二轮没有 alert', (r2.data?.alerts ?? []).length === 0, JSON.stringify(r2.data?.alerts))
  check('节流：第二轮没再推消息', host.prompts.length === 1, 'got=' + host.prompts.length)
  check('节流：卡仍 doing', cardOf(box.boardPath, 'c1').status === 'doing', cardOf(box.boardPath, 'c1').status)

  // —— 3. 真过了 30 分钟会再推一次 ——
  const alertedAt = Date.parse(cardOf(box.boardPath, 'c1').watch.alertedAt)
  const board = readBoard(box.boardPath)
  board.cards[0].watch.alertedAt = new Date(alertedAt - 31 * 60_000).toISOString()
  writeFileSync(box.boardPath, JSON.stringify(board, null, 2) + '\n', 'utf8')
  const r3 = await host.hit('settle')
  check('过了 30 分钟再推一次', (r3.data?.alerts ?? []).length === 1, JSON.stringify(r3.data?.alerts))
  check('过了 30 分钟真的又推了消息', host.prompts.length === 2, 'got=' + host.prompts.length)
  done(host, box)
}

// —— 4. 正常不报平安：写的就是 scope 里的文件 ——
{
  const log = runningLog([
    toolCall('read', { file_path: WS + '\\test\\watch.mjs' }),
    toolCall('edit', { file_path: WS + '\\src\\dsh-butler\\index.js', old_string: 'a', new_string: 'b' }),
  ])
  const box = makeSandbox([{ id: 'c1', title: '干得好好的', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 'session-watch1', scope: IN_SCOPE }], { log })
  const host = makeHost(box)
  const r = await host.hit('settle')
  check('正常：watch.level 是 ok', cardOf(box.boardPath, 'c1').watch?.level === 'ok',
    String(cardOf(box.boardPath, 'c1').watch?.level))
  check('正常：一条 alert 都不发', (r.data?.alerts ?? []).length === 0, JSON.stringify(r.data?.alerts))
  check('正常：没推任何消息（只报异常，不报平安）', host.prompts.length === 0, 'got=' + host.prompts.length)
  done(host, box)
}

// —— 4b. 刚派出去的卡连读，一条 alert 都不发（t60：空转有最小观察窗）——
// 现场实测：三张卡派出后 3~7 分钟各推一条「空转 0 分钟」。
// 这里原样复现那种形状：派出 3 分钟、连读 10 步、从头没写过。
{
  const calls = []
  for (let i = 0; i < 10; i += 1) {
    calls.push(toolCall('read', { file_path: WS + '\\src\\dsh-butler\\index.js' }, { time: msAgo(3) }))
  }
  const box = makeSandbox([{
    id: 'c1',
    title: '刚派出去在摸底',
    status: 'doing',
    sessionId: 'session-watch1',
    scope: IN_SCOPE,
    dispatchedAt: dispatchedAgo(3),
  }], { log: runningLog(calls) })
  const host = makeHost(box)
  const r = await host.hit('settle')
  check('刚派出：watch.level 是 ok', cardOf(box.boardPath, 'c1').watch?.level === 'ok',
    String(cardOf(box.boardPath, 'c1').watch?.level))
  check('刚派出：一条 alert 都不发', (r.data?.alerts ?? []).length === 0, JSON.stringify(r.data?.alerts))
  check('刚派出：没推任何消息', host.prompts.length === 0, 'got=' + host.prompts.length)
  done(host, box)
}

// —— 4c. 派出 16 分钟、最后一次写也在 16 分钟前 → 照样推一条（真的卡死要报） ——
{
  const calls = []
  for (let i = 0; i < 10; i += 1) {
    calls.push(toolCall('read', { file_path: WS + '\\src\\dsh-butler\\index.js' }, { time: msAgo(16) }))
  }
  const box = makeSandbox([{
    id: 'c1',
    title: '真的卡住了',
    status: 'doing',
    sessionId: 'session-watch1',
    scope: IN_SCOPE,
    dispatchedAt: dispatchedAgo(16),
  }], { log: runningLog(calls) })
  const host = makeHost(box)
  const r = await host.hit('settle')
  check('派出 16 分钟：level=stalled', cardOf(box.boardPath, 'c1').watch?.level === 'stalled',
    String(cardOf(box.boardPath, 'c1').watch?.level))
  check('派出 16 分钟：推了一条 alert', (r.data?.alerts ?? []).length === 1, JSON.stringify(r.data?.alerts))
  check('派出 16 分钟：真的推了消息', host.prompts.length === 1, 'got=' + host.prompts.length)
  done(host, box)
}

// —— 4d. 回归：stalled → ok → stalled，第二轮不该再发提醒 ——
// alertedAt 的 bug：ok 分支原来直接写 `card.watch = watch`，watch 里没有 alertedAt，
// 节流记录被冲掉，level 振荡一次后又被当成「第一次」，2 分钟后再报一条。
{
  const stalledCalls = []
  for (let i = 0; i < 10; i += 1) {
    stalledCalls.push(toolCall('read', { file_path: WS + '\\src\\dsh-butler\\index.js' }, { time: msAgo(16) }))
  }
  const box = makeSandbox([{
    id: 'c1',
    title: '空转又缓过来又空转',
    status: 'doing',
    sessionId: 'session-watch1',
    scope: IN_SCOPE,
    dispatchedAt: dispatchedAgo(16),
  }], { log: runningLog(stalledCalls) })
  const host = makeHost(box)

  const r1 = await host.hit('settle')
  check('振荡回归：第一轮 stalled', cardOf(box.boardPath, 'c1').watch?.level === 'stalled',
    String(cardOf(box.boardPath, 'c1').watch?.level))
  check('振荡回归：第一轮推了一条', (r1.data?.alerts ?? []).length === 1, JSON.stringify(r1.data?.alerts))
  const firstAlertedAt = cardOf(box.boardPath, 'c1').watch?.alertedAt
  check('振荡回归：第一轮记了 alertedAt', typeof firstAlertedAt === 'string', String(firstAlertedAt))

  // 第二轮：2 分钟前刚写过 → ok。这一轮会重写 card.watch。
  const okLog = runningLog([
    toolCall('read', { file_path: WS + '\\src\\dsh-butler\\index.js' }, { time: msAgo(16) }),
    toolCall('edit', { file_path: WS + '\\src\\dsh-butler\\index.js', old_string: 'a', new_string: 'b' }, { time: msAgo(2) }),
  ])
  writeFileSync(box.logFile, makeLog(okLog))
  const r2 = await host.hit('settle')
  check('振荡回归：第二轮 level=ok', cardOf(box.boardPath, 'c1').watch?.level === 'ok',
    String(cardOf(box.boardPath, 'c1').watch?.level))
  check('振荡回归：第二轮没发提醒', (r2.data?.alerts ?? []).length === 0, JSON.stringify(r2.data?.alerts))
  check('振荡回归：ok 那一轮把 alertedAt 沿用了',
    cardOf(box.boardPath, 'c1').watch?.alertedAt === firstAlertedAt,
    String(cardOf(box.boardPath, 'c1').watch?.alertedAt))

  // 第三轮：又空转（还是 16 分钟前那串只读）→ 30 分钟节流里，不许再发。
  writeFileSync(box.logFile, makeLog(runningLog(stalledCalls)))
  const r3 = await host.hit('settle')
  check('振荡回归：第三轮又是 stalled', cardOf(box.boardPath, 'c1').watch?.level === 'stalled',
    String(cardOf(box.boardPath, 'c1').watch?.level))
  check('振荡回归：第三轮不该再发提醒', (r3.data?.alerts ?? []).length === 0, JSON.stringify(r3.data?.alerts))
  check('振荡回归：全程只推了一条消息', host.prompts.length === 1, 'got=' + host.prompts.length)
  done(host, box)
}


// —— 4e. 卡死（dead）也要推，而且措辞跟「空转」分得开 ——
// 空转读起来像「在等一个慢工具」，真死掉的会话必须说成「可能已死」，
// 并且要点出「先确认进程还在不在」——因为它不会自己动。
{
  const log = runningLog([
    toolCall('read', { file_path: WS + '\\src\\dsh-butler\\index.js' }, { time: msAgo(181) }),
  ])
  const box = makeSandbox([{
    id: 'c1',
    title: '进程没了但卡还挂着',
    status: 'doing',
    sessionId: 'session-watch1',
    scope: IN_SCOPE,
    dispatchedAt: dispatchedAgo(180),
  }], { log })
  const old = new Date(Date.now() - 180 * 60_000)
  utimesSync(box.logFile, old, old)
  const host = makeHost(box, { extraConfig: { settleStaleMs: 6 * 60 * 60_000 } })
  const r = await host.hit('settle')
  check('卡死：level=dead', cardOf(box.boardPath, 'c1').watch?.level === 'dead',
    String(cardOf(box.boardPath, 'c1').watch?.level))
  check('卡死：推了一条 alert', (r.data?.alerts ?? []).length === 1, JSON.stringify(r.data?.alerts))
  check('卡死：alert 的 level 是 dead', r.data?.alerts?.[0]?.level === 'dead', String(r.data?.alerts?.[0]?.level))
  check('卡死：真的推了消息', host.prompts.length === 1, 'got=' + host.prompts.length)
  const text = String(host.prompts[0]?.request?.content?.[0]?.text ?? '')
  check('卡死：文案里点了卡号', text.includes('c1'), text.slice(0, 60))
  check('卡死：文案里说「可能已死」', text.includes('可能已死'), text.slice(0, 120))
  check('卡死：文案不说「空转」（两档措辞必须分开）', !text.includes('空转'), text.slice(0, 160))
  check('卡死：文案点出会话日志多久没写', /没写过|分钟/.test(text), text.slice(0, 160))
  done(host, box)
}

// —— 4f. 同一轮里 dead 和 stalled 混着来：两档措辞都在，且各说各的 ——
{
  const deadLog = runningLog([
    toolCall('read', { file_path: WS + '\\src\\dsh-butler\\index.js' }, { time: msAgo(181) }),
  ])
  const stallLog = runningLog([
    toolCall('read', { file_path: WS + '\\test\\watch.mjs' }, { time: msAgo(16) }),
  ])
  const box = makeSandbox([{
    id: 'c1',
    title: '进程没了',
    status: 'doing',
    sessionId: 'session-watch1',
    scope: IN_SCOPE,
    dispatchedAt: dispatchedAgo(180),
  }], { log: deadLog })
  // 第二张卡要用另一个会话目录：直接在同一套 home 里再建一个会话。
  const dir2 = join(box.sessionsRoot, encodeCwd(WS), 'session-watch2')
  mkdirSync(dir2, { recursive: true })
  writeFileSync(join(dir2, 'session.v4.jsonl.zstd'), makeLog(stallLog))
  const board = readBoard(box.boardPath)
  board.cards.push({
    id: 'c2',
    title: '只是空转',
    status: 'doing',
    sessionId: 'session-watch2',
    scope: IN_SCOPE,
    dispatchedAt: dispatchedAgo(16),
  })
  writeFileSync(box.boardPath, JSON.stringify(board, null, 2) + '\n', 'utf8')
  const old = new Date(Date.now() - 180 * 60_000)
  utimesSync(box.logFile, old, old)
  const host = makeHost(box, { extraConfig: { settleStaleMs: 6 * 60 * 60_000 } })
  const r = await host.hit('settle')
  const levels = (r.data?.alerts ?? []).map((item) => item.level)
  check('混报：两条 alert', (r.data?.alerts ?? []).length === 2, JSON.stringify(levels))
  check('混报：dead 和 stalled 各一条', levels.includes('dead') && levels.includes('stalled'), JSON.stringify(levels))
  check('混报：只推了一条汇总消息', host.prompts.length === 1, 'got=' + host.prompts.length)
  const text = String(host.prompts[0]?.request?.content?.[0]?.text ?? '')
  check('混报：文案同时点了两张卡', text.includes('c1') && text.includes('c2'), text.slice(0, 120))
  check('混报：两种措辞都在', text.includes('可能已死') && text.includes('空转'), text.slice(0, 300))
  done(host, box)
}

// —— 5. 没有管家：不推，但说清为什么 ——
{
  const log = runningLog([toolCall('write', { file_path: WS + '\\别的\\地方.mjs', content: 'x' })])
  const box = makeSandbox([{ id: 'c1', title: '没有管家的工区', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 'session-watch1', scope: IN_SCOPE }], { log, butler: null })
  const host = makeHost(box)
  const r = await host.hit('settle')
  check('没管家：仍然算出一条 alert', (r.data?.alerts ?? []).length === 1, JSON.stringify(r.data?.alerts))
  check('没管家：sent=false', r.data?.alerts?.[0]?.sent === false, JSON.stringify(r.data?.alerts?.[0]))
  check('没管家：原因说是还没管家', String(r.data?.alerts?.[0]?.why ?? '').includes('管家'),
    String(r.data?.alerts?.[0]?.why))
  check('没管家：没有推消息', host.prompts.length === 0, 'got=' + host.prompts.length)
  check('没管家：卡上照样记了 watch', !!cardOf(box.boardPath, 'c1').watch)
  done(host, box)
}

// —— 6. 宿主没提供 sessionController：不推，也不许崩 ——
{
  const log = runningLog([toolCall('write', { file_path: WS + '\\别的\\地方.mjs', content: 'x' })])
  const box = makeSandbox([{ id: 'c1', title: '宿主没控制器', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 'session-watch1', scope: IN_SCOPE }], { log })
  const host = makeHost(box, { withController: false })
  const r = await host.hit('settle')
  check('没控制器：路由不崩（ok:true）', r.data?.ok === true, JSON.stringify(r.data?.error))
  check('没控制器：sent=false', r.data?.alerts?.[0]?.sent === false, JSON.stringify(r.data?.alerts?.[0]))
  check('没控制器：原因点名 sessionController',
    String(r.data?.alerts?.[0]?.why ?? '').includes('sessionController'), String(r.data?.alerts?.[0]?.why))
  done(host, box)
}

// —— 7. 并发上限：派满 3 张，第 4 张被拒 ——
{
  const cards = [
    { id: 'c1', title: '在跑的活一', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 's1' },
    { id: 'c2', title: '在跑的活二', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 's2' },
    { id: 'c3', title: '在跑的活三', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 's3' },
    { id: 'c4', title: '排队想派的活', status: 'todo', prompt: '把这件事干完，干完写交接。' },
  ]
  const box = makeSandbox(cards)
  const host = makeHost(box)
  const r = await host.hit('dispatch', { cardId: 'c4' })
  check('派满 3 张时第 4 张被拒', r.data?.ok === false, JSON.stringify(r.data))
  check('拒绝时说清上限是 3', String(r.data?.error ?? '').includes('上限 3'), String(r.data?.error))
  check('拒绝时点出是哪几张在做', (r.data?.runningCards ?? []).length === 3, JSON.stringify(r.data?.runningCards))
  check('拒绝时回带 maxConcurrentDoing', r.data?.maxConcurrentDoing === 3, String(r.data?.maxConcurrentDoing))
  check('拒绝时没建会话', host.creates.length === 0, 'got=' + host.creates.length)
  check('拒绝时 c4 还在 todo（没被偷偷改）', cardOf(box.boardPath, 'c4').status === 'todo',
    cardOf(box.boardPath, 'c4').status)
  check('拒绝时 c4 没被写 sessionId', cardOf(box.boardPath, 'c4').sessionId === undefined,
    String(cardOf(box.boardPath, 'c4').sessionId))
  done(host, box)
}

// —— 8. 重新派一张正在做的卡，不算自己占名额 ——
{
  const cards = [
    { id: 'c1', title: '在跑的活一', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 's1' },
    { id: 'c2', title: '在跑的活二', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 's2' },
    { id: 'c3', title: '要重派的活', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 's3' },
  ]
  const box = makeSandbox(cards)
  const host = makeHost(box)
  const r = await host.hit('dispatch', { cardId: 'c3' })
  check('重派 doing 卡不被上限挡住', r.data?.ok === true, JSON.stringify(r.data))
  check('重派确实建了新会话', host.creates.length === 1, 'got=' + host.creates.length)
  check('重派后 c3 带新 sessionId', cardOf(box.boardPath, 'c3').sessionId === 'session-created',
    String(cardOf(box.boardPath, 'c3').sessionId))
  done(host, box)
}

// —— 9. maxConcurrentDoing = 0 → 不限（老行为） ——
{
  const cards = [
    { id: 'c1', title: '在跑的活一', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 's1' },
    { id: 'c2', title: '在跑的活二', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 's2' },
    { id: 'c3', title: '在跑的活三', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 's3' },
    { id: 'c4', title: '第四张', status: 'todo', prompt: '把这件事干完，干完写交接。' },
  ]
  const box = makeSandbox(cards)
  const host = makeHost(box, { extraConfig: { maxConcurrentDoing: 0 } })
  const r = await host.hit('dispatch', { cardId: 'c4' })
  check('上限设 0 时第 4 张照样能派', r.data?.ok === true, JSON.stringify(r.data))
  check('上限设 0 时 c4 推到 doing', cardOf(box.boardPath, 'c4').status === 'doing',
    cardOf(box.boardPath, 'c4').status)
  done(host, box)
}

// —— 10. 第 0 类：活干完了，要主动说一声 ——
// 这是最大的缺口：settle 把卡从 doing 结算成 review 的那一刻，管家会话收不到
// 任何消息，只能人肉轮询 board 或者等人来问。
{
  const box = makeSandbox([{ id: 'c76', title: '加主动提醒', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 'session-watch1' }], {
    log: turnRecords('completed'),
  })
  const host = makeHost(box)
  const r1 = await host.hit('settle')
  check('结算通知：确实结算了 1 张', r1.data?.settled?.length === 1, JSON.stringify(r1.data?.settled))
  check('结算通知：推了一条', host.prompts.length === 1, 'got=' + host.prompts.length)
  const text = promptText(host.prompts[0])
  check('结算通知：带卡号', text.includes('c76'), text)
  check('结算通知：说清是待验收', text.includes('待验收'), text)
  check('结算通知：说清干完了', text.includes('干完了'), text)
  check('结算通知：提醒点通过', text.includes('等你点通过'), text)
  check('结算通知：卡上留了 settledNotifiedAt',
    typeof cardOf(box.boardPath, 'c76').settledNotifiedAt === 'string',
    String(cardOf(box.boardPath, 'c76').settledNotifiedAt))

  // 第二轮：还是那张卡、还在 review → 不许再说一遍
  const r2 = await host.hit('settle')
  check('结算通知：第二轮不再发', host.prompts.length === 1, 'got=' + host.prompts.length)
  check('结算通知：第二轮 settled 为空', r2.data?.settled?.length === 0, JSON.stringify(r2.data?.settled))

  // 再派活 → 通知戳必须清掉，否则下一轮干完就哑了
  const rd = await host.hit('dispatch', { cardId: 'c76' })
  check('结算通知：再派活成功', rd.data?.ok === true, JSON.stringify(rd.data))
  check('结算通知：再派活清掉了 settledNotifiedAt',
    cardOf(box.boardPath, 'c76').settledNotifiedAt === undefined,
    String(cardOf(box.boardPath, 'c76').settledNotifiedAt))

  // 新会话干完 → 能重新发（这才是「再派活后还能收到通知」）。
  // 基线要现取：dispatch 自己也会往工人会话推一条派活 prompt，
  // 拿绝对条数比会把它算成提醒（第一次写就栽在这，实际 3 条里只有 2 条是提醒）。
  const base = host.prompts.length
  writeSessionLog(box, 'session-created', turnRecords('completed'))
  const r3 = await host.hit('settle')
  check('结算通知：再派活后干完还能再发', host.prompts.length === base + 1, 'got=' + host.prompts.length)
  check('结算通知：再发的这条又是待验收',
    promptText(host.prompts[host.prompts.length - 1]).includes('等你点通过'),
    promptText(host.prompts[host.prompts.length - 1]))
  check('结算通知：notices 里记下了这次发送', (r3.data?.notices ?? []).length === 1,
    JSON.stringify(r3.data?.notices))
  done(host, box)
}

// —— 11. 第 0 类：一次结算两张卡 → 只发一条，两个卡号都在里面 ——
{
  const box = makeSandbox([
    { id: 'c1', title: '活一', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 'session-watch1' },
    { id: 'c2', title: '活二', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 'session-watch2' },
  ], { log: turnRecords('completed') })
  writeSessionLog(box, 'session-watch2', turnRecords('completed'))
  const host = makeHost(box)
  const r = await host.hit('settle')
  check('合并结算：两张都结算了', r.data?.settled?.length === 2, JSON.stringify(r.data?.settled))
  check('合并结算：只发一条消息', host.prompts.length === 1, 'got=' + host.prompts.length)
  const text = promptText(host.prompts[0])
  check('合并结算：两个卡号都在一条里', text.includes('c1') && text.includes('c2'), text)
  done(host, box)
}

// —— 12. 第 0 类：结算成 todo / blocked 也要发，不只是 review ——
for (const [kind, wantStatus] of [['error', 'todo'], ['blocked', 'blocked']]) {
  const box = makeSandbox([{ id: 'c9', title: '没干完的活', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 'session-watch1' }], {
    log: turnRecords(kind),
  })
  const host = makeHost(box)
  await host.hit('settle')
  check(kind + ' 结算成 ' + wantStatus, cardOf(box.boardPath, 'c9').status === wantStatus,
    cardOf(box.boardPath, 'c9').status)
  check(kind + ' 结算也发了一条', host.prompts.length === 1, 'got=' + host.prompts.length)
  const text = promptText(host.prompts[0])
  check(kind + ' 结算消息带卡号', text.includes('c9'), text)
  done(host, box)
}

// —— 13. 第 1 类：review 放满一天该催，放两小时不许吵 ——
{
  // 25 小时：该说。板上有 todo 卡，压住第 3 类，专心验第 1 类。
  const box = makeSandbox([
    { id: 'c70', title: '等点通过的活', status: 'review', prompt: '把这件事干完，干完写交接。', updatedAt: new Date(msAgo(25 * 60)).toISOString() },
    { id: 'c71', title: '排队的活', status: 'todo', prompt: '把这件事干完，干完写交接。' },
  ])
  const host = makeHost(box)
  await host.hit('settle')
  check('review 超期：25 小时要提醒', host.prompts.length === 1, 'got=' + host.prompts.length)
  const text = promptText(host.prompts[0])
  check('review 超期：说清在等你点通过', text.includes('等你点通过'), text)
  check('review 超期：点出卡号', text.includes('c70'), text)
  done(host, box)
}
{
  // 2 小时：不该说
  const box = makeSandbox([
    { id: 'c70', title: '刚放上的活', status: 'review', prompt: '把这件事干完，干完写交接。', updatedAt: new Date(msAgo(2 * 60)).toISOString() },
    { id: 'c71', title: '排队的活', status: 'todo', prompt: '把这件事干完，干完写交接。' },
  ])
  const host = makeHost(box)
  await host.hit('settle')
  check('review 未超期：2 小时不提醒', host.prompts.length === 0, 'got=' + host.prompts.length)
  done(host, box)
}

// —— 14. 第 2 类：blocked 挂 4 天该催，挂 1 天不许吵 ——
{
  const box = makeSandbox([
    { id: 'c25', title: '挂住的活', status: 'blocked', prompt: '把这件事干完，干完写交接。', updatedAt: new Date(msAgo(4 * 24 * 60)).toISOString() },
    { id: 'c26', title: '排队的活', status: 'todo', prompt: '把这件事干完，干完写交接。' },
  ])
  const host = makeHost(box)
  await host.hit('settle')
  check('blocked 超期：4 天要提醒', host.prompts.length === 1, 'got=' + host.prompts.length)
  const text = promptText(host.prompts[0])
  check('blocked 超期：说清挂了 3 天以上', text.includes('3 天以上'), text)
  check('blocked 超期：点出卡号', text.includes('c25'), text)
  done(host, box)
}
{
  const box = makeSandbox([
    { id: 'c25', title: '刚卡住的活', status: 'blocked', prompt: '把这件事干完，干完写交接。', updatedAt: new Date(msAgo(24 * 60)).toISOString() },
    { id: 'c26', title: '排队的活', status: 'todo', prompt: '把这件事干完，干完写交接。' },
  ])
  const host = makeHost(box)
  await host.hit('settle')
  check('blocked 未超期：1 天不提醒', host.prompts.length === 0, 'got=' + host.prompts.length)
  done(host, box)
}

// —— 15. 三类同时命中 → 只发一条，三个数字都在 ——
{
  const box = makeSandbox([
    { id: 'c1', title: '等点通过一', status: 'review', prompt: '把这件事干完，干完写交接。', updatedAt: new Date(msAgo(25 * 60)).toISOString() },
    { id: 'c2', title: '等点通过二', status: 'review', prompt: '把这件事干完，干完写交接。', updatedAt: new Date(msAgo(30 * 60)).toISOString() },
    { id: 'c3', title: '挂住的活', status: 'blocked', prompt: '把这件事干完，干完写交接。', updatedAt: new Date(msAgo(4 * 24 * 60)).toISOString() },
    { id: 'c4', title: '已收的活', status: 'done', prompt: '把这件事干完，干完写交接。' },
  ])
  const host = makeHost(box)
  await host.hit('settle')
  check('三类合报：只发一条', host.prompts.length === 1, 'got=' + host.prompts.length)
  const text = promptText(host.prompts[0])
  check('三类合报：带上待验收的数字 2', text.includes('2 张卡在等你点通过'), text)
  check('三类合报：带上卡住的数字 1', text.includes('1 张卡挂了 3 天以上'), text)
  check('三类合报：带上一共 4 张', text.includes('4 张里'), text)
  check('三类合报：三类都出现了',
    text.includes('【待验收】') && text.includes('【卡住】') && text.includes('【交接】'), text)
  done(host, box)
}

// —— 16. 同状态第二轮跑：不重复发（每类各自节流）——
{
  const box = makeSandbox([
    { id: 'c1', title: '等点通过的活', status: 'review', prompt: '把这件事干完，干完写交接。', updatedAt: new Date(msAgo(25 * 60)).toISOString() },
  ])
  const host = makeHost(box)
  await host.hit('settle')
  check('节流：第一轮发了', host.prompts.length === 1, 'got=' + host.prompts.length)
  await host.hit('settle')
  check('节流：第二轮还是一条', host.prompts.length === 1, 'got=' + host.prompts.length)
  check('节流：板上记了 review 的时间戳',
    typeof readBoard(box.boardPath).reminders?.review === 'string',
    JSON.stringify(readBoard(box.boardPath).reminders))
  done(host, box)
}

// —— 17. 状态变了（review 被点通过）→ 新状态能重新提醒 ——
{
  const box = makeSandbox([
    { id: 'c1', title: '第一张', status: 'review', prompt: '把这件事干完，干完写交接。', updatedAt: new Date(msAgo(25 * 60)).toISOString() },
    { id: 'c2', title: '排队的活', status: 'todo', prompt: '把这件事干完，干完写交接。' },
  ])
  const host = makeHost(box)
  await host.hit('settle')
  check('状态变化：第一张先提醒了', host.prompts.length === 1, 'got=' + host.prompts.length)
  const r = await host.hit('review', { cardId: 'c1', verdict: 'approve' })
  check('状态变化：点通过成功', r.data?.ok === true, JSON.stringify(r.data))
  // 清掉 review 类的那一档：整类空了，旧戳必须作废，否则明天新来的卡会被压住
  await host.hit('settle')
  check('状态变化：清空后那一档作废',
    readBoard(box.boardPath).reminders?.review === undefined,
    JSON.stringify(readBoard(box.boardPath).reminders))
  // 再来一张过期的 review 卡 → 必须能重新提醒
  const board = readBoard(box.boardPath)
  board.cards.push({ id: 'c3', title: '新来的过期卡', status: 'review', prompt: '把这件事干完，干完写交接。', updatedAt: new Date(msAgo(26 * 60)).toISOString() })
  writeFileSync(box.boardPath, JSON.stringify(board, null, 2) + '\n', 'utf8')
  await host.hit('settle')
  check('状态变化：新卡能重新提醒', host.prompts.length === 2, 'got=' + host.prompts.length)
  check('状态变化：第二条点出新卡号', promptText(host.prompts[1]).includes('c3'), promptText(host.prompts[1]))
  done(host, box)
}

// —— 18. 没有管家 → 不发、不崩，卡上照样记账 ——
{
  const box = makeSandbox([{ id: 'c1', title: '干完的活', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 'session-watch1' }], {
    log: turnRecords('completed'),
    butler: null,
  })
  const host = makeHost(box)
  const r = await host.hit('settle')
  check('没管家：路由不崩', r.data?.ok === true, JSON.stringify(r.data?.error))
  check('没管家：一条都没推', host.prompts.length === 0, 'got=' + host.prompts.length)
  check('没管家：原因说是还没管家', String(r.data?.notices?.[0]?.why ?? '').includes('管家'),
    String(r.data?.notices?.[0]?.why))
  check('没管家：卡上照样记 settledNotifiedAt',
    typeof cardOf(box.boardPath, 'c1').settledNotifiedAt === 'string',
    String(cardOf(box.boardPath, 'c1').settledNotifiedAt))
  done(host, box)
}

// —— 19. c142：工人自己 move 到 review 的卡，补一次结算通知 ——
// 工人守则让工人干完自己 move review；卡一到 review 就不在 doing 了，
// 旧逻辑不再摸它 → settledNotifiedAt 没写 → 「干完了」推不出去。
// 这里验：会话确实结束且结论是 completed 的 review 卡，补一次通知；第二轮不重复。
{
  const box = makeSandbox([
    { id: 'c142', title: '工人自己挪去待验收的卡', status: 'review', prompt: '把这件事干完，干完写交接。', sessionId: 'session-watch1' },
  ], { log: turnRecords('completed') })
  const host = makeHost(box)
  const r1 = await host.hit('settle')
  check('补结算：review 卡也被结算进 settled', r1.data?.settled?.length === 1, JSON.stringify(r1.data?.settled))
  check('补结算：状态仍是 review', cardOf(box.boardPath, 'c142').status === 'review',
    cardOf(box.boardPath, 'c142').status)
  check('补结算：写上了 settledNotifiedAt',
    typeof cardOf(box.boardPath, 'c142').settledNotifiedAt === 'string',
    String(cardOf(box.boardPath, 'c142').settledNotifiedAt))
  check('补结算：推了 1 条给管家', host.prompts.length === 1, 'got=' + host.prompts.length)
  const text = promptText(host.prompts[0])
  check('补结算：通知带卡号', text.includes('c142'), text)
  check('补结算：通知说干完了', text.includes('干完了'), text)
  check('补结算：通知喊点通过', text.includes('等你点通过'), text)

  // 第二轮：已经通知过了 → 不再推
  const r2 = await host.hit('settle')
  check('补结算：第二轮不重复推', host.prompts.length === 1, 'got=' + host.prompts.length)
  check('补结算：第二轮 settled 为空', r2.data?.settled?.length === 0, JSON.stringify(r2.data?.settled))
  done(host, box)
}

// —— 20. c142：review 卡的会话还没跑完 → 不补结算、不推 ——
{
  const box = makeSandbox([
    { id: 'c143', title: '还在跑的卡', status: 'review', prompt: '把这件事干完，干完写交接。', sessionId: 'session-watch1' },
  ], { log: runningLog([]) })
  const host = makeHost(box)
  const r = await host.hit('settle')
  check('补结算：会话还在跑不结算', r.data?.settled?.length === 0, JSON.stringify(r.data?.settled))
  check('补结算：没推结算消息', host.prompts.filter((item) => promptText(item).includes('【结算】')).length === 0,
    JSON.stringify(host.prompts.map(promptText)))
  check('补结算：没写 settledNotifiedAt',
    cardOf(box.boardPath, 'c143').settledNotifiedAt === undefined,
    String(cardOf(box.boardPath, 'c143').settledNotifiedAt))
  done(host, box)
}

// —— 21. c142：review 卡的会话结束但不是 completed（error）→ 不补「干完了」——
// 这种矛盾留给 correctSettledCards 按 settleReason 自纠；补结算只认 completed。
{
  const box = makeSandbox([
    { id: 'c144', title: '报错收场的卡', status: 'review', prompt: '把这件事干完，干完写交接。', sessionId: 'session-watch1' },
  ], { log: turnRecords('error') })
  const host = makeHost(box)
  const r = await host.hit('settle')
  check('补结算：error 的 review 卡不算干完', r.data?.settled?.length === 0, JSON.stringify(r.data?.settled))
  check('补结算：没推结算消息', host.prompts.filter((item) => promptText(item).includes('【结算】')).length === 0,
    JSON.stringify(host.prompts.map(promptText)))
  check('补结算：error 的 review 卡没被写 settledNotifiedAt',
    cardOf(box.boardPath, 'c144').settledNotifiedAt === undefined,
    String(cardOf(box.boardPath, 'c144').settledNotifiedAt))
  done(host, box)
}

// —— 22. c142：review 卡补结算回填 executions 那条 ——
{
  const box = makeSandbox([
    {
      id: 'c145', title: '带执行历史的卡', status: 'review', prompt: '把这件事干完，干完写交接。', sessionId: 'session-watch1',
      executions: [{ sessionId: 'session-watch1', startedAt: '2026-12-16T08:00:00.000Z', result: '', settledAt: '', settleReason: '' }],
    },
  ], { log: turnRecords('completed') })
  const host = makeHost(box)
  await host.hit('settle')
  const card = cardOf(box.boardPath, 'c145')
  check('补结算：executions 回填 result=review', card.executions?.[0]?.result === 'review',
    JSON.stringify(card.executions?.[0]))
  check('补结算：executions 回填 settleReason=completed', card.executions?.[0]?.settleReason === 'completed',
    JSON.stringify(card.executions?.[0]))
  check('补结算：executions 回填 settledAt', typeof card.executions?.[0]?.settledAt === 'string'
    && !Number.isNaN(Date.parse(card.executions[0].settledAt)), String(card.executions?.[0]?.settledAt))
  done(host, box)
}

// —— 收尾：真实 board 一个字节没动 ——
checkRealBoardUnchanged(REAL_BOARD, check)

console.log(failures.length ? `\n${failures.length} 项失败` : '\n全绿')
process.exitCode = failures.length ? 1 : 0
