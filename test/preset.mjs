// test/preset.mjs —— 派卡时的 agent 预设（agentPreset）。
//
// 背景：宿主 sessionController.create 早就认第四个字段 agentPreset，我们一直没传，
// 于是所有工人都用 profile 默认那个预设，跟卡的用途无关。这张卡给它开一条路：
// 卡上写 card.agentPreset，或者派卡时临时用 CLI --preset 盖掉它。
//
// 验五件事（卡上点名要的五条）：
//   1. 不传 preset 时，建会话的实参里**没有** agentPreset 这个键（一个字节都不变）
//   2. 卡上有 agentPreset → 原样透传进 controller.create
//   3. 请求带的 preset 覆盖卡上的（优先级跟 --permission 一个规矩）
//   4. 非法值在建会话**之前**就报错，calls.length === 0（不留野会话）
//   5. agentPresets 服务缺失时照常建会话（老宿主不能因此派不出去）
//
// 外加几条边界：
//   6. 报错要分清是「--preset 传的」还是「卡上的」（两处来源混一句没法排查）
//   7. 临时预设不写回卡（跟 --permission 一样，只对这一次生效）
//   8. broken 的预设在清单里如实带出来（面板据此置灰），但校验只看「在不在清单里」
//   9. 预览（POST butler/api/preview）回的 agentPreset 就是卡上写的那个，不套默认
//
// 全程只碰临时目录，不碰真实 board.json（结尾比一次 sha256）。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../src/dsh-butler/index.js'
import { createReporter } from './_lib/assert.mjs'
import { checkRealBoardUnchanged, loadRealBoard } from './_lib/real-board.mjs'

const { check, finish } = createReporter()
const REAL_BOARD = loadRealBoard()

const LOCAL_DISPATCH = '/butler/local/dispatch'
const API = '/butler/api'

// 宿主那边的预设清单长这样（照 packages/api 的契约：{ id, name?, description?, order?, broken? }）。
const PRESETS = [
  { id: 'standard', name: '标准', order: 10 },
  { id: 'ptc', name: '批量调度', order: 20 },
  { id: 'minimal', name: '最小', order: 30 },
  { id: 'cordis', name: '插件开发', order: 40 },
  { id: 'broken-one', name: '坏了的', order: 50, broken: true },
]

/**
 * 搭一个假宿主：真插件 apply 起来，sessionController.create 记下**实参原文**。
 *
 * presets 传 null = 这个宿主没有 agentPresets 服务（老宿主那条路）。
 * 其余每个用例各拿一个全新的临时工区，互相不污染。
 */
function makeHost(cards, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'butler-preset-'))
  const home = join(root, 'dsh')
  mkdirSync(join(home, 'storages'), { recursive: true })
  mkdirSync(join(home, 'sessions'), { recursive: true })
  writeFileSync(join(home, 'storages', 'workspace.json'),
    JSON.stringify({ unit: 'v1', global: {}, tables: {} }), 'utf8')
  const wsDir = join(root, 'ws')
  mkdirSync(wsDir, { recursive: true })
  const boardPath = join(wsDir, 'board.json')
  writeFileSync(boardPath, JSON.stringify({ project: '预设测试', cards }, null, 2) + '\n', 'utf8')
  const token = 'test-token-preset'
  writeFileSync(join(wsDir, '.butler-token'), token, 'utf8')

  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = home

  // createArgs 存的是每次 create 的**实参对象原文**：第 1 条要的正是
  // 「键在不在」，光记个 'create' 证明不了这件事。
  const createArgs = []
  const calls = []
  const routes = []
  const presetsService = options.presets === null ? null : (options.presets ?? PRESETS)
  const ctx = {
    connection: { requestRejection: () => undefined },
    effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
    webServer: { register: (route) => { routes.push(route); return { dispose() {} } } },
    sessionController: {
      create: async (arg) => {
        calls.push('create')
        createArgs.push(arg ?? {})
        return { sessionId: 'session-preset1', agentPreset: arg?.agentPreset }
      },
      prompt: async () => { calls.push('prompt') },
      rename: async (sessionId, label) => ({ title: label }),
      resolveAgent: async (sessionId) => ({ agent: { session: { id: sessionId } } }),
    },
    inject: (deps, callback) => {
      const filled = {}
      if (deps.includes('commands')) {
        filled.commands = { execute: async () => ({ result: { kind: 'success', text: '' } }) }
      }
      if (presetsService && deps.includes('agentPresets')) {
        filled.agentPresets = { list: async () => presetsService.map((item) => ({ ...item })) }
      }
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
  const localRoute = routes.find((item) => item.kind === 'prefix' && item.path === LOCAL_DISPATCH)
  const apiRoute = routes.find((item) => item.kind === 'prefix' && item.path === API)

  const hit = async (route, url, body) => {
    let raw = ''
    const res = { statusCode: 0, setHeader() {}, end(text) { raw = String(text) } }
    const req = {
      method: 'POST',
      url,
      socket: { remoteAddress: '127.0.0.1' },
      headers: { 'x-butler-token': token },
      on(event, fn) {
        if (event === 'data') fn(Buffer.from(JSON.stringify(body)))
        if (event === 'end') fn()
      },
    }
    await route.handler(req, res)
    let data = null
    try { data = JSON.parse(raw) } catch { /* 非 JSON 就留 null */ }
    return { status: res.statusCode, data }
  }

  const post = (body) => hit(localRoute, LOCAL_DISPATCH, body)
  const preview = (cardId) => hit(apiRoute, API + '/preview', { cardId })
  // 写板那条路（面板存卡用的）：不走 token 闸，走 connection fence，
  // 假 ctx 的 requestRejection 返回 undefined 就算放行。
  const postBoard = (body) => hit(apiRoute, API + '/board', body)
  const stateGet = async () => {
    let raw = ''
    const res = { statusCode: 0, setHeader() {}, end(text) { raw = String(text) } }
    const req = { method: 'GET', url: API + '/state', socket: { remoteAddress: '127.0.0.1' }, headers: {}, on() {} }
    await apiRoute.handler(req, res)
    try { return JSON.parse(raw) } catch { return null }
  }

  const cardOf = (id) => JSON.parse(readFileSync(boardPath, 'utf8')).cards.find((item) => item.id === id)

  const restore = () => {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(root, { recursive: true, force: true })
  }
  return { post, preview, postBoard, stateGet, createArgs, calls, cardOf, restore, boardPath, wsDir }
}

// ————————————————————————————————————————————————
// 一、不传 preset：建会话的实参里没有 agentPreset 键
// ————————————————————————————————————————————————
// 这条是「一个字都不变」的硬证明：不是「值等于 undefined」，而是**这个键根本不在**。
// 用 Object.prototype.hasOwnProperty 判，因为 `'agentPreset' in arg` 对 undefined 也成立。
{
  const host = makeHost([{ id: 'c1', title: '没写预设的活', status: 'todo', prompt: '把这件事干完，干完写交接。' }])
  try {
    const r = await host.post({ cardId: 'c1' })
    check('不传 preset：派卡成功', r.data?.ok === true, JSON.stringify(r.data))
    check('不传 preset：调了一次 create', host.createArgs.length === 1, 'create=' + host.createArgs.length)
    const arg = host.createArgs[0] ?? {}
    check('不传 preset：create 实参里没有 agentPreset 这个键',
      Object.prototype.hasOwnProperty.call(arg, 'agentPreset') === false, JSON.stringify(arg))
    check('不传 preset：实参还是老样子（只有 cwd 或 workspaceId）',
      Object.keys(arg).every((key) => key === 'cwd' || key === 'workspaceId'), JSON.stringify(Object.keys(arg)))
    check('不传 preset：返回值 agentPreset 是 null',
      r.data?.agentPreset === null, JSON.stringify(r.data?.agentPreset))
    check('不传 preset：卡上也没被写 agentPreset',
      host.cardOf('c1')?.agentPreset === undefined, JSON.stringify(host.cardOf('c1')))
  } finally {
    host.restore()
  }
}

// ————————————————————————————————————————————————
// 二、卡上有 agentPreset：原样透传
// ————————————————————————————————————————————————
{
  const host = makeHost([{ id: 'c1', title: '插件活', status: 'todo', prompt: '把这件事干完，干完写交接。', agentPreset: 'cordis' }])
  try {
    const r = await host.post({ cardId: 'c1' })
    check('卡上有预设：派卡成功', r.data?.ok === true, JSON.stringify(r.data))
    check("卡上有预设：create 实参带 agentPreset='cordis'",
      host.createArgs[0]?.agentPreset === 'cordis', JSON.stringify(host.createArgs[0]))
    check('卡上有预设：返回值也带上了（方便当场核对）',
      r.data?.agentPreset === 'cordis', JSON.stringify(r.data?.agentPreset))
    check('卡上有预设：没出「预设没生效」的提示', !r.data?.agentPresetNote,
      String(r.data?.agentPresetNote ?? ''))
    check('卡上有预设：卡上一个字节没被改',
      host.cardOf('c1')?.agentPreset === 'cordis', JSON.stringify(host.cardOf('c1')))
  } finally {
    host.restore()
  }
}

// ————————————————————————————————————————————————
// 三、请求带的 preset 覆盖卡上的
// ————————————————————————————————————————————————
{
  const host = makeHost([{ id: 'c1', title: '换预派的活', status: 'todo', prompt: '把这件事干完，干完写交接。', agentPreset: 'standard' }])
  try {
    const r = await host.post({ cardId: 'c1', agentPreset: 'ptc' })
    check('--preset 覆盖：派卡成功', r.data?.ok === true, JSON.stringify(r.data))
    check('--preset 覆盖：实参用的是请求里的 ptc，不是卡上的 standard',
      host.createArgs[0]?.agentPreset === 'ptc', JSON.stringify(host.createArgs[0]))
    check('--preset 覆盖：卡上还是 standard（临时值不写回卡）',
      host.cardOf('c1')?.agentPreset === 'standard', JSON.stringify(host.cardOf('c1')))
  } finally {
    host.restore()
  }
}

// ————————————————————————————————————————————————
// 四、非法值：建会话之前就报错，不留野会话
// ————————————————————————————————————————————————
{
  const host = makeHost([{ id: 'c1', title: '传错的活', status: 'todo', prompt: '把这件事干完，干完写交接。' }])
  try {
    const r = await host.post({ cardId: 'c1', agentPreset: 'no-such-preset' })
    check('请求带非法预设：ok:false', r.data?.ok === false, JSON.stringify(r.data))
    const error = String(r.data?.error ?? '')
    check('请求带非法预设：错误说清是 --preset 传的', error.includes('--preset'), error)
    check('请求带非法预设：错误里没有说成「卡上的」', !error.includes('卡上的'), error)
    check('请求带非法预设：点名非法值本身', error.includes('no-such-preset'), error)
    check('请求带非法预设：列出可用清单',
      ['standard', 'ptc', 'minimal', 'cordis'].every((id) => error.includes(id)), error)
    check('请求带非法预设：一个会话都没建（calls.length === 0）',
      host.calls.length === 0, JSON.stringify(host.calls))
    check('请求带非法预设：卡留在 todo',
      host.cardOf('c1')?.status === 'todo', String(host.cardOf('c1')?.status))
  } finally {
    host.restore()
  }
}

// 卡上写了非法值：错误要说是「卡上的」，同样不建会话。
{
  const host = makeHost([{ id: 'c1', title: '卡上写错的活', status: 'todo', prompt: '把这件事干完，干完写交接。', agentPreset: 'no-such' }])
  try {
    const r = await host.post({ cardId: 'c1' })
    check('卡上非法预设：ok:false', r.data?.ok === false, JSON.stringify(r.data))
    const error = String(r.data?.error ?? '')
    check('卡上非法预设：错误说清是卡上的', error.includes('卡上的'), error)
    check('卡上非法预设：错误里没有说成「--preset」', !error.includes('--preset'), error)
    check('卡上非法预设：不建会话', host.calls.length === 0, JSON.stringify(host.calls))
  } finally {
    host.restore()
  }
}

// ————————————————————————————————————————————————
// 五、agentPresets 服务缺失：照常建会话，只在报告里提一句
// ————————————————————————————————————————————————
// 这条是「老宿主不能因此派不出去」的硬证明。卡上带着预设、宿主没这个服务，
// 派卡必须成功，且建会话时不带 agentPreset（带了也没人认）。
{
  const host = makeHost([{ id: 'c1', title: '老宿主上的活', status: 'todo', prompt: '把这件事干完，干完写交接。', agentPreset: 'cordis' }],
    { presets: null })
  try {
    const r = await host.post({ cardId: 'c1' })
    check('服务缺失：照样派卡成功', r.data?.ok === true, JSON.stringify(r.data))
    check('服务缺失：确实建了会话', host.calls.includes('create'), JSON.stringify(host.calls))
    check('服务缺失：create 实参里没带 agentPreset（没人认）',
      Object.prototype.hasOwnProperty.call(host.createArgs[0] ?? {}, 'agentPreset') === false,
      JSON.stringify(host.createArgs[0]))
    check('服务缺失：返回值里有一句提示（不挡派卡，但要看得见）',
      /agentPresets/.test(String(r.data?.agentPresetNote ?? '')), String(r.data?.agentPresetNote ?? ''))
    check('服务缺失：卡照常进 doing', host.cardOf('c1')?.status === 'doing',
      String(host.cardOf('c1')?.status))
  } finally {
    host.restore()
  }
}

// ————————————————————————————————————————————————
// 六、清单本身：order 排序 + broken 如实带出 + state 里也有一份
// ————————————————————————————————————————————————
{
  const host = makeHost([{ id: 'c1', title: '看清单的活', status: 'todo', prompt: '把这件事干完，干完写交接。' }])
  try {
    const st = await host.stateGet()
    const list = Array.isArray(st?.agentPresets) ? st.agentPresets : []
    check('state 带回 agentPresets 清单', list.length === 5, JSON.stringify(list.map((item) => item.id)))
    check('清单按 order 排（standard 在最前）',
      list[0]?.id === 'standard', JSON.stringify(list.map((item) => item.id)))
    check('broken 的项如实带 broken:true',
      list.find((item) => item.id === 'broken-one')?.broken === true,
      JSON.stringify(list.find((item) => item.id === 'broken-one')))
    check('没坏的项 broken 是 false（不是缺字段，前端好判）',
      list.filter((item) => item.id !== 'broken-one').every((item) => item.broken === false),
      JSON.stringify(list.map((item) => [item.id, item.broken])))
    check('state 没报预设错误', !st?.agentPresetsError, String(st?.agentPresetsError ?? ''))
  } finally {
    host.restore()
  }
}

// ————————————————————————————————————————————————
// 七、预览：只回卡上写的，不套默认、不校验
// ————————————————————————————————————————————————
{
  const host = makeHost([
    { id: 'c1', title: '写了预设的卡', status: 'todo', prompt: '干活。', agentPreset: 'cordis' },
    { id: 'c2', title: '没写预设的卡', status: 'todo', prompt: '干活。' },
    // 卡上写了一个清单里没有的值：预览要如实回显，让用户当场看出写错了；
    // 校验是 dispatch 的账（上面第四节已经验过了）。
    { id: 'c3', title: '预设写错的卡', status: 'todo', prompt: '干活。', agentPreset: 'no-such' },
  ])
  try {
    const p1 = await host.preview('c1')
    check("预览：卡上有预设 → 回 'cordis'", p1.data?.agentPreset === 'cordis',
      JSON.stringify(p1.data?.agentPreset))
    const p2 = await host.preview('c2')
    check('预览：卡上没预设 → 回空串（不替它挑默认）',
      p2.data?.agentPreset === '', JSON.stringify(p2.data?.agentPreset))
    const p3 = await host.preview('c3')
    check('预览：卡上写了非法值 → 照样回显原值',
      p3.data?.agentPreset === 'no-such', JSON.stringify(p3.data?.agentPreset))
    check('预览：不建会话（预览是只读的）', host.calls.length === 0, JSON.stringify(host.calls))
  } finally {
    host.restore()
  }
}

// ————————————————————————————————————————————————
// 八、存板不丢字段：面板发的卡里没带 agentPreset 时，卡上原有的必须留着
// ————————————————————————————————————————————————
// 走 POST /butler/api/board 存一次不带 agentPreset 的卡（老版本面板就是这样发的），
// 卡上原有的预设必须活下来——不然「预览里改个正文」会顺手把预设抹了。
// 这条不用 dispatch，因为问题出在写板那条路上，不是派卡那条路上。
{
  const host = makeHost([{ id: 'c1', title: '要保字段的活', status: 'todo', prompt: '把这件事干完，干完写交接。', agentPreset: 'ptc' }])
  try {
    const r = await host.postBoard({
      cards: [{ id: 'c1', title: '要保字段的活', status: 'todo', prompt: '新正文' }],
    })
    check('存板：回 ok:true', r.data?.ok === true, JSON.stringify(r.data))
    check('存板：新正文存进去了',
      host.cardOf('c1')?.prompt === '新正文', String(host.cardOf('c1')?.prompt))
    check('存板：卡上原有的 agentPreset 还在（没被没带它的 patch 抹掉）',
      host.cardOf('c1')?.agentPreset === 'ptc', JSON.stringify(host.cardOf('c1')))
  } finally {
    host.restore()
  }
}

finish()
checkRealBoardUnchanged(REAL_BOARD, check)
