// test/cli-permission.mjs —— dispatch 的 --permission（临时指定权限档）。
//
// 背景：宿主早就认卡的 permission 字段了，但要指定权限只能手改 board.json 加字段，
// 管家建卡时想不到加。这条给 CLI 补一个一次性的开关：派这张卡时用什么权限档，
// 不写回板。
//
// 验六件事：
//   1. dispatch c1 --permission danger-full-access → 请求 body 带 permission: 'danger-full-access'
//   2. dispatch c1 --permission full-access（非法值）→ 退出码 1，错误信息列出三个合法值，一个请求都不发
//   3. dispatch c1（不给 --permission）→ body 里没有 permission 字段，行为跟以前一样
//   4. --help 里有 --permission 的说明
//   5. 【真效果】宿主侧 dispatch 走完整流程（假 sessionController + 假 commands），
//      请求带的 permission 真的命令成了 '/permission <它>'，优先于卡上的 permission
//   6. 宿主侧：请求带的非法值 → 报错说清是「--permission 传的」，不建会话不调 execute
//
// 第 5 条是这一版补的：第 1 条只证「CLI 把字段发出去了」，mock 宿主什么都收，
// 所以它测不出宿主是不是真用了这个值——上一版就是栽在这里。
//
// 顺带钉住两条边界：
//   - 临时权限不写回 board.json（派完板上的卡还是没这个字段）
//   - 给了 --permission 但没给值（--permission 后面直接接 --port）→ 退出码 1，不发请求
//
// 全程只碰临时目录，不碰真实 board.json（结尾比一次 sha256）。

import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { apply } from '../src/dsh-butler/index.js'
import { createReporter } from './_lib/assert.mjs'
import { checkRealBoardUnchanged, loadRealBoard } from './_lib/real-board.mjs'

const { check, finish } = createReporter()

const PRESETS = ['read-only', 'workspace-write', 'danger-full-access']
const REAL_BOARD = loadRealBoard()

// —— 搭一个临时工区：scripts/butler.mjs 的副本 + token + 板 ——
// 手法照 test/say.mjs / test/archive-cli.mjs：CLI 的 ROOT 按脚本位置算，
// 所以把脚本拷进临时根目录，token 和 board.json 都放在同一个根下。
const cliRoot = mkdtempSync(join(tmpdir(), 'butler-cli-perm-'))
mkdirSync(join(cliRoot, 'scripts'), { recursive: true })
const scriptPath = join(cliRoot, 'scripts', 'butler.mjs')
writeFileSync(scriptPath, readFileSync(new URL('../scripts/butler.mjs', import.meta.url)), 'utf8')
const TOKEN = 'test-token-cli-perm'
writeFileSync(join(cliRoot, '.butler-token'), TOKEN, 'utf8')
const boardPath = join(cliRoot, 'board.json')
writeFileSync(boardPath, JSON.stringify({
  project: 'CLI --permission 测试',
  mainline: '派卡时临时指定权限档',
  cards: [{ id: 'c1', title: '要跑测试的活', status: 'todo', prompt: '把这件事干完，干完写交接。' }],
  proposals: [],
}, null, 2) + '\n', 'utf8')

// 假宿主：记下每次请求的 body，回一句派卡成功。
// 必须用**异步** spawn 跑 CLI：spawnSync 会把事件循环钉死，
// 而假宿主就活在这个事件循环里，用同步的 CLI 那边永远等不到响应。
const served = []
const server = createServer((req, res) => {
  let raw = ''
  req.on('data', (chunk) => { raw += chunk })
  req.on('end', () => {
    let body = null
    try { body = JSON.parse(raw) } catch { /* 空 body */ }
    served.push({ url: req.url, method: req.method, headers: req.headers, body })
    res.statusCode = 200
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ ok: true, sessionId: 'session-cli-perm1', workspaceCwd: cliRoot }))
  })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const cliPort = server.address().port

let runSeq = 0
// 子进程 stdio 走临时文件而不是管道：Windows 沙箱禁管道 stdio（EPERM），
// 而且管道一挂上，未关的 keep-alive 句柄会让这里一直等。
const runCli = (...args) => new Promise((resolve) => {
  runSeq += 1
  const outFile = join(cliRoot, 'cli-' + runSeq + '.out')
  const errFile = join(cliRoot, 'cli-' + runSeq + '.err')
  const fo = openSync(outFile, 'w')
  const fe = openSync(errFile, 'w')
  const child = spawn(process.execPath, [scriptPath, ...args, '--port', String(cliPort)], {
    cwd: cliRoot,
    stdio: ['ignore', fo, fe],
  })
  child.on('close', (status) => {
    closeSync(fo)
    closeSync(fe)
    resolve({
      status,
      stdout: readFileSync(outFile, 'utf8'),
      stderr: readFileSync(errFile, 'utf8'),
    })
  })
})

const readTmp = () => JSON.parse(readFileSync(boardPath, 'utf8'))
const cardOf = (id) => readTmp().cards.find((card) => card.id === id)

try {
  // —— 1. 合法值：body 带上 permission ——
  served.length = 0
  const okRun = await runCli('dispatch', 'c1', '--permission', 'danger-full-access')
  check('合法权限档：退出码 0', okRun.status === 0,
    'code=' + okRun.status + ' err=' + okRun.stderr.trim())
  check('合法权限档：打到 /butler/local/dispatch', served[0]?.url?.startsWith('/butler/local/dispatch') === true,
    String(served[0]?.url))
  check('合法权限档：带 x-butler-token', served[0]?.headers?.['x-butler-token'] === TOKEN,
    String(served[0]?.headers?.['x-butler-token']))
  check('合法权限档：body 带 cardId=c1', served[0]?.body?.cardId === 'c1', JSON.stringify(served[0]?.body))
  check("合法权限档：body 带 permission='danger-full-access'",
    served[0]?.body?.permission === 'danger-full-access', JSON.stringify(served[0]?.body))
  check('合法权限档：stdout 说清派给了哪个会话', /已派卡 c1/.test(okRun.stdout), okRun.stdout.trim())
  check('临时权限没写回板（卡上仍然没有 permission 字段）',
    cardOf('c1')?.permission === undefined, JSON.stringify(cardOf('c1')))

  // —— 2. 非法值：退出码 1，列出三个合法值，一个请求都不发 ——
  served.length = 0
  const badRun = await runCli('dispatch', 'c1', '--permission', 'full-access')
  check('非法权限档：退出码 1', badRun.status === 1, 'code=' + badRun.status)
  const badErr = badRun.stderr.trim()
  check('非法权限档：错误里点名非法值本身', badErr.includes('full-access'), badErr)
  const missing = PRESETS.filter((preset) => !badErr.includes(preset))
  check('非法权限档：错误里列出三个合法值', missing.length === 0, '缺：' + missing.join(',') + ' / ' + badErr)
  check('非法权限档：一个请求都不发', served.length === 0, 'got=' + served.length)
  check('非法权限档：卡没被动过（还是 todo）', cardOf('c1')?.status === 'todo',
    String(cardOf('c1')?.status))

  // —— 3. 不给 --permission：body 里没有这个字段 ——
  served.length = 0
  const plainRun = await runCli('dispatch', 'c1')
  check('不给 --permission：退出码 0', plainRun.status === 0,
    'code=' + plainRun.status + ' err=' + plainRun.stderr.trim())
  check('不给 --permission：body 带 cardId=c1', served[0]?.body?.cardId === 'c1', JSON.stringify(served[0]?.body))
  check('不给 --permission：body 没有 permission 字段',
    served[0]?.body?.permission === undefined, JSON.stringify(served[0]?.body))
  check('不给 --permission：body 只有 cardId（跟以前一样）',
    JSON.stringify(Object.keys(served[0]?.body ?? {})) === JSON.stringify(['cardId']),
    JSON.stringify(Object.keys(served[0]?.body ?? {})))

  // —— 4. --permission 没给值（后面直接接 --port）：退出码 1，不发请求 ——
  served.length = 0
  const noValueRun = await runCli('dispatch', 'c1', '--permission')
  check('--permission 没给值：退出码 1', noValueRun.status === 1, 'code=' + noValueRun.status)
  check('--permission 没给值：错误里列出三个合法值',
    PRESETS.every((preset) => noValueRun.stderr.includes(preset)), noValueRun.stderr.trim())
  check('--permission 没给值：一个请求都不发', served.length === 0, 'got=' + served.length)

  // —— 5. --help 里有 --permission 的说明 ——
  const helpRun = await runCli('--help')
  check('--help：退出码 0', helpRun.status === 0, 'code=' + helpRun.status)
  check('--help：列了 --permission', /--permission/.test(helpRun.stdout), helpRun.stdout.trim().slice(0, 200))
  check('--help：--permission 那几行列出三个合法值',
    PRESETS.every((preset) => helpRun.stdout.includes(preset)), '')
} finally {
  await new Promise((resolve) => server.close(resolve))
  rmSync(cliRoot, { recursive: true, force: true })
}

// —— 收尾：真实 board.json 一个字节没动 ——
checkRealBoardUnchanged(REAL_BOARD, check)

// ============================================================
// 第 5、6 条：宿主侧真效果。
//
// 上面那几条用的是假 HTTP 宿主，什么都收，所以只能证明「CLI 把字段发出去了」。
// 这一段换成**真的插件** apply 起来（假 ctx、假 sessionController、假 commands），
// 直接打 /butler/local/dispatch 这条路由，看 commands.execute 最终收到什么命令。
// 手法照 test/card-permission.mjs：权限是一条斜杠命令，
// execute(agent, '/permission <preset>', [], signal)。
// ============================================================
const LOCAL_DISPATCH = '/butler/local/dispatch'

function makeHost(cards, configOverrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'butler-cli-perm-host-'))
  const home = join(root, 'dsh')
  mkdirSync(join(home, 'storages'), { recursive: true })
  mkdirSync(join(home, 'sessions'), { recursive: true })
  writeFileSync(join(home, 'storages', 'workspace.json'),
    JSON.stringify({ unit: 'v1', global: {}, tables: {} }), 'utf8')
  const wsDir = join(root, 'ws')
  mkdirSync(wsDir, { recursive: true })
  const hostBoard = join(wsDir, 'board.json')
  writeFileSync(hostBoard, JSON.stringify({ project: '宿主侧权限档', cards }, null, 2) + '\n', 'utf8')
  const hostToken = 'test-token-cli-perm-host'
  writeFileSync(join(wsDir, '.butler-token'), hostToken, 'utf8')

  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = home

  const executed = []
  const calls = []
  const routes = []
  const ctx = {
    connection: { requestRejection: () => undefined },
    effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
    webServer: { register: (route) => { routes.push(route); return { dispose() {} } } },
    sessionController: {
      create: async () => { calls.push('create'); return { sessionId: 'session-host-perm1' } },
      prompt: async () => { calls.push('prompt') },
      rename: async (sessionId, label) => ({ title: label }),
      resolveAgent: async (sessionId) => { calls.push('resolveAgent'); return { agent: { session: { id: sessionId } } } },
    },
    inject: (deps, callback) => {
      const filled = {}
      if (deps.includes('commands')) {
        filled.commands = {
          execute: async (...args) => {
            executed.push(args)
            return { result: { kind: 'success', text: '' } }
          },
        }
      }
      callback(filled)
      return () => {}
    },
  }
  apply(ctx, {
    boardPath: hostBoard,
    workspaceCwd: wsDir,
    sessionsRoot: join(home, 'sessions'),
    settleIntervalMs: 0,
    ...configOverrides,
  })
  const route = routes.find((item) => item.kind === 'prefix' && item.path === LOCAL_DISPATCH)

  // 打本地入口：必须带 token 头 + 来源是本机，否则 localGate 直接 403。
  const post = async (body) => {
    let raw = ''
    const res = { statusCode: 0, setHeader() {}, end(text) { raw = String(text) } }
    const req = {
      method: 'POST',
      url: LOCAL_DISPATCH,
      socket: { remoteAddress: '127.0.0.1' },
      headers: { 'x-butler-token': hostToken },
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
  return { post, executed, calls, restore, hostBoard }
}

// —— 5. 请求带的 permission 优先于卡上的 ——
// 卡上写 read-only（合法但弱），请求说 danger-full-access，最终必须用后者。
{
  const host = makeHost([{ id: 'c1', title: '要跑测试的活', status: 'todo', prompt: '把这件事干完，干完写交接。', permission: 'read-only' }])
  try {
    const r = await host.post({ cardId: 'c1', permission: 'danger-full-access' })
    check('宿主侧：请求带权限档时派卡成功', r?.ok === true, JSON.stringify(r))
    check('宿主侧：调了一次 execute', host.executed.length === 1, 'executed=' + host.executed.length)
    const [agent, command] = host.executed[0] ?? []
    check("宿主侧：execute 收到的是请求里的档，不是卡上的 read-only",
      command === '/permission danger-full-access', String(command))
    check('宿主侧：命令里没有卡上的 read-only', !String(command).includes('read-only'), String(command))
    check('宿主侧：传的是 agent 对象', Boolean(agent) && typeof agent === 'object' && agent.session?.id === 'session-host-perm1',
      JSON.stringify(agent))
    const card = JSON.parse(readFileSync(host.hostBoard, 'utf8')).cards.find((item) => item.id === 'c1')
    check('宿主侧：临时权限没写回卡（卡上还是 read-only）', card?.permission === 'read-only',
      String(card?.permission))
    check('宿主侧：卡照常进 doing', card?.status === 'doing', String(card?.status))
  } finally {
    host.restore()
  }
}

// —— 5b. 回归：请求不带 permission 时，照旧用卡上的 ——
{
  const host = makeHost([{ id: 'c1', title: '照卡走的活', status: 'todo', prompt: '把这件事干完，干完写交接。', permission: 'workspace-write' }])
  try {
    const r = await host.post({ cardId: 'c1' })
    check('宿主侧回归：不带请求权限时派卡成功', r?.ok === true, JSON.stringify(r))
    check('宿主侧回归：用的是卡上的 workspace-write',
      host.executed[0]?.[1] === '/permission workspace-write', String(host.executed[0]?.[1]))
  } finally {
    host.restore()
  }
}

// —— 5c. 两边都没有：走派卡默认档 danger-full-access（2026-11-10 改）——
// 以前这里是「一个 execute 都不调，沿用宿主默认 workspace-write」。实测那样
// 每张卡都要人点两次 allowed-once：写 board.json（锁是 tmp+rename）和跑
// test/all.mjs（管道 stdio、src 下 rename）在 workspace-write 下全被挡。
{
  const host = makeHost([{ id: 'c1', title: '没写权限的活', status: 'todo', prompt: '把这件事干完，干完写交接。' }])
  try {
    const r = await host.post({ cardId: 'c1' })
    check('宿主侧：两边都没权限档时派卡成功', r?.ok === true, JSON.stringify(r))
    check('宿主侧：两边都没权限档 → 用默认档 danger-full-access',
      host.executed[0]?.[1] === '/permission danger-full-access',
      String(host.executed[0]?.[1]))
  } finally {
    host.restore()
  }
}

// —— 5d. 默认档配成空串：退回老行为，一个 execute 都不调 ——
{
  const host = makeHost([{ id: 'c1', title: '没写权限的活', status: 'todo', prompt: '把这件事干完，干完写交接。' }], {
    dispatchDefaultPermission: '',
  })
  try {
    const r = await host.post({ cardId: 'c1' })
    check('宿主侧：默认档设空时派卡成功', r?.ok === true, JSON.stringify(r))
    check('宿主侧：默认档设空 → 不调 execute', host.executed.length === 0, 'executed=' + host.executed.length)
    check('宿主侧：默认档设空 → 不去 resolveAgent',
      !host.calls.includes('resolveAgent'), JSON.stringify(host.calls))
  } finally {
    host.restore()
  }
}

// —— 5e. 默认档配置非法：报错点名是配置的问题，不到会话那一步 ——
{
  const host = makeHost([{ id: 'c1', title: '没写权限的活', status: 'todo', prompt: '把这件事干完，干完写交接。' }], {
    dispatchDefaultPermission: 'full-access',
  })
  try {
    const r = await host.post({ cardId: 'c1' })
    check('宿主侧：默认档配置非法 → ok:false', r?.ok === false, JSON.stringify(r))
    check('宿主侧：默认档配置非法 → 错误点名 dispatchDefaultPermission',
      String(r?.error ?? '').includes('dispatchDefaultPermission'), String(r?.error ?? ''))
    check('宿主侧：默认档配置非法 → 不建会话', host.executed.length === 0, 'executed=' + host.executed.length)
  } finally {
    host.restore()
  }
}

// —— 6. 请求带的非法值：报错说清来源，不建会话不调 execute ——
{
  const host = makeHost([{ id: 'c1', title: '传错的活', status: 'todo', prompt: '把这件事干完，干完写交接。' }])
  try {
    const r = await host.post({ cardId: 'c1', permission: 'full-access' })
    check('宿主侧非法值：ok:false', r?.ok === false, JSON.stringify(r))
    const error = String(r?.error ?? '')
    check('宿主侧非法值：错误说清是 --permission 传的', error.includes('--permission'), error)
    check('宿主侧非法值：错误里没有说成「卡上的」', !error.includes('卡上的'), error)
    check('宿主侧非法值：点名非法值本身', error.includes('full-access'), error)
    check('宿主侧非法值：列出三个合法值',
      PRESETS.every((preset) => error.includes(preset)), error)
    check('宿主侧非法值：不调 execute', host.executed.length === 0, 'executed=' + host.executed.length)
    check('宿主侧非法值：不建会话（不留野会话）', !host.calls.includes('create'), JSON.stringify(host.calls))
    const card = JSON.parse(readFileSync(host.hostBoard, 'utf8')).cards.find((item) => item.id === 'c1')
    check('宿主侧非法值：卡留在 todo', card?.status === 'todo', String(card?.status))
  } finally {
    host.restore()
  }
}

finish()
