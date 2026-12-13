// test/dispatch-model.mjs —— 派卡时的模型：看得见（state.dispatchModels）+ 单次可覆盖（--model）。
//
// 背景（2026-12-12 实账）：连派四张卡，四个会话全用了同一个模型，原因不是谁定的，
// 而是派卡时根本不传模型 → 继承宿主那一刻的默认值，插件既不知道也不显示。
// 用户拍板的方向是「可见 + 单次可覆盖」，不做「守则式锁死」：
//   1. 可见：state() 里回每张在跑的卡**上一次落盘**用的模型（projcache 的 lastUsed）
//   2. 单次可覆盖：`--model provider/model` 只对这一次派卡生效，不写回卡
//   3. 老宿主 / 拿不到清单：退回老行为（不带模型、不报错），跟 agentPreset 三层降级一个路子
//
// 验的要点：
//   · 合法值 → create 之后 selectModel 被调一次，参数对，顺序对
//   · 非法值（provider 不在清单 / model 不在清单 / 没有斜杠）→ **建会话之前**就拒绝
//   · 不传 → selectModel 一次都不调（老行为逐字节相同）
//   · llm 不可用 → 放行、不报错、返回值里说明
//   · 恢复全局默认：saveSelection 收到的是调 selectModel **之前**那个值
//   · state().dispatchModels 对「有 lastUsed / 没有 projcache / 坏 JSON」都稳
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

// 宿主 llm 服务的清单形状（照 asar 里 buildModelCatalog 的实调用：
// listProviders() → [{id,name}]，listModels(providerId) → [{id,...}]）。
const CATALOG = [
  {
    id: 'buddy',
    name: 'Buddy',
    models: [
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
      { id: 'glm-5.4', name: 'GLM 5.4' },
    ],
  },
  {
    id: 'llamacpp',
    name: 'llama.cpp',
    models: [{ id: 'qwen3-8b', name: 'Qwen3 8B' }],
  },
]

// 派卡前用户全局默认模型长这样。恢复全局默认那条断言比对的就是它。
const DEFAULT_SELECTION = { provider: 'buddy', model: 'glm-5.4', reasoningEffort: 'high' }

/**
 * 搭一个假宿主：真插件 apply 起来，sessionController / agentDefaultModel / llm 都换成
 * 会记账的桩，把**实参原文**和**调用顺序**都留下来。
 *
 * options.llm === null → 宿主没有 llm 服务（老宿主那条路）
 * options.selectThrows → selectModel 抛错（模型实际换不上）
 * options.saveThrows → saveSelection 抛错（全局默认还原失败）
 */
function makeHost(cards, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'butler-model-'))
  const home = join(root, 'dsh')
  mkdirSync(join(home, 'storages'), { recursive: true })
  mkdirSync(join(home, 'sessions'), { recursive: true })
  writeFileSync(join(home, 'storages', 'workspace.json'),
    JSON.stringify({ unit: 'v1', global: {}, tables: {} }), 'utf8')
  const projDir = join(home, 'storages', 'session_projcache', 'sessions')
  mkdirSync(projDir, { recursive: true })
  const wsDir = join(root, 'ws')
  mkdirSync(wsDir, { recursive: true })
  const boardPath = join(wsDir, 'board.json')
  writeFileSync(boardPath, JSON.stringify({ project: '模型测试', cards }, null, 2) + '\n', 'utf8')
  const token = 'test-token-model'
  writeFileSync(join(wsDir, '.butler-token'), token, 'utf8')

  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = home

  // calls 记的是**顺序**（create / selectModel / saveSelection / prompt 谁先谁后），
  // 顺序错了功能就是坏的，光数个数看不出来。
  const calls = []
  const createArgs = []
  const selectArgs = []
  const savedSelections = []
  const routes = []

  const llmService = options.llm === null ? null : {
    listProviders: async () => {
      if (options.catalogThrows) throw new Error('清单读不出来')
      return CATALOG.map((item) => ({ id: item.id, name: item.name }))
    },
    listModels: async (providerId) => {
      const found = CATALOG.find((item) => item.id === providerId)
      return (found?.models ?? []).map((item) => ({ ...item }))
    },
  }

  const ctx = {
    connection: { requestRejection: () => undefined },
    effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
    webServer: { register: (route) => { routes.push(route); return { dispose() {} } } },
    sessionController: {
      create: async (arg) => {
        calls.push('create')
        createArgs.push(arg ?? {})
        return { sessionId: 'session-model1', agentPreset: arg?.agentPreset }
      },
      selectModel: async (arg) => {
        calls.push('selectModel')
        selectArgs.push(arg ?? {})
        if (options.selectThrows) throw new Error('session/model-unavailable')
        return { selected: { provider: arg?.provider, model: arg?.model } }
      },
      prompt: async () => { calls.push('prompt') },
      rename: async (sessionId, label) => ({ title: label }),
      resolveAgent: async (sessionId) => ({ agent: { session: { id: sessionId } } }),
    },
    agentDefaultModel: {
      currentSelection: () => ({ ...(options.defaults ?? DEFAULT_SELECTION) }),
      saveSelection: async (selection) => {
        calls.push('saveSelection')
        savedSelections.push(selection ? { ...selection } : selection)
        if (options.saveThrows) throw new Error('saveSelection failed')
      },
    },
    inject: (deps, callback) => {
      const filled = {}
      if (deps.includes('commands')) {
        filled.commands = { execute: async () => ({ result: { kind: 'success', text: '' } }) }
      }
      if (deps.includes('agentPresets')) {
        filled.agentPresets = { list: async () => [{ id: 'standard', name: '标准', order: 10 }] }
      }
      if (llmService && deps.includes('llm')) filled.llm = llmService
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
  const stateGet = async () => {
    let raw = ''
    const res = { statusCode: 0, setHeader() {}, end(text) { raw = String(text) } }
    const req = { method: 'GET', url: API + '/state', socket: { remoteAddress: '127.0.0.1' }, headers: {}, on() {} }
    await apiRoute.handler(req, res)
    try { return JSON.parse(raw) } catch { return null }
  }
  const cardOf = (id) => JSON.parse(readFileSync(boardPath, 'utf8')).cards.find((item) => item.id === id)

  // 往临时家里的 projcache 写一条「这个会话上次用的模型」。
  const writeProjCache = (sessionId, selection, name) => {
    const body = {
      record: {
        rows: {
          modelSelection: { ver: 2, seq: 3, val: { lastUsed: selection, pending: null } },
        },
      },
    }
    writeFileSync(join(projDir, (name ?? 'session-' + sessionId) + '.json'), JSON.stringify(body), 'utf8')
  }

  const restore = () => {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(root, { recursive: true, force: true })
  }
  return {
    post, stateGet, cardOf, writeProjCache, restore,
    calls, createArgs, selectArgs, savedSelections, projDir,
  }
}

const SIMPLE_CARD = { id: 'c1', title: '干活的卡', status: 'todo', prompt: '把这件事干完，干完写交接。' }

// ————————————————————————————————————————————————
// 一、合法 --model：create 之后 selectModel 被调一次，参数对，顺序对
// ————————————————————————————————————————————————
{
  const host = makeHost([{ ...SIMPLE_CARD }])
  try {
    const r = await host.post({ cardId: 'c1', model: 'buddy/glm-5.4' })
    check('合法 --model：派卡成功', r.data?.ok === true, JSON.stringify(r.data))
    check('合法 --model：selectModel 只调了一次', host.selectArgs.length === 1,
      JSON.stringify(host.calls))
    const sel = host.selectArgs[0] ?? {}
    check('合法 --model：selectModel 收到 sessionId', sel.sessionId === 'session-model1',
      JSON.stringify(sel))
    check('合法 --model：selectModel 收到 provider=buddy', sel.provider === 'buddy', JSON.stringify(sel))
    check('合法 --model：selectModel 收到 model=glm-5.4', sel.model === 'glm-5.4', JSON.stringify(sel))
    check('合法 --model：调用顺序是 create → selectModel → saveSelection → prompt',
      host.calls.join(',') === 'create,selectModel,saveSelection,prompt', host.calls.join(','))
    check('合法 --model：返回值里带上了真正换上去的模型',
      r.data?.model === 'buddy/glm-5.4', JSON.stringify(r.data?.model))
    check('合法 --model：没有「没生效」的提示', !r.data?.modelNote, String(r.data?.modelNote ?? ''))
    check('合法 --model：模型**不写回卡**（卡上一个 model 键都没有）',
      host.cardOf('c1')?.model === undefined, JSON.stringify(host.cardOf('c1')))
    check('合法 --model：卡照常进 doing', host.cardOf('c1')?.status === 'doing',
      String(host.cardOf('c1')?.status))
  } finally {
    host.restore()
  }
}

// 模型 id 里带斜杠（网关转发的写法）：按第一个斜杠切，后面的整段算模型名。
// 这条单独搭一个宿主，因为清单里得有一个带斜杠的模型 id，而 CATALOG 是共用的。
{
  const root = mkdtempSync(join(tmpdir(), 'butler-model-slash-'))
  const home = join(root, 'dsh')
  mkdirSync(join(home, 'storages'), { recursive: true })
  mkdirSync(join(home, 'sessions'), { recursive: true })
  writeFileSync(join(home, 'storages', 'workspace.json'),
    JSON.stringify({ unit: 'v1', global: {}, tables: {} }), 'utf8')
  const wsDir = join(root, 'ws')
  mkdirSync(wsDir, { recursive: true })
  const boardPath = join(wsDir, 'board.json')
  writeFileSync(boardPath, JSON.stringify({ project: '斜杠 id', cards: [{ ...SIMPLE_CARD }] }, null, 2), 'utf8')
  const token = 'test-token-slash'
  writeFileSync(join(wsDir, '.butler-token'), token, 'utf8')
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const selectArgs = []
  const routes = []
  const ctx = {
    connection: { requestRejection: () => undefined },
    effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
    webServer: { register: (route) => { routes.push(route); return { dispose() {} } } },
    sessionController: {
      create: async () => ({ sessionId: 'session-slash1' }),
      selectModel: async (arg) => { selectArgs.push(arg ?? {}); return { selected: {} } },
      prompt: async () => {},
      rename: async (sessionId, label) => ({ title: label }),
      resolveAgent: async (sessionId) => ({ agent: { session: { id: sessionId } } }),
    },
    agentDefaultModel: {
      currentSelection: () => ({ ...DEFAULT_SELECTION }),
      saveSelection: async () => {},
    },
    inject: (deps, callback) => {
      const filled = {}
      if (deps.includes('commands')) {
        filled.commands = { execute: async () => ({ result: { kind: 'success', text: '' } }) }
      }
      if (deps.includes('llm')) {
        filled.llm = {
          listProviders: async () => [{ id: 'gateway', name: 'Gateway' }],
          listModels: async () => [{ id: 'anthropic/claude-x', name: 'Claude X' }],
        }
      }
      callback(filled)
      return () => {}
    },
  }
  apply(ctx, {
    boardPath, workspaceCwd: wsDir, sessionsRoot: join(home, 'sessions'),
    settleIntervalMs: 0, dispatchDefaultPermission: 'danger-full-access',
  })
  const localRoute = routes.find((item) => item.kind === 'prefix' && item.path === LOCAL_DISPATCH)
  try {
    let raw = ''
    const res = { statusCode: 0, setHeader() {}, end(text) { raw = String(text) } }
    const req = {
      method: 'POST',
      url: LOCAL_DISPATCH,
      socket: { remoteAddress: '127.0.0.1' },
      headers: { 'x-butler-token': token },
      on(event, fn) {
        if (event === 'data') fn(Buffer.from(JSON.stringify({ cardId: 'c1', model: 'gateway/anthropic/claude-x' })))
        if (event === 'end') fn()
      },
    }
    await localRoute.handler(req, res)
    const data = JSON.parse(raw)
    check('模型 id 带斜杠：派卡成功', data?.ok === true, JSON.stringify(data))
    check('模型 id 带斜杠：只按第一个斜杠切，后面整段算模型名',
      selectArgs[0]?.provider === 'gateway' && selectArgs[0]?.model === 'anthropic/claude-x',
      JSON.stringify(selectArgs[0]))
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(root, { recursive: true, force: true })
  }
}

// ————————————————————————————————————————————————
// 二、非法值：**建会话之前**就拒绝，一个会话都不造
// ————————————————————————————————————————————————
{
  const host = makeHost([{ ...SIMPLE_CARD }])
  try {
    const r = await host.post({ cardId: 'c1', model: 'no-such-provider/glm-5.4' })
    check('provider 不在清单：ok:false', r.data?.ok === false, JSON.stringify(r.data))
    const error = String(r.data?.error ?? '')
    check('provider 不在清单：错误点名 --model', error.includes('--model'), error)
    check('provider 不在清单：点名非法 provider', error.includes('no-such-provider'), error)
    check('provider 不在清单：列出可用 provider',
      error.includes('buddy') && error.includes('llamacpp'), error)
    check('provider 不在清单：一个会话都没建（calls.length === 0）',
      host.calls.length === 0, JSON.stringify(host.calls))
    check('provider 不在清单：selectModel 也没被调', host.selectArgs.length === 0,
      JSON.stringify(host.selectArgs))
    check('provider 不在清单：卡留在 todo', host.cardOf('c1')?.status === 'todo',
      String(host.cardOf('c1')?.status))
  } finally {
    host.restore()
  }
}
{
  const host = makeHost([{ ...SIMPLE_CARD }])
  try {
    const r = await host.post({ cardId: 'c1', model: 'buddy/no-such-model' })
    check('model 不在清单：ok:false', r.data?.ok === false, JSON.stringify(r.data))
    const error = String(r.data?.error ?? '')
    check('model 不在清单：点名非法 model', error.includes('no-such-model'), error)
    check('model 不在清单：列出这个 provider 下可用的模型',
      error.includes('deepseek-v4.1-flash') && error.includes('glm-5.4'), error)
    check('model 不在清单：一个会话都没建', host.calls.length === 0, JSON.stringify(host.calls))
  } finally {
    host.restore()
  }
}
{
  const host = makeHost([{ ...SIMPLE_CARD }])
  try {
    const r = await host.post({ cardId: 'c1', model: 'glm-5.4' })
    check('没有斜杠：ok:false', r.data?.ok === false, JSON.stringify(r.data))
    check('没有斜杠：错误里说清要写成 provider/model',
      /provider\/model/.test(String(r.data?.error ?? '')), String(r.data?.error ?? ''))
    check('没有斜杠：一个会话都没建', host.calls.length === 0, JSON.stringify(host.calls))
  } finally {
    host.restore()
  }
}
{
  const host = makeHost([{ ...SIMPLE_CARD }])
  try {
    const r = await host.post({ cardId: 'c1', model: '/glm-5.4' })
    check('斜杠在开头：ok:false（不许把空 provider 当合法）',
      r.data?.ok === false, JSON.stringify(r.data))
    check('斜杠在开头：一个会话都没建', host.calls.length === 0, JSON.stringify(host.calls))
  } finally {
    host.restore()
  }
}

// ————————————————————————————————————————————————
// 三、不传 --model：老行为逐字节相同（selectModel / saveSelection 一次都不调）
// ————————————————————————————————————————————————
{
  const host = makeHost([{ ...SIMPLE_CARD }])
  try {
    const r = await host.post({ cardId: 'c1' })
    check('不传 model：派卡成功', r.data?.ok === true, JSON.stringify(r.data))
    check('不传 model：selectModel 一次都没调', host.selectArgs.length === 0,
      JSON.stringify(host.calls))
    check('不传 model：saveSelection 一次都没调（没动用户的全局默认）',
      host.savedSelections.length === 0, JSON.stringify(host.calls))
    check('不传 model：调用顺序还是 create → prompt',
      host.calls.join(',') === 'create,prompt', host.calls.join(','))
    const arg = host.createArgs[0] ?? {}
    check('不传 model：create 实参里没有 model/provider 键',
      !Object.prototype.hasOwnProperty.call(arg, 'model')
      && !Object.prototype.hasOwnProperty.call(arg, 'provider'), JSON.stringify(arg))
    check('不传 model：返回值 model 是 null', r.data?.model === null,
      JSON.stringify(r.data?.model))
    check('不传 model：没有 modelNote', !r.data?.modelNote, String(r.data?.modelNote ?? ''))
  } finally {
    host.restore()
  }
}

// ————————————————————————————————————————————————
// 四、llm 服务不可用 / 清单读不出来：放行、不带模型、返回值里说明
// ————————————————————————————————————————————————
{
  const host = makeHost([{ ...SIMPLE_CARD }], { llm: null })
  try {
    const r = await host.post({ cardId: 'c1', model: 'buddy/glm-5.4' })
    check('llm 不可用：照样派卡成功（不能因此派不出去）', r.data?.ok === true,
      JSON.stringify(r.data))
    check('llm 不可用：确实建了会话', host.calls.includes('create'), JSON.stringify(host.calls))
    check('llm 不可用：selectModel 没被调', host.selectArgs.length === 0,
      JSON.stringify(host.selectArgs))
    check('llm 不可用：返回值 model 是 null', r.data?.model === null, JSON.stringify(r.data?.model))
    check('llm 不可用：返回值里有一句说明（哪一步没做成）',
      /llm/.test(String(r.data?.modelNote ?? '')), String(r.data?.modelNote ?? ''))
    check('llm 不可用：卡照常进 doing', host.cardOf('c1')?.status === 'doing',
      String(host.cardOf('c1')?.status))
  } finally {
    host.restore()
  }
}
{
  const host = makeHost([{ ...SIMPLE_CARD }], { catalogThrows: true })
  try {
    const r = await host.post({ cardId: 'c1', model: 'buddy/glm-5.4' })
    check('清单读取抛错：照样派卡成功', r.data?.ok === true, JSON.stringify(r.data))
    check('清单读取抛错：model 是 null', r.data?.model === null, JSON.stringify(r.data?.model))
    check('清单读取抛错：modelNote 说清是读清单失败',
      /清单/.test(String(r.data?.modelNote ?? '')), String(r.data?.modelNote ?? ''))
  } finally {
    host.restore()
  }
}

// ————————————————————————————————————————————————
// 五、恢复全局默认：saveSelection 收到的是调 selectModel **之前**那个值
// ————————————————————————————————————————————————
// 宿主那版 selectModel 末尾会 `agentDefaultModel.saveSelection(selected)`，
// 顺手把用户全局默认模型也改掉。用户切模型时被插件悄悄改设置，比模型漂移更难受。
{
  const host = makeHost([{ ...SIMPLE_CARD }], {
    defaults: { provider: 'buddy', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' },
  })
  try {
    const r = await host.post({ cardId: 'c1', model: 'llamacpp/qwen3-8b' })
    check('恢复默认：派卡成功', r.data?.ok === true, JSON.stringify(r.data))
    check('恢复默认：saveSelection 调了一次', host.savedSelections.length === 1,
      JSON.stringify(host.savedSelections))
    const saved = host.savedSelections[0] ?? {}
    check('恢复默认：写回的是派卡前的 provider', saved.provider === 'buddy', JSON.stringify(saved))
    check('恢复默认：写回的是派卡前的 model',
      saved.model === 'deepseek-v4.1-flash', JSON.stringify(saved))
    check('恢复默认：写回的是派卡前的 reasoningEffort',
      saved.reasoningEffort === 'high', JSON.stringify(saved))
    check('恢复默认：写回的不是这次派卡选的 llamacpp',
      saved.provider !== 'llamacpp', JSON.stringify(saved))
    check('恢复默认：sessionId 上的选择确实是 llamacpp（两者不能混）',
      host.selectArgs[0]?.provider === 'llamacpp' && host.selectArgs[0]?.model === 'qwen3-8b',
      JSON.stringify(host.selectArgs[0]))
    check('恢复默认：saveSelection 在 selectModel 之后、prompt 之前',
      host.calls.join(',') === 'create,selectModel,saveSelection,prompt', host.calls.join(','))
  } finally {
    host.restore()
  }
}

// selectModel 失败：不要装没事继续派（工人会用不是我要的模型干活），但 sessionId 要带回去。
{
  const host = makeHost([{ ...SIMPLE_CARD }], { selectThrows: true })
  try {
    const r = await host.post({ cardId: 'c1', model: 'buddy/glm-5.4' })
    check('换模型失败：ok:false', r.data?.ok === false, JSON.stringify(r.data))
    check('换模型失败：不往下发 prompt', !host.calls.includes('prompt'), JSON.stringify(host.calls))
    check('换模型失败：错误里说清是换模型失败',
      /换模型失败/.test(String(r.data?.error ?? '')), String(r.data?.error ?? ''))
    check('换模型失败：把 sessionId 带回来（好去收尸）',
      r.data?.sessionId === 'session-model1', JSON.stringify(r.data?.sessionId))
  } finally {
    host.restore()
  }
}

// 写回全局默认失败：不能静默，要 warn 一行，但派卡本身照常成功。
{
  const warnings = []
  const prevWarn = console.warn
  console.warn = (...args) => { warnings.push(args.map((item) => String(item)).join(' ')) }
  const host = makeHost([{ ...SIMPLE_CARD }], { saveThrows: true })
  try {
    const r = await host.post({ cardId: 'c1', model: 'buddy/glm-5.4' })
    check('还原失败：派卡照样成功（会话已经在跑了，不能因为设置没还原就报失败）',
      r.data?.ok === true, JSON.stringify(r.data))
    check('还原失败：warn 了一行（不许静默改用户的全局设置）',
      warnings.some((line) => /全局默认模型/.test(line)), JSON.stringify(warnings))
    check('还原失败：warn 里点名了要还原成什么',
      warnings.some((line) => /buddy/.test(line) && /glm-5.4|deepseek/.test(line)),
      JSON.stringify(warnings))
  } finally {
    console.warn = prevWarn
    host.restore()
  }
}

// ————————————————————————————————————————————————
// 六、state()：模型清单 + 每张在跑的卡上次用的模型
// ————————————————————————————————————————————————
{
  const host = makeHost([{ ...SIMPLE_CARD }])
  try {
    const st = await host.stateGet()
    const list = Array.isArray(st?.modelCatalog) ? st.modelCatalog : []
    check('state 带回 modelCatalog', list.length === 2, JSON.stringify(list.map((item) => item.id)))
    check('清单第一项是 buddy 且带模型名',
      list[0]?.id === 'buddy' && list[0]?.models?.length === 2, JSON.stringify(list[0]))
    check('清单里的模型有 id 和 name',
      list[0]?.models?.[0]?.id === 'deepseek-v4.1-flash'
      && list[0]?.models?.[0]?.name === 'DeepSeek V4.1 Flash', JSON.stringify(list[0]?.models?.[0]))
    check('state 没报模型清单错误', !st?.modelCatalogError, String(st?.modelCatalogError ?? ''))
  } finally {
    host.restore()
  }
}
{
  const host = makeHost([{ ...SIMPLE_CARD }], { llm: null })
  try {
    const st = await host.stateGet()
    check('llm 不可用时 state 里 modelCatalog 是空数组',
      Array.isArray(st?.modelCatalog) && st.modelCatalog.length === 0,
      JSON.stringify(st?.modelCatalog))
    check('llm 不可用时 state 里 modelCatalogError 有内容（面板据此置灰）',
      /llm/.test(String(st?.modelCatalogError ?? '')), String(st?.modelCatalogError ?? ''))
  } finally {
    host.restore()
  }
}

// dispatchModels：有 lastUsed → 报出来；没 projcache / 坏 JSON → 不给键，也不抛
{
  const host = makeHost([
    { id: 'c1', title: '在跑的', status: 'doing', sessionId: 'aaaaaaaa-1111', prompt: '干活。' },
    { id: 'c2', title: '待验收的', status: 'review', sessionId: 'bbbbbbbb-2222', prompt: '干活。' },
    { id: 'c3', title: '还没派的', status: 'todo', prompt: '干活。' },
    { id: 'c4', title: '没缓存的', status: 'doing', sessionId: 'cccccccc-3333', prompt: '干活。' },
    { id: 'c5', title: '缓存坏了的', status: 'doing', sessionId: 'dddddddd-4444', prompt: '干活。' },
  ])
  try {
    host.writeProjCache('aaaaaaaa-1111', { provider: 'buddy', model: 'glm-5.4', reasoningEffort: 'high' })
    host.writeProjCache('bbbbbbbb-2222', { provider: 'llamacpp', model: 'qwen3-8b' }, 'bbbbbbbb-2222')
    writeFileSync(join(host.projDir, 'session-dddddddd-4444.json'), '{ 这不是 JSON', 'utf8')
    const st = await host.stateGet()
    const models = st?.dispatchModels ?? {}
    check('dispatchModels：有 lastUsed 的卡报出模型',
      models.c1?.provider === 'buddy' && models.c1?.model === 'glm-5.4', JSON.stringify(models.c1))
    check('dispatchModels：reasoningEffort 一起带出来（没有就是空串）',
      models.c1?.reasoningEffort === 'high', JSON.stringify(models.c1))
    check('dispatchModels：裸 uuid 命名的缓存文件也认',
      models.c2?.provider === 'llamacpp' && models.c2?.model === 'qwen3-8b', JSON.stringify(models.c2))
    check('dispatchModels：没 sessionId 的卡不在结果里', !('c3' in models), JSON.stringify(Object.keys(models)))
    check('dispatchModels：没有 projcache 的卡不给键（不许猜）', !('c4' in models),
      JSON.stringify(Object.keys(models)))
    check('dispatchModels：坏 JSON 不抛、也不给键', !('c5' in models), JSON.stringify(Object.keys(models)))
    check('dispatchModels：state 整体还是 ok:true（读不到模型不能让面板挂）',
      st?.ok === true, JSON.stringify(st?.error))
  } finally {
    host.restore()
  }
}

finish()
checkRealBoardUnchanged(REAL_BOARD, check)
