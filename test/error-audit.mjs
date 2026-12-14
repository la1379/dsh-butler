// c132 错误审计 + state().errorsHealth 离线测试：临时目录造板 / 假宿主，不碰真实 board.json。
//
// 验的是：
//   A. audit-log.js 的 appendError：写出 audit/<YYYY-MM>.jsonl、event=butler_error、
//      字段逐个对、message 截到 500、按月滚动、与已有两种事件互不影响、写失败抛错
//   B. readBoardOrBlank 坏 JSON / 结构不对：原有的 console.error 一字不变，另写错误审计
//   C. 宿主集成：dispatch 建会话/发消息失败、settle 失败写审计；state().errorsHealth
//      {recent,count} 看得到；审计写不进去时主流程照常走完并 warn；内存环形缓冲上限 20
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  appendAutoApprove,
  appendError,
  appendOutOfScopeWrite,
  auditDirFor,
  ERROR_EVENT,
  ERROR_MESSAGE_LIMIT,
} from '../src/dsh-butler/audit-log.js'
import {
  apply,
  errorsHealthView,
  readBoardOrBlank,
  resetErrorsHealthForTest,
  setSettleRoundImplForTest,
} from '../src/dsh-butler/index.js'
import { createReporter } from './_lib/assert.mjs'
import { checkRealBoardUnchanged, loadRealBoard } from './_lib/real-board.mjs'

const { check, finish } = createReporter()
const REAL_BOARD = loadRealBoard()
const WS = 'C:\\fake\\butler-error-audit-ws'

const readAudit = (dir, ym) => {
  const file = join(dir, ym + '.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').filter(Boolean)
    .map((line) => { try { return JSON.parse(line) } catch { return null } })
    .filter(Boolean)
}

function makeBoardSandbox(content = null) {
  const root = mkdtempSync(join(tmpdir(), 'butler-err-'))
  const boardPath = join(root, 'board.json')
  if (content !== null) {
    writeFileSync(boardPath, typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n', 'utf8')
  }
  return { root, boardPath, dir: auditDirFor(boardPath), cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

// ══════════════════════════════════════════════════════════════════════
// A. appendError 模块层
// ══════════════════════════════════════════════════════════════════════
{
  const box = makeBoardSandbox()
  try {
    const dir = box.dir
    check('A1 事先：audit 目录不存在', !existsSync(dir), dir)
    const line = await appendError({ ts: '2026-12-14T10:00:00.000Z', where: 'demo', message: '炸了', cardId: 'c1', sessionId: 'session-1' }, { dir })
    const rec = JSON.parse(line)
    check('A1 event 是 butler_error', rec.event === ERROR_EVENT && rec.event === 'butler_error', String(rec.event))
    check('A1 ts 原样', rec.ts === '2026-12-14T10:00:00.000Z', String(rec.ts))
    check('A1 where/message/cardId/sessionId 原样', rec.where === 'demo' && rec.message === '炸了' && rec.cardId === 'c1' && rec.sessionId === 'session-1', JSON.stringify(rec))
    check('A1 字段正好六个', Object.keys(rec).sort().join(',') === 'cardId,event,message,sessionId,ts,where', Object.keys(rec).join(','))
    check('A1 文件名是 YYYY-MM.jsonl', existsSync(join(dir, '2026-12.jsonl')), join(dir, '2026-12.jsonl'))
    const onDisk = readAudit(dir, '2026-12')
    check('A1 盘上那行与返回值一致', onDisk.length === 1 && onDisk[0].message === '炸了', JSON.stringify(onDisk))
  } finally {
    box.cleanup()
  }
}

// A2 message 截断到 ERROR_MESSAGE_LIMIT
{
  const box = makeBoardSandbox()
  try {
    const long = 'x'.repeat(ERROR_MESSAGE_LIMIT + 80)
    const rec = JSON.parse(await appendError({ ts: '2026-12-14T10:00:00.000Z', where: 'long', message: long }, { dir: box.dir }))
    check('A2 message 截到 500', rec.message.length === ERROR_MESSAGE_LIMIT && ERROR_MESSAGE_LIMIT === 500, String(rec.message.length))
    check('A2 截断后的前缀还对', rec.message === long.slice(0, ERROR_MESSAGE_LIMIT), rec.message.slice(0, 20))
  } finally {
    box.cleanup()
  }
}

// A3 按月滚动 + 与已有两种事件共处一室不串字段
{
  const box = makeBoardSandbox()
  try {
    const dir = box.dir
    await appendAutoApprove({ ts: '2026-11-30T23:59:59.000Z', toolName: 'edit', reason: 'ok', sessionId: 's1' }, { dir })
    await appendOutOfScopeWrite({ ts: '2026-11-30T23:59:59.000Z', cardId: 'c9', file: 'a.js' }, { dir })
    await appendError({ ts: '2026-11-30T23:59:59.000Z', where: 'nov', message: '十一月' }, { dir })
    await appendError({ ts: '2026-12-01T00:00:00.000Z', where: 'dec', message: '十二月' }, { dir })
    check('A3 十一月流水在 2026-11.jsonl', existsSync(join(dir, '2026-11.jsonl')), join(dir, '2026-11.jsonl'))
    check('A3 十二月流水在 2026-12.jsonl', existsSync(join(dir, '2026-12.jsonl')), join(dir, '2026-12.jsonl'))
    const nov = readAudit(dir, '2026-11')
    check('A3 十一月正好三行', nov.length === 3, JSON.stringify(nov))
    const approval = nov.find((r) => r.event === 'approval_auto_allowed') ?? {}
    const oos = nov.find((r) => r.event === 'out_of_scope_write') ?? {}
    const err = nov.find((r) => r.event === 'butler_error') ?? {}
    check('A3 自动批准事件字段没变', Object.keys(approval).sort().join(',') === 'event,reason,sessionId,toolName,ts', Object.keys(approval).join(','))
    check('A3 越界事件字段没变', Object.keys(oos).sort().join(',') === 'cardId,event,file,ts', Object.keys(oos).join(','))
    check('A3 错误事件没串进别的字段', Object.keys(err).sort().join(',') === 'cardId,event,message,sessionId,ts,where', Object.keys(err).join(','))
    check('A3 十二月只有错误事件', readAudit(dir, '2026-12').length === 1, JSON.stringify(readAudit(dir, '2026-12')))
  } finally {
    box.cleanup()
  }
}

// A4 写盘失败：appendError 抛错（由调用方吞）
{
  const box = makeBoardSandbox()
  try {
    writeFileSync(join(box.root, 'audit'), '占住目录名', 'utf8')
    let threw = false
    try {
      await appendError({ ts: '2026-12-14T10:00:00.000Z', where: 'x', message: 'y' }, { boardPath: box.boardPath })
    } catch {
      threw = true
    }
    check('A4 审计位置被文件占住：appendError 抛错', threw, '')
  } finally {
    box.cleanup()
  }
}

// ══════════════════════════════════════════════════════════════════════
// B. readBoardOrBlank：坏板写错误审计，console.error 行为不变
// ══════════════════════════════════════════════════════════════════════
resetErrorsHealthForTest()
{
  const box = makeBoardSandbox('{ "project": "坏板", "cards": [ ')
  const errors = []
  const prevError = console.error
  console.error = (...args) => { errors.push(args.map((item) => String(item)).join(' ')) }
  try {
    const loaded = await readBoardOrBlank(box.boardPath)
    check('B1 坏 JSON：corrupt true / missing false', loaded.corrupt === true && loaded.missing === false, JSON.stringify({ corrupt: loaded.corrupt, missing: loaded.missing }))
    check('B1 坏 JSON：仍只打一条 console.error', errors.length === 1 && /不是合法 JSON/.test(errors[0]), JSON.stringify(errors))
    const recs = readAudit(box.dir, new Date().toISOString().slice(0, 7))
    check('B1 坏 JSON：写了 1 条错误审计', recs.length === 1 && recs[0].event === 'butler_error', JSON.stringify(recs))
    check('B1 坏 JSON：where 对得上', recs[0]?.where === 'read_board_bad_json', String(recs[0]?.where))
    check('B1 坏 JSON：message 带解析错误', /JSON|Expected|Unexpected/.test(String(recs[0]?.message ?? '')), String(recs[0]?.message ?? ''))
    const health = errorsHealthView()
    check('B1 坏 JSON：errorsHealth 记了 1 条', health.count === 1 && health.recent.length === 1 && health.recent[0].where === 'read_board_bad_json', JSON.stringify(health))
  } finally {
    console.error = prevError
    box.cleanup()
  }
}

{
  resetErrorsHealthForTest()
  const box = makeBoardSandbox({ project: '结构坏', cards: 'not-an-array' })
  const errors = []
  const prevError = console.error
  console.error = (...args) => { errors.push(args.map((item) => String(item)).join(' ')) }
  try {
    const loaded = await readBoardOrBlank(box.boardPath)
    check('B2 结构不对：corrupt true', loaded.corrupt === true, JSON.stringify(loaded.corrupt))
    check('B2 结构不对：保留原有 console.error（normalizeBoard 一条 + readBoardOrBlank 一条）',
      errors.length === 2 && errors.some((line) => /结构不对/.test(line)), JSON.stringify(errors))
    const recs = readAudit(box.dir, new Date().toISOString().slice(0, 7))
    check('B2 结构不对：写了 1 条错误审计', recs.length === 1 && recs[0].where === 'read_board_corrupt', JSON.stringify(recs))
    check('B2 结构不对：message 是原因', /cards/.test(String(recs[0]?.message ?? '')), String(recs[0]?.message ?? ''))
  } finally {
    console.error = prevError
    box.cleanup()
  }
}

{
  resetErrorsHealthForTest()
  const box = makeBoardSandbox()
  try {
    const loaded = await readBoardOrBlank(box.boardPath)
    check('B3 没板：missing true / corrupt false', loaded.missing === true && loaded.corrupt === false, JSON.stringify(loaded))
    check('B3 没板：不建 audit 目录', !existsSync(box.dir), box.dir)
    check('B3 没板：errorsHealth 还是空的', errorsHealthView().count === 0, JSON.stringify(errorsHealthView()))
  } finally {
    box.cleanup()
  }
}

// ══════════════════════════════════════════════════════════════════════
// C. 宿主集成：dispatch / settle 失败写审计；state().errorsHealth；审计失败不拦主流程
// ══════════════════════════════════════════════════════════════════════
function makeHost(cards, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'butler-err-host-'))
  const home = join(root, 'dsh')
  mkdirSync(join(home, 'storages'), { recursive: true })
  mkdirSync(join(home, 'sessions'), { recursive: true })
  writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({ unit: 'v1', global: {}, tables: {} }), 'utf8')
  const wsDir = join(root, 'ws')
  mkdirSync(wsDir, { recursive: true })
  const boardPath = join(wsDir, 'board.json')
  writeFileSync(boardPath, JSON.stringify({ project: '错误审计测试', cards }, null, 2) + '\n', 'utf8')
  const token = 'test-token-error'
  writeFileSync(join(wsDir, '.butler-token'), token, 'utf8')
  if (options.blockAudit) writeFileSync(join(wsDir, 'audit'), '占住目录名', 'utf8')

  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const routes = []
  const ctx = {
    connection: { requestRejection: () => undefined },
    effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
    webServer: { register: (route) => { routes.push(route); return { dispose() {} } } },
    sessionController: {
      create: async () => {
        if (options.createThrows) throw new Error(options.createThrows)
        return { sessionId: 'session-err1' }
      },
      selectModel: async () => ({ selected: {} }),
      prompt: async () => {
        if (options.promptThrows) throw new Error(options.promptThrows)
      },
      rename: async (sessionId, label) => ({ title: label }),
      resolveAgent: async (sessionId) => ({ agent: { session: { id: sessionId } } }),
    },
    agentDefaultModel: {
      currentSelection: () => ({ provider: 'buddy', model: 'glm-5.4', reasoningEffort: 'high' }),
      saveSelection: async () => {},
    },
    inject: (deps, callback) => {
      const filled = {}
      if (deps.includes('commands')) {
        filled.commands = { execute: async () => ({ result: { kind: 'success', text: '' } }) }
      }
      if (deps.includes('agentPresets')) filled.agentPresets = { list: async () => [{ id: 'standard', name: '标准', order: 10 }] }
      callback(filled)
      return () => {}
    },
  }
  apply(ctx, {
    boardPath,
    workspaceCwd: wsDir,
    sessionsRoot: join(home, 'sessions'),
    settleIntervalMs: 0,
    dispatchDefaultPermission: 'danger-full-access',
    ...(options.config ?? {}),
  })
  const localRoute = routes.find((item) => item.kind === 'prefix' && item.path === '/butler/local/dispatch')
  const apiRoute = routes.find((item) => item.kind === 'prefix' && item.path === '/butler/api')
  const call = async (route, method, url, body) => {
    let raw = ''
    const res = { statusCode: 0, setHeader() {}, end(text) { raw = String(text) } }
    const req = {
      method,
      url,
      socket: { remoteAddress: '127.0.0.1' },
      headers: { 'x-butler-token': token },
      on(event, fn) {
        if (body && event === 'data') fn(Buffer.from(JSON.stringify(body)))
        if (event === 'end') fn()
      },
    }
    await route.handler(req, res)
    let data = null
    try { data = JSON.parse(raw) } catch { /* 非 JSON */ }
    return { status: res.statusCode, data }
  }
  return {
    root,
    wsDir,
    boardPath,
    dir: auditDirFor(boardPath),
    post: (body) => call(localRoute, 'POST', '/butler/local/dispatch', body),
    hit: (path, body = {}, method = 'POST') => call(apiRoute, method, '/butler/api/' + path, body),
    stateGet: () => call(apiRoute, 'GET', '/butler/api/state', undefined),
    restore: () => {
      if (prevHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevHome
      rmSync(root, { recursive: true, force: true })
    },
  }
}

const CARD = { id: 'c1', title: '派不出去的活', status: 'todo', prompt: '把这件事干完，干完写交接。' }

// C1 dispatch 建会话失败
{
  resetErrorsHealthForTest()
  const host = makeHost([{ ...CARD }], { createThrows: 'create boom' })
  try {
    const r = await host.post({ cardId: 'c1' })
    check('C1 建会话失败：返回 ok:false 且原因没变', r.data?.ok === false && r.data?.error === '建会话失败：create boom', JSON.stringify(r.data))
    const recs = readAudit(host.dir, new Date().toISOString().slice(0, 7))
    const err = recs.find((item) => item.event === 'butler_error')
    check('C1 建会话失败：写了错误审计', Boolean(err), JSON.stringify(recs))
    check('C1 建会话失败：where=dispatch_create / cardId=c1', err?.where === 'dispatch_create' && err?.cardId === 'c1', JSON.stringify(err))
    check('C1 建会话失败：message 带原因', /create boom/.test(String(err?.message ?? '')), String(err?.message ?? ''))
    const st = await host.stateGet()
    const recent = st.data?.errorsHealth?.recent ?? []
    check('C1 state().errorsHealth 看得到最近错误', st.data?.errorsHealth?.count >= 1 && recent.some((item) => item.where === 'dispatch_create'), JSON.stringify(st.data?.errorsHealth))
  } finally {
    host.restore()
  }
}

// C2 dispatch 发消息失败
{
  resetErrorsHealthForTest()
  const host = makeHost([{ ...CARD }], { promptThrows: 'prompt boom' })
  try {
    const r = await host.post({ cardId: 'c1' })
    check('C2 发消息失败：返回 ok:false 且带 sessionId', r.data?.ok === false && r.data?.sessionId === 'session-err1' && r.data?.error === '会话建好了但发消息失败：prompt boom', JSON.stringify(r.data))
    const recs = readAudit(host.dir, new Date().toISOString().slice(0, 7))
    const err = recs.find((item) => item.event === 'butler_error')
    check('C2 发消息失败：写了错误审计', Boolean(err), JSON.stringify(recs))
    check('C2 发消息失败：where=dispatch_prompt / 带 sessionId', err?.where === 'dispatch_prompt' && err?.sessionId === 'session-err1' && err?.cardId === 'c1', JSON.stringify(err))
  } finally {
    host.restore()
  }
}

// C3 settle 失败（settleRound 抛错）
{
  resetErrorsHealthForTest()
  const host = makeHost([{ ...CARD }])
  const BOOM = '这块板被别的进程锁住了'
  const warns = []
  const prevWarn = console.warn
  console.warn = (...args) => { warns.push(args.map((item) => String(item)).join(' ')) }
  setSettleRoundImplForTest(async () => { throw new Error(BOOM) })
  try {
    const r = await host.hit('settle')
    check('C3 settle 失败：返回 ok:false 且 settleHealth 字段没变',
      r.data?.ok === false && r.data?.settleHealth?.consecutiveFailures === 1 && r.data?.settleHealth?.lastError === BOOM,
      JSON.stringify(r.data?.settleHealth))
    check('C3 settle 失败：原 console.warn 还在', warns.some((line) => line.includes('[butler]') && line.includes(BOOM)), JSON.stringify(warns))
    const recs = readAudit(host.dir, new Date().toISOString().slice(0, 7))
    const err = recs.find((item) => item.event === 'butler_error')
    check('C3 settle 失败：写了错误审计', Boolean(err) && err.where === 'settle_now' && err.message === BOOM, JSON.stringify(err))
    const st = await host.stateGet()
    check('C3 state 仍带 settleHealth 原字段', st.data?.settleHealth?.consecutiveFailures === 1 && st.data?.settleHealth?.lastError === BOOM, JSON.stringify(st.data?.settleHealth))
    check('C3 state().errorsHealth 也有这条', (st.data?.errorsHealth?.recent ?? []).some((item) => item.where === 'settle_now'), JSON.stringify(st.data?.errorsHealth))
  } finally {
    setSettleRoundImplForTest(null)
    console.warn = prevWarn
    host.restore()
  }
}

// C4 审计写不进去：主流程照常，warn 一行，内存里照记
{
  resetErrorsHealthForTest()
  const host = makeHost([{ ...CARD }], { createThrows: 'create boom', blockAudit: true })
  const warns = []
  const prevWarn = console.warn
  console.warn = (...args) => { warns.push(args.map((item) => String(item)).join(' ')) }
  try {
    const r = await host.post({ cardId: 'c1' })
    check('C4 审计失败：dispatch 仍返回原本的失败结果', r.data?.ok === false && r.data?.error === '建会话失败：create boom', JSON.stringify(r.data))
    check('C4 审计失败：warn 了一行（不静默）', warns.some((line) => /错误审计写失败/.test(line)), JSON.stringify(warns))
    check('C4 审计失败：占位的 audit 文件原样没动', readFileSync(join(host.wsDir, 'audit'), 'utf8') === '占住目录名', '')
    const health = errorsHealthView()
    check('C4 审计失败：内存环形缓冲里仍记着', health.count >= 1 && health.recent.some((item) => item.where === 'dispatch_create'), JSON.stringify(health))
  } finally {
    console.warn = prevWarn
    host.restore()
  }
}

// C5 环形缓冲上限 20
{
  resetErrorsHealthForTest()
  const dir = mkdtempSync(join(tmpdir(), 'butler-err-ring-'))
  const boardPath = join(dir, 'board.json')
  writeFileSync(boardPath, '{ bad json', 'utf8')
  const prevError = console.error
  console.error = () => {}
  try {
    for (let i = 0; i < 25; i += 1) await readBoardOrBlank(boardPath)
    const health = errorsHealthView()
    check('C5 环 20 条：recent 最多 20', health.recent.length === 20, String(health.recent.length))
    check('C5 环 20 条：count 是累计 25', health.count === 25, String(health.count))
    check('C5 回的是快照（改它不影响内部）', (() => { health.recent.push({}); return errorsHealthView().recent.length === 20 })(), '')
  } finally {
    console.error = prevError
    rmSync(dir, { recursive: true, force: true })
  }
}

checkRealBoardUnchanged(REAL_BOARD, check)
finish()
