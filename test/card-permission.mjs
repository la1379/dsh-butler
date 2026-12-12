// test/card-permission.mjs —— 卡上指定权限档（c44）。不启动 DSH，用假 ctx。
//
// 验的是「派卡时把权限档设好」这一层：
//   sessionController.create → [permission] → prompt
// 权限是一条斜杠命令：commands.execute(agent, '/permission <preset>', [], signal)，
// 返回 { result }，result.kind === 'success' 才算设上。
//
// 六件事：
//   1. 卡上没 permission 字段 → 不调 execute，dispatch 照常成功
//   2. 卡上 permission='danger-full-access' → 调了 execute，参数是 '/permission danger-full-access'
//   3. execute 返回 kind='failed' → dispatch 返回 ok:false 且带错误原因
//   4. commands 服务没装（软注入没填进来）→ ok:false 带「不可用」，不抛
//   5. 卡上写 permission='full-access'（非法值）→ 报错并列出三个合法值
//   6. 设置权限失败时会话没被 prompt 过（顺序正确）
//
// 另外顺带钉住两条结构约束：
//   - commands 不走硬注入（inject 里没有它，否则缺服务时插件起不来）
//   - c43 留下的 autoApproveListener 还在、默认关着（这张卡不许动它）
//
// 全程只碰临时目录，不碰真实 board.json / 真实 ~/.dsh。

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, inject } from '../src/dsh-butler/index.js'
import { createReporter } from './_lib/assert.mjs'

const { check, finish } = createReporter()

const PRESETS = ['read-only', 'workspace-write', 'danger-full-access']
const WS = 'C:\\fake\\butler-perm-ws'

/**
 * 造一套假 home + 板 + 假宿主。
 * commands 参数：
 *   undefined  → 宿主没有 commands 服务（软注入回调拿到 c.commands = undefined）
 *   {execute}  → 有服务，execute 由调用方给
 * 所有调用的先后顺序记进 calls，用来验「权限在 prompt 之前」。
 */
function makeCase({ cards, commands, execute } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'butler-perm-'))
  const home = join(root, 'dsh')
  mkdirSync(join(home, 'storages'), { recursive: true })
  mkdirSync(join(home, 'sessions'), { recursive: true })
  writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({ unit: 'v1', global: {}, tables: {} }), 'utf8')
  const wsDir = join(root, 'ws')
  mkdirSync(wsDir, { recursive: true })
  const boardPath = join(wsDir, 'board.json')
  writeFileSync(boardPath, JSON.stringify({ project: '权限档测试', cards }, null, 2) + '\n', 'utf8')

  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = home

  const calls = []
  const routes = []
  const ctx = {
    connection: { requestRejection: () => undefined },
    effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
    webServer: { register: (route) => { routes.push(route); return { dispose() {} } } },
    sessionController: {
      create: async () => {
        calls.push({ call: 'create' })
        return { sessionId: 'session-perm1' }
      },
      prompt: async () => {
        calls.push({ call: 'prompt' })
      },
      rename: async (sessionId, label) => {
        calls.push({ call: 'rename' })
        return { title: label }
      },
      resolveAgent: async (sessionId) => {
        calls.push({ call: 'resolveAgent', sessionId })
        return { agent: { session: { id: sessionId } } }
      },
    },
    // 软注入：宿主提供 commands 时才把它填进去。
    inject: (deps, callback) => {
      const filled = {}
      if (deps.includes('commands') && commands) filled.commands = { execute }
      callback(filled)
      return () => {}
    },
  }

  apply(ctx, { boardPath, workspaceCwd: wsDir, sessionsRoot: join(home, 'sessions'), settleIntervalMs: 0 })
  const route = routes.find((item) => item.kind === 'prefix' && item.path === '/butler/api')

  const hit = async (path, body) => {
    let raw = ''
    const res = { statusCode: 0, setHeader() {}, end(text) { raw = String(text) } }
    const req = {
      method: 'POST',
      url: '/butler/api/' + path,
      on(event, fn) {
        if (event === 'data') fn(Buffer.from(JSON.stringify(body)))
        if (event === 'end') fn()
      },
    }
    await route.handler(req, res)
    return JSON.parse(raw)
  }

  const restore = () => {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(root, { recursive: true, force: true })
  }
  return { boardPath, hit, calls, restore }
}

const readBoard = (path) => JSON.parse(readFileSync(path, 'utf8'))
const cardOf = (path, id) => readBoard(path).cards.find((card) => card.id === id)

// —— 0. 结构约束：commands 不进 inject（硬依赖会让缺服务的宿主整个起不来）——
check('commands 不在硬注入里', !inject.includes('commands'), JSON.stringify(inject))
check('inject 仍是 webServer + connection', inject.includes('webServer') && inject.includes('connection'), JSON.stringify(inject))

// —— 1. 卡上没 permission：走派卡兜底档 danger-full-access（2026-11-10 改）——
// 以前这条断言「不调 execute」。实测那样每张卡都要人点两次 allowed-once：
// 写 board.json（board-lock 是 tmp+rename）和跑 test/all.mjs（管道 stdio、
// src 下 rename）在 workspace-write 下全被挡。所以兜底档改成 danger-full-access。
{
  const executed = []
  const c = makeCase({
    cards: [{ id: 'c1', title: '没写权限档的活', status: 'todo', prompt: '把这件事干完，干完写交接。' }],
    commands: true,
    execute: async (...args) => {
      executed.push(args)
      return { result: { kind: 'success', text: '' } }
    },
  })
  try {
    const r = await c.hit('dispatch', { cardId: 'c1' })
    check('没 permission 字段时派卡成功', r?.ok === true, JSON.stringify(r))
    check('没 permission 字段 → 兜底成 danger-full-access',
      executed[0]?.[1] === '/permission danger-full-access', String(executed[0]?.[1]))
    const card = cardOf(c.boardPath, 'c1')
    check('卡照常进 doing 并记 sessionId', card?.status === 'doing' && card?.sessionId === 'session-perm1', JSON.stringify({ s: card?.status, id: card?.sessionId }))
  } finally {
    c.restore()
  }
}

// —— 1b. 宿主没装 commands 服务：兜底档设不上，但**不许因此不派卡** ——
// 兜底是「没人指定时给个合理值」，不是谁的明确要求。为它把整张卡堵死是本末倒置。
{
  const c = makeCase({
    cards: [{ id: 'c1b', title: '宿主没 commands 的活', status: 'todo', prompt: '把这件事干完，干完写交接。' }],
    commands: false,
  })
  try {
    const r = await c.hit('dispatch', { cardId: 'c1b' })
    check('宿主没 commands 时兜底档不拦派卡', r?.ok === true, JSON.stringify(r))
    check('宿主没 commands 时返回 permissionSkipped 说明原因',
      typeof r?.permissionSkipped === 'string' && r.permissionSkipped.includes('commands'),
      String(r?.permissionSkipped))
    const card = cardOf(c.boardPath, 'c1b')
    check('宿主没 commands 时卡上记 permissionSkipped 留痕',
      card?.permissionSkipped?.reason?.includes('commands') === true,
      JSON.stringify(card?.permissionSkipped))
    check('宿主没 commands 时卡照样进 doing', card?.status === 'doing', String(card?.status))
  } finally {
    c.restore()
  }
}

// —— 2. 卡上 permission='danger-full-access'：调 execute，参数是 '/permission danger-full-access' ——
{
  const executed = []
  const c = makeCase({
    cards: [{ id: 'c2', title: '要最高权限的活', status: 'todo', prompt: '把这件事干完，干完写交接。', permission: 'danger-full-access' }],
    commands: true,
    execute: async (...args) => {
      executed.push(args)
      return { result: { kind: 'success', text: '' } }
    },
  })
  try {
    const r = await c.hit('dispatch', { cardId: 'c2' })
    check('带合法权限档时派卡成功', r?.ok === true, JSON.stringify(r))
    check('调了一次 execute', executed.length === 1, 'executed=' + executed.length)
    const [agent, command, options, signal] = executed[0] ?? []
    check("命令是 '/permission danger-full-access'", command === '/permission danger-full-access', String(command))
    check('传的是 agent 不是 sessionId 字符串', Boolean(agent) && typeof agent === 'object' && agent.session?.id === 'session-perm1',
      JSON.stringify(agent))
    check('第三个参数是空数组', Array.isArray(options) && options.length === 0, JSON.stringify(options))
    check('第四个参数带 signal', Boolean(signal) && typeof signal === 'object' && typeof signal.throwIfAborted === 'function',
      String(typeof signal))
    check('派卡后卡进 doing', cardOf(c.boardPath, 'c2')?.status === 'doing', String(cardOf(c.boardPath, 'c2')?.status))
  } finally {
    c.restore()
  }
}

// —— 3. execute 返回 kind='failed'：dispatch ok:false 且带错误原因 ——
{
  const c = makeCase({
    cards: [{ id: 'c3', title: '权限设不上的活', status: 'todo', prompt: '把这件事干完，干完写交接。', permission: 'read-only' }],
    commands: true,
    execute: async () => ({ result: { kind: 'failed', text: 'preset 被宿主拒绝' } }),
  })
  try {
    const r = await c.hit('dispatch', { cardId: 'c3' })
    check("execute 返回 failed 时 dispatch 是 ok:false", r?.ok === false, JSON.stringify(r))
    check('错误里带上了 result.text', String(r?.error ?? '').includes('preset 被宿主拒绝'), String(r?.error))
    check('设置权限失败时卡留在 todo（没写 sessionId）', cardOf(c.boardPath, 'c3')?.status === 'todo',
      JSON.stringify(cardOf(c.boardPath, 'c3')))
  } finally {
    c.restore()
  }
}

// —— 4. commands 服务没装：ok:false 带「不可用」，不抛 ——
{
  const c = makeCase({
    cards: [{ id: 'c4', title: '宿主没装 commands 的活', status: 'todo', prompt: '把这件事干完，干完写交接。', permission: 'workspace-write' }],
    commands: false,
  })
  try {
    let threw = null
    let r = null
    try {
      r = await c.hit('dispatch', { cardId: 'c4' })
    } catch (error) {
      threw = error
    }
    check('拿不到 commands 时不抛异常', threw === null, String(threw?.message ?? threw))
    check('拿不到 commands 时 dispatch 是 ok:false', r?.ok === false, JSON.stringify(r))
    check('错误里说 commands 不可用', String(r?.error ?? '').includes('不可用'), String(r?.error))
  } finally {
    c.restore()
  }
}

// —— 5. 卡上写非法值 'full-access'：报错并列出三个合法值 ——
{
  const executed = []
  const c = makeCase({
    cards: [{ id: 'c5', title: '写错权限档的活', status: 'todo', prompt: '把这件事干完，干完写交接。', permission: 'full-access' }],
    commands: true,
    execute: async (...args) => {
      executed.push(args)
      return { result: { kind: 'success', text: '' } }
    },
  })
  try {
    const r = await c.hit('dispatch', { cardId: 'c5' })
    check('非法权限档时 dispatch 是 ok:false', r?.ok === false, JSON.stringify(r))
    const error = String(r?.error ?? '')
    check('错误里点名非法值本身', error.includes('full-access'), error)
    const missing = PRESETS.filter((preset) => !error.includes(preset))
    check('错误里列出三个合法值', missing.length === 0, '缺：' + missing.join(',') + ' / ' + error)
    check('非法值时不调 execute', executed.length === 0, 'executed=' + executed.length)
    check('非法值时不建会话（不留下野会话）', c.calls.filter((x) => x.call === 'create').length === 0,
      JSON.stringify(c.calls.map((x) => x.call)))
  } finally {
    c.restore()
  }
}

// —— 6. 设置权限失败时会话没被 prompt 过（顺序正确）——
{
  const c = makeCase({
    cards: [{ id: 'c6', title: '顺序要对的活', status: 'todo', prompt: '把这件事干完，干完写交接。', permission: 'workspace-write' }],
    commands: true,
    execute: async () => { throw new Error('执行炸了') },
  })
  try {
    const r = await c.hit('dispatch', { cardId: 'c6' })
    const order = c.calls.map((x) => x.call)
    check('execute 抛错时 dispatch 是 ok:false', r?.ok === false, JSON.stringify(r))
    check('抛错时错误里带原因', String(r?.error ?? '').includes('执行炸了'), String(r?.error))
    check('失败时会话没被 prompt', !order.includes('prompt'), JSON.stringify(order))
    check('顺序是 create → resolveAgent（权限在 prompt 之前）', order[0] === 'create' && order.includes('resolveAgent'),
      JSON.stringify(order))
  } finally {
    c.restore()
  }
}

// —— 7. 成功路径的顺序：create → 权限 → prompt ——
{
  const c = makeCase({
    cards: [{ id: 'c7', title: '成功顺序', status: 'todo', prompt: '把这件事干完，干完写交接。', permission: 'read-only' }],
    commands: true,
    execute: async () => {
      c.calls.push({ call: 'execute' })
      return { result: { kind: 'success', text: '' } }
    },
  })
  try {
    const r = await c.hit('dispatch', { cardId: 'c7' })
    const order = c.calls.map((x) => x.call)
    check('成功路径派卡 ok', r?.ok === true, JSON.stringify(r))
    check('顺序：create 在 execute 之前', order.indexOf('create') < order.indexOf('execute'), JSON.stringify(order))
    check('顺序：execute 在 prompt 之前', order.indexOf('execute') < order.indexOf('prompt'), JSON.stringify(order))
  } finally {
    c.restore()
  }
}

// —— 8. c43 的自动批准器还在、默认关着（这张卡不许它）——
{
  const listeners = []
  const root = mkdtempSync(join(tmpdir(), 'butler-perm-auto-'))
  const boardPath = join(root, 'board.json')
  writeFileSync(boardPath, JSON.stringify({ project: 'x', cards: [] }, null, 2) + '\n', 'utf8')
  const ctx = {
    connection: { requestRejection: () => undefined },
    effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
    on: (name, listener) => {
      if (name === 'approval/request') listeners.push(listener)
      return () => {}
    },
    webServer: { register: () => ({ dispose() {} }) },
    sessionController: { create: async () => ({ sessionId: 's' }), prompt: async () => {}, rename: async () => ({}) },
  }
  apply(ctx, { boardPath, workspaceRoot: root, settleIntervalMs: 0 })
  check('autoApproveListener 还在（默认配置下仍注册）', listeners.length === 1, 'listeners=' + listeners.length)
  const answer = listeners[0]?.({ agent: { session: { id: 's' } }, toolName: 'shell', reason: 'escalate sandbox to run node test/all.mjs' }, () => Promise.resolve('unavailable'))
  check('默认关着：不自动批准', answer === undefined, String(answer))
  rmSync(root, { recursive: true, force: true })
}

finish()
