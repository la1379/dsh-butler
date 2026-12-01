// 卡监督（t44）的离线测试：临时目录造 board + 造会话日志，绝不碰真实 board.json / 真实 ~/.dsh。
//
// 验的是「settle 每轮顺手看一眼在跑的卡在干什么」这条：
//   1. 越界能报 —— 写了 scope 外的文件 → level='out-of-scope'，文件名列出来
//   2. 空转能报 —— 派出满 15 分钟、连续 8 步以上没有写操作 → level='stalled'
//   2b. 7 步没写不报（阈值 8 不能提前报）
//   2c. 刚派出（3 分钟）连读 10 步 → level='ok'（空转有最小观察窗，t60 修误报）
//   2d. 派出 3 分钟就碰 scope 外文件 → level='out-of-scope'（越界不受时间窗影响）
//   2e. 老卡没记 dispatchedAt、连续 8 步只读 → level='ok'（宁可漏报也别误报）
//   3. 正常不报 —— 写的就是 scope 里的文件 → level='ok'
//   4. 没 scope 的卡跳过 —— 老卡不给它编范围，一个 watch 字段都不写
//   5. 老板没 watch 字段不崩 —— 之前没有这个字段，读不到就是没有
//   6. 读不到日志不误报 —— 解不出 tool/call 时不许报 stalled
// 外加一张「检测归检测」的底线：监督只写 card.watch，不动 status / note / abort。
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import zlib from 'node:zlib'
import { apply, encodeCwd, readSessionActivity } from '../src/dsh-butler/index.js'

const failures = []
const check = (label, ok, extra = '') => {
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + (extra ? '  ' + extra : ''))
  if (!ok) failures.push(label)
}

// —— 真实 board 的指纹：跑完再比一次，证明没被写 ——
const REAL_BOARD = new URL('../board.json', import.meta.url)
const realHash = createHash('sha256').update(readFileSync(REAL_BOARD)).digest('hex')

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
function makeSandbox(cards, { log = null, logBytes = null, sessionId = 'session-watch1' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'butler-watch-'))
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

// —— 2. 空转能报：派出满 15 分钟 + 连续 8 步以上只有读，一个写都没有 ——
{
  const calls = []
  for (let i = 0; i < 10; i += 1) {
    calls.push(toolCall('read', { file_path: WS + '\\src\\dsh-butler\\index.js' }))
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
  done(host, box)
}

// —— 2b. 7 步没写还算正常（阈值 8 不能提前报警）——
// 派出 16 分钟也不报：缺的是步数，不是时间。
{
  const calls = []
  for (let i = 0; i < 7; i += 1) calls.push(toolCall('read', { file_path: WS + '\\src\\dsh-butler\\index.js' }))
  const box = makeSandbox([{
    id: 'c1',
    title: '刚读了一会儿',
    status: 'doing',
    sessionId: 'session-watch1',
    scope: IN_SCOPE,
    dispatchedAt: dispatchedAgo(16),
  }], {
    log: runningLog(calls),
  })
  const host = makeHost(box)
  await host.hit('settle')
  check('7 步没写不报空转', cardOf(box.boardPath, 'c1').watch?.level === 'ok', String(cardOf(box.boardPath, 'c1').watch?.level))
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

// —— 2e. 老卡没记 dispatchedAt + 连续 8 步只读 → 不报（宁可漏报也别误报）——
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
const realAfter = createHash('sha256').update(readFileSync(REAL_BOARD)).digest('hex')
check('真实 board.json 没被改', realAfter === realHash)

console.log(failures.length ? `\n${failures.length} 项失败` : '\n全绿')
process.exitCode = failures.length ? 1 : 0
