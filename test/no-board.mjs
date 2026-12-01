// 无板工作区的离线测试：ws 指向一个存在但没有 board.json 的目录时，
// 管家必须认这个工作区、按空白板显示，而不是回落 config 的静态默认板。
// 全在临时目录里跑，不碰真实工作区、不联网、不写真实 board.json。
//
// 背景（t6）：老逻辑「目录里已经有 board.json 才切过去」，结果 11 个工作区里
// 9 个没建板的在里面全显示默认工作区的卡。现在改成「目录在就认」，没板当空白板。
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, blankBoard, resolveBoardForReq } from '../src/dsh-butler/index.js'

const failures = []
const check = (label, ok, extra = '') => {
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + (extra ? '  ' + extra : ''))
  if (!ok) failures.push(label)
}

const REAL_BOARD = new URL('../board.json', import.meta.url)
const realHash = createHash('sha256').update(readFileSync(REAL_BOARD)).digest('hex')

/** 造一个沙盒：默认板目录 + 一个空的「无板工作区」+ 假 sessions 根 */
function makeSandbox() {
  const box = mkdtempSync(join(tmpdir(), 'butler-noboard-'))
  const defaultDir = join(box, 'default-ws')
  const emptyWs = join(box, 'empty-ws')
  const sessionsRoot = join(box, 'sessions')
  mkdirSync(defaultDir, { recursive: true })
  mkdirSync(emptyWs, { recursive: true })
  mkdirSync(sessionsRoot, { recursive: true })
  const defaultBoard = join(defaultDir, 'board.json')
  writeFileSync(
    defaultBoard,
    JSON.stringify({
      project: '默认板',
      mainline: '默认主线',
      // 故意留一个老的 phases 字段：旧板还没清字段，读路径必须照样工作。
      phases: [],
      cards: [{ id: 'c1', title: '默认板里的卡', status: 'todo' }],
      proposals: [],
    }, null, 2) + '\n',
    'utf8',
  )
  return {
    box,
    defaultDir,
    defaultBoard,
    emptyWs,
    sessionsRoot,
    cleanup: () => rmSync(box, { recursive: true, force: true }),
  }
}

const reqWithWs = (ws) => ({ method: 'GET', url: '/butler/api/state?ws=' + encodeURIComponent(ws) })

/** 起一次宿主，返回 { routes, hit } */
function startHost(sandbox, extraConfig = {}) {
  const routes = []
  const fakeController = {
    create: async () => ({ sessionId: 'session-should-not-happen' }),
    prompt: async () => undefined,
    rename: async () => ({ title: '' }),
  }
  const ctx = {
    connection: { requestRejection: () => undefined },
    effect: (fn) => fn(),
    webServer: { register: (route) => { routes.push(route); return { dispose() {} } } },
    get: (name) => (name === 'sessionController' ? fakeController : undefined),
  }
  apply(ctx, {
    boardPath: sandbox.defaultBoard,
    workspaceCwd: sandbox.defaultDir,
    sessionsRoot: sandbox.sessionsRoot,
    ...extraConfig,
  })

  const routeFor = (pathname) => routes
    .filter((route) => (route.kind === 'exact' ? pathname === route.path : pathname.startsWith(route.path)))
    .sort((a, b) => b.path.length - a.path.length)[0]

  async function hit(pathname, init = {}) {
    const route = routeFor(pathname)
    if (!route) return { status: 404, data: null }
    let raw = ''
    let status = 0
    const res = { statusCode: 0, setHeader() {}, end(body) { raw = String(body); status = this.statusCode } }
    const req = {
      method: init.method ?? 'GET',
      url: pathname,
      socket: { remoteAddress: '127.0.0.1' },
      headers: init.headers ?? {},
      on(event, fn) {
        if (init.body && event === 'data') fn(Buffer.from(JSON.stringify(init.body)))
        if (event === 'end') fn()
      },
    }
    await route.handler(req, res)
    let data = null
    try { data = JSON.parse(raw) } catch { /* html */ }
    return { status, data }
  }
  return { routes, hit }
}

// —— 1. resolveBoardForReq：空目录也算数，板路径指它自己的 board.json ——
{
  const box = makeSandbox()
  try {
    const got = resolveBoardForReq(reqWithWs(box.emptyWs), { boardPath: box.defaultBoard })
    check('无板工作区被认下来（ws 非空）', got.ws === box.emptyWs, 'ws=' + JSON.stringify(got.ws))
    check('boardPath 指向该工作区下的 board.json', got.boardPath === join(box.emptyWs, 'board.json'), got.boardPath)
    check('boardPath 不是 config 的默认板', got.boardPath !== box.defaultBoard, got.boardPath)
    check('workspaceCwd 跟着 ws 走', got.workspaceCwd === box.emptyWs, got.workspaceCwd)
    check('读操作没在那个目录里建 board.json', !existsSync(join(box.emptyWs, 'board.json')))
  } finally {
    box.cleanup()
  }
}

// —— 2. 有板的工作区照旧认自己的板（别把老行为改坏）——
{
  const box = makeSandbox()
  try {
    const got = resolveBoardForReq(reqWithWs(box.defaultDir), { boardPath: join(box.box, 'nope.json') })
    check('有板工作区认自己的板', got.boardPath === box.defaultBoard, got.boardPath)
  } finally {
    box.cleanup()
  }
}

// —— 3. state 路由打无板工作区：ok=true、空白板、不 500 ——
{
  const box = makeSandbox()
  try {
    const host = startHost(box)
    const r = await host.hit('/butler/api/state?ws=' + encodeURIComponent(box.emptyWs))
    check('state 不是 500', r.status !== 500, 'status=' + r.status)
    check('state 返回 ok=true', r.data?.ok === true, JSON.stringify(r.data?.error ?? r.data?.ok))
    check('board 是空白结构', JSON.stringify(Object.keys(r.data?.board ?? {}).sort()) ===
      JSON.stringify(['cards', 'mainline', 'project', 'proposals']),
      JSON.stringify(Object.keys(r.data?.board ?? {})))
    check('cards 是空数组', Array.isArray(r.data?.board?.cards) && r.data.board.cards.length === 0,
      JSON.stringify(r.data?.board?.cards))
    check('proposals 是空数组', Array.isArray(r.data?.board?.proposals) && r.data.board.proposals.length === 0,
      JSON.stringify(r.data?.board?.proposals))
    check('boardPath 报的是该工作区的板', r.data?.boardPath === join(box.emptyWs, 'board.json'), r.data?.boardPath)
    check('workspaceCwd 报的是该工作区', r.data?.workspaceCwd === box.emptyWs, r.data?.workspaceCwd)
    check('没混进默认板的卡', !JSON.stringify(r.data?.board ?? {}).includes('默认板里的卡'))
    check('missing 标记为真', r.data?.missing === true, String(r.data?.missing))
    check('state 没建 board.json', !existsSync(join(box.emptyWs, 'board.json')))
    check('state 也没建 session-titles.json', !existsSync(join(box.emptyWs, 'session-titles.json')))
    check('state 也没建 session-compaction.json', !existsSync(join(box.emptyWs, 'session-compaction.json')))
    check('空目录里一个文件都没多出来', readdirSync(box.emptyWs).length === 0, readdirSync(box.emptyWs).join(','))
  } finally {
    box.cleanup()
  }
}

// —— 4. 反复读也不建板（幂等）——
{
  const box = makeSandbox()
  try {
    const host = startHost(box)
    for (let i = 0; i < 3; i += 1) {
      await host.hit('/butler/api/state?ws=' + encodeURIComponent(box.emptyWs))
    }
    check('连读 3 次仍无 board.json', !existsSync(join(box.emptyWs, 'board.json')))
  } finally {
    box.cleanup()
  }
}

// —— 4b. 标题上报也不在无板目录落盘（存内存），且不影响默认板 ——
{
  const box = makeSandbox()
  try {
    const host = startHost(box)
    const r = await host.hit('/butler/api/titles?ws=' + encodeURIComponent(box.emptyWs), {
      method: 'POST',
      body: { titles: { 'session-xyz': '路过工作区的标题' } },
    })
    check('无板工作区 titles 仍返回 ok', r.data?.ok === true, JSON.stringify(r.data))
    check('titles 报了 1 条变更', r.data?.changed === 1, JSON.stringify(r.data))
    check('titles 没在无板目录建 titles.json', !existsSync(join(box.emptyWs, 'titles.json')))
    check('titles 之后目录还是空的', readdirSync(box.emptyWs).length === 0, readdirSync(box.emptyWs).join(','))
  } finally {
    box.cleanup()
  }
}

// —— 5. 写侧才落盘：POST board 才生成 board.json ——
{
  const box = makeSandbox()
  try {
    const host = startHost(box)
    const url = '/butler/api/board?ws=' + encodeURIComponent(box.emptyWs)
    const r = await host.hit(url, {
      method: 'POST',
      body: { project: '新建的板', cards: [{ id: 'c1', title: '第一张卡', status: 'todo' }] },
    })
    check('写板返回 ok', r.data?.ok === true, JSON.stringify(r.data))
    check('写板之后 board.json 出现了', existsSync(join(box.emptyWs, 'board.json')))
    const written = JSON.parse(readFileSync(join(box.emptyWs, 'board.json'), 'utf8'))
    check('写进去的卡对得上', written?.cards?.[0]?.title === '第一张卡', JSON.stringify(written?.cards))
    check('写板补了 mainline 空字段', written?.mainline === '', JSON.stringify(written))
    check('写板不再补 phases（阶段已删）', written?.phases === undefined, JSON.stringify(Object.keys(written ?? {})))
  } finally {
    box.cleanup()
  }
}

// —— 6. 无板工作区派卡：明确报错，不建板、不建会话 ——
{
  const box = makeSandbox()
  try {
    const host = startHost(box)
    const r = await host.hit('/butler/api/dispatch?ws=' + encodeURIComponent(box.emptyWs), {
      method: 'POST',
      body: { cardId: 'c1' },
    })
    check('派卡返回 ok=false', r.data?.ok === false, JSON.stringify(r.data))
    check('派卡错误说清「还没有板」', String(r.data?.error ?? '').includes('还没有板'), r.data?.error)
    check('派卡没顺手建 board.json', !existsSync(join(box.emptyWs, 'board.json')))
  } finally {
    box.cleanup()
  }
}

// —— 7. 无板工作区验收：报「没有这张卡」，不崩、不建板 ——
{
  const box = makeSandbox()
  try {
    const host = startHost(box)
    const r = await host.hit('/butler/api/review?ws=' + encodeURIComponent(box.emptyWs), {
      method: 'POST',
      body: { cardId: 'c1', verdict: 'approve' },
    })
    check('无板验收返回 ok=false', r.data?.ok === false, JSON.stringify(r.data))
    check('无板验收错误是「没有这张卡」', String(r.data?.error ?? '').includes('没有这张卡'), r.data?.error)
    check('验收没建 board.json', !existsSync(join(box.emptyWs, 'board.json')))
  } finally {
    box.cleanup()
  }
}

// —— 8. 回落：ws 空 / 相对路径 / 不存在的目录 / 指向文件 ——
{
  const box = makeSandbox()
  try {
    const aFile = join(box.box, 'a-file.txt')
    writeFileSync(aFile, 'x', 'utf8')
    const cases = [
      ['ws 为空', { method: 'GET', url: '/butler/api/state' }],
      ['ws 空串', { method: 'GET', url: '/butler/api/state?ws=' }],
      ['ws 是相对路径', { method: 'GET', url: '/butler/api/state?ws=' + encodeURIComponent('relative/dir') }],
      ['ws 指向不存在的目录', { method: 'GET', url: '/butler/api/state?ws=' + encodeURIComponent(join(box.box, 'ghost-dir')) }],
      ['ws 指向一个文件', { method: 'GET', url: '/butler/api/state?ws=' + encodeURIComponent(aFile) }],
    ]
    for (const [label, req] of cases) {
      const got = resolveBoardForReq(req, { boardPath: box.defaultBoard, workspaceCwd: box.defaultDir })
      check(label + ' → 回落默认板', got.boardPath === box.defaultBoard && got.ws === '', got.boardPath)
    }
    // 走一遍真实路由，确认回落之后读到的还是默认板
    const host = startHost(box)
    const r = await host.hit('/butler/api/state?ws=' + encodeURIComponent(join(box.box, 'ghost-dir')))
    check('不存在的目录走路由仍是默认板', r.data?.boardPath === box.defaultBoard, r.data?.boardPath)
    check('默认板的卡读得到', (r.data?.board?.cards?.length ?? 0) === 1, 'cards=' + (r.data?.board?.cards?.length ?? 0))
    check('回落时 missing 为假', r.data?.missing === false, String(r.data?.missing))
  } finally {
    box.cleanup()
  }
}

// —— 9. blankBoard 结构就是那四个字段（phases 已删） ——
{
  const b = blankBoard()
  check('blankBoard 字段齐全',
    JSON.stringify(Object.keys(b).sort()) === JSON.stringify(['cards', 'mainline', 'project', 'proposals']),
    JSON.stringify(Object.keys(b)))
  check('blankBoard 两个数组都是空', b.cards.length === 0 && b.proposals.length === 0)
  check('blankBoard 每次都新对象', blankBoard() !== b)
}

// —— 10. 收尾：真实 board.json 一个字节没动 ——
{
  const after = createHash('sha256').update(readFileSync(REAL_BOARD)).digest('hex')
  check('真实 board.json 没被改', after === realHash)
}

console.log(failures.length ? `\n${failures.length} 项失败` : '\n全绿')
process.exit(failures.length ? 1 : 0)
