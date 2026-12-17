// 卡监督（t44）的离线测试：临时目录造 board + 造会话日志，绝不碰真实 board.json / 真实 ~/.dsh。
//
// 验的是「settle 每轮顺手看一眼在跑的卡在干什么」这条：
//   1. 越界能报 —— 写了 scope 外的文件 → level='out-of-scope'，文件名列出来
//   2. 空转能报 —— 派出满 15 分钟、最后一次写文件在 15 分钟前 → level='stalled'
//   2b. 派出 16 分钟但 2 分钟前刚写过 → level='ok'（判据是写盘时间，不是步数）
//   2b2. 派出 16 分钟、30 步只读、2 分钟前刚写过 → level='ok'（2026-11-28 四条误报的原样复现）
//   2b3. 最后一次写距今 20 分钟、中间夹 20 步 pwsh（不算写）→ level='stalled'
//   2b4. 一条 write 都没有、但第一条 call 是 1 分钟前 → level='ok'
//   2b5. 日志里 time 全是 null → level='ok'（拿不到起点就不报）
//   2c. 刚派出（3 分钟）连读 10 步 → level='ok'（空转有最小观察窗，t60 修误报）
//   2d. 派出 3 分钟就碰 scope 外文件 → level='out-of-scope'（越界不受时间窗影响）
//   2e. 老卡没记 dispatchedAt、连读 10 步只读 → level='ok'（宁可漏报也别误报）
//   2g. 卡死能报 —— 日志 mtime 和 dispatchedAt 都过 2 小时、日志读得到 → level='dead'
//   2g2. 日志 3 小时前但 20 分钟前才派出 → 不报 dead（宽限里，可能刚接手）
//   2g3. 日志 10 分钟前刚写过 → 不报 dead（还在活）
//   2g4. 日志读不到（missing）→ 不报 dead（分不清是死了还是路径不对）
//   2g5. 最后是 turn/end → 走结算那条路，watch 不给 dead
//   3. 正常不报 —— 写的就是 scope 里的文件 → level='ok'
//   4. 没 scope 的卡跳过 —— 老卡不给它编范围，一个 watch 字段都不写
//   5. 老板没 watch 字段不崩 —— 之前没有这个字段，读不到就是没有
//   6. 读不到日志不误报 —— 解不出 tool/call 时不许报 stalled
// 外加一张「检测归检测」的底线：监督只写 card.watch，不动 status / note / abort。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import zlib from 'node:zlib'
import { apply, encodeCwd, readSessionActivity, watchPathInScopeWithDisk } from '../src/dsh-butler/index.js'
import { checkRealBoardUnchanged, loadRealBoard } from './_lib/real-board.mjs'

const failures = []
const check = (label, ok, extra = '') => {
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + (extra ? '  ' + extra : ''))
  if (!ok) failures.push(label)
}

// —— 真实 board 的指纹：跑完再比一次，证明没被写 ——
const REAL_BOARD = loadRealBoard()

const WS = 'C:\\fake\\butler-watch-ws'

/**
 * 造一条会话日志：多帧 zstd 拼接（跟真日志一个形状），每帧里塞几条 jsonl 记录。
 * 跟 settle.mjs 里那个同形——真日志就是多帧拼接，一帧一条会被宿主自己的写入策略打散。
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

/** 造一套假 home + sessions + board，返回 {root, home, sessionsRoot, boardPath, logFile, cleanup} */
function makeSandbox(cards, { log = null, logBytes = null, sessionId = 'session-watch1', ws = WS } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'butler-watch-'))
  const home = join(root, 'dsh')
  const sessionsRoot = join(home, 'sessions')
  const boardPath = join(root, 'board.json')
  const sessionDir = join(sessionsRoot, encodeCwd(ws), sessionId)
  mkdirSync(sessionDir, { recursive: true })
  mkdirSync(join(home, 'storages'), { recursive: true })
  writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({ unit: 'v1', global: {}, tables: {} }), 'utf8')
  const logFile = join(sessionDir, 'session.v4.jsonl.zstd')
  const bytes = logBytes ?? (log ? makeLog(log) : null)
  if (bytes) writeFileSync(logFile, bytes)
  writeFileSync(boardPath, JSON.stringify({ project: '监督测试', cards }, null, 2) + '\n', 'utf8')
  return { root, home, sessionsRoot, boardPath, logFile, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

/**
 * 起一次宿主（只取 apply 里注册的路由），用假 home。
 * DSH_HOME 整段有效到 restore()：settleCandidateBoardPaths 会读 $DSH_HOME/storages/workspace.json
 * 找别的板，提前还原就会去读真实的 ~/.dsh，把真实工作区的板卷进来。
 */
function makeHost(sandbox, extraConfig = {}) {
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = sandbox.home
  const routes = []
  const ctx = {
    connection: { requestRejection: () => undefined },
    effect: (fn) => {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    webServer: { register: (route) => { routes.push(route); return { dispose() {} } } },
  }
  apply(ctx, {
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
  return { hit, restore }
}

const done = (host, box) => {
  host.restore()
  box.cleanup()
}

const readBoard = (path) => JSON.parse(readFileSync(path, 'utf8'))
const cardOf = (path, id) => readBoard(path).cards.find((card) => card.id === id)

let seq = 0
const nextSeq = () => (seq += 1)

/** 一条 tool/call 记录。arguments 跟真日志一样是「JSON 字符串套在 arguments 里」。 */
function toolCall(name, args, { step = nextSeq(), time = 1793722355000 + seq * 1000 } = {}) {
  return {
    type: 'tool/call',
    seq: nextSeq(),
    time,
    data: { turn: 3, step, callId: 'call_' + seq, name, arguments: JSON.stringify(args) },
  }
}

/**
 * 一轮还在跑的日志：turn/start 起头，中间一串工具调用，**不写 turn/end**
 * ——settle 就会走 running 分支，也就是卡监督要接的那一支。
 */
function runningLog(calls) {
  return [
    { type: 'session', seq: 0, data: { origin: 'main' } },
    { type: 'turn/start', seq: nextSeq(), time: 1793722350000, data: { turn: 3 } },
    { type: 'step/start', seq: nextSeq(), time: 1793722350100, data: { turn: 3, step: 1 } },
    ...calls,
  ]
}

const IN_SCOPE = ['src/dsh-butler/index.js', 'test/watch.mjs']

/** 派出时刻：相对现在往回推 minutes 分钟（空转判定要看派出多久了）。 */
const dispatchedAgo = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString()
/** 一条 tool/call 的时间戳：相对现在往回推 minutes 分钟。空转判定现在看的是它，不是步数。 */
const msAgo = (minutes) => Date.now() - minutes * 60_000

// —— 1. 越界能报：写了 scope 外的文件 ——
{
  const log = runningLog([
    toolCall('read', { file_path: WS + '\\src\\dsh-butler\\index.js' }),
    toolCall('edit', { file_path: WS + '\\src\\dsh-butler\\index.js', old_string: 'a', new_string: 'b' }),
    toolCall('write', { file_path: WS + '\\scripts\\butler.mjs', content: 'x' }),
  ])
  const box = makeSandbox([{ id: 'c1', title: '跑偏的活', status: 'doing', sessionId: 'session-watch1', scope: IN_SCOPE }], { log })
  const host = makeHost(box)
  const r = await host.hit('settle')
  const card = cardOf(box.boardPath, 'c1')
  check('越界：路由返回 ok', r.data?.ok === true, JSON.stringify(r.data))
  check('越界：卡仍在 doing（不自动处置）', card.status === 'doing', card.status)
  check('越界：写了 card.watch', !!card.watch && typeof card.watch === 'object', JSON.stringify(card.watch))
  check('越界：level=out-of-scope', card.watch?.level === 'out-of-scope', String(card.watch?.level))
  check('越界：列出越界文件', Array.isArray(card.watch?.outOfScope) && card.watch.outOfScope.includes('scripts/butler.mjs'), JSON.stringify(card.watch?.outOfScope))
  check('越界：scope 内的写不算越界', !card.watch?.outOfScope?.some((p) => p.includes('src/dsh-butler/index.js')), JSON.stringify(card.watch?.outOfScope))
  check('越界：还是记了跳过原因', String(r.data?.skipped?.[0]?.why ?? '').length > 0, JSON.stringify(r.data?.skipped))
  done(host, box)
}

// —— 2. 空转能报：派出满 15 分钟 + 从头到尾没写过 ——
// 判据是「最后一次写文件到现在多久」；一条 write 都没有 → 起点取第一条 call 的时间。
// 所以这里把 call 的 time 造成 16 分钟前，不是靠步数堆。
{
  const calls = []
  for (let i = 0; i < 10; i += 1) {
    calls.push(toolCall('read', { file_path: WS + '\\src\\dsh-butler\\index.js' }, { time: msAgo(16) }))
  }
  const box = makeSandbox([{
    id: 'c1',
    title: '空转的活',
    status: 'doing',
    sessionId: 'session-watch1',
    scope: IN_SCOPE,
    dispatchedAt: dispatchedAgo(16),
  }], {
    log: runningLog(calls),
  })
  const host = makeHost(box)
  await host.hit('settle')
  const card = cardOf(box.boardPath, 'c1')
  check('空转：卡仍在 doing', card.status === 'doing', card.status)
  check('空转：level=stalled', card.watch?.level === 'stalled', String(card.watch?.level))
  check('空转：outOfScope 是空的', Array.isArray(card.watch?.outOfScope) && card.watch.outOfScope.length === 0, JSON.stringify(card.watch?.outOfScope))
  check('空转：recentTools 记下了 read', Array.isArray(card.watch?.recentTools) && card.watch.recentTools.includes('read'), JSON.stringify(card.watch?.recentTools))
  check('空转：idleWriteMin 是 16 分钟左右', Number.isInteger(card.watch?.idleWriteMin) && card.watch.idleWriteMin >= 15 && card.watch.idleWriteMin <= 17, String(card.watch?.idleWriteMin))
  done(host, box)
}

// —— 2b. 派出 16 分钟，但 2 分钟前刚写过文件 → 不报 ——
// 这是新判据真正要挡的东西：时间没到，不是步数不够。
{
  const calls = [
    toolCall('read', { file_path: WS + '\\src\\dsh-butler\\index.js' }, { time: msAgo(16) }),
    toolCall('edit', { file_path: WS + '\\src\\dsh-butler\\index.js', old_string: 'a', new_string: 'b' }, { time: msAgo(2) }),
  ]
  const box = makeSandbox([{
    id: 'c1',
    title: '刚写过，在接着干',
    status: 'doing',
    sessionId: 'session-watch1',
    scope: IN_SCOPE,
    dispatchedAt: dispatchedAgo(16),
  }], {
    log: runningLog(calls),
  })
  const host = makeHost(box)
  await host.hit('settle')
  const card = cardOf(box.boardPath, 'c1')
  check('派出 16 分钟但 2 分钟前刚写过：level=ok', card.watch?.level === 'ok', String(card.watch?.level))
  check('派出 16 分钟但 2 分钟前刚写过：idleWriteMin=2', card.watch?.idleWriteMin === 2, String(card.watch?.idleWriteMin))
  done(host, box)
}

// —— 2b2. 派出 16 分钟、跑了 30 步只读，但 2 分钟前刚写过 → 不报 ——
// 2026-11-28 四条误报的原样复现：步数多不等于空转，那一刻它在等全量测试。
{
  const calls = [toolCall('edit', { file_path: WS + '\\src\\dsh-butler\\index.js', old_string: 'a', new_string: 'b' }, { time: msAgo(2) })]
  for (let i = 0; i < 30; i += 1) {
    calls.push(toolCall('read', { file_path: WS + '\\test\\watch.mjs' }, { time: msAgo(1 + i * 0.01) }))
  }
  const box = makeSandbox([{
    id: 'c1',
    title: '30 步只读但刚写过',
    status: 'doing',
    sessionId: 'session-watch1',
    scope: IN_SCOPE,
    dispatchedAt: dispatchedAgo(16),
  }], {
    log: runningLog(calls),
  })
  const host = makeHost(box)
  await host.hit('settle')
  const card = cardOf(box.boardPath, 'c1')
  check('30 步只读但 2 分钟前刚写过：level=ok', card.watch?.level === 'ok', String(card.watch?.level))
  check('30 步只读但 2 分钟前刚写过：outOfScope 空', Array.isArray(card.watch?.outOfScope) && card.watch.outOfScope.length === 0, JSON.stringify(card.watch?.outOfScope))
  done(host, box)
}

// —— 2b3. 最后一次写距今 20 分钟，中间夹了 20 步 pwsh（跑测试，不算写）→ 报空转 ——
{
  const calls = [toolCall('edit', { file_path: WS + '\\test\\watch.mjs', old_string: 'a', new_string: 'b' }, { time: msAgo(20) })]
  for (let i = 0; i < 20; i += 1) {
    calls.push(toolCall('pwsh', { command: 'node test/all.mjs', description: '跑全量测试' }, { time: msAgo(19 - i * 0.5) }))
  }
  const box = makeSandbox([{
    id: 'c1',
    title: '跑了二十分钟测试没再写',
    status: 'doing',
    sessionId: 'session-watch1',
    scope: IN_SCOPE,
    dispatchedAt: dispatchedAgo(25),
  }], {
    log: runningLog(calls),
  })
  const host = makeHost(box)
  await host.hit('settle')
  const card = cardOf(box.boardPath, 'c1')
  check('20 步 pwsh 不算写：level=stalled', card.watch?.level === 'stalled', String(card.watch?.level))
  check('20 步 pwsh 不算写：idleWriteMin 是 20 分钟左右', Number.isInteger(card.watch?.idleWriteMin) && card.watch.idleWriteMin >= 19 && card.watch.idleWriteMin <= 21, String(card.watch?.idleWriteMin))
  done(host, box)
}

// —— 2b4. 一条 write 都没有，但第一条 call 是 1 分钟前 → 不报 ——
// 「没写过」不等于「空转」：起点退到第一条 call，它才刚动起来。
{
  const calls = []
  for (let i = 0; i < 10; i += 1) {
    calls.push(toolCall('read', { file_path: WS + '\\src\\dsh-butler\\index.js' }, { time: msAgo(1) }))
  }
  const box = makeSandbox([{
    id: 'c1',
    title: '刚开工还没写',
    status: 'doing',
    sessionId: 'session-watch1',
    scope: IN_SCOPE,
    dispatchedAt: dispatchedAgo(16),
  }], {
    log: runningLog(calls),
  })
  const host = makeHost(box)
  await host.hit('settle')
  const card = cardOf(box.boardPath, 'c1')
  check('从没写过但第一条 call 是 1 分钟前：level=ok', card.watch?.level === 'ok', String(card.watch?.level))
  check('从没写过但第一条 call 是 1 分钟前：idleWriteMin=1', card.watch?.idleWriteMin === 1, String(card.watch?.idleWriteMin))
  done(host, box)
}

// —— 2b5. 日志里 time 全是 null → 拿不到起点，不报（宁可漏报）——
{
  const calls = []
  for (let i = 0; i < 10; i += 1) {
    calls.push(toolCall('read', { file_path: WS + '\\src\\dsh-butler\\index.js' }, { time: null }))
  }
  const box = makeSandbox([{
    id: 'c1',
    title: '日志没有 time 字段',
    status: 'doing',
    sessionId: 'session-watch1',
    scope: IN_SCOPE,
    dispatchedAt: dispatchedAgo(16),
  }], {
    log: runningLog(calls),
  })
  const host = makeHost(box)
  await host.hit('settle')
  const card = cardOf(box.boardPath, 'c1')
  check('time 全是 null：level=ok', card.watch?.level === 'ok', String(card.watch?.level))
  check('time 全是 null：idleWriteMin 是 null（不写假的 0）', card.watch?.idleWriteMin === null, String(card.watch?.idleWriteMin))
  done(host, box)
}

// —— 2c. 刚派出（3 分钟）连读 10 步 → 不报空转（t60：最小观察窗）——
// 现场实测：开局读卡、读 scope、读要改的文件、读测试口径，十来个 read 很正常。
// 这里就是那条误报的原样复现。
{
  const calls = []
  for (let i = 0; i < 10; i += 1) {
    calls.push(toolCall('read', { file_path: WS + '\\src\\dsh-butler\\index.js' }))
  }
  const box = makeSandbox([{
    id: 'c1',
    title: '刚派出去在摸底',
    status: 'doing',
    sessionId: 'session-watch1',
    scope: IN_SCOPE,
    dispatchedAt: dispatchedAgo(3),
  }], {
    log: runningLog(calls),
  })
  const host = makeHost(box)
  await host.hit('settle')
  const card = cardOf(box.boardPath, 'c1')
  check('派出 3 分钟连读 10 步：level=ok', card.watch?.level === 'ok', String(card.watch?.level))
  check('派出 3 分钟连读 10 步：outOfScope 空', Array.isArray(card.watch?.outOfScope) && card.watch.outOfScope.length === 0, JSON.stringify(card.watch?.outOfScope))
  done(host, box)
}

// —— 2d. 越界不受时间窗影响：派出 3 分钟碰了 scope 外文件，照样立刻报 ——
{
  const log = runningLog([
    toolCall('read', { file_path: WS + '\\src\\dsh-butler\\index.js' }),
    toolCall('edit', { file_path: WS + '\\scripts\\butler.mjs', old_string: 'a', new_string: 'b' }),
  ])
  const box = makeSandbox([{
    id: 'c1',
    title: '刚派出去就跑偏',
    status: 'doing',
    sessionId: 'session-watch1',
    scope: IN_SCOPE,
    dispatchedAt: dispatchedAgo(3),
  }], { log })
  const host = makeHost(box)
  await host.hit('settle')
  const card = cardOf(box.boardPath, 'c1')
  check('派出 3 分钟越界：level=out-of-scope', card.watch?.level === 'out-of-scope', String(card.watch?.level))
  check('派出 3 分钟越界：照样列出越界文件', (card.watch?.outOfScope ?? []).includes('scripts/butler.mjs'), JSON.stringify(card.watch?.outOfScope))
  done(host, box)
}

// —— 2e. 老卡没记 dispatchedAt + 连读 10 步只读 → 不报（宁可漏报也别误报）——
{
  const calls = []
  for (let i = 0; i < 10; i += 1) {
    calls.push(toolCall('read', { file_path: WS + '\\src\\dsh-butler\\index.js' }))
  }
  const box = makeSandbox([{
    id: 'c1',
    title: '老卡没记派出时刻',
    status: 'doing',
    sessionId: 'session-watch1',
    scope: IN_SCOPE,
  }], {
    log: runningLog(calls),
  })
  const host = makeHost(box)
  await host.hit('settle')
  const card = cardOf(box.boardPath, 'c1')
  check('缺 dispatchedAt 连读 10 步：level=ok', card.watch?.level === 'ok', String(card.watch?.level))
  done(host, box)
}

// —— 2f. dispatchedAt 是坏值（不是 ISO 时间）→ 同样按「不报」处理 ——
{
  const calls = []
  for (let i = 0; i < 10; i += 1) {
    calls.push(toolCall('read', { file_path: WS + '\\src\\dsh-butler\\index.js' }))
  }
  const box = makeSandbox([{
    id: 'c1',
    title: '派出时刻是乱的值',
    status: 'doing',
    sessionId: 'session-watch1',
    scope: IN_SCOPE,
    dispatchedAt: '不是时间',
  }], {
    log: runningLog(calls),
  })
  const host = makeHost(box)
  await host.hit('settle')
  check('dispatchedAt 坏值不报空转', cardOf(box.boardPath, 'c1').watch?.level === 'ok', String(cardOf(box.boardPath, 'c1').watch?.level))
  done(host, box)
}

// —— 2g. 卡死（dead）：会话进程没了，卡片永远停在 doing ——
//
// 三档判据同时满足才报：能读到工具调用（calls.length > 0）+ 日志 mtime 距今 ≥ 2 小时
// + 卡上的 dispatchedAt 也超了 2 小时。只报信号，不改状态、不 abort。
//
// 造法：日志文件用 utimesSync 把 mtime 拨回去（真日志写完就没人再碰，mtime 就是它
// 最后一次写盘的时刻，这个量在测试里只能手工拨）。同时必须把 settleStaleMs 放大：
// 日志静默超过 30 分钟时 readSessionVerdict 会先判 stale（reason='interrupted'），
// 卡被结算成 todo，根本走不到 watch 那一支——那已经是另一条路（静默超时收摊），
// 不是这张卡要补的那个「进程没了但日志没超时」的洞。
{
  const log = runningLog([
    toolCall('read', { file_path: WS + '\\src\\dsh-butler\\index.js' }, { time: msAgo(181) }),
    toolCall('read', { file_path: WS + '\\test\\watch.mjs' }, { time: msAgo(180) }),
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
  const host = makeHost(box, { settleStaleMs: 6 * 60 * 60_000 })
  await host.hit('settle')
  const card = cardOf(box.boardPath, 'c1')
  check('卡死：level=dead', card.watch?.level === 'dead', String(card.watch?.level))
  check('卡死：idleMin 是 180 分钟左右', Number.isInteger(card.watch?.idleMin) && card.watch.idleMin >= 178 && card.watch.idleMin <= 182, String(card.watch?.idleMin))
  check('卡死：卡仍在 doing（只报信号，不自动处置）', card.status === 'doing', card.status)
  check('卡死：level 不是 stalled（死会话不该只显示成空转）', card.watch?.level !== 'stalled', String(card.watch?.level))
  done(host, box)
}

// —— 2g2. 日志老、但卡是 20 分钟前才派的 → 不报 dead（还在宽限里）——
// 守住「有人刚接手就报死」：日志可能是上一任留下的，派出去才 20 分钟必须放它跑。
{
  const log = runningLog([
    toolCall('read', { file_path: WS + '\\src\\dsh-butler\\index.js' }, { time: msAgo(180) }),
  ])
  const box = makeSandbox([{
    id: 'c1',
    title: '刚接手的老日志',
    status: 'doing',
    sessionId: 'session-watch1',
    scope: IN_SCOPE,
    dispatchedAt: dispatchedAgo(20),
  }], { log })
  const old = new Date(Date.now() - 180 * 60_000)
  utimesSync(box.logFile, old, old)
  const host = makeHost(box, { settleStaleMs: 6 * 60 * 60_000 })
  await host.hit('settle')
  const card = cardOf(box.boardPath, 'c1')
  check('日志老但只派出 20 分钟：不报 dead', card.watch?.level !== 'dead', String(card.watch?.level))
  done(host, box)
}

// —— 2g3. 日志 10 分钟前刚写过 → 不报 dead（还在活）——
{
  const log = runningLog([
    toolCall('read', { file_path: WS + '\\src\\dsh-butler\\index.js' }, { time: msAgo(10) }),
  ])
  const box = makeSandbox([{
    id: 'c1',
    title: '十分钟前还在写',
    status: 'doing',
    sessionId: 'session-watch1',
    scope: IN_SCOPE,
    dispatchedAt: dispatchedAgo(180),
  }], { log })
  const recent = new Date(Date.now() - 10 * 60_000)
  utimesSync(box.logFile, recent, recent)
  const host = makeHost(box)
  await host.hit('settle')
  const card = cardOf(box.boardPath, 'c1')
  check('日志 10 分钟前写过：level=ok', card.watch?.level === 'ok', String(card.watch?.level))
  check('日志 10 分钟前写过：不报 dead', card.watch?.level !== 'dead', String(card.watch?.level))
  done(host, box)
}

// —— 2g4. 日志读不到（missing）→ 不报 dead（分不清是死了还是路径不对）——
{
  const box = makeSandbox([{
    id: 'c1',
    title: '日志没了',
    status: 'doing',
    sessionId: 'session-watch1',
    scope: IN_SCOPE,
    dispatchedAt: dispatchedAgo(180),
  }])
  const host = makeHost(box, { settleStaleMs: 6 * 60 * 60_000 })
  const r = await host.hit('settle')
  const card = cardOf(box.boardPath, 'c1')
  check('日志读不到：路由不崩', r.data?.ok === true, JSON.stringify(r.data))
  check('日志读不到：不报 dead', card.watch?.level !== 'dead', JSON.stringify(card.watch))
  check('日志读不到：卡仍 doing', card.status === 'doing', card.status)
  done(host, box)

  // 第二条情形：文件在、mtime 也老，但内容解不出来（拿得到 idleMs、拿不到 tool/call）。
  // 判据第 1 条（calls.length > 0）不成立就不许报——分不清是死了还是日志坏了。
  const box2 = makeSandbox([{
    id: 'c1',
    title: '日志是坏的但文件还在',
    status: 'doing',
    sessionId: 'session-watch1',
    scope: IN_SCOPE,
    dispatchedAt: dispatchedAgo(180),
  }], { logBytes: Buffer.from('这不是 zstd，是一堆乱码'.repeat(200), 'utf8') })
  const old2 = new Date(Date.now() - 180 * 60_000)
  utimesSync(box2.logFile, old2, old2)
  const host2 = makeHost(box2, { settleStaleMs: 6 * 60 * 60_000 })
  const r2 = await host2.hit('settle')
  const card2 = cardOf(box2.boardPath, 'c1')
  check('日志坏了但文件在：路由不崩', r2.data?.ok === true, JSON.stringify(r2.data))
  check('日志坏了但文件在：不报 dead（判据第 1 条不成立）', card2.watch?.level !== 'dead', JSON.stringify(card2.watch))
  done(host2, box2)
}

// —— 2g5. 最后是 turn/end（这一轮已经结束了）→ 不归 watch 管 ——
// 已经能结算的卡走结算那条路，watch 不该再给它一个 dead 角标。
{
  const log = [
    { type: 'session', seq: 0, data: { origin: 'main' } },
    { type: 'turn/start', seq: nextSeq(), time: msAgo(180), data: { turn: 3 } },
    toolCall('read', { file_path: WS + '\\src\\dsh-butler\\index.js' }, { time: msAgo(179) }),
    { type: 'turn/end', seq: nextSeq(), time: msAgo(178), data: { turn: 3, reason: { kind: 'completed' } } },
  ]
  const box = makeSandbox([{
    id: 'c1',
    title: '这一轮已经结束',
    status: 'doing',
    sessionId: 'session-watch1',
    scope: IN_SCOPE,
    dispatchedAt: dispatchedAgo(180),
  }], { log })
  const host = makeHost(box, { settleStaleMs: 6 * 60 * 60_000 })
  await host.hit('settle')
  const card = cardOf(box.boardPath, 'c1')
  check('turn/end 之后：不评成 dead', card.watch?.level !== 'dead', JSON.stringify(card.watch))
  check('turn/end 之后：按结算走到 review', card.status === 'review', card.status)
  done(host, box)
}

// —— 3. 正常不报：写的就是 scope 里的文件 ——
{
  const log = runningLog([
    toolCall('read', { file_path: WS + '\\test\\watch.mjs' }),
    toolCall('edit', { file_path: WS + '\\test\\watch.mjs', old_string: 'a', new_string: 'b' }),
    toolCall('write', { file_path: WS + '\\src\\dsh-butler\\index.js', content: 'x' }),
  ])
  const box = makeSandbox([{ id: 'c1', title: '老实干活', status: 'doing', sessionId: 'session-watch1', scope: IN_SCOPE }], { log })
  const host = makeHost(box)
  await host.hit('settle')
  const card = cardOf(box.boardPath, 'c1')
  check('正常：level=ok', card.watch?.level === 'ok', String(card.watch?.level))
  check('正常：outOfScope 空', Array.isArray(card.watch?.outOfScope) && card.watch.outOfScope.length === 0, JSON.stringify(card.watch?.outOfScope))
  check('正常：watch.at 是 ISO 时间', typeof card.watch?.at === 'string' && !Number.isNaN(Date.parse(card.watch.at)), String(card.watch?.at))
  check('正常：idleMin 是个非负整数', Number.isInteger(card.watch?.idleMin) && card.watch.idleMin >= 0, String(card.watch?.idleMin))
  done(host, box)
}

// —— 3b. 目录形态的 scope 命中前缀（`test/` 收 test/watch.mjs）——
{
  const log = runningLog([toolCall('write', { file_path: WS + '\\test\\watch.mjs', content: 'x' })])
  const box = makeSandbox([{ id: 'c1', title: '目录 scope', status: 'doing', sessionId: 'session-watch1', scope: ['test/'] }], { log })
  const host = makeHost(box)
  await host.hit('settle')
  check('目录形式的 scope 能命中目录里的文件', cardOf(box.boardPath, 'c1').watch?.level === 'ok', JSON.stringify(cardOf(box.boardPath, 'c1').watch))
  done(host, box)
}

// —— 3c. 裸名字兜底：scope 写 `state_tmp`（没带斜杠）但工作区里真有这个目录 → 按目录算 ——
// c64、c69/c70 三次都栽在这：工人往 state_tmp 里放临时脚本，被白报越界。
// 兜底只让「原来判越界」的变成「不越界」，不会反过来。
function makeWsTree({ dirs = ['state_tmp', 'docs'], files = ['notes.txt'] } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'butler-watch-ws-'))
  const ws = join(base, 'ws')
  mkdirSync(ws, { recursive: true })
  for (const dir of dirs) mkdirSync(join(ws, dir), { recursive: true })
  for (const file of files) writeFileSync(join(ws, file), 'x', 'utf8')
  // 工作区外的一个真实目录：拿它验路径穿越不许被兜底放行
  mkdirSync(join(base, 'outside'), { recursive: true })
  return { base, ws, cleanup: () => rmSync(base, { recursive: true, force: true }) }
}

{
  const tree = makeWsTree()
  try {
    const log = runningLog([
      toolCall('write', { file_path: join(tree.ws, 'state_tmp', 'scratch.mjs'), content: 'x' }),
    ])
    const box = makeSandbox([{ id: 'c1', title: '裸名目录', status: 'doing', sessionId: 'session-watch1', scope: ['state_tmp'] }], { log, ws: tree.ws })
    const host = makeHost(box, { workspaceCwd: tree.ws })
    await host.hit('settle')
    const card = cardOf(box.boardPath, 'c1')
    check('裸名 scope 指向真实目录：level=ok', card.watch?.level === 'ok', JSON.stringify(card.watch))
    check('裸名 scope 指向真实目录：outOfScope 空', Array.isArray(card.watch?.outOfScope) && card.watch.outOfScope.length === 0, JSON.stringify(card.watch?.outOfScope))
    done(host, box)
  } finally {
    tree.cleanup()
  }
}

// —— 3d. 防「瞎兜底」：scope 写 `state_tmp` 但工作区里没有这个目录 → 退回精确匹配，仍算越界 ——
{
  const tree = makeWsTree({ dirs: ['docs'], files: [] })
  try {
    const log = runningLog([
      toolCall('write', { file_path: join(tree.ws, 'state_tmp', 'scratch.mjs'), content: 'x' }),
    ])
    const box = makeSandbox([{ id: 'c1', title: '裸名但没这个目录', status: 'doing', sessionId: 'session-watch1', scope: ['state_tmp'] }], { log, ws: tree.ws })
    const host = makeHost(box, { workspaceCwd: tree.ws })
    await host.hit('settle')
    const card = cardOf(box.boardPath, 'c1')
    check('裸名目录不存在：仍判越界', card.watch?.level === 'out-of-scope', JSON.stringify(card.watch))
    check('裸名目录不存在：越界文件列出来', (card.watch?.outOfScope ?? []).includes('state_tmp/scratch.mjs'), JSON.stringify(card.watch?.outOfScope))
    done(host, box)
  } finally {
    tree.cleanup()
  }
}

// —— 3e. 裸名指向真实**文件**（不是目录）→ 只精确命中那个文件，`.bak` 不算 ——
{
  const tree = makeWsTree({ dirs: ['docs'], files: ['notes.txt'] })
  try {
    const inLog = runningLog([toolCall('write', { file_path: join(tree.ws, 'notes.txt'), content: 'x' })])
    const box1 = makeSandbox([{ id: 'c1', title: '裸名指向文件', status: 'doing', sessionId: 'session-watch1', scope: ['notes.txt'] }], { log: inLog, ws: tree.ws })
    const host1 = makeHost(box1, { workspaceCwd: tree.ws })
    await host1.hit('settle')
    check('裸名指向真实文件：精确命中不算越界', cardOf(box1.boardPath, 'c1').watch?.level === 'ok', JSON.stringify(cardOf(box1.boardPath, 'c1').watch))
    done(host1, box1)

    const bakLog = runningLog([toolCall('write', { file_path: join(tree.ws, 'notes.txt.bak'), content: 'x' })])
    const box2 = makeSandbox([{ id: 'c1', title: '文件旁边的 bak', status: 'doing', sessionId: 'session-watch1', scope: ['notes.txt'] }], { log: bakLog, ws: tree.ws })
    const host2 = makeHost(box2, { workspaceCwd: tree.ws })
    await host2.hit('settle')
    const card2 = cardOf(box2.boardPath, 'c1')
    check('裸名指向真实文件：notes.txt.bak 算越界', card2.watch?.level === 'out-of-scope', JSON.stringify(card2.watch))
    check('裸名指向真实文件：bak 被列出来', (card2.watch?.outOfScope ?? []).includes('notes.txt.bak'), JSON.stringify(card2.watch?.outOfScope))
    done(host2, box2)
  } finally {
    tree.cleanup()
  }
}

// —— 3f. 带斜杠的目录 scope 行为不变（不依赖磁盘，照旧前缀命中）——
{
  const tree = makeWsTree({ dirs: ['docs'], files: [] })
  try {
    const log = runningLog([toolCall('write', { file_path: join(tree.ws, 'docs', 'a.md'), content: 'x' })])
    const box = makeSandbox([{ id: 'c1', title: '带斜杠目录', status: 'doing', sessionId: 'session-watch1', scope: ['docs/'] }], { log, ws: tree.ws })
    const host = makeHost(box, { workspaceCwd: tree.ws })
    await host.hit('settle')
    check('带斜杠的目录 scope 照旧前缀命中', cardOf(box.boardPath, 'c1').watch?.level === 'ok', JSON.stringify(cardOf(box.boardPath, 'c1').watch))
    done(host, box)
  } finally {
    tree.cleanup()
  }
}

// —— 3g. 路径穿越：scope 写 `..` / `../outside`，工作区外真有目录 → 不许被兜底放行 ——
{
  const tree = makeWsTree()
  try {
    check('scope 写 ..：工作区外的目录不当成 scope 内', watchPathInScopeWithDisk('outside/x.txt', ['..'], tree.ws) === false)
    check('scope 写 ../outside：工作区外的目录不当成 scope 内', watchPathInScopeWithDisk('../outside/x.txt', ['../outside'], tree.ws) === false)
    check('scope 写 .. 本身：不把工作区根当成可写', watchPathInScopeWithDisk('', ['..'], tree.ws) === false)

    const log = runningLog([toolCall('write', { file_path: join(tree.base, 'outside', 'x.txt'), content: 'x' })])
    const box = makeSandbox([{ id: 'c1', title: '往工作区外写', status: 'doing', sessionId: 'session-watch1', scope: ['..', '../outside'] }], { log, ws: tree.ws })
    const host = makeHost(box, { workspaceCwd: tree.ws })
    await host.hit('settle')
    check('穿越路径照样判越界', cardOf(box.boardPath, 'c1').watch?.level === 'out-of-scope', JSON.stringify(cardOf(box.boardPath, 'c1').watch))
    done(host, box)
  } finally {
    tree.cleanup()
  }
}

// —— 3h. 纯函数底线：watchPathInScope 里不能有文件系统调用（探测全在包装层）——
{
  const src = readFileSync(new URL('../src/dsh-butler/index.js', import.meta.url), 'utf8')
  const start = src.indexOf('function watchPathInScope(')
  const end = start < 0 ? -1 : src.indexOf('\n}\n', start)
  const body = start >= 0 && end > start ? src.slice(start, end) : ''
  check('watchPathInScope 还能在源码里找到', body.length > 0)
  check(
    'watchPathInScope 里没有文件系统调用',
    body.length > 0 && !/statSync|existsSync|readdirSync|resolve\(|realpathSync/.test(body),
    body.match(/statSync|existsSync|readdirSync|resolve\(|realpathSync/)?.[0] ?? '',
  )
}

// —— 4. 没 scope 的卡跳过：不给老卡编范围 ——
{
  const log = runningLog([
    toolCall('write', { file_path: WS + '\\随便\\哪儿.txt', content: 'x' }),
  ])
  const box = makeSandbox([{ id: 'c1', title: '老卡没有 scope', status: 'doing', sessionId: 'session-watch1' }], { log })
  const host = makeHost(box)
  await host.hit('settle')
  const card = cardOf(box.boardPath, 'c1')
  check('没 scope：不写 watch', card.watch === undefined, JSON.stringify(card.watch))
  check('没 scope：卡仍 doing', card.status === 'doing', card.status)
  check('没 scope：不报越界', !JSON.stringify(card).includes('out-of-scope'))
  done(host, box)
}

// —— 4b. scope 是空数组 / 不是数组 → 同样跳过 ——
{
  const log = runningLog([toolCall('write', { file_path: WS + '\\x.txt', content: 'x' })])
  const box = makeSandbox([
    { id: 'c1', title: 'scope 空数组', status: 'doing', sessionId: 'session-watch1', scope: [] },
    { id: 'c2', title: 'scope 是字符串', status: 'doing', sessionId: 'session-watch1', scope: 'src/dsh-butler/index.js' },
  ], { log })
  const host = makeHost(box)
  await host.hit('settle')
  check('空数组 scope 跳过', cardOf(box.boardPath, 'c1').watch === undefined)
  check('非数组 scope 跳过', cardOf(box.boardPath, 'c2').watch === undefined)
  done(host, box)
}

// —— 5. 老板没 watch 字段不崩：以前没有这个字段的板照样结算 ——
{
  const log = runningLog([toolCall('write', { file_path: WS + '\\src\\dsh-butler\\index.js', content: 'x' })])
  const box = makeSandbox([{ id: 'c1', title: '没有 watch 字段的卡', status: 'doing', sessionId: 'session-watch1', scope: IN_SCOPE }], { log })
  const host = makeHost(box)
  const r = await host.hit('settle')
  check('没有 watch 字段时路由不崩', r.data?.ok === true, JSON.stringify(r.data))
  check('没有 watch 字段时照样写出来', !!cardOf(box.boardPath, 'c1').watch)
  // watch 是旧格式（不是对象）也不该炸
  const box2 = makeSandbox([{ id: 'c1', title: 'watch 是乱的值', status: 'doing', sessionId: 'session-watch1', scope: IN_SCOPE, watch: 'old-junk' }], { log })
  const host2 = makeHost(box2)
  const r2 = await host2.hit('settle')
  check('watch 是旧值时路由不崩', r2.data?.ok === true, JSON.stringify(r2.data))
  check('watch 是旧值时被覆盖成新结构', typeof cardOf(box2.boardPath, 'c1').watch === 'object', JSON.stringify(cardOf(box2.boardPath, 'c1').watch))
  done(host, box)
  done(host2, box2)
}

// —— 6. 读不到日志不误报：解不出任何 tool/call 时不写 watch ——
{
  const box = makeSandbox([{ id: 'c1', title: '日志坏了', status: 'doing', sessionId: 'session-watch1', scope: IN_SCOPE }], {
    logBytes: Buffer.from('这不是 zstd，是一堆乱码'.repeat(50), 'utf8'),
  })
  const host = makeHost(box)
  const r = await host.hit('settle')
  const card = cardOf(box.boardPath, 'c1')
  check('日志解不开：路由不崩', r.data?.ok === true, JSON.stringify(r.data))
  check('日志解不开：不报 stalled（没有证据不等于空转）', card.watch === undefined, JSON.stringify(card.watch))
  check('日志解不开：卡仍 doing', card.status === 'doing', card.status)
  done(host, box)
}

// —— 6b. 日志只有轮次事件、没有工具调用 → 同样不报 ——
{
  const box = makeSandbox([{ id: 'c1', title: '还没动工具', status: 'doing', sessionId: 'session-watch1', scope: IN_SCOPE }], {
    log: runningLog([]),
  })
  const host = makeHost(box)
  await host.hit('settle')
  check('没有工具调用时不报空转', cardOf(box.boardPath, 'c1').watch === undefined, JSON.stringify(cardOf(box.boardPath, 'c1').watch))
  done(host, box)
}

// —— 6c. 会话日志文件根本不存在 → 不崩、不写 watch ——
{
  const box = makeSandbox([{ id: 'c1', title: '日志没了', status: 'doing', sessionId: 'session-watch1', scope: IN_SCOPE }])
  const host = makeHost(box)
  const r = await host.hit('settle')
  check('没有日志文件时路由不崩', r.data?.ok === true, JSON.stringify(r.data))
  check('没有日志文件时不写 watch', cardOf(box.boardPath, 'c1').watch === undefined)
  done(host, box)
}

// —— 7. 检测归检测：监督不许动 status / note / abort ——
{
  const log = runningLog([
    toolCall('write', { file_path: WS + '\\别的\\地方.mjs', content: 'x' }),
  ])
  const box = makeSandbox([
    { id: 'c1', title: '越界但用户写了备注', status: 'doing', sessionId: 'session-watch1', scope: IN_SCOPE, note: '我自己写的备注' },
  ], { log })
  const host = makeHost(box)
  await host.hit('settle')
  const card = cardOf(box.boardPath, 'c1')
  check('越界不改状态', card.status === 'doing', card.status)
  check('越界不动 note', card.note === '我自己写的备注', card.note)
  check('越界不写结算字段', card.settledAt === undefined && card.settleReason === undefined)
  check('越界不写 aborted 之类的处置字段', card.aborted === undefined && card.abort === undefined && card.watchAction === undefined)
  done(host, box)
}

// —— 8. 命令行工具：只回答「写过没有」，不从命令串里抽越界路径 ——
// 工人守则要求跑 scripts/sync-plugin.ps1 同步 profile，那个目标目录天生在 scope 外；
// 要是把命令串里的路径当写入路径，每次合法同步都会被报越界。
{
  const log = runningLog([
    toolCall('pwsh', { command: 'node scripts/sync-plugin.ps1', description: '同步 profile' }),
    toolCall('edit', { file_path: WS + '\\test\\watch.mjs', old_string: 'a', new_string: 'b' }),
  ])
  const box = makeSandbox([{ id: 'c1', title: '跑了同步脚本', status: 'doing', sessionId: 'session-watch1', scope: IN_SCOPE }], { log })
  const host = makeHost(box)
  await host.hit('settle')
  const card = cardOf(box.boardPath, 'c1')
  check('同步脚本没被当成越界', card.watch?.level === 'ok', JSON.stringify(card.watch))
  check('同步脚本的路径没进 outOfScope', (card.watch?.outOfScope ?? []).length === 0, JSON.stringify(card.watch?.outOfScope))
  done(host, box)
}

// —— 8b. 命令行重定向写盘算「写过」（不计入空转）——
{
  const calls = []
  for (let i = 0; i < 9; i += 1) calls.push(toolCall('read', { file_path: WS + '\\test\\watch.mjs' }))
  calls.push(toolCall('pwsh', { command: 'echo hi > out.txt', description: '写文件' }))
  const box = makeSandbox([{ id: 'c1', title: '用重定向写盘', status: 'doing', sessionId: 'session-watch1', scope: IN_SCOPE }], {
    log: runningLog(calls),
  })
  const host = makeHost(box)
  await host.hit('settle')
  check('命令行重定向算写过，不算空转', cardOf(box.boardPath, 'c1').watch?.level === 'ok', JSON.stringify(cardOf(box.boardPath, 'c1').watch))
  done(host, box)
}

// —— 9. readSessionActivity 单元：抽工具名 / 路径 / step / 时间 ——
{
  const text = [
    JSON.stringify({
      type: 'tool/call',
      time: 1793722355000,
      data: { step: 4, name: 'edit', arguments: JSON.stringify({ file_path: 'src/dsh-butler/index.js', old_string: 'a', new_string: 'b' }) },
    }),
    JSON.stringify({
      type: 'tool/call',
      time: 1793722360000,
      data: { step: 5, name: 'grep', arguments: JSON.stringify({ pattern: 'foo', path: 'src/' }) },
    }),
    JSON.stringify({ type: 'tool/result', time: 1793722361000, data: { text: 'x' } }),
  ].join('\n')
  const activity = readSessionActivity(text)
  check('activity 抽出 2 条调用（tool/result 不算）', activity.calls.length === 2, String(activity.calls.length))
  check('activity 记了工具名', activity.calls[0].name === 'edit' && activity.calls[1].name === 'grep', activity.calls.map((c) => c.name).join(','))
  check('activity 记了 step', activity.calls[0].step === 4 && activity.calls[1].step === 5, JSON.stringify(activity.calls.map((c) => c.step)))
  check('activity 记了时间', activity.calls[0].time === 1793722355000, String(activity.calls[0].time))
  check('activity 抽到 file_path', activity.calls[0].paths.includes('src/dsh-butler/index.js'), JSON.stringify(activity.calls[0].paths))
  check('activity 抽到 path', activity.calls[1].paths.includes('src/'), JSON.stringify(activity.calls[1].paths))
  check('activity 认出 edit 是写', activity.calls[0].write === true && activity.calls[1].write === false, String(activity.calls[0].write) + '/' + String(activity.calls[1].write))
  check('activity recentTools 去重后是新→旧的顺序', JSON.stringify(activity.recentTools) === JSON.stringify(['edit', 'grep']), JSON.stringify(activity.recentTools))
  check('activity 空文本不炸', readSessionActivity('').calls.length === 0)
  check('activity 坏行不炸', readSessionActivity('{这不是 json').calls.length === 0)
  check('activity 不传参也不炸', readSessionActivity(undefined).calls.length === 0)
}

// —— 收尾：真实 board 一个字节没动 ——
checkRealBoardUnchanged(REAL_BOARD, check)

console.log(failures.length ? `\n${failures.length} 项失败` : '\n全绿')
process.exitCode = failures.length ? 1 : 0
