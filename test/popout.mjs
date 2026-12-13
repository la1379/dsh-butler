// 「弹出」改成 Edge --app 小窗（t95 / c95）。
//
// 两件事必须分开验，坏法也分开：
//   ① /butler/local/popout 这条路本身有没有守住（无 token / token 错 / GET / 非本机），
//      这四条全在 spawn 之前返回，所以可以在桩里跑完整路由；
//   ② popOutWindow() 拼出来的 URL、尺寸和参数对不对——这里**替换掉 spawn**，
//      套里不起真浏览器（起真窗是人工自查那一步的事，不属于自动化）。
//
// 注意 hostCtx.connection.requestRejection 必须返回非 undefined：返回 undefined 时
// fenced() 第一行就放行，窄路根本验不到（见 static-routes.mjs 里同一段桩法）。
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { Readable } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createReporter } from './_lib/assert.mjs'
import { apply, popOutWindow, resolveEdgeExe } from '../src/dsh-butler/index.js'

const reporter = createReporter({ title: 'popout' })
const check = reporter.check

const tmpRoot = mkdtempSync(join(tmpdir(), 'butler-popout-'))
// 缺陷 1 的 alreadyOpen 要读 profile 目录里那个 pid 文件。真目录在
// %LOCALAPPDATA%\butler-panel-profile——测试绝不能往那儿写，否则一次跑完就在用户机器
// 上留个假 pid。popOutProfileDir() 是**调用时现读** env 的，所以把 LOCALAPPDATA 指到
// 临时目录就够了。
const REAL_LOCALAPPDATA = process.env.LOCALAPPDATA
process.env.LOCALAPPDATA = tmpRoot
const profileDir = join(tmpRoot, 'butler-panel-profile')
const boardPath = join(tmpRoot, 'board.json')
const TOKEN = 'abc123def4567890abc123def4567890abc123de'
writeFileSync(boardPath, JSON.stringify({ project: 'p', mainline: 'm', cards: [], proposals: [] }, null, 2), 'utf8')
writeFileSync(join(tmpRoot, '.butler-token'), TOKEN + '\n', 'utf8')

const routes = []
const hostCtx = {
  connection: { requestRejection: () => ({ code: 'fenced' }) },
  effect: (fn) => fn(),
  webServer: { register: (route) => { routes.push(route); return { dispose() {} } } },
}
apply(hostCtx, { boardPath, workspaceCwd: tmpRoot })

function call(route, { method = 'POST', headers = {}, remote = '127.0.0.1', body = null } = {}) {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(key, value) { this.headers[key] = value },
      end(chunk) { resolve({ code: this.statusCode, headers: this.headers, body: chunk ?? '' }) },
    }
    const req = Readable.from(body === null ? [] : [JSON.stringify(body)])
    req.method = method
    req.headers = headers
    req.url = route.path
    req.socket = { remoteAddress: remote }
    Promise.resolve(route.handler(req, res)).catch((error) => resolve({ code: 500, body: String(error) }))
  })
}

const parse = (out) => {
  try { return JSON.parse(String(out.body)) } catch { return null }
}

// ── 一、路由注册 + 四道闸（都在 spawn 之前） ──
const route = routes.find((item) => item.path === '/butler/local/popout' && item.kind === 'prefix')
check('注册了 /butler/local/popout（prefix）', Boolean(route))

if (route) {
  const goodHeaders = { host: '127.0.0.1:52648', 'x-butler-token': TOKEN }

  const noToken = await call(route, { body: { ws: tmpRoot } })
  check('无 token → 403', noToken.code === 403, 'code=' + noToken.code)
  check('无 token → ok:false', parse(noToken)?.ok === false)

  const badToken = await call(route, {
    headers: { host: '127.0.0.1:52648', 'x-butler-token': 'wrong-token-000' },
    body: { ws: tmpRoot },
  })
  check('token 错 → 403', badToken.code === 403, 'code=' + badToken.code)

  const getIt = await call(route, { method: 'GET', headers: goodHeaders })
  check('GET → 405', getIt.code === 405, 'code=' + getIt.code)
  check('GET → 提示只接受 POST', String(parse(getIt)?.error ?? '').includes('POST'))

  const offBox = await call(route, { remote: '10.1.2.3', headers: goodHeaders, body: { ws: tmpRoot } })
  check('非本机 → 403', offBox.code === 403, 'code=' + offBox.code)

  // 无效 ws：在 spawn 之前就挡住，所以这里可以放心走真路由。
  const badWs = await call(route, { headers: goodHeaders, body: { ws: 'not-a-path' } })
  check('ws 无效 → 400', badWs.code === 400, 'code=' + badWs.code)
  const badWsBody = parse(badWs)
  check('ws 无效 → ok:false', badWsBody?.ok === false)
  check('ws 无效 → error 里有 ws', String(badWsBody?.error ?? '').includes('ws'), 'error=' + badWsBody?.error)
}

// ── 二、popOutWindow()：用桩替掉 spawn，不真起浏览器 ──
const pidFile = join(profileDir, 'butler-window.json')
// 每调一次先清掉「上一只窗口还开着」那条记录：这些用例验的是 spawn 出来那一支，
// 不能让前面几次调用留下的 pid 把它们变成 alreadyOpen。清的是临时目录里的文件，
// 不是真的 profile 目录。
const clearPid = () => rmSync(pidFile, { force: true })
const spawnCalls = []
const stubSpawn = (exe, args, options) => {
  spawnCalls.push({ exe, args, options })
  return { pid: 4242, unref() {}, on() {} }
}
const deps = { spawn: stubSpawn }
const reqStub = { headers: { host: '127.0.0.1:52648' } }
const spawnFresh = (body) => { clearPid(); return popOutWindow(body, reqStub, deps) }

const edge = resolveEdgeExe()
check('本机能找到 Edge', Boolean(edge), 'edge=' + (edge || '(空)'))
check('找到的 Edge 真的存在', Boolean(edge) && existsSync(edge), 'edge=' + edge)

const okOut = spawnFresh({ ws: tmpRoot, availH: 864 })
check('合法 ws → ok:true', okOut.ok === true, 'out=' + JSON.stringify(okOut))
check('第一次弹：alreadyOpen 是 false（这不是已经在开的那一档）', okOut.alreadyOpen === false,
  String(okOut.alreadyOpen))
check('宽固定 420', okOut.width === 420, 'width=' + okOut.width)
check('高在 480~800', okOut.height >= 480 && okOut.height <= 800, 'height=' + okOut.height)
check('把 pid 带回去了', okOut.pid === 4242, 'pid=' + okOut.pid)
check('弹出后把 pid 记进了 profile 目录（下次才认得出 alreadyOpen）',
  existsSync(pidFile) && Number(JSON.parse(readFileSync(pidFile, 'utf8'))?.pid) === 4242,
  existsSync(pidFile) ? readFileSync(pidFile, 'utf8') : '(没有 pid 文件)')

const lastCall = spawnCalls.at(-1)
check('spawn 只被调了一次', spawnCalls.length === 1, 'n=' + spawnCalls.length)
check('spawn 是 detached + stdio ignore', lastCall?.options?.detached === true && lastCall?.options?.stdio === 'ignore', JSON.stringify(lastCall?.options))
const args = lastCall?.args ?? []
check('--app 指向面板并带 ws', args.some((a) => a.startsWith('--app=http://127.0.0.1:52648/butler/panel?ws=')), args[0])
check('带独立 user-data-dir', args.some((a) => a.startsWith('--user-data-dir=') && /butler-panel-profile$/.test(a)))
check('--window-size 是 420,<高>', args.includes('--window-size=420,' + okOut.height), args.find((a) => a.startsWith('--window-size=')))

// ── 缺陷 1：同一个 profile 第二次弹，必须说 alreadyOpen，不许再假装 ok:true ──
// 真病根：Edge 单实例——同一 profile 再 spawn 一个进程会立刻退出、也不会把已有窗口
// 提到前台。后端以前闭眼回 ok:true，前端不说话，人看到的就是「点了没反应」。
// 这里把「还活着」的 pid 写成**本测试进程自己**（kill(pid,0) 必然成功），
// 免得赌某个固定 pid 号恰好在不在。
writeFileSync(pidFile, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), 'utf8')
const againBefore = spawnCalls.length
const again = popOutWindow({ ws: tmpRoot, availH: 864 }, reqStub, deps)
check('同一 profile 第二次弹 → alreadyOpen: true', again.alreadyOpen === true, 'out=' + JSON.stringify(again))
check('第二次弹 → 不再 spawn（Edge 单实例，起了也会自己退）',
  spawnCalls.length === againBefore, 'n=' + spawnCalls.length + ' was=' + againBefore)
check('第二次弹 → 把已有的 pid 返回去（前端据此说「已经开着」）', again.pid === process.pid, String(again.pid))
check('第二次弹 → ok 仍是 true（窗口确实开着，不是失败）', again.ok === true, String(again.ok))

// 反例：记下的 pid 早就死了（上一次窗口关掉后再点）→ 必须照常 spawn，不许卡在 alreadyOpen。
// 拿一个真跑过又退出的子进程 pid，不用猜哪个号空着。
const deadPid = spawnSync(process.execPath, ['-e', '0']).pid
check('造出一个已退出的 pid（下面拿它当「窗口关掉了」）', Number.isInteger(deadPid) && deadPid > 0, String(deadPid))
writeFileSync(pidFile, JSON.stringify({ pid: deadPid, at: new Date().toISOString() }), 'utf8')
const afterClose = popOutWindow({ ws: tmpRoot }, reqStub, deps)
check('pid 已死（窗口关掉了）→ 照常弹，不报 alreadyOpen', afterClose.alreadyOpen === false,
  'out=' + JSON.stringify(afterClose))

// 脏数据：pid 文件被写坏 → 当没有，照常弹，不崩。
writeFileSync(pidFile, 'not json at all', 'utf8')
const junkPid = popOutWindow({ ws: tmpRoot }, reqStub, deps)
check('pid 文件写坏了 → 当没有，照常弹（不崩）', junkPid.ok === true && junkPid.alreadyOpen === false,
  'out=' + JSON.stringify(junkPid))

// 前端传来的完整 URL 必须被无视：URL 只能由服务端按 Host 头拼。
const withUrl = spawnFresh({ ws: tmpRoot, url: 'https://evil.example/x' })
const urlArgs = spawnCalls.at(-1)?.args ?? []
check('前端传的 url 被无视', withUrl.ok === true && !urlArgs.some((a) => a.includes('evil.example')), urlArgs[0])

// availH 收窄：屏幕只有 700 高时不能撑出 800。
const short = spawnFresh({ ws: tmpRoot, availH: 700 })
check('availH:700 → 高 <= 700', short.ok === true && short.height <= 700, 'height=' + short.height)

// 乱传高度落回夹取区间，不 crash。
const tooBig = spawnFresh({ ws: tmpRoot, h: 4000 })
check('h 超上限 → 夹到 800', tooBig.height === 800, 'height=' + tooBig.height)
const tooSmall = spawnFresh({ ws: tmpRoot, h: 10 })
check('h 低于下限 → 抬到 480', tooSmall.height === 480, 'height=' + tooSmall.height)
const junk = spawnFresh({ ws: tmpRoot, h: 'tall' })
check('h 不是数字 → 走默认值且在区间内', junk.height >= 480 && junk.height <= 800, 'height=' + junk.height)

// ws 不是目录（是文件）同样要挡，且不碰 spawn。
const filePath = join(tmpRoot, 'board.json')
const before = spawnCalls.length
const notDir = popOutWindow({ ws: filePath }, reqStub, deps)
check('ws 是文件 → ok:false', notDir.ok === false)
check('ws 是文件 → 不 spawn', spawnCalls.length === before)

// Host 不合法时不给弹：否则 origin 可以被伪造。
const forgedHost = popOutWindow({ ws: tmpRoot }, { headers: { host: 'evil.example' } }, deps)
check('伪造 Host → ok:false', forgedHost.ok === false)
check('伪造 Host → 不 spawn', spawnCalls.length === before)

// 收尾：把 LOCALAPPDATA 还原（这个进程里没有别人了，但别留脏环境）。
if (REAL_LOCALAPPDATA === undefined) delete process.env.LOCALAPPDATA
else process.env.LOCALAPPDATA = REAL_LOCALAPPDATA
rmSync(tmpRoot, { recursive: true, force: true })
reporter.finish()
