// 越界写盘审计（事后可回溯）的离线测试：临时目录造板 + 造会话日志，绝不碰真实 board.json / 真实 ~/.dsh。
//
// 验的是两段：
//   A. audit-log.js 的 appendOutOfScopeWrite / appendOutOfScopeWriteOnce
//      - 写出的一行逐字段对得上（ts / event / cardId / file）
//      - 文件名是 YYYY-MM.jsonl，目录不存在自动建
//      - 去重：同卡+同文件+同一天只记一条；换卡 / 换文件 / 换天都重新记
//      - 流水里混了坏 JSON 行：跳过那一行，其余照常判重
//      - 流水文件不存在：当空集
//      - 写盘失败：appendOutOfScopeWrite 抛错（由调用方吞）
//   B. settle 集成：造一张 doing 卡 + 一份含越界写盘的会话日志，打 /butler/api/settle
//      - audit/ 下多一行、字段对得上
//      - 第二次打 settle 不再多行
//      - 审计写不进去（audit 路径被一个文件占住）时：结算照样成功，card.watch.outOfScope 照旧列出越界文件
//      - 审计这一笔不碰 board：watch 没实质变化时，board.json 一个字节都不改
//
// 反向验证（改代码的人自己做，不在本文件里固化）：
//   把去重判断改成恒真 → 本文件「第二次 settle 不加行」「同卡同文件同天不加行」必须红。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import zlib from 'node:zlib'
import { appendOutOfScopeWrite, appendOutOfScopeWriteOnce, auditDirFor, OUT_OF_SCOPE_EVENT } from '../src/dsh-butler/audit-log.js'
import { apply, encodeCwd } from '../src/dsh-butler/index.js'
import { checkRealBoardUnchanged, loadRealBoard } from './_lib/real-board.mjs'

const failures = []
const check = (label, ok, extra = '') => {
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + (extra ? '  ' + extra : ''))
  if (!ok) failures.push(label)
}

// —— 真实 board 的指纹：跑完再比一次，证明没被写 ——
const REAL_BOARD = loadRealBoard()

const WS = 'C:\\fake\\butler-audit-ws'

/** 读回某个月流水里解析成功的记录。文件不存在 → 空数组。 */
function readAudit(dir, ym) {
  const file = join(dir, ym + '.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').filter(Boolean)
    .map((line) => {
      try { return JSON.parse(line) } catch { return null }
    })
    .filter(Boolean)
}

/** 流水原始行数（含坏行），用来断言「没有多写行」 */
const countRawLines = (file) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).length : 0)

const tmpRoot = mkdtempSync(join(tmpdir(), 'butler-audit-oos-'))
const box = (name) => join(tmpRoot, name)

// ══════════════════════════════════════════════════════════════════════
// A. 模块层
// ══════════════════════════════════════════════════════════════════════

// —— A1. 写出的一行：四个字段逐个对 ——
{
  const dir = box('a1')
  const line = await appendOutOfScopeWrite({ ts: '2026-12-12T10:00:00.000Z', cardId: 'c7', file: 'scripts/butler.mjs' }, { dir })
  const rec = JSON.parse(line)
  check('A1 写入：返回值能解析', rec && typeof rec === 'object', line)
  check('A1 写入：ts 原样', rec.ts === '2026-12-12T10:00:00.000Z', String(rec.ts))
  check('A1 写入：event 固定', rec.event === OUT_OF_SCOPE_EVENT, String(rec.event))
  check('A1 写入：event 的值是 out_of_scope_write', rec.event === 'out_of_scope_write', String(rec.event))
  check('A1 写入：cardId 原样', rec.cardId === 'c7', String(rec.cardId))
  check('A1 写入：file 原样（不规范化）', rec.file === 'scripts/butler.mjs', String(rec.file))
  check('A1 写入：正好四个字段', Object.keys(rec).sort().join(',') === 'cardId,event,file,ts', Object.keys(rec).join(','))
  const onDisk = readAudit(dir, '2026-12')
  check('A1 写入：盘上那行跟返回值一致', onDisk.length === 1 && onDisk[0].file === 'scripts/butler.mjs', JSON.stringify(onDisk))
  check('A1 写入：文件名是 YYYY-MM.jsonl', existsSync(join(dir, '2026-12.jsonl')), join(dir, '2026-12.jsonl'))
}

// —— A2. 目录不存在：自动建（多层也没问题） ——
{
  const dir = box('a2/deep/nested')
  check('A2 建目录：事先不存在', !existsSync(dir), dir)
  await appendOutOfScopeWrite({ ts: '2026-12-12T10:00:00.000Z', cardId: 'c1', file: 'a.js' }, { dir })
  check('A2 建目录：写完后目录在', existsSync(dir), dir)
  check('A2 建目录：文件也在', existsSync(join(dir, '2026-12.jsonl')), dir)
}

// —— A3. 去重：同卡 + 同文件 + 同天 ——
{
  const dir = box('a3')
  const t = (h) => `2026-12-12T${h}:00:00.000Z`
  const first = await appendOutOfScopeWriteOnce({ ts: t('10'), cardId: 'c1', file: 'a.js' }, { dir })
  const second = await appendOutOfScopeWriteOnce({ ts: t('11'), cardId: 'c1', file: 'a.js' }, { dir })
  check('A3 第一次：appended=true', first.appended === true, JSON.stringify(first))
  check('A3 第二次：appended=false', second.appended === false, JSON.stringify(second))
  check('A3 同卡同文件同天：只记一条', readAudit(dir, '2026-12').length === 1, String(readAudit(dir, '2026-12').length))
}

// —— A4. 换文件 / 换卡 / 换天 → 重新记 ——
{
  const dir = box('a4')
  const t = (d, h) => `2026-12-${d}T${h}:00:00.000Z`
  await appendOutOfScopeWriteOnce({ ts: t('12', '10'), cardId: 'c1', file: 'a.js' }, { dir })
  await appendOutOfScopeWriteOnce({ ts: t('12', '11'), cardId: 'c1', file: 'b.js' }, { dir })
  check('A4 同卡不同文件：2 行', readAudit(dir, '2026-12').length === 2, String(readAudit(dir, '2026-12').length))
  await appendOutOfScopeWriteOnce({ ts: t('12', '12'), cardId: 'c2', file: 'a.js' }, { dir })
  check('A4 不同卡同文件：3 行', readAudit(dir, '2026-12').length === 3, String(readAudit(dir, '2026-12').length))
  await appendOutOfScopeWriteOnce({ ts: t('13', '10'), cardId: 'c1', file: 'a.js' }, { dir })
  check('A4 换天：4 行', readAudit(dir, '2026-12').length === 4, String(readAudit(dir, '2026-12').length))
  check('A4 换天那条的日期是 13 号', readAudit(dir, '2026-12')[3].ts.startsWith('2026-12-13'), readAudit(dir, '2026-12')[3].ts)
}

// —— A5. 跨月：ts 跨月，各自落在当月的文件里 ——
{
  const dir = box('a5')
  await appendOutOfScopeWriteOnce({ ts: '2026-11-30T23:00:00.000Z', cardId: 'c1', file: 'a.js' }, { dir })
  const r = await appendOutOfScopeWriteOnce({ ts: '2026-12-01T01:00:00.000Z', cardId: 'c1', file: 'a.js' }, { dir })
  check('A5 跨月：换月重新记', r.appended === true, JSON.stringify(r))
  check('A5 跨月：11 月的文件 1 行', readAudit(dir, '2026-11').length === 1, String(readAudit(dir, '2026-11').length))
  check('A5 跨月：12 月的文件 1 行', readAudit(dir, '2026-12').length === 1, String(readAudit(dir, '2026-12').length))
}

// —— A6. 流水里混进坏 JSON 行：跳过那一行，其余照常判重 ——
{
  const dir = box('a6')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, '2026-12.jsonl'), [
    '{"ts":"2026-12-12T09:00:00.000Z","event":"out_of_scope_write","cardId":"c1","file":"a.js"}',
    '{这不是 JSON',
    '{"ts":"2026-12-12T09:30:00.000Z","event":"out_of_scope_write","cardId":"c1","file":"b.js"}',
  ].join('\n') + '\n', 'utf8')
  const dup = await appendOutOfScopeWriteOnce({ ts: '2026-12-12T10:00:00.000Z', cardId: 'c1', file: 'a.js' }, { dir })
  check('A6 坏行：坏行前后的好行照常判重（a.js 已记过）', dup.appended === false, JSON.stringify(dup))
  const fresh = await appendOutOfScopeWriteOnce({ ts: '2026-12-12T10:01:00.000Z', cardId: 'c1', file: 'c.js' }, { dir })
  check('A6 坏行：没记过的照样记', fresh.appended === true, JSON.stringify(fresh))
  check('A6 坏行：原始行数 3 → 4（坏行原样留着）', countRawLines(join(dir, '2026-12.jsonl')) === 4, String(countRawLines(join(dir, '2026-12.jsonl'))))
}

// —— A7. 流水文件不存在：当空集，第一次照常记 ——
{
  const dir = box('a7')
  const r = await appendOutOfScopeWriteOnce({ ts: '2026-12-12T10:00:00.000Z', cardId: 'c1', file: 'a.js' }, { dir }
  )
  check('A7 文件不存在：appended=true', r.appended === true, JSON.stringify(r))
  check('A7 文件不存在：目录自动建出来', existsSync(join(dir, '2026-12.jsonl')), dir)
}

// —— A8. 写盘失败：appendOutOfScopeWrite 抛错（调用方吞不吞是调用方的事） ——
{
  // 把目录位置先占成一个文件：mkdir recursive 遇到「路径里有一段是文件」会抛 EEXIST/ENOTDIR
  const blocker = box('a8')
  writeFileSync(blocker, 'not a dir', 'utf8')
  let threw = null
  try {
    await appendOutOfScopeWrite({ ts: '2026-12-12T10:00:00.000Z', cardId: 'c1', file: 'a.js' }, { dir: blocker })
  } catch (error) {
    threw = error
  }
  check('A8 写盘失败：抛错', threw !== null, threw ? String(threw.code ?? threw.message) : '没抛')
}

// ══════════════════════════════════════════════════════════════════════
// B. settle 集成
// ══════════════════════════════════════════════════════════════════════

/** 造一条会话日志：多帧 zstd 拼接（跟真日志一个形状） */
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

let seq = 0
const nextSeq = () => (seq += 1)

/** 一条 tool/call 记录 */
function toolCall(name, args, { time = Date.now() - 60_000 } = {}) {
  return {
    type: 'tool/call',
    seq: nextSeq(),
    time,
    data: { turn: 3, step: nextSeq(), callId: 'call_' + seq, name, arguments: JSON.stringify(args) },
  }
}

/** 一轮还在跑的日志：turn/start 起头，不写 turn/end → settle 走 running 分支 */
function runningLog(calls) {
  return [
    { type: 'session', seq: 0, data: { origin: 'main' } },
    { type: 'turn/start', seq: nextSeq(), time: Date.now() - 120_000, data: { turn: 3 } },
    { type: 'step/start', seq: nextSeq(), time: Date.now() - 119_000, data: { turn: 3, step: 1 } },
    ...calls,
  ]
}

/** 造一套假 home + sessions + board */
function makeSandbox(cards, { log = null, sessionId = 'session-audit1' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'butler-audit-'))
  const home = join(root, 'dsh')
  const sessionsRoot = join(home, 'sessions')
  const boardPath = join(root, 'board.json')
  const sessionDir = join(sessionsRoot, encodeCwd(WS), sessionId)
  mkdirSync(sessionDir, { recursive: true })
  mkdirSync(join(home, 'storages'), { recursive: true })
  writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({ unit: 'v1', global: {}, tables: {} }), 'utf8')
  if (log) writeFileSync(join(sessionDir, 'session.v4.jsonl.zstd'), makeLog(log))
  writeFileSync(boardPath, JSON.stringify({ project: '越界审计测试', cards }, null, 2) + '\n', 'utf8')
  return { root, home, sessionsRoot, boardPath, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

/** 起一次宿主（只取 apply 里注册的路由），用假 home */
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
  const hit = async (path, body) => {
    let raw = ''
    const res = { statusCode: 0, setHeader() {}, end(text) { raw = String(text) } }
    const req = {
      method: 'POST',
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

const IN_SCOPE = ['src/dsh-butler/index.js', 'test/audit-out-of-scope.mjs']

/** 一份含一次越界写盘的 running 日志 */
const outOfScopeLog = () => runningLog([
  toolCall('edit', { file_path: WS + '\\src\\dsh-butler\\index.js', old_string: 'a', new_string: 'b' }),
  toolCall('write', { file_path: WS + '\\scripts\\butler.mjs', content: 'x' }),
])

const doingCard = (extra = {}) => ({
  id: 'c9',
  title: '往界外写的活',
  status: 'doing',
  sessionId: 'session-audit1',
  scope: IN_SCOPE,
  ...extra,
})

// —— B1. 打一次 settle：audit/ 多一行，字段对得上；第二次不多行 ——
{
  const box = makeSandbox([doingCard()], { log: outOfScopeLog() })
  const host = makeHost(box)
  const dir = auditDirFor(box.boardPath)
  check('B1 事先：audit 目录不存在', !existsSync(dir), dir)
  const r = await host.hit('settle')
  check('B1 settle 返回 ok', r.data?.ok === true, JSON.stringify(r.data))
  const month = new Date().toISOString().slice(0, 7)
  const records = readAudit(dir, month)
  check('B1 audit 下正好 1 行', records.length === 1, JSON.stringify(records))
  const rec = records[0] ?? {}
  check('B1 event 对得上', rec.event === 'out_of_scope_write', String(rec.event))
  check('B1 cardId 对得上', rec.cardId === 'c9', String(rec.cardId))
  check('B1 file 对得上（buildCardWatch 算出来的形式）', rec.file === 'scripts/butler.mjs', String(rec.file))
  check('B1 ts 是 ISO 时间', typeof rec.ts === 'string' && !Number.isNaN(Date.parse(rec.ts)), String(rec.ts))
  check('B1 字段正好四个', Object.keys(rec).sort().join(',') === 'cardId,event,file,ts', Object.keys(rec).join(','))
  const rawBefore = readFileSync(join(dir, month + '.jsonl'), 'utf8')
  const r2 = await host.hit('settle')
  check('B1 第二次 settle 也返回 ok', r2.data?.ok === true, JSON.stringify(r2.data))
  const rawAfter = readFileSync(join(dir, month + '.jsonl'), 'utf8')
  check('B1 第二次 settle：流水一个字节都没变', rawAfter === rawBefore, `前 ${rawBefore.length} 字节 / 后 ${rawAfter.length} 字节`)
}

// —— B2. 审计写不进去：结算照样成功，outOfScope 照旧列出越界文件 ——
{
  // 先在 board 旁边放一个叫 audit 的**文件**：audit 目录建不出来，追加必然失败。
  const box = makeSandbox([doingCard()], { log: outOfScopeLog() })
  writeFileSync(join(box.root, 'audit'), '占住目录名', 'utf8')
  const host = makeHost(box)
  const r = await host.hit('settle')
  check('B2 审计失败时 settle 仍然返回 ok', r.data?.ok === true, JSON.stringify(r.data))
  check('B2 审计失败时这张卡不在 failed 里', !r.data?.failed?.some((item) => item.id === 'c9'), JSON.stringify(r.data?.failed))
  check('B2 审计失败时 running 分支走完：卡在 skipped 里、原因照旧', r.data?.skipped?.some((item) => item.id === 'c9' && item.why === '最后一轮还没结束'), JSON.stringify(r.data?.skipped))
  check('B2 审计失败时提醒照发：alerts 里仍有这张卡', (r.data?.alerts ?? []).some((item) => item.id === 'c9'), JSON.stringify(r.data?.alerts))
  const card = JSON.parse(readFileSync(box.boardPath, 'utf8')).cards.find((item) => item.id === 'c9')
  check('B2 审计失败时 watch.outOfScope 照旧列出越界文件', (card.watch?.outOfScope ?? []).includes('scripts/butler.mjs'), JSON.stringify(card.watch))
  check('B2 审计失败不伪造流水：audit 位置仍是那个占位的文件', readFileSync(join(box.root, 'audit'), 'utf8') === '占住目录名', '')
  host.restore()
  box.cleanup()
}

// —— B3. 审计是副作用：watch 没实质变化时 board.json 一个字节都不改 ——
{
  const box = makeSandbox([doingCard()], { log: outOfScopeLog() })
  const host = makeHost(box)
  await host.hit('settle')
  const before = readFileSync(box.boardPath, 'utf8')
  await host.hit('settle')
  const after = readFileSync(box.boardPath, 'utf8')
  check('B3 第二次 settle：board.json 没被改', after === before, `前 ${before.length} 字节 / 后 ${after.length} 字节`)
  host.restore()
  box.cleanup()
}

// —— B4. 没越界的卡：流水一行都不写 ——
{
  const box = makeSandbox([doingCard()], {
    log: runningLog([
      toolCall('edit', { file_path: WS + '\\src\\dsh-butler\\index.js', old_string: 'a', new_string: 'b' }),
    ]),
  })
  const host = makeHost(box)
  await host.hit('settle')
  check('B4 没越界：audit 目录都没建', !existsSync(auditDirFor(box.boardPath)), auditDirFor(box.boardPath))
  host.restore()
  box.cleanup()
}

// —— 收尾 ——
rmSync(tmpRoot, { recursive: true, force: true })
checkRealBoardUnchanged(REAL_BOARD, check)
if (failures.length) {
  console.log(failures.length + ' 条失败：')
  for (const item of failures) console.log('- ' + item)
}
process.exitCode = failures.length ? 1 : 0
