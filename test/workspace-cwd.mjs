// 卡记工作区（workspaceCwd）+ scope 折绝对路径（resolveScopePaths）的离线测试。
//
// 背景：这是「把板挪到 ~/.dsh 全机一块」五步计划的第一步。现在卡上 13 张的 scope
// 写的是 `src/dsh-butler/index.js` 这类相对路径，能这么写全靠「板、工人会话、代码
// 在同一个工作区」。板一旦挪走，相对路径就没了基准——所以派卡时把 dispatchCwd
// （= ws || workspaceCwd，跟建会话同一个来源）写进卡里，以后靠它还原。
// 做完这一步、一个文件都不挪，也有用的地方：越界检测终于有基准了。
//
// 验五件事：
//   1. dispatch 后卡上有 workspaceCwd，值等于 dispatchCwd（用 ws 和不用 ws 各一次）
//   2. 之前派过的老卡没有这个字段，读进来不崩、不被补写
//   3. scope 里的相对路径按 workspaceCwd 拼成绝对路径
//   4. 已是绝对路径的原样返回
//   5. 空数组 / null 返回 []（老卡没有 scope 是常态）
//
// 全程只碰临时目录，不碰真实 board.json / 真实 ~/.dsh。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, resolveScopePaths } from '../src/dsh-butler/index.js'
import { createReporter } from './_lib/assert.mjs'
import { checkRealBoardUnchanged, loadRealBoard } from './_lib/real-board.mjs'

const { check, finish } = createReporter()

// 真实板一个字节都不许动：跑完再比一次。
const REAL_BOARD = loadRealBoard()

const WS = 'C:\\fake\\butler-cwd-ws'

/**
 * 造一套假 home + 板 + 假宿主，返回 { box, hit, restore }。
 * boardDir 是「这次操作指向哪个工作区」——dispatchCwd 就是从它来的。
 */
function makeCase({ cards, boardDir = 'ws-main', configWs = WS, boardPath: explicitBoard = '' }) {
  const root = mkdtempSync(join(tmpdir(), 'butler-cwd-'))
  const home = join(root, 'dsh')
  mkdirSync(join(home, 'storages'), { recursive: true })
  mkdirSync(join(home, 'sessions'), { recursive: true })
  // workspace.json 留空：反查不到 id 就走 cwd 分支建会话，不影响要验的东西。
  writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({ unit: 'v1', global: {}, tables: {} }), 'utf8')
  // ws 指向的工作区目录必须真实存在（resolveBoardForReq 会 stat 它）
  mkdirSync(join(root, boardDir), { recursive: true })
  const boardPath = explicitBoard || join(root, boardDir, 'board.json')
  writeFileSync(boardPath, JSON.stringify({ project: '工作区测试', cards }, null, 2) + '\n', 'utf8')

  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const routes = []
  const ctx = {
    connection: { requestRejection: () => undefined },
    effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
    webServer: { register: (route) => { routes.push(route); return { dispose() {} } } },
    sessionController: {
      create: async () => ({ sessionId: 'session-cwd1' }),
      prompt: async () => {},
      rename: async (sessionId, label) => ({ title: label }),
    },
  }
  apply(ctx, { boardPath, workspaceCwd: configWs, sessionsRoot: join(home, 'sessions'), settleIntervalMs: 0 })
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
  return { boardPath, boardDirAbs: join(root, boardDir), hit, restore }
}

const readBoard = (path) => JSON.parse(readFileSync(path, 'utf8'))
const cardOf = (path, id) => readBoard(path).cards.find((card) => card.id === id)

// —— 1. dispatch 后卡上记了 workspaceCwd，值等于 dispatchCwd（config 工作区）——
{
  const c = makeCase({ cards: [{ id: 'c1', title: '要记工作区的活', status: 'todo', prompt: '把这件事干完，干完写交接。' }] })
  try {
    const r = await c.hit('dispatch', { cardId: 'c1' })
    check('派卡成功', r?.ok === true, JSON.stringify(r))
    const card = cardOf(c.boardPath, 'c1')
    check('卡上写了 workspaceCwd', typeof card.workspaceCwd === 'string' && card.workspaceCwd !== '', String(card.workspaceCwd))
    check('workspaceCwd 等于 dispatchCwd（config.workspaceCwd）', card.workspaceCwd === WS, String(card.workspaceCwd))
    check('返回值也带 workspaceCwd', r?.workspaceCwd === WS, String(r?.workspaceCwd))
    check('sessionId / dispatchedAt 照旧写', Boolean(card.sessionId) && Boolean(card.dispatchedAt))
  } finally {
    c.restore()
  }
}

// —— 2. 带 ws 派卡：写进去的是 ws 指的目录，不是 config 里那个 ——
// 这一条才是「挪板」之后真正会走的路：板指向 A 工作区、config 还是 B 工作区时，
// 卡上记的必须是 A（建会话用的 cwd），否则以后折 scope 会拿错基准。
{
  const c = makeCase({
    cards: [{ id: 'c2', title: '挪到别的工作区去干', status: 'todo', prompt: '把这件事干完，干完写交接。' }],
    boardDir: 'ws-other',
    configWs: WS,
  })
  try {
    const r = await c.hit('dispatch?ws=' + encodeURIComponent(c.boardDirAbs), { cardId: 'c2' })
    check('带 ws 派卡成功', r?.ok === true, JSON.stringify(r))
    const card = cardOf(c.boardPath, 'c2')
    check('带 ws 时卡上记的是 ws 那个目录', card.workspaceCwd === c.boardDirAbs, String(card.workspaceCwd))
    check('带 ws 时不记 config 的工作区', card.workspaceCwd !== WS, String(card.workspaceCwd))
    check('带 ws 时返回值也带 workspaceCwd', r?.workspaceCwd === c.boardDirAbs, String(r?.workspaceCwd))
  } finally {
    c.restore()
  }
}

// —— 3. 老卡没有 workspaceCwd：读进来不崩，也不被补写 ——
{
  const OLD = { id: 'c0', title: 't32 之前派出去的老卡', status: 'doing', prompt: '把这件事干完，干完写交接。', sessionId: 'session-old', scope: ['src/a.js'] }
  const c = makeCase({ cards: [OLD, { id: 'c1', title: '新派一张', status: 'todo', prompt: '把这件事干完，干完写交接。' }] })
  try {
    const r = await c.hit('dispatch', { cardId: 'c1' })
    check('老卡在板上时照样能派新卡', r?.ok === true, JSON.stringify(r))
    const board = readBoard(c.boardPath)
    const old = board.cards.find((card) => card.id === 'c0')
    check('老卡还在、没崩', Boolean(old) && old.status === 'doing', JSON.stringify(old))
    check('老卡没被补 workspaceCwd', !Object.prototype.hasOwnProperty.call(old, 'workspaceCwd'), String(old?.workspaceCwd))
    check('老卡的 scope 原样留着', Array.isArray(old.scope) && old.scope[0] === 'src/a.js', JSON.stringify(old.scope))
    // 老卡的 workspaceCwd 是 undefined：拿它折 scope 也不能崩（没有基准就原样返回）
    const folded = resolveScopePaths(old.scope, old.workspaceCwd)
    check('老卡折 scope 不崩、原样返回', folded.length === 1 && folded[0] === 'src/a.js', JSON.stringify(folded))
  } finally {
    c.restore()
  }
}

// —— 4. resolveScopePaths：相对路径按工作区拼 ——
{
  const got = resolveScopePaths(['src/a.js', 'test/b.mjs'], 'D:/proj')
  check('相对路径拼出绝对路径（条数）', got.length === 2, JSON.stringify(got))
  check('src/a.js → D:/proj/src/a.js', got[0] === 'D:/proj/src/a.js', String(got[0]))
  check('test/b.mjs → D:/proj/test/b.mjs', got[1] === 'D:/proj/test/b.mjs', String(got[1]))
}

// —— 5. 已是绝对路径原样返回（不改写、不相对化）——
{
  const got = resolveScopePaths(['D:/other/x.js'], 'D:/proj')
  check('绝对路径原样返回', got.length === 1 && got[0] === 'D:/other/x.js', JSON.stringify(got))
  const posix = resolveScopePaths(['/var/log/x.js'], 'D:/proj')
  check('posix 绝对路径也原样', posix.length === 1 && posix[0] === '/var/log/x.js', JSON.stringify(posix))
}

// —— 6. 空数组 / null / 非数组：一律 []，不崩 ——
{
  const cases = [
    ['空数组', resolveScopePaths([], 'D:/proj')],
    ['null', resolveScopePaths(null, 'D:/proj')],
    ['undefined', resolveScopePaths(undefined, 'D:/proj')],
    ['字符串', resolveScopePaths('src/a.js', 'D:/proj')],
  ]
  for (const [label, got] of cases) {
    check(label + ' 返回空数组', Array.isArray(got) && got.length === 0, JSON.stringify(got))
  }
  const blanks = resolveScopePaths(['', '   '], 'D:/proj')
  check('空白项被跳过', blanks.length === 0, JSON.stringify(blanks))
  const noBase = resolveScopePaths(['src/a.js'], '')
  check('没有工作区时相对路径原样', noBase.length === 1 && noBase[0] === 'src/a.js', JSON.stringify(noBase))
  const winBase = resolveScopePaths(['src/a.js'], 'D:\\proj\\')
  check('反斜杠工作区也能拼', winBase[0] === 'D:/proj/src/a.js', String(winBase[0]))
}

// —— 7. 真实 board.json 一个字节没动 ——
{
  checkRealBoardUnchanged(REAL_BOARD, check)
}

finish()
