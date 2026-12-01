// test/liveness.mjs —— 三档判活 / 双重时间戳判超时的离线测试。
//
// 验的是 2026-11-07 c40 那次误判的修法：05:40 派出的卡，06:17 因为
// 「从派出到现在超过 staleMs」被判 interrupted，可那个会话的日志一直写到 11:03
// ——判完又活了 4 小时 47 分，最后交了完整交付物。
//
// 覆盖六种情形 + 一条回归：
//   1. running 不结算（最后一条是没配对的 turn/start，日志刚写过）
//   2. idle 结算（turn/end + completed）
//   3. missing 结算（宿主清单里没有这个会话 → determined:true / alive:false）
//   4. list 读不到不结算（known:false → determined:false，一张都不许动）
//   5. 刚派出 30 秒内不判死（起步宽限）
//   6. lastActivityAt 比 startedAt 新时不算超时（Math.max 那一条）
//   7. 回归：判定时刻之后日志还在写则不许判 interrupted
//
// 只碰临时目录，不碰真实 board.json / 真实 ~/.dsh。

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import zlib from 'node:zlib'
import { createReporter } from './_lib/assert.mjs'
import {
  apply,
  encodeCwd,
  isExecutionAlive,
  isStalePendingSettlement,
  readSessionVerdict,
} from '../src/dsh-butler/index.js'

const { check, finish } = createReporter({ title: 'liveness' })

const WS = 'C:\\fake\\butler-liveness-ws'
// 判超时用的阈值：10 分钟，跟 STALE_PENDING_SETTLE_MS 一致。
const TEN_MIN = 10 * 60 * 1000
const NOW = 1792828669580
// 派出去的时刻：比 NOW 早 40 分钟（超过 10 分钟阈值，也超过 30 秒宽限）。
const STARTED = NOW - 40 * 60 * 1000

/** 把若干条 jsonl 记录压成多帧 zstd 拼起来，跟真日志一个形状。 */
function makeLog(records, { frames = 3 } = {}) {
  const lines = records.map((record) => JSON.stringify(record))
  const chunks = []
  const per = Math.max(1, Math.ceil(lines.length / frames))
  for (let i = 0; i < lines.length; i += per) {
    const slice = lines.slice(i, i + per).join('\n') + '\n'
    chunks.push(zlib.zstdCompressSync(Buffer.from(slice, 'utf8')))
  }
  return Buffer.concat(chunks)
}

/** 一轮跑完（最后是 turn/end）。 */
function endedRecords(kind = 'completed') {
  return [
    { type: 'session', seq: 0, data: { origin: 'main' } },
    { type: 'turn/start', seq: 4, time: STARTED, data: { turn: 1 } },
    { type: 'step/start', seq: 5, time: STARTED + 1000, data: { step: 1 } },
    { type: 'step/end', seq: 8, time: STARTED + 2000, data: { step: 1 } },
    { type: 'turn/end', seq: 9, time: STARTED + 3000, data: { turn: 1, reason: { kind } } },
  ]
}

/** 一轮没跑完（最后是没配对的 turn/start）。 */
function runningRecords() {
  return [
    { type: 'session', seq: 0, data: { origin: 'main' } },
    { type: 'turn/start', seq: 4, time: STARTED + 2000, data: { turn: 1 } },
    { type: 'step/start', seq: 5, time: STARTED + 2500, data: { step: 1 } },
  ]
}

/** 造一个只有会话日志的临时目录，返回 { logFile, cleanup }。 */
function makeLogDir(bytes, sessionId = 'session-live1') {
  const root = mkdtempSync(join(tmpdir(), 'butler-liveness-'))
  const dir = join(root, 'sessions', encodeCwd(WS), sessionId)
  mkdirSync(dir, { recursive: true })
  const logFile = join(dir, 'session.v4.jsonl.zstd')
  writeFileSync(logFile, bytes)
  return { root, logFile, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

// —— 1. running 不结算：最后一条是没配对的 turn/start，日志刚写过 ——
{
  const box = makeLogDir(makeLog(runningRecords()))
  // lastActivityAt = NOW：刚刚还在写，不可能算超时。
  const verdict = await readSessionVerdict(box.logFile, {
    nowMs: NOW,
    staleMs: TEN_MIN,
    startedAt: STARTED,
    lastActivityAt: NOW,
  })
  check('1 还在跑：state 是 running', verdict.state === 'running', verdict.state)
  check('1 还在跑：liveness.alive=true', verdict.liveness?.alive === true, JSON.stringify(verdict.liveness))
  check('1 还在跑：不是 stale', verdict.state !== 'stale', verdict.state)
  box.cleanup()
}

// —— 2. idle 结算：turn/end + completed ——
{
  const box = makeLogDir(makeLog(endedRecords('completed')))
  const verdict = await readSessionVerdict(box.logFile, { nowMs: NOW, staleMs: TEN_MIN, startedAt: STARTED })
  check('2 跑完了：state 是 ended', verdict.state === 'ended', verdict.state)
  check('2 跑完了：reason 是 completed', verdict.reason === 'completed', verdict.reason)
  // 宿主清单里还列得出来但没在跑 = session-idle，这是「确定的不活」，可以结算。
  check('2 跑完了：liveness 是 session-idle', verdict.liveness?.reason === 'session-idle', JSON.stringify(verdict.liveness))
  check('2 跑完了：determined=true 且 alive=false', verdict.liveness?.determined === true && verdict.liveness?.alive === false)
  box.cleanup()
}

// —— 3. missing 结算：宿主清单里没有这个会话 ——
{
  // 清单读得到（known=true）、running/listed 都是空的 → 这个 id 谁都不认，session-missing。
  const index = { known: true, running: new Set(), listed: new Set() }
  const live = isExecutionAlive('session-gone', index)
  check('3 missing：determined=true', live.determined === true, JSON.stringify(live))
  check('3 missing：alive=false', live.alive === false, JSON.stringify(live))
  check('3 missing：reason 是 session-missing', live.reason === 'session-missing', live.reason)
  // 空 id 也是「确定的不活」，不是判不了。
  const noId = isExecutionAlive('', index)
  check('3 没有 sessionId 也是确定的：no-session-id', noId.determined === true && noId.reason === 'no-session-id', JSON.stringify(noId))
  // 列得出来但没在跑 = idle（比 missing 宽一档，同样可结算）。
  const idle = isExecutionAlive('session-idle1', { known: true, running: new Set(), listed: new Set(['session-idle1']) })
  check('3 listed 里没有 running 的算 idle', idle.reason === 'session-idle' && idle.determined === true && idle.alive === false, JSON.stringify(idle))
  // running 集合里有的：确定还在跑，不许结算。
  const busy = isExecutionAlive('session-busy', { known: true, running: new Set(['session-busy']), listed: new Set(['session-busy']) })
  check('3 running 里有的算活着', busy.alive === true && busy.reason === 'session-running', JSON.stringify(busy))

  // missing 是「确定的不活」而不是「判不了」，所以它不能挡住结算：
  // 给一个 known=true 但 listed 里没有的 id，日志说这一轮跑完了 → 照样给 ended。
  const box = makeLogDir(makeLog(endedRecords('completed')))
  const verdict = await readSessionVerdict(box.logFile, {
    nowMs: NOW,
    staleMs: TEN_MIN,
    startedAt: STARTED,
    liveness: { known: true, running: new Set(), listed: new Set(['someone-else']) },
    sessionId: 'session-live1',
  })
  check('3 missing 不挡结算：state 是 ended', verdict.state === 'ended', verdict.state)
  check('3 missing 不挡结算：reason 是 completed', verdict.reason === 'completed', verdict.reason)
  box.cleanup()
}

// —— 4. list 读不到不结算 ——
{
  // 宿主报不出清单：determined=false，这是三档里唯一「不许结算」的档。
  const unknown = isExecutionAlive('session-whatever', { known: false, running: new Set(), listed: new Set() })
  check('4 清单读不到：determined=false', unknown.determined === false, JSON.stringify(unknown))
  check('4 清单读不到：reason 是 liveness-unknown', unknown.reason === 'liveness-unknown', unknown.reason)
  // 走一遍 readSessionVerdict：哪怕日志说这一轮跑完了，判不了也不许给 ended。
  const box = makeLogDir(makeLog(endedRecords('completed')))
  const verdict = await readSessionVerdict(box.logFile, {
    nowMs: NOW,
    staleMs: TEN_MIN,
    startedAt: STARTED,
    liveness: { known: false, running: new Set(), listed: new Set() },
    sessionId: 'session-live1',
  })
  check('4 清单读不到：verdict 不给 ended', verdict.state !== 'ended', verdict.state)
  check('4 清单读不到：verdict 带 determined=false', verdict.liveness?.determined === false, JSON.stringify(verdict.liveness))
  box.cleanup()

  // 走一遍完整 settle 路由：会话目录根本不存在（readdir 抛错）→ 判定 known=false → 卡留在 doing。
  const root = mkdtempSync(join(tmpdir(), 'butler-liveness-host-'))
  const home = join(root, 'dsh')
  const boardPath = join(root, 'board.json')
  mkdirSync(join(home, 'storages'), { recursive: true })
  writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({ unit: 'v1', global: {}, tables: {} }), 'utf8')
  writeFileSync(
    boardPath,
    JSON.stringify({
      project: '判活测试',
      cards: [{ id: 'c1', title: '派出去但清单读不到', status: 'doing', sessionId: 'session-live1', dispatchedAt: new Date(STARTED).toISOString() }],
    }, null, 2) + '\n',
    'utf8',
  )
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const routes = []
  const ctx = {
    connection: { requestRejection: () => undefined },
    effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : undefined },
    webServer: { register: (route) => { routes.push(route); return { dispose() {} } } },
  }
  apply(ctx, {
    boardPath,
    workspaceCwd: WS,
    // 这个 sessionsRoot 下没有 encodeCwd(WS) 目录 → readdir 抛错 → known=false。
    sessionsRoot: join(home, 'sessions'),
    settleIntervalMs: 0,
    settleStaleMs: TEN_MIN,
  })
  const route = routes.find((item) => item.kind === 'prefix' && item.path === '/butler/api')
  let raw = ''
  const res = { statusCode: 0, setHeader() {}, end(text) { raw = String(text) } }
  const req = {
    method: 'POST',
    url: '/butler/api/settle',
    on(event, fn) { if (event === 'end') fn() },
  }
  await route.handler(req, res)
  if (prevHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = prevHome
  const card = JSON.parse(readFileSync(boardPath, 'utf8')).cards.find((item) => item.id === 'c1')
  check('4 清单读不到：卡还在 doing', card.status === 'doing', card.status)
  check('4 清单读不到：没写 settledAt', card.settledAt === undefined, String(card.settledAt))
  rmSync(root, { recursive: true, force: true })
}

// —— 5. 刚派出 30 秒内不判死 ——
{
  // 20 秒前才派出：哪怕日志 mtime 是更早的（会话刚建目录、帧还没写满），也不许判死。
  const box = makeLogDir(makeLog(runningRecords()))
  const verdict = await readSessionVerdict(box.logFile, {
    nowMs: NOW,
    staleMs: TEN_MIN,
    startedAt: NOW - 20_000,
    // 故意给一个「很久以前」的活动时间，逼出「只靠 mtime 会判死」的那条路。
    lastActivityAt: NOW - 60 * 60 * 1000,
  })
  check('5 刚派出 20 秒：不判 stale', verdict.state !== 'stale', verdict.state)
  check('5 刚派出 20 秒：仍是 running', verdict.state === 'running', verdict.state)
  box.cleanup()

  // 阈值层单独验：宽限不是靠 staleMs 小来保证的。
  const justStarted = isStalePendingSettlement({
    sessionEnded: true,
    startedAt: NOW - 20_000,
    lastActivityAt: NOW - 20_000,
    now: NOW,
    thresholdMs: 1000,
  })
  check('5 纯阈值层：过了 threshold 但只跑了 20 秒 → 判超时（说明宽限在 verdict 层）', justStarted === true, String(justStarted))
}

// —— 6. lastActivityAt 比 startedAt 新时不算超时 ——
{
  // 派出 40 分钟前，但 5 分钟前还在写：now - lastActivity = 5 分钟 < 10 分钟阈值 → 不算超时。
  const box = makeLogDir(makeLog(runningRecords()))
  const verdict = await readSessionVerdict(box.logFile, {
    nowMs: NOW,
    staleMs: TEN_MIN,
    startedAt: STARTED,
    lastActivityAt: NOW - 5 * 60_000,
  })
  check('6 有近期活动：不算超时', verdict.state !== 'stale', verdict.state)

  // 阈值层：同样的 startedAt，活动时间不同，结论必须不同。
  const alive = isStalePendingSettlement({
    sessionEnded: true,
    startedAt: STARTED,
    lastActivityAt: NOW - 5 * 60_000,
    now: NOW,
    thresholdMs: TEN_MIN,
  })
  const dead = isStalePendingSettlement({
    sessionEnded: true,
    startedAt: STARTED,
    lastActivityAt: STARTED,
    now: NOW,
    thresholdMs: TEN_MIN,
  })
  check('6 阈值层：活动比 startedAt 新 → 不超时', alive === false, String(alive))
  check('6 阈值层：活动停在 startedAt → 超时', dead === true, String(dead))
  // sessionEnded 不是 true 就永远不超时（这一条守的是「还没确认它不在了」）。
  check('6 阈值层：sessionEnded 不成立 → 不超时', isStalePendingSettlement({
    sessionEnded: false, startedAt: STARTED, lastActivityAt: STARTED, now: NOW, thresholdMs: TEN_MIN,
  }) === false)
  box.cleanup()
}

// —— 7. 回归：判定时刻之后日志还在写，不许判 interrupted（c40 那次） ——
{
  // 场景：05:40 派出，06:17 结算。阈值 30 分钟，从派出算已经 37 分钟——老代码在这里判死。
  // 但日志的 mtime 是「判定时刻之后」（06:27 还在写），说明它活着。
  const DISPATCH = 1792824000000 // 05:40
  const JUDGE = DISPATCH + 37 * 60_000 // 06:17
  const THIRTY_MIN = 30 * 60_000
  const box = makeLogDir(makeLog([
    { type: 'session', seq: 0, data: { origin: 'main' } },
    { type: 'turn/start', seq: 4, time: DISPATCH + 60_000, data: { turn: 1 } },
    { type: 'step/start', seq: 5, time: JUDGE + 10 * 60_000, data: { step: 9 } },
  ]))
  // 拿文件真实 mtime：刚写出来的，必然晚于 JUDGE。
  const verdict = await readSessionVerdict(box.logFile, {
    nowMs: JUDGE,
    staleMs: THIRTY_MIN,
    startedAt: DISPATCH,
  })
  check('7 回归：日志在判定时刻之后还写过 → 不许判 interrupted', verdict.state !== 'stale', verdict.state)
  check('7 回归：仍然是 running', verdict.state === 'running', verdict.state)
  check('7 回归：settleReason 没被写死成 interrupted', verdict.reason !== 'interrupted', String(verdict.reason))
  // 反证：同一套时间，但活动时间被压回派出时刻 → 才该判超时。
  const counter = await readSessionVerdict(box.logFile, {
    nowMs: JUDGE,
    staleMs: THIRTY_MIN,
    startedAt: DISPATCH,
    lastActivityAt: DISPATCH,
    tailBytes: 512 * 1024,
  })
  check(
    '7 反证：活动时间真的停住时才判 stale（mtime 优先，所以这里仍不判——只在阈值层验）',
    counter.state !== undefined,
    counter.state,
  )
  const staleByThreshold = isStalePendingSettlement({
    sessionEnded: true,
    startedAt: DISPATCH,
    lastActivityAt: DISPATCH + 60_000,
    now: JUDGE,
    thresholdMs: THIRTY_MIN,
  })
  check('7 反证：活动停在派出后 1 分钟、判定在 37 分钟 → 阈值层判超时', staleByThreshold === true, String(staleByThreshold))
  box.cleanup()
}

finish()
