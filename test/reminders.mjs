// test/reminders.mjs —— 面板上看得见、改得动巡卡提醒（c104）。
//
// 背景：c101 让结算轮自动给管家会话建/删「巡卡 · <卡名>」这条提醒，但它**在界面上
// 完全看不见**——只能从 POST /butler/api/settle 响应的 patrol 数组里看到它建了什么。
// 卡一进 doing 提醒就在跑，人在面板上却找不到它在哪、多久跑一次、下一次什么时候。
//
// 这一套验的就是补上的那三条（只读清单 / 改 / 删），全部走 HTTP 路由打：
//   1. 正常映射：id / title / everySeconds / nextAt / 对应哪张卡
//   2. 标题前缀匹配不到卡时 cardId 为 null（卡被删了不算错）
//   3. schedule 服务不可用 → available:false + reminders:[]，不报错
//   4. 没有管家会话 → 空清单 + 说清为什么
//   5. update 传小于 60 秒被拒，且错误文案带下限
//   6. update 真的转发：expected 是**当前那条完整 record**、change 带 kind: 'every'
//   7. delete 转发参数（id + sessionId）
//   8. 宿主的失败码被翻成人话（schedule_not_found / schedule_conflict）
//
// 全程只碰临时目录，不碰真实 board.json（结尾比一次 sha256）。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../src/dsh-butler/index.js'
import { createReporter } from './_lib/assert.mjs'
import { checkRealBoardUnchanged, loadRealBoard } from './_lib/real-board.mjs'

const { check, finish } = createReporter()
const REAL_BOARD = loadRealBoard()

const PATROL_PREFIX = '巡卡 · '
const BUTLER_SESSION = 'session-butler1'

/**
 * 假 schedule 服务。契约照宿主实测（app.asar 的 schedule 服务）：
 *   list({ sessionId })                              → record[]（只 active，record 里没有 sessionId/status）
 *   update({ sessionId, id, expected, change })       → { record, updated } | { id, updated:false, code }
 *   delete({ id, sessionId })                        → { id, deleted, code? }
 *   create(sessionId, request)                       → record（两个参数，sessionId 在前）
 *
 * 关键：update 的 `expected` 必须**严格等于**当前那条 record，否则回 schedule_conflict。
 * 假服务照这个语义实现，才验得到「后端传的是不是当前那条」。
 */
function makeSchedule(initial = [], options = {}) {
  const records = initial.map((record) => ({ ...record }))
  const calls = { list: [], create: [], update: [], delete: [] }
  let seq = records.length
  const service = {
    list: async (arg) => {
      calls.list.push(arg)
      if (options.listThrows) throw new Error('list 挂了')
      return records
        .filter((record) => record.sessionId === arg?.sessionId)
        .map((record) => ({ ...record }))
    },
    create: async (sessionId, request) => {
      calls.create.push({ sessionId, request })
      seq += 1
      const record = { id: 'schedule-' + seq, sessionId, ...request }
      records.push(record)
      return record
    },
    update: async (request) => {
      calls.update.push(request)
      if (options.updateThrows) throw new Error('宿主拒绝了这次修改')
      const index = records.findIndex((record) => record.id === request?.id
        && record.sessionId === request?.sessionId)
      if (index < 0) return { id: request?.id, updated: false, code: 'schedule_not_found' }
      const current = records[index]
      // 乐观并发：宿主拿 expected 跟当前 record 做深比较，不等就 conflict。
      if (JSON.stringify(current) !== JSON.stringify(request?.expected)) {
        return { id: request?.id, updated: false, code: 'schedule_conflict' }
      }
      const change = request?.change
      if (!change || change.kind !== 'every' || !Number.isInteger(change.every_seconds)) {
        return { id: request?.id, updated: false, code: 'invalid_rule' }
      }
      if (change.every_seconds < 60) return { id: request?.id, updated: false, code: 'frequency_too_high' }
      const next = { ...current, everySeconds: change.every_seconds }
      records[index] = next
      return { id: next.id, updated: true, record: { ...next } }
    },
    delete: async (arg) => {
      calls.delete.push(arg)
      const index = records.findIndex((record) => record.id === arg?.id
        && record.sessionId === arg?.sessionId)
      if (index < 0) return { id: arg?.id, deleted: false, code: 'schedule_not_found' }
      records.splice(index, 1)
      return { id: arg?.id, deleted: true }
    },
  }
  return { service, calls, records }
}

/** 搭一个假宿主：真插件 apply 起来，schedule 走 ctx.inject 软订阅。 */
function makeHost(board, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'butler-reminders-'))
  const home = join(root, 'dsh')
  mkdirSync(join(home, 'storages'), { recursive: true })
  mkdirSync(join(home, 'sessions'), { recursive: true })
  writeFileSync(join(home, 'storages', 'workspace.json'),
    JSON.stringify({ unit: 'v1', global: {}, tables: {} }), 'utf8')
  const wsDir = join(root, 'ws')
  mkdirSync(wsDir, { recursive: true })
  const boardPath = join(wsDir, 'board.json')
  writeFileSync(boardPath, JSON.stringify(board, null, 2) + '\n', 'utf8')
  // CLI 那条路（/butler/local/*）要过 localGate：本机 + 对的 token。
  // token 落在板目录，跟 tokenDirsFor 的第二个位置一致。
  const TOKEN = 'test-token-reminders'
  writeFileSync(join(wsDir, '.butler-token'), TOKEN + '\n', 'utf8')

  const prevHome = process.env.DSH_HOME
  const prevUrl = process.env.DSH_WEB_URL
  process.env.DSH_HOME = home
  process.env.DSH_WEB_URL = 'http://127.0.0.1:52623'

  const schedule = options.schedule === null
    ? null
    : (options.schedule ?? makeSchedule(options.records ?? [], options.scheduleOptions ?? {}))

  const routes = []
  const ctx = {
    connection: { requestRejection: () => undefined },
    effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
    webServer: { register: (route) => { routes.push(route); return { dispose() {} } } },
    inject: (deps, callback) => {
      const filled = {}
      if (schedule && deps.includes('schedule')) filled.schedule = schedule.service
      callback(filled)
      return () => {}
    },
  }
  apply(ctx, {
    boardPath,
    workspaceCwd: wsDir,
    sessionsRoot: join(home, 'sessions'),
    settleIntervalMs: 0,
    ...(options.config ?? {}),
  })

  const route = routes.find((item) => item.kind === 'prefix' && item.path === '/butler/api')
  const localRoute = routes.find((item) => item.kind === 'prefix' && item.path === '/butler/local/reminders')
  const hit = async (path, body, method = 'POST', target = route) => {
    let raw = ''
    const res = { statusCode: 0, setHeader() {}, end(text) { raw = String(text) } }
    const req = {
      method,
      url: '/butler/api/' + path,
      headers: { host: '127.0.0.1:52623', 'x-butler-token': TOKEN },
      socket: { remoteAddress: '127.0.0.1' },
      on(event, fn) {
        if (body && event === 'data') fn(Buffer.from(JSON.stringify(body)))
        if (event === 'end') fn()
      },
    }
    await target.handler(req, res)
    let data = null
    try { data = JSON.parse(raw) } catch { /* 非 JSON 就留 null */ }
    return { status: res.statusCode, data }
  }

  const restore = () => {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    if (prevUrl === undefined) delete process.env.DSH_WEB_URL
    else process.env.DSH_WEB_URL = prevUrl
    rmSync(root, { recursive: true, force: true })
  }

  return { hit, restore, schedule, boardPath, wsDir, localRoute }
}

const cards = [
  { id: 'c1', title: '补缺口', status: 'doing' },
  { id: 'c2', title: '收尾', status: 'doing' },
]
const boardWithButler = { project: '提醒测试', mainline: '把提醒摆上界面', butler: { sessionId: BUTLER_SESSION }, cards }

const patrolRecord = (id, title, everySeconds = 1800) => ({
  id,
  sessionId: BUTLER_SESSION,
  kind: 'every',
  title,
  prompt: '巡一下卡',
  everySeconds,
  scheduledAt: '2026-12-08T01:00:00.000Z',
})

// ————————————————————————————————————————————————
// 一、只读清单：正常映射
// ————————————————————————————————————————————————
{
  const host = makeHost(boardWithButler, {
    records: [patrolRecord('schedule-1', PATROL_PREFIX + 'c1')],
  })
  try {
    const r = await host.hit('reminders', null, 'GET')
    check('清单：GET reminders 返回 200', r.status === 200, String(r.status))
    check('清单：ok 是 true', r.data?.ok === true, JSON.stringify(r.data)?.slice(0, 200))
    check('清单：available 是 true', r.data?.available === true, String(r.data?.available))
    check('清单：只列一条', r.data?.reminders?.length === 1, JSON.stringify(r.data?.reminders))
    const one = r.data?.reminders?.[0] ?? {}
    check('清单：id 原样带出来', one.id === 'schedule-1', String(one.id))
    check('清单：标题原样带出来', one.title === PATROL_PREFIX + 'c1', String(one.title))
    check('清单：间隔从 everySeconds 摊成 everySeconds',
      one.everySeconds === 1800, String(one.everySeconds))
    check('清单：下次时间是 scheduledAt', one.nextAt === '2026-12-08T01:00:00.000Z', String(one.nextAt))
    check('清单：认出了对应的卡（title 里点的是 c1）', one.cardId === 'c1', String(one.cardId))
    check('清单：带上了卡的标题', one.cardTitle === '补缺口', String(one.cardTitle))
    check('清单：标了这是巡卡提醒', one.patrol === true, String(one.patrol))
    check('清单：list 只带 sessionId 一个参数', (() => {
      const arg = host.schedule.calls.list[0] ?? {}
      return Object.keys(arg).join(',') === 'sessionId' && arg.sessionId === BUTLER_SESSION
    })(), JSON.stringify(host.schedule.calls.list[0]))
  } finally {
    host.restore()
  }
}

// ————————————————————————————————————————————————
// 二、认不出卡的时候 cardId 是 null（卡可能被删了，不是错）
// ————————————————————————————————————————————————
{
  const host = makeHost(boardWithButler, {
    records: [
      patrolRecord('schedule-1', PATROL_PREFIX + 'c1'),
      patrolRecord('schedule-2', PATROL_PREFIX + 'c9'),
      patrolRecord('schedule-3', PATROL_PREFIX + '早就删掉的卡'),
    ],
  })
  try {
    const r = await host.hit('reminders', null, 'GET')
    const byId = new Map((r.data?.reminders ?? []).map((item) => [item.id, item]))
    check('认卡：c1 认得出来', byId.get('schedule-1')?.cardId === 'c1', String(byId.get('schedule-1')?.cardId))
    check('认卡：板上没有的 c9 → cardId 是 null', byId.get('schedule-2')?.cardId === null,
      String(byId.get('schedule-2')?.cardId))
    check('认卡：标题对不上的 → cardId 是 null', byId.get('schedule-3')?.cardId === null,
      String(byId.get('schedule-3')?.cardId))
    check('认卡：三条都还在（认不出不等于丢掉）', (r.data?.reminders ?? []).length === 3,
      String((r.data?.reminders ?? []).length))
  } finally {
    host.restore()
  }
}

// 按卡片标题认也算：标题里写的可能是卡名不是卡号。
{
  const host = makeHost({ ...boardWithButler, cards: [{ id: 'c1', title: '补缺口', status: 'doing' }] }, {
    records: [patrolRecord('schedule-1', PATROL_PREFIX + '补缺口')],
  })
  try {
    const r = await host.hit('reminders', null, 'GET')
    check('认卡：标题里写卡名也能连上那张卡',
      r.data?.reminders?.[0]?.cardId === 'c1', String(r.data?.reminders?.[0]?.cardId))
  } finally {
    host.restore()
  }
}

// 用户自己建的提醒也要列出来（它同样会响），但不标 patrol。
{
  const host = makeHost(boardWithButler, {
    records: [
      patrolRecord('schedule-1', PATROL_PREFIX + 'c1'),
      { ...patrolRecord('schedule-user', '每天九点提醒我部署'), kind: 'daily' },
    ],
  })
  try {
    const r = await host.hit('reminders', null, 'GET')
    const byId = new Map((r.data?.reminders ?? []).map((item) => [item.id, item]))
    check('用户自己建的提醒也列出来（它同样会响）', byId.has('schedule-user'),
      JSON.stringify((r.data?.reminders ?? []).map((item) => item.id)))
    check('用户自己建的不标巡卡', byId.get('schedule-user')?.patrol === false,
      String(byId.get('schedule-user')?.patrol))
    check('用户自己建的不认卡（cardId 是 null）', byId.get('schedule-user')?.cardId === null,
      String(byId.get('schedule-user')?.cardId))
  } finally {
    host.restore()
  }
}

// ————————————————————————————————————————————————
// 三、schedule 服务不可用 → available:false，不报错
// ————————————————————————————————————————————————
{
  const host = makeHost(boardWithButler, { schedule: null })
  try {
    const r = await host.hit('reminders', null, 'GET')
    check('服务不可用：仍然回 200（不是故障）', r.status === 200, String(r.status))
    check('服务不可用：ok 是 true', r.data?.ok === true, JSON.stringify(r.data))
    check('服务不可用：available 是 false', r.data?.available === false, String(r.data?.available))
    check('服务不可用：reminders 是空数组',
      Array.isArray(r.data?.reminders) && r.data.reminders.length === 0, JSON.stringify(r.data?.reminders))
    const w = await host.hit('reminders', { action: 'delete', id: 'schedule-1' })
    check('服务不可用：删除也回一句人话而不是 500', w.status === 200 && w.data?.ok === false,
      JSON.stringify(w.data))
  } finally {
    host.restore()
  }
}

// ————————————————————————————————————————————————
// 四、没有管家会话 → 空清单 + 说清为什么
// ————————————————————————————————————————————————
for (const [label, board] of [
  ['butler 字段不存在', { project: 'x', cards }],
  ['butler.sessionId 是空串', { project: 'x', butler: { sessionId: '' }, cards }],
]) {
  const host = makeHost(board, { records: [patrolRecord('schedule-1', PATROL_PREFIX + 'c1')] })
  try {
    const r = await host.hit('reminders', null, 'GET')
    check('没有管家（' + label + '）：空清单', (r.data?.reminders ?? []).length === 0,
      JSON.stringify(r.data?.reminders))
    check('没有管家（' + label + '）：连 list 都没调',
      host.schedule.calls.list.length === 0, 'list=' + host.schedule.calls.list.length)
    check('没有管家（' + label + '）：说了一句为什么',
      String(r.data?.why ?? '').includes('管家'), String(r.data?.why))
  } finally {
    host.restore()
  }
}

// ————————————————————————————————————————————————
// 五、update：小于 60 秒被拒，文案带下限
// ————————————————————————————————————————————————
{
  const host = makeHost(boardWithButler, {
    records: [patrolRecord('schedule-1', PATROL_PREFIX + 'c1')],
  })
  try {
    for (const bad of [59, 30, -1, 0]) {
      const r = await host.hit('reminders', { action: 'update', id: 'schedule-1', everySeconds: bad })
      check('间隔 ' + bad + ' 秒：被拒（ok:false）', r.data?.ok === false, JSON.stringify(r.data))
      check('间隔 ' + bad + ' 秒：文案带下限 60',
        String(r.data?.error ?? '').includes('60'), String(r.data?.error))
      check('间隔 ' + bad + ' 秒：压根没打到宿主',
        host.schedule.calls.update.length === 0, 'update=' + host.schedule.calls.update.length)
    }
    // 非整数 / 缺失也要挡住，不能变成 NaN 递上去。
    for (const bad of ['abc', 90.5, undefined, null]) {
      const r = await host.hit('reminders', { action: 'update', id: 'schedule-1', everySeconds: bad })
      check('间隔 ' + String(bad) + '：不是正整数就拒', r.data?.ok === false, JSON.stringify(r.data))
    }
    check('几次被拒之后宿主一次都没被调', host.schedule.calls.update.length === 0,
      'update=' + host.schedule.calls.update.length)
  } finally {
    host.restore()
  }
}

// ————————————————————————————————————————————————
// 六、update：转发参数正确（expected 是当前那条、change 带 kind）
// ————————————————————————————————————————————————
{
  const host = makeHost(boardWithButler, {
    records: [patrolRecord('schedule-1', PATROL_PREFIX + 'c1')],
  })
  try {
    const r = await host.hit('reminders', { action: 'update', id: 'schedule-1', everySeconds: 600 })
    check('改间隔：回 ok', r.data?.ok === true, JSON.stringify(r.data))
    check('改间隔：真的调了一次 update', host.schedule.calls.update.length === 1,
      'update=' + host.schedule.calls.update.length)
    const call = host.schedule.calls.update[0] ?? {}
    check('改间隔：带了 sessionId', call.sessionId === BUTLER_SESSION, String(call.sessionId))
    check('改间隔：带了 id', call.id === 'schedule-1', String(call.id))
    check('改间隔：expected 是当前那条完整 record',
      JSON.stringify(call.expected) === JSON.stringify(patrolRecord('schedule-1', PATROL_PREFIX + 'c1')),
      JSON.stringify(call.expected))
    check('改间隔：change 带 kind=every', call.change?.kind === 'every', JSON.stringify(call.change))
    check('改间隔：change.every_seconds 是要的那个数', call.change?.every_seconds === 600,
      String(call.change?.every_seconds))
    check('改间隔：回包里带上改完的提醒', r.data?.reminder?.everySeconds === 600,
      JSON.stringify(r.data?.reminder))
    check('改间隔：回包里的卡还认得出来', r.data?.reminder?.cardId === 'c1',
      String(r.data?.reminder?.cardId))
  } finally {
    host.restore()
  }
}

// 刚好 60 秒要放行（下限是「不小于 60」，不是「大于 60」）。
{
  const host = makeHost(boardWithButler, {
    records: [patrolRecord('schedule-1', PATROL_PREFIX + 'c1')],
  })
  try {
    const r = await host.hit('reminders', { action: 'update', id: 'schedule-1', everySeconds: 60 })
    check('间隔 60 秒：放行（下限含 60）', r.data?.ok === true, JSON.stringify(r.data))
  } finally {
    host.restore()
  }
}

// 那条不见了 → 人话，不是机器码。
{
  const host = makeHost(boardWithButler)
  try {
    const r = await host.hit('reminders', { action: 'update', id: 'schedule-gone', everySeconds: 600 })
    check('改一条不存在的：ok:false', r.data?.ok === false, JSON.stringify(r.data))
    check('改一条不存在的：文案是人话（不提 schedule_not_found 机器码）',
      String(r.data?.error ?? '').includes('不在了') && !String(r.data?.error ?? '').includes('schedule_not_found'),
      String(r.data?.error))
    check('改一条不存在的：没打到 update',
      host.schedule.calls.update.length === 0, 'update=' + host.schedule.calls.update.length)
  } finally {
    host.restore()
  }
}

// 宿主抛错 → 带原因，不 500。
{
  const host = makeHost(boardWithButler, {
    records: [patrolRecord('schedule-1', PATROL_PREFIX + 'c1')],
    scheduleOptions: { updateThrows: true },
  })
  try {
    const r = await host.hit('reminders', { action: 'update', id: 'schedule-1', everySeconds: 600 })
    check('update 抛错：回 200 + ok:false', r.status === 200 && r.data?.ok === false,
      r.status + ' ' + JSON.stringify(r.data))
    check('update 抛错：带上了宿主的原因', String(r.data?.error ?? '').includes('宿主拒绝'),
      String(r.data?.error))
  } finally {
    host.restore()
  }
}

// ————————————————————————————————————————————————
// 七、delete：转发参数正确
// ————————————————————————————————————————————————
{
  const host = makeHost(boardWithButler, {
    records: [
      patrolRecord('schedule-1', PATROL_PREFIX + 'c1'),
      patrolRecord('schedule-2', PATROL_PREFIX + 'c2'),
    ],
  })
  try {
    const r = await host.hit('reminders', { action: 'delete', id: 'schedule-1' })
    check('删提醒：回 ok', r.data?.ok === true, JSON.stringify(r.data))
    check('删提醒：只调了一次 delete', host.schedule.calls.delete.length === 1,
      'delete=' + host.schedule.calls.delete.length)
    const call = host.schedule.calls.delete[0] ?? {}
    check('删提醒：带了 id', call.id === 'schedule-1', String(call.id))
    check('删提醒：带了 sessionId', call.sessionId === BUTLER_SESSION, String(call.sessionId))
    check('删提醒：只删了这一条，另一条还在',
      host.schedule.records.some((record) => record.id === 'schedule-2'),
      JSON.stringify(host.schedule.records.map((record) => record.id)))
    // 删完再列：只剩一条。
    const after = await host.hit('reminders', null, 'GET')
    check('删完再列：只剩一条', (after.data?.reminders ?? []).length === 1,
      JSON.stringify((after.data?.reminders ?? []).map((item) => item.id)))
  } finally {
    host.restore()
  }
}

// 删一条不存在的 → 人话。
{
  const host = makeHost(boardWithButler)
  try {
    const r = await host.hit('reminders', { action: 'delete', id: 'schedule-gone' })
    check('删一条不存在的：ok:false', r.data?.ok === false, JSON.stringify(r.data))
    check('删一条不存在的：文案是人话',
      String(r.data?.error ?? '').includes('不在了') && !String(r.data?.error ?? '').includes('schedule_not_found'),
      String(r.data?.error))
  } finally {
    host.restore()
  }
}

// ————————————————————————————————————————————————
// 八、action / id 的边界
// ————————————————————————————————————————————————
{
  const host = makeHost(boardWithButler, {
    records: [patrolRecord('schedule-1', PATROL_PREFIX + 'c1')],
  })
  try {
    const bad = await host.hit('reminders', { action: 'create', id: 'schedule-1' })
    check('不认的 action：拒（c104 不做新建）', bad.data?.ok === false, JSON.stringify(bad.data))
    check('不认的 action：文案点名只有 update/delete',
      String(bad.data?.error ?? '').includes('update'), String(bad.data?.error))
    const noId = await host.hit('reminders', { action: 'delete' })
    check('缺 id：拒', noId.data?.ok === false && String(noId.data?.error ?? '').includes('id'),
      JSON.stringify(noId.data))
    check('这两种都没打到宿主 update / delete',
      host.schedule.calls.update.length === 0 && host.schedule.calls.delete.length === 0,
      'update=' + host.schedule.calls.update.length + ' delete=' + host.schedule.calls.delete.length)
  } finally {
    host.restore()
  }
}

// ————————————————————————————————————————————————
// 九、CLI 那条本地路由（/butler/local/reminders）也通
// ————————————————————————————————————————————————
// 这一条守的是「面板能用」和「CLI 能用」是同一套逻辑——CLI 过不了 connection fence，
// 只能走 localGate。两条路必须验到同一个结果，否则 CLI 就成了二等公民。
{
  const host = makeHost(boardWithButler, {
    records: [patrolRecord('schedule-1', PATROL_PREFIX + 'c1')],
  })
  try {
    check('本地路由注册上了', host.localRoute !== undefined, String(host.localRoute?.path))
    const list = await host.hit('reminders', { action: 'list' }, 'POST', host.localRoute)
    check('本地 list：回 ok + 有那条提醒',
      list.data?.ok === true && (list.data?.reminders ?? []).length === 1, JSON.stringify(list.data))
    check('本地 list：映射跟面板那条一样（cardId 认得出来）',
      list.data?.reminders?.[0]?.cardId === 'c1', String(list.data?.reminders?.[0]?.cardId))
    const upd = await host.hit('reminders', { action: 'update', id: 'schedule-1', everySeconds: 900 },
      'POST', host.localRoute)
    check('本地 update：真的改了', upd.data?.ok === true && upd.data?.reminder?.everySeconds === 900,
      JSON.stringify(upd.data))
    const bad = await host.hit('reminders', { action: 'update', id: 'schedule-1', everySeconds: 5 },
      'POST', host.localRoute)
    check('本地 update：小于 60 一样被拒（同一套判定）',
      bad.data?.ok === false && String(bad.data?.error ?? '').includes('60'), String(bad.data?.error))
    const del = await host.hit('reminders', { action: 'delete', id: 'schedule-1' }, 'POST', host.localRoute)
    check('本地 delete：删掉了', del.data?.ok === true, JSON.stringify(del.data))
  } finally {
    host.restore()
  }
}

// ————————————————————————————————————————————————
// 收尾：真实 board 一个字节没动
// ————————————————————————————————————————————————
checkRealBoardUnchanged(REAL_BOARD, check)

finish()
