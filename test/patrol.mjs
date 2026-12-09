// test/patrol.mjs —— 定时巡卡提醒（2026-12-07）。
//
// 背景：开机词第 9 条写着「派完卡 20 分钟看第一次、之后每半小时扫一眼」，
// 但那只是一句话。这一轮聊完模型就不存在了，等下一句用户消息进来才醒，
// 所以纯对话里没人执行得下去。这张卡把它落到插件执行层：
// 结算轮顺带确认管家会话名下有没有巡卡提醒，没有就建、活干完了就删。
//
// 验的是四种情况 + 几条边界：
//   1. 有在做的卡 + 名下没提醒  → create 一条
//   2. 有在做的卡 + 名下已有    → 不动（不重复建、不重置计时）
//   3. 没有在做的卡 + 名下有    → delete 掉
//   4. 没有在做的卡 + 也没提醒  → 什么都不做
//   5. 板子还没有管家（butler.sessionId 空）→ 直接返回，不建
//   6. 宿主没有 schedule 服务 → 跳过，不崩
//   7. create 抛错 → 记 failed，整轮结算照常返回 ok
//   8. patrolIntervalMs: 0 → 整机关掉
//   9. 标题前缀对不上的提醒**绝不会被删**（用户自己建的任务）
//  10. every_seconds 夹到宿主下限 60 秒，且 create 是**两个参数**（sessionId 在前）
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

/**
 * 假 schedule 服务。契约照宿主实测：
 *   create(sessionId, request) —— **两个参数**，sessionId 在前，写成一个对象就是错的
 *   list({ sessionId })        —— 只返回这个会话名下的
 *   delete({ id, sessionId })  —— 返回 { id, deleted }
 */
function makeSchedule(initial = [], options = {}) {
  const records = initial.map((record) => ({ ...record }))
  const calls = { list: [], create: [], delete: [] }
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
      if (options.createThrows) throw new Error('宿主拒绝了这条提醒')
      seq += 1
      const record = { id: 'schedule-' + seq, sessionId, ...request }
      records.push(record)
      return record
    },
    delete: async (arg) => {
      calls.delete.push(arg)
      const index = records.findIndex((record) => record.id === arg?.id)
      if (index >= 0) records.splice(index, 1)
      return { id: arg?.id, deleted: index >= 0 }
    },
  }
  return { service, calls, records }
}

/**
 * 搭一个假宿主：真插件 apply 起来，schedule 走 ctx.inject 软订阅（跟 sessionController 同一个写法）。
 *
 * options.schedule 传 null = 这个宿主没有 schedule 服务（老宿主那条路）。
 * 不提供 sessionController：这一套只验建/删提醒，不验推送，缺了它整轮也不会挂。
 */
function makeHost(cards, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'butler-patrol-'))
  const home = join(root, 'dsh')
  mkdirSync(join(home, 'storages'), { recursive: true })
  mkdirSync(join(home, 'sessions'), { recursive: true })
  writeFileSync(join(home, 'storages', 'workspace.json'),
    JSON.stringify({ unit: 'v1', global: {}, tables: {} }), 'utf8')
  const wsDir = join(root, 'ws')
  mkdirSync(wsDir, { recursive: true })
  const boardPath = join(wsDir, 'board.json')

  const board = { project: '巡卡测试', cards }
  // noButler: true = 板上压根没有 butler 这个键（新工作区还没派过管家）。
  // 别用 `butler: undefined` 表达——那跟「没传这个 option」分不开。
  if (!options.noButler) board.butler = options.butler ?? { sessionId: 'session-butler1' }
  if (options.writeBoard !== false) {
    writeFileSync(boardPath, JSON.stringify(board, null, 2) + '\n', 'utf8')
  }

  const prevHome = process.env.DSH_HOME
  const prevUrl = process.env.DSH_WEB_URL
  process.env.DSH_HOME = home
  // 端口只能从 $DSH_WEB_URL 读：写死一个假端口，验文案里真的带上了它。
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
    // 测试里不要起真定时器：靠手动打 /butler/api/settle 驱动。
    settleIntervalMs: 0,
    ...(options.config ?? {}),
  })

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

  const patrol = (data) => (data?.patrol ?? []).find((item) => item.boardPath === boardPath) ?? null

  return { hit, restore, schedule, boardPath, wsDir, patrol }
}

// 一张正在做的卡（不带 sessionId：这一套不验结算，卡的状态不该被动）
const doingCard = (id = 'c1', title = '派出去的活') => ({ id, title, status: 'doing' })
// 一张已经完事的卡
const doneCard = (id = 'c9', title = '已经干完的活') => ({ id, title, status: 'review' })

// ————————————————————————————————————————————————
// 一、有在做的卡、名下没提醒 → 建一条
// ————————————————————————————————————————————————
{
  const host = makeHost([doingCard()])
  try {
    const r = await host.hit('settle')
    check('有活没提醒：settle 返回 ok', r.data?.ok === true, JSON.stringify(r.data).slice(0, 200))
    const one = host.patrol(r.data)
    check('有活没提醒：action 是 created', one?.action === 'created', JSON.stringify(one))
    check('有活没提醒：真的调了一次 create', host.schedule.calls.create.length === 1,
      'create=' + host.schedule.calls.create.length)
    const call = host.schedule.calls.create[0] ?? {}
    check('有活没提醒：create 第一个参数是管家 sessionId',
      call.sessionId === 'session-butler1', String(call.sessionId))
    const request = call.request ?? {}
    check('有活没提醒：标题带巡卡前缀',
      String(request.title ?? '').startsWith(PATROL_PREFIX), String(request.title))
    check('有活没提醒：标题点名了在做的那张卡',
      String(request.title ?? '').includes('c1'), String(request.title))
    check('有活没提醒：选了 every_seconds（不是 at/after/daily）',
      request.every_seconds === 1800 && request.at === undefined
        && request.after_seconds === undefined && request.daily === undefined,
      JSON.stringify({ every: request.every_seconds, at: request.at, daily: request.daily }))
    check('有活没提醒：create 只传了两个参数（sessionId 在前）',
      Object.keys(request).sort().join(',') === 'every_seconds,prompt,title',
      Object.keys(request).sort().join(','))
    // 文案是送到「另一个会话」的，它不记得当时为什么派卡，关键坐标必须自带。
    const prompt = String(request.prompt ?? '')
    check('提醒文案带了工作区绝对路径', prompt.includes(host.wsDir), prompt.slice(0, 120))
    check('提醒文案带了 CLI 绝对路径', /butler-cli\.mjs/.test(prompt), prompt.slice(0, 120))
    check('提醒文案带了端口（从 DSH_WEB_URL 读的）', prompt.includes('52623'), prompt.slice(0, 200))
    check('提醒文案点名了在做的那张卡', prompt.includes('c1'), prompt.slice(0, 200))
    check('提醒文案写了查证三样（时间戳 / git / 交付物）',
      prompt.includes('git status') && prompt.includes('交付物') && prompt.includes('时间戳'),
      prompt.slice(0, 400))
    check('提醒文案写了该催用 say、该停用 abort',
      prompt.includes(' say ') && prompt.includes(' abort '), prompt.slice(-200))
    check('有活没提醒：返回值带 reminderId', String(one?.reminderId ?? '').startsWith('schedule-'),
      String(one?.reminderId))
    check('有活没提醒：没顺手删任何提醒', host.schedule.calls.delete.length === 0,
      'delete=' + host.schedule.calls.delete.length)
  } finally {
    host.restore()
  }
}

// ————————————————————————————————————————————————
// 二、有在做的卡、名下已经有 → 不动
// ————————————————————————————————————————————————
{
  const host = makeHost([doingCard()], {
    records: [{ id: 'schedule-old', sessionId: 'session-butler1', title: PATROL_PREFIX + 'c1', every_seconds: 1800 }],
  })
  try {
    const r = await host.hit('settle')
    const one = host.patrol(r.data)
    check('有活有提醒：action 是 kept', one?.action === 'kept', JSON.stringify(one))
    check('有活有提醒：没有再建一条（不重复建）', host.schedule.calls.create.length === 0,
      'create=' + host.schedule.calls.create.length)
    check('有活有提醒：也没有删掉（不重置计时）', host.schedule.calls.delete.length === 0,
      'delete=' + host.schedule.calls.delete.length)
    check('有活有提醒：原样返回已有那条的 id', one?.reminderId === 'schedule-old', String(one?.reminderId))
  } finally {
    host.restore()
  }
}

// ————————————————————————————————————————————————
// 三、没有在做的卡、名下有 → 删掉
// ————————————————————————————————————————————————
{
  const host = makeHost([doneCard()], {
    records: [{ id: 'schedule-old', sessionId: 'session-butler1', title: PATROL_PREFIX + 'c1' }],
  })
  try {
    const r = await host.hit('settle')
    const one = host.patrol(r.data)
    check('活干完了：action 是 deleted', one?.action === 'deleted', JSON.stringify(one))
    check('活干完了：删了一条', host.schedule.calls.delete.length === 1,
      'delete=' + host.schedule.calls.delete.length)
    const del = host.schedule.calls.delete[0] ?? {}
    check('活干完了：delete 带上了 id 和 sessionId',
      del.id === 'schedule-old' && del.sessionId === 'session-butler1', JSON.stringify(del))
    check('活干完了：没建新的', host.schedule.calls.create.length === 0,
      'create=' + host.schedule.calls.create.length)
  } finally {
    host.restore()
  }
}

// ————————————————————————————————————————————————
// 四、没有在做的卡、也没提醒 → 什么都不做
// ————————————————————————————————————————————————
{
  const host = makeHost([doneCard()])
  try {
    const r = await host.hit('settle')
    const one = host.patrol(r.data)
    check('没活没提醒：action 是 none', one?.action === 'none', JSON.stringify(one))
    check('没活没提醒：没建', host.schedule.calls.create.length === 0,
      'create=' + host.schedule.calls.create.length)
    check('没活没提醒：没删', host.schedule.calls.delete.length === 0,
      'delete=' + host.schedule.calls.delete.length)
  } finally {
    host.restore()
  }
}

// ————————————————————————————————————————————————
// 五、前缀对不上的提醒绝不会被删（用户自己建的任务）
// ————————————————————————————————————————————————
// 这条最容易写漏，也最容易造成真实伤害：用户可能自己建了个「每天九点提醒我部署」，
// 标题里带「巡卡」两个字但不是我们那个前缀——那是他的任务，不许连带删。
{
  const host = makeHost([doneCard()], {
    records: [
      { id: 'schedule-user1', sessionId: 'session-butler1', title: '巡卡提醒（我自己建的）' },
      { id: 'schedule-user2', sessionId: 'session-butler1', title: '每天九点提醒我部署' },
      { id: 'schedule-ours', sessionId: 'session-butler1', title: PATROL_PREFIX + 'c1' },
    ],
  })
  try {
    const r = await host.hit('settle')
    const one = host.patrol(r.data)
    check('前缀不同：只删了自己那条', host.schedule.calls.delete.length === 1,
      JSON.stringify(host.schedule.calls.delete.map((item) => item.id)))
    check('前缀不同：删的正是带前缀那条',
      host.schedule.calls.delete[0]?.id === 'schedule-ours', JSON.stringify(host.schedule.calls.delete))
    const ids = host.schedule.records.map((record) => record.id)
    check('前缀不同：用户的两条都还在',
      ids.includes('schedule-user1') && ids.includes('schedule-user2'), JSON.stringify(ids))
    check('前缀不同：action 仍是 deleted', one?.action === 'deleted', JSON.stringify(one))
  } finally {
    host.restore()
  }
}

// 反过来也要成立：只有用户自己的提醒、又有在做的卡 → 还是该建我们那条，但别动他的。
{
  const host = makeHost([doingCard()], {
    records: [{ id: 'schedule-user1', sessionId: 'session-butler1', title: '巡卡提醒（我自己建的）' }],
  })
  try {
    const r = await host.hit('settle')
    const one = host.patrol(r.data)
    check('前缀不同（有活）：用户那条不算「已有」，照样建我们那条',
      one?.action === 'created', JSON.stringify(one))
    check('前缀不同（有活）：没动用户那条', host.schedule.calls.delete.length === 0,
      JSON.stringify(host.schedule.calls.delete))
    check('前缀不同（有活）：用户那条还在',
      host.schedule.records.some((record) => record.id === 'schedule-user1'),
      JSON.stringify(host.schedule.records.map((record) => record.id)))
  } finally {
    host.restore()
  }
}

// ————————————————————————————————————————————————
// 六、板子还没有管家 → 直接返回，不建
// ————————————————————————————————————————————————
for (const [label, options] of [
  ['butler 字段不存在', { noButler: true }],
  ['butler.sessionId 是空串', { butler: { sessionId: '' } }],
]) {
  const host = makeHost([doingCard()], options)
  try {
    const r = await host.hit('settle')
    const one = host.patrol(r.data)
    check('没有管家（' + label + '）：action 是 skipped', one?.action === 'skipped', JSON.stringify(one))
    check('没有管家（' + label + '）：没建提醒', host.schedule.calls.create.length === 0,
      'create=' + host.schedule.calls.create.length)
    check('没有管家（' + label + '）：连 list 都没调',
      host.schedule.calls.list.length === 0, 'list=' + host.schedule.calls.list.length)
  } finally {
    host.restore()
  }
}

// ————————————————————————————————————————————————
// 七、宿主没有 schedule 服务 → 跳过，不崩
// ————————————————————————————————————————————————
{
  const host = makeHost([doingCard()], { schedule: null })
  try {
    const r = await host.hit('settle')
    check('没有 schedule 服务：settle 照常 ok', r.data?.ok === true, JSON.stringify(r.data).slice(0, 200))
    const one = host.patrol(r.data)
    check('没有 schedule 服务：action 是 skipped', one?.action === 'skipped', JSON.stringify(one))
    check('没有 schedule 服务：why 点名服务不可用',
      String(one?.why ?? '').includes('schedule'), String(one?.why))
  } finally {
    host.restore()
  }
}

// ————————————————————————————————————————————————
// 八、create 抛错 → 记 failed，整轮不垮
// ————————————————————————————————————————————————
{
  const host = makeHost([doingCard()], { scheduleOptions: { createThrows: true } })
  try {
    const r = await host.hit('settle')
    check('create 抛错：settle 仍然 ok（不能拖垮整轮）', r.data?.ok === true,
      JSON.stringify(r.data).slice(0, 200))
    const one = host.patrol(r.data)
    check('create 抛错：action 是 failed', one?.action === 'failed', JSON.stringify(one))
    check('create 抛错：why 带上了宿主的原因',
      String(one?.why ?? '').includes('宿主拒绝'), String(one?.why))
  } finally {
    host.restore()
  }
}

// list 抛错也一样：只是这一轮不建，不崩。
{
  const host = makeHost([doingCard()], { scheduleOptions: { listThrows: true } })
  try {
    const r = await host.hit('settle')
    check('list 抛错：settle 仍然 ok', r.data?.ok === true, JSON.stringify(r.data).slice(0, 200))
    check('list 抛错：action 是 skipped', host.patrol(r.data)?.action === 'skipped',
      JSON.stringify(host.patrol(r.data)))
  } finally {
    host.restore()
  }
}

// ————————————————————————————————————————————————
// 九、patrolIntervalMs: 0 → 整机关掉
// ————————————————————————————————————————————————
{
  const host = makeHost([doingCard()], { config: { patrolIntervalMs: 0 } })
  try {
    const r = await host.hit('settle')
    const one = host.patrol(r.data)
    check('patrolIntervalMs=0：action 是 off', one?.action === 'off', JSON.stringify(one))
    check('patrolIntervalMs=0：没建', host.schedule.calls.create.length === 0,
      'create=' + host.schedule.calls.create.length)
    check('patrolIntervalMs=0：连 list 都没调（压根不碰宿主调度表）',
      host.schedule.calls.list.length === 0, 'list=' + host.schedule.calls.list.length)
  } finally {
    host.restore()
  }
}

// 关掉的时候已有的提醒也不删：那是用户/别的机制建的，这个配置只表示「插件不掺和」。
{
  const host = makeHost([doneCard()], {
    config: { patrolIntervalMs: 0 },
    records: [{ id: 'schedule-old', sessionId: 'session-butler1', title: PATROL_PREFIX + 'c1' }],
  })
  try {
    await host.hit('settle')
    check('patrolIntervalMs=0：也不删已有的', host.schedule.calls.delete.length === 0,
      'delete=' + host.schedule.calls.delete.length)
  } finally {
    host.restore()
  }
}

// ————————————————————————————————————————————————
// 十、间隔夹到宿主下限 60 秒；自定义间隔原样用
// ————————————————————————————————————————————————
{
  const host = makeHost([doingCard()], { config: { patrolIntervalMs: 1000 } })
  try {
    await host.hit('settle')
    check('间隔配成 1 秒：夹到宿主下限 60 秒',
      host.schedule.calls.create[0]?.request?.every_seconds === 60,
      String(host.schedule.calls.create[0]?.request?.every_seconds))
  } finally {
    host.restore()
  }
}

{
  const host = makeHost([doingCard()], { config: { patrolIntervalMs: 10 * 60 * 1000 } })
  try {
    await host.hit('settle')
    check('间隔配成 10 分钟：every_seconds = 600',
      host.schedule.calls.create[0]?.request?.every_seconds === 600,
      String(host.schedule.calls.create[0]?.request?.every_seconds))
  } finally {
    host.restore()
  }
}

// ————————————————————————————————————————————————
// 十一、归档的 doing 卡不算「在做」
// ————————————————————————————————————————————————
{
  const host = makeHost([{ id: 'c1', title: '归档的在做卡', status: 'doing', archivedAt: '2026-12-07T00:00:00.000Z' }], {
    records: [{ id: 'schedule-old', sessionId: 'session-butler1', title: PATROL_PREFIX + 'c1' }],
  })
  try {
    const r = await host.hit('settle')
    const one = host.patrol(r.data)
    check('归档的 doing 卡不算在做：把提醒撤了', one?.action === 'deleted', JSON.stringify(one))
  } finally {
    host.restore()
  }
}

// ————————————————————————————————————————————————
// 十二、没有板 → 跳过，也不凭空造板
// ————————————————————————————————————————————————
{
  const host = makeHost([], { writeBoard: false })
  try {
    const r = await host.hit('settle')
    check('没有板：settle 不崩', r.data?.ok === true, JSON.stringify(r.data).slice(0, 200))
    const one = host.patrol(r.data)
    check('没有板：action 是 skipped', one?.action === 'skipped', JSON.stringify(one))
    check('没有板：没建提醒', host.schedule.calls.create.length === 0,
      'create=' + host.schedule.calls.create.length)
  } finally {
    host.restore()
  }
}

// ————————————————————————————————————————————————
// 十三、多轮结算不叠加（自愈而不是堆积）
// ————————————————————————————————————————————————
// 宿主会在会话停止时删掉该会话名下所有提醒，所以每轮都得确认；
// 但「确认」不等于「每轮再建一条」——第二轮必须看到第一轮那条，然后 kept。
{
  const host = makeHost([doingCard()])
  try {
    const first = await host.hit('settle')
    const second = await host.hit('settle')
    check('连续两轮：第一轮 created', host.patrol(first.data)?.action === 'created',
      JSON.stringify(host.patrol(first.data)))
    check('连续两轮：第二轮 kept', host.patrol(second.data)?.action === 'kept',
      JSON.stringify(host.patrol(second.data)))
    check('连续两轮：总共只建了一条', host.schedule.calls.create.length === 1,
      'create=' + host.schedule.calls.create.length)
  } finally {
    host.restore()
  }
}

// ————————————————————————————————————————————————
// 收尾：真实 board 一个字节没动
// ————————————————————————————————————————————————
checkRealBoardUnchanged(REAL_BOARD, check)

finish()
