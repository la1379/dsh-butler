// 验 c49「数据目录 / 工作区目录分开」这层接线。
//
// 定案（2026-11-28 管家）：
//   - 数据（titles / compaction / audit / token）跟着插件走：
//     $DSH_HOME/butler/workspaces/<编码>/（编码规则见 data-dir.js）
//   - 用户要看得见、要能自己改的文件（管家开机词.md / 工人守则.md / project.md）
//     仍在工作区根目录，**不许**搬进 ~/.dsh
//   - board.json 本身还没搬：读板仍读 config.boardPath，?ws= 那套也不变
//
// 断言三件事：
//   ① 缓存落在 $DSH_HOME/butler/workspaces/<编码>/ 下，不再写工作区根
//   ② 开机词仍在工作区根目录（回归：这条最重要，搬走就等于废掉「用户定制开机词」）
//   ③ config.boardPath 配了就读那个板，没被 dataDir 带偏
//
// 全程只碰临时目录（临时 DSH_HOME + 临时工作区），真实 board.json 一个字节不动。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../src/dsh-butler/index.js'
import { encodeWorkspaceDir } from '../src/dsh-butler/data-dir.js'
import { createReporter } from './_lib/assert.mjs'

const { check, finish } = createReporter()

// 真实板一个字节都不许动：跑完再比一次。
const REAL_BOARD = new URL('../board.json', import.meta.url)
const realBefore = readFileSync(REAL_BOARD)

const root = mkdtempSync(join(tmpdir(), 'butler-path-wiring-'))
const ws = join(root, 'ws')
const home = join(root, 'dsh')
mkdirSync(ws, { recursive: true })
mkdirSync(join(home, 'storages'), { recursive: true })
mkdirSync(join(home, 'sessions'), { recursive: true })
writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({ unit: 'v1', global: {}, tables: {} }), 'utf8')

const boardPath = join(ws, 'board.json')
writeFileSync(boardPath, JSON.stringify({
  project: '接线测试',
  mainline: 'M-路径接线',
  cards: [{ id: 'c1', title: '板上的卡', status: 'todo' }],
  proposals: [],
}, null, 2) + '\n', 'utf8')

// 开机词放工作区根——真实布局就是这样（管家开机词.md 和 board.json 同级）。
const bootwordFile = join(ws, '管家开机词.md')
writeFileSync(bootwordFile, '# 管家开机词\n\n你现在是一个【项目管家】。\n', 'utf8')

const expectedDataDir = join(home, 'butler', 'workspaces', encodeWorkspaceDir(ws))

const prevHome = process.env.DSH_HOME
process.env.DSH_HOME = home

const routes = []
const ctx = {
  connection: { requestRejection: () => undefined },
  effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
  webServer: { register: (route) => { routes.push(route); return { dispose() {} } } },
}
apply(ctx, { boardPath, workspaceCwd: ws, sessionsRoot: join(home, 'sessions'), settleIntervalMs: 0 })
const apiRoute = routes.find((item) => item.kind === 'prefix' && item.path === '/butler/api')

const hit = async (path, init = {}) => {
  let raw = ''
  const res = { statusCode: 0, setHeader() {}, end(text) { raw = String(text); this.statusCode = 200 } }
  const req = {
    method: init.method ?? 'GET',
    url: '/butler/api/' + path,
    on(event, fn) {
      if (init.body && event === 'data') fn(Buffer.from(JSON.stringify(init.body)))
      if (event === 'end') fn()
    },
  }
  await apiRoute.handler(req, res)
  let data = null
  try { data = JSON.parse(raw) } catch { /* 非 JSON */ }
  return { status: res.statusCode, data, text: raw }
}

try {
  // ————————————————————————————————————————————————
  // ① 缓存进数据目录，不写工作区根
  const titles = await hit('titles', { method: 'POST', body: { titles: { 'session-wire1': '接线的标题' } } })
  check('titles 写入返回 ok', titles.data?.ok === true, JSON.stringify(titles.data))
  check('titles 报了 1 条变更', titles.data?.changed === 1, JSON.stringify(titles.data))
  check('缓存落在 $DSH_HOME/butler/workspaces/<编码>/ 下',
    existsSync(join(expectedDataDir, 'session-titles.json')), expectedDataDir)
  check('没写回工作区根（老位置）', !existsSync(join(ws, 'session-titles.json')),
    join(ws, 'session-titles.json'))
  check('落盘的标题读得回来',
    JSON.parse(readFileSync(join(expectedDataDir, 'session-titles.json'), 'utf8'))['session-wire1'] === '接线的标题')

  // ② 开机词仍在工作区根目录
  const boot = await hit('bootword')
  check('开机词读得到', boot.data?.ok === true, JSON.stringify(boot.data))
  check('开机词路径在工作区根', String(boot.data?.path ?? '') === bootwordFile, String(boot.data?.path))
  check('开机词没被搬进数据目录',
    !String(boot.data?.path ?? '').startsWith(expectedDataDir), String(boot.data?.path))
  check('开机词来源标成 workspace', boot.data?.from === 'workspace', String(boot.data?.from))

  // ③ 读板仍读 config.boardPath
  const state = await hit('state')
  check('state 通', state.data?.ok === true, state.data?.error ?? '')
  check('boardPath 就是 config 那个', state.data?.boardPath === boardPath, String(state.data?.boardPath))
  check('读到的卡来自 config.boardPath', state.data?.board?.cards?.[0]?.id === 'c1',
    JSON.stringify(state.data?.board?.cards))
  check('数据目录不是板目录', expectedDataDir !== ws, expectedDataDir)
} finally {
  if (prevHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = prevHome
  rmSync(root, { recursive: true, force: true })
}

// 真实 board.json 一个字节没动
check('真实 board.json 没被改', realBefore.equals(readFileSync(REAL_BOARD)))

finish()
