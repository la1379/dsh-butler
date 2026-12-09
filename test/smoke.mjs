// 离线冒烟：不启动 DSH，用假 ctx 把宿主半边跑一遍。
// 验：encodeCwd 对得上真实会话目录、state 能读 board、三条路由都在、面板页能出。
import { existsSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { encodeCwd, apply, name, inject } from '../src/dsh-butler/index.js'
import { resolveDataDir } from '../src/dsh-butler/data-dir.js'
import { skip } from './_lib/assert.mjs'
import { loadRealBoard } from './_lib/real-board.mjs'

const failures = []
const check = (label, ok, extra = '') => {
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + (extra ? '  ' + extra : ''))
  if (!ok) failures.push(label)
}

// 项目根从本文件位置推（test/ 的上一级），不写死路径。
// 以前写死 default-workspace 下的绝对路径，项目一搬走，测试还在读旧板却报全绿——假阳性。
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
// 板走公共 helper：clone 下来没有 board.json 时退回 board.example.json，两样都没有才是 none。
// 以前这里直接 join(ROOT,'board.json')，仓库没板时产品层给空板，下面「读到 board」必红，
// 于是「删掉 board.json 也能跑全套测试」这条根本达不到。
const REAL_BOARD = loadRealBoard()
const BOARD = REAL_BOARD.path ?? join(ROOT, 'board.json')
const PROJECT_DIR = ROOT.split(/[\\/]/).pop()
const sessionsRoot = process.env.DSH_HOME
  ? join(process.env.DSH_HOME, 'sessions')
  : join(process.env.USERPROFILE ?? '', '.dsh', 'sessions')

// 工作区根：优先项目根自己（现在项目就是工作区，会话落在项目目录编码下），
// 项目根的上一级只在它真有会话目录时才当工作区用。
// 以前无条件取上一级，2026-11-16 那批空目录被清过之后，上一级还在但一个会话都没有，
// 于是「扫到会话」这条断言就假失败了。
function hasSessions(ws) {
  try {
    return readdirSync(join(sessionsRoot, encodeCwd(ws))).length > 0
  } catch {
    return false
  }
}

const WORKSPACE = hasSessions(ROOT) ? ROOT : hasSessions(dirname(ROOT)) ? dirname(ROOT) : ROOT

// 会话段和 titles 段都需要「这台机器上真有东西可读」。
// 从远端 clone 下来跑测试时没有 —— 那些断言验的是本机宿主行为，不属于仓库。
// 分成两个开关：有会话才验会话，工作区跟板同源才验 titles 落盘。
const SESSIONS_OK = hasSessions(WORKSPACE)
// titles.json 落在 boardDir(BOARD) 里，不是仓库根。板是示例板（没真 board.json）时
// 那个目录就是仓库根，写进去会弄脏别人的工作区，所以只有真板才验。
const TITLES_OK = REAL_BOARD.source === 'real'

check('导出 name', name === 'dsh-butler')
check('导出 inject', Array.isArray(inject) && inject.includes('webServer'))

const encoded = encodeCwd(WORKSPACE)
// 形状断言改成跟着实际工作区走：只验「首尾是 --、盘符冒号被去掉」这些编码规则，
// 不再钉死某一台机器上的绝对路径。
check(
  'encodeCwd 形状',
  encoded.startsWith('--') && encoded.endsWith('--') && !encoded.includes(':'),
  encoded,
)
if (SESSIONS_OK) {
  check('会话目录存在', existsSync(join(sessionsRoot, encoded)), join(sessionsRoot, encoded))
} else {
  skip('会话目录存在', '这台机器没有 ' + encoded + ' 的会话目录（clone 下来就是这样）')
}

const routes = []
const ctx = {
  connection: { requestRejection: () => undefined },
  effect: (fn) => fn(),
  webServer: {
    register: (route) => {
      routes.push(route)
      return { dispose() {} }
    },
  },
}
apply(ctx, { boardPath: BOARD, workspaceCwd: WORKSPACE, sessionsRoot })
// 路由条数跟着功能长：api 前缀 + panel + panel-data + local/dispatch + local/say + local/abort
// 别钉死数字，改成「关键路由都在」——加新路由不该让这条断言过期。
const routePaths = routes.map((r) => r.kind + ' ' + r.path)
const mustHave = [
  'prefix /butler/api',
  'exact /butler/panel',
  'prefix /butler/panel-data',
  'prefix /butler/local/dispatch',
  // t42：CLI 的 say / abort 两条本地入口。闸门跟 dispatch 一样（本机 + token）。
  'prefix /butler/local/say',
  'prefix /butler/local/abort',
]
const missingRoutes = mustHave.filter((want) => !routePaths.includes(want))
check('关键路由都在', missingRoutes.length === 0, missingRoutes.length ? '缺 ' + missingRoutes.join(', ') : routePaths.join(' | '))

function routeFor(pathname) {
  return routes
    .filter((route) => (route.kind === 'exact' ? pathname === route.path : pathname.startsWith(route.path)))
    .sort((a, b) => b.path.length - a.path.length)[0]
}

async function hit(pathname, init = {}) {
  const route = routeFor(pathname)
  if (!route) return { status: 404, data: null, text: '' }
  let status = 0
  let raw = ''
  const res = {
    statusCode: 0,
    setHeader() {},
    end(body) {
      raw = String(body)
      status = this.statusCode
    },
  }
  const req = {
    method: init.method ?? 'GET',
    url: pathname,
    // panel-data 现在也认 Host（只读不等于免校验）：假 req 得跟真浏览器一样带本机 Host，
    // 否则这条正例会被 403 挡成假红。要造伪造 Host 的负例传 init.headers 覆盖。
    headers: { host: '127.0.0.1:52648', ...(init.headers ?? {}) },
    on(event, fn) {
      if (init.body && event === 'data') fn(Buffer.from(JSON.stringify(init.body)))
      if (event === 'end') fn()
    },
  }
  await route.handler(req, res)
  let data = null
  try {
    data = JSON.parse(raw)
  } catch { /* html */ }
  return { status, data, text: raw }
}

const ping = await hit('/butler/api/ping')
check('ping 通', ping.data?.ok === true, JSON.stringify(ping.data))

const state = await hit('/butler/api/state')
check('state 通', state.data?.ok === true, state.data?.error ?? '')
// 板在时（真板或示例板都算有板）才比卡数；两样都没有就是这个仓库没带板，跳过不判红。
if (REAL_BOARD.source === 'none') {
  skip('读到 board', '仓库里 board.json 和 board.example.json 都不在，没板可比')
} else {
  check('读到 board', (state.data?.board?.cards?.length ?? 0) >= 3, 'cards=' + (state.data?.board?.cards?.length ?? 0))
}
if (SESSIONS_OK) {
  check('扫到会话', Array.isArray(state.data?.sessions) && state.data.sessions.length > 0, 'sessions=' + (state.data?.sessions?.length ?? 0))
  check('会话带体量', (state.data?.sessions?.[0]?.bytes ?? 0) > 0, (state.data?.sessions?.[0]?.bytes ?? 0) + 'B')
} else {
  skip('扫到会话', '这台机器没有 ' + encoded + ' 的会话目录，扫不到是正常的')
  skip('会话带体量', '同上，没有会话就没有体量可比')
}

const panel = await hit('/butler/panel')
check('面板页是 HTML', panel.status === 200 && panel.text.includes('<!doctype html>'), String(panel.status))

const panelData = await hit('/butler/panel-data')
check('面板数据可读', panelData.data?.ok === true, String(panelData.status))
// 只读接口也校验 Host：evil.com 打进来必须 403，别把板子和会话清单送出去。
const panelDataForged = await hit('/butler/panel-data', { headers: { host: 'evil.com' } })
check('面板数据伪造 Host 被挡', panelDataForged.status === 403, String(panelDataForged.status))
const panelDataNoHost = await hit('/butler/panel-data', { headers: { host: '' } })
check('面板数据没有 Host 被挡', panelDataNoHost.status === 403, String(panelDataNoHost.status))

if (TITLES_OK) {
  const titles = await hit('/butler/api/titles', {
    method: 'POST',
    body: { titles: { 'test-session': '冒烟用的假标题' } },
  })
  check('titles 可写', titles.data?.ok === true, JSON.stringify(titles.data))
  // 落盘位置跟着实现走：c65 起标题缓存搬到 ~/.dsh/butler/workspaces/<工作区编码>/session-titles.json，
  // 不再是仓库根那份 titles.json。这条断言以前盯的是旧路径，仓库里没有 board.json 时
  // 整段被 skip，所以一直没暴露——2026-12-10 恢复 board.json 后才第一次红。
  // 两个位置都收：老宿主/老版本可能还在读仓库根那份，任一对上就算落盘。
  const dataDir = resolveDataDir(WORKSPACE)
  check(
    'titles 落盘',
    existsSync(join(dataDir, 'session-titles.json')) || existsSync(join(ROOT, 'titles.json')),
    join(dataDir, 'session-titles.json'),
  )
} else {
  // 示例板时 boardDir 就是仓库根，写进去等于往别人的工作区里丢文件，所以连写都不发。
  skip('titles 可写', '用的是示例板，写 titles.json 会弄脏仓库根')
  skip('titles 落盘', '同上')
}

const missing = await hit('/butler/api/nope')
check('未知动作 404', missing.status === 404, String(missing.status))

console.log(failures.length ? `\n${failures.length} 项失败` : '\n全绿')
// 硬约束：不用 process.exit()，只设 exitCode（进程正常退出，stdio 收尾不留半截）。
process.exitCode = failures.length ? 1 : 0
