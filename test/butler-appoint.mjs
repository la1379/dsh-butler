// t41：面板上直接任命管家 + 一键复制开机词。
// t43：开机词改成三层查找（工作区 → 插件自带 → 明确报错），这里补了对应回归。
// 开张（t44）：原来「任命为管家」+「复制开机词」是两步人手接起来的（点任命、
// 再点复制、再粘到会话里）。现在合成一个「开张」：任命 + 建板 + 开机词直接推进会话。
// 老的 POST /butler/api/butler 保留（CLI 和别的调用方还在用），只是面板不再走它。
//
// 三半：
//   一、后端三个路由（临时目录造板，真跑一遍 butler / open / bootword，绝不碰真实 board.json）
//   二、前端 client.js（假 react/document 真渲染 Panel，验开张按钮、管家高亮、复制走 bootword）
//   三、panel.html 只剩壳（2026-11-28 起 108 行：装 vendor/react + client.js 再 apply）：
//       断言壳该有的事实，然后照壳的方式加载 client.js 的 Panel，把开张 / 复制再真跑一遍
//
// 「新建但还没发消息的会话能不能在列表里看到」这一条不在这里断言：
// 它取决于宿主是否已经把会话落盘（实测见任务报告），跟本插件无关；
// 这里验的是「只要 state 的 sessions 里有它，列表里就列得出来、点得到」。
import { createHash } from 'node:crypto'
import {
  cpSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { apply } from '../src/dsh-butler/index.js'
import { checkRealBoardUnchanged, loadRealBoard } from './_lib/real-board.mjs'

globalThis.setInterval = () => 0
globalThis.clearInterval = () => {}

const REAL_BOARD = loadRealBoard()
const REAL_BOOTWORD = new URL('../管家开机词.md', import.meta.url)
// 插件自带的那份（t43 新增）。**本文件只读它，绝不改名/删除它**——那是真源码。
// 「两边都没有」这条用例改成跑 src/dsh-butler/ 的副本（见下面的 copyPlugin），
// 副本里的那份开机词删掉就够；进程被 kill 也只会留下一个临时目录，源码目录一个字不动。
const BUNDLED_BOOTWORD = new URL('../src/dsh-butler/管家开机词.md', import.meta.url)
const bundledHash = createHash('sha256').update(readFileSync(BUNDLED_BOOTWORD)).digest('hex')
const PLUGIN_DIR = fileURLToPath(new URL('../src/dsh-butler/', import.meta.url))

// —— 插件副本（c55）——
// 「两边都没有开机词」原来靠 rename 真源码里的 管家开机词.md 制造，那有两个坑：
// 进程被 kill / 断电就把它留在备份名下，源码目录少一个文件；而且这是在动真源码。
// 改成把 src/dsh-butler/ 整个拷到临时目录，用副本里的 index.js 起插件：
// 副本的模块级 HERE 就是副本目录，所以「插件自带那份」自然指向副本里的文件，
// 删副本那份就等于「插件目录也没有」。真源码全程只读，kill 也只留一个临时目录。
const pluginCopyRoot = mkdtempSync(join(tmpdir(), 'butler-appoint-plugin-'))
const pluginCopyDir = join(pluginCopyRoot, 'dsh-butler')
cpSync(PLUGIN_DIR, pluginCopyDir, { recursive: true })
const pluginCopyBootword = join(pluginCopyDir, '管家开机词.md')
// 同一个副本模块可以 apply 多次：每次 apply 自带一份 config 闭包，互不干扰。
const copyApply = (await import(pathToFileURL(join(pluginCopyDir, 'index.js')).href)).apply

const failures = []
let checks = 0
const check = (label, ok, extra = '') => {
  checks += 1
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + (extra ? '  ' + extra : ''))
  if (!ok) failures.push(label)
}

// ————————————————————————————————————————————————
// 一、后端：POST /butler/api/butler + GET /butler/api/bootword
// ————————————————————————————————————————————————
const tmpRoot = mkdtempSync(join(tmpdir(), 'butler-appoint-'))
const tmpBoardPath = join(tmpRoot, 'board.json')
const makeBoard = () => ({
  project: '任命测试',
  mainline: '面板上直接任命管家',
  butler: { sessionId: 'session-old0000', claimedAt: '2026-01-01T00:00:00.000Z' },
  cards: [{ id: 'c1', title: '一张卡', status: 'todo' }],
  proposals: [],
})
const writeBoard = (value = makeBoard()) =>
  writeFileSync(tmpBoardPath, JSON.stringify(value, null, 2) + '\n', 'utf8')
writeBoard()
// 开机词跟板同级（真实布局就是这样：管家开机词.md 和 board.json 都在项目根）
writeFileSync(join(tmpRoot, '管家开机词.md'), '# 管家开机词\n\n你现在是一个【项目管家】。\n', 'utf8')

const routes = []
// 假 sessionController：开张最后一步要把开机词推进会话，这里把 prompt 的入参原样记下来。
// 有了它，「板子和管家好了但开机词没推进去」这种半成功才区分得出来。
const prompts = []
const fakeOpenController = {
  create: async () => ({ sessionId: 'session-created' }),
  prompt: async (request, signal) => { prompts.push({ request, signal }) },
  cancel: async () => ({ accepted: true }),
  rename: async () => ({ title: '' }),
}
const hostCtx = {
  connection: { requestRejection: () => undefined },
  effect: (fn) => fn(),
  webServer: { register: (route) => { routes.push(route); return { dispose() {} } } },
  sessionController: fakeOpenController,
}
apply(hostCtx, { boardPath: tmpBoardPath, workspaceCwd: tmpRoot })

async function hit(action, init = {}) {
  const route = routes.find((item) => item.path === '/butler/api')
  let raw = ''
  let status = 0
  const res = {
    statusCode: 0,
    setHeader() {},
    end(text) { raw = String(text); status = this.statusCode },
  }
  const req = {
    method: init.method ?? 'GET',
    url: '/butler/api/' + action,
    on(event, fn) {
      if (init.body && event === 'data') fn(Buffer.from(JSON.stringify(init.body)))
      if (event === 'end') fn()
    },
  }
  await route.handler(req, res)
  let data = null
  try { data = JSON.parse(raw) } catch { /* 非 JSON */ }
  return { status, data }
}
const readTmp = () => JSON.parse(readFileSync(tmpBoardPath, 'utf8'))

// —— 1. 任命一个会话：board.butler 落盘 ——
let r = await hit('butler', { method: 'POST', body: { sessionId: 'session-new1111' } })
check('任命返回 ok', r.data?.ok === true, JSON.stringify(r.data))
check('任命不是 already', r.data?.already === false, String(r.data?.already))
check('响应带回 butler.sessionId', r.data?.butler?.sessionId === 'session-new1111', JSON.stringify(r.data?.butler))
check('响应带回 claimedAt（ISO 时间）',
  typeof r.data?.butler?.claimedAt === 'string' && !Number.isNaN(Date.parse(r.data.butler.claimedAt)),
  String(r.data?.butler?.claimedAt))
check('board.butler 真的落盘了', readTmp().butler?.sessionId === 'session-new1111', JSON.stringify(readTmp().butler))
check('落盘的 claimedAt 跟响应一致', readTmp().butler?.claimedAt === r.data?.butler?.claimedAt, String(readTmp().butler?.claimedAt))
check('任命没动卡（一张不多一张不少）',
  readTmp().cards.length === 1 && readTmp().cards[0].id === 'c1', JSON.stringify(readTmp().cards))
check('任命补了 updated 时间戳', typeof readTmp().updated === 'string', String(readTmp().updated))

// —— 2. 换一个 sessionId：覆盖 ——
const firstClaimedAt = readTmp().butler.claimedAt
r = await hit('butler', { method: 'POST', body: { sessionId: 'session-new2222' } })
check('换人返回 ok', r.data?.ok === true, JSON.stringify(r.data))
check('换人覆盖了 board.butler', readTmp().butler?.sessionId === 'session-new2222', JSON.stringify(readTmp().butler))
check('换人刷新了 claimedAt', readTmp().butler?.claimedAt !== firstClaimedAt,
  firstClaimedAt + ' -> ' + String(readTmp().butler?.claimedAt))

// —— 3. 任命同一个会话两次：幂等，不刷新 claimedAt ——
const beforeAgain = readTmp().butler.claimedAt
r = await hit('butler', { method: 'POST', body: { sessionId: 'session-new2222' } })
check('重复任命返回 ok', r.data?.ok === true, JSON.stringify(r.data))
check('重复任命标记 already', r.data?.already === true, String(r.data?.already))
check('重复任命没刷新 claimedAt', readTmp().butler?.claimedAt === beforeAgain,
  beforeAgain + ' -> ' + String(readTmp().butler?.claimedAt))

// —— 4. 缺 sessionId / 形状不对：明确错误，不动盘 ——
const beforeBad = readFileSync(tmpBoardPath, 'utf8')
r = await hit('butler', { method: 'POST', body: {} })
check('缺 sessionId 返回 ok:false', r.data?.ok === false, JSON.stringify(r.data))
check('缺 sessionId 的报错点名 sessionId', String(r.data?.error ?? '').includes('sessionId'), String(r.data?.error))
check('缺 sessionId 没动盘', readFileSync(tmpBoardPath, 'utf8') === beforeBad)

r = await hit('butler', { method: 'POST', body: { sessionId: '   ' } })
check('sessionId 只有空白也当缺', r.data?.ok === false && String(r.data?.error ?? '').includes('sessionId'), JSON.stringify(r.data))

r = await hit('butler', { method: 'POST', body: { sessionId: 'session bad/../x' } })
check('sessionId 带空格/斜杠被拒', r.data?.ok === false, JSON.stringify(r.data))
check('被拒的报错说清形状', String(r.data?.error ?? '').includes('形状'), String(r.data?.error))
check('形状不对也没动盘', readFileSync(tmpBoardPath, 'utf8') === beforeBad)

// 不是 500：这是「点了没任命成」，不是服务器故障
check('缺参数回 200（不是 500）', (await hit('butler', { method: 'POST', body: {} })).status === 200, '')

// —— 5. GET 用错方法：不该当成任命处理 ——
r = await hit('butler', { method: 'GET' })
check('GET /butler/api/butler 走 404（只认 POST）', r.status === 404, 'status=' + r.status)

// —— 6. 开机词路由：返回全文（工作区自己有一份，就该用它）——
r = await hit('bootword')
check('bootword 返回 ok', r.data?.ok === true, JSON.stringify(r.data))
check('bootword 带回全文', String(r.data?.text ?? '').includes('项目管家'), String(r.data?.text ?? '').slice(0, 40))
check('bootword 带回字节数', r.data?.bytes === Buffer.byteLength(String(r.data?.text ?? ''), 'utf8'), String(r.data?.bytes))
check('bootword 带回路径（板目录下）', String(r.data?.path ?? '').includes('管家开机词.md'), String(r.data?.path))
// t43：工作区那份优先，from 要标 workspace，bundled 必须是 false。
check('工作区有开机词时 from=workspace', r.data?.from === 'workspace', String(r.data?.from))
check('工作区有开机词时 bundled=false', r.data?.bundled === false, String(r.data?.bundled))
check('工作区有开机词时路径就是工作区那份',
  String(r.data?.path ?? '').startsWith(tmpRoot), String(r.data?.path))

// —— 7. t43 三层优先级 ——
// 7a. 工作区那份删掉 → 落到插件自带那份
const WS_BOOTWORD = join(tmpRoot, '管家开机词.md')
renameSync(WS_BOOTWORD, join(tmpRoot, '管家开机词.md.ws-bak'))
r = await hit('bootword')
check('工作区没有开机词时回 ok（不再报错）', r.data?.ok === true, JSON.stringify(r.data))
check('工作区没有开机词时 from=plugin', r.data?.from === 'plugin', String(r.data?.from))
check('工作区没有开机词时 bundled=true', r.data?.bundled === true, String(r.data?.bundled))
check('落到插件目录那份（路径在 src/dsh-butler 下）',
  /src[\\/]dsh-butler[\\/]管家开机词\.md$/.test(String(r.data?.path ?? '')), String(r.data?.path))
check('插件自带那份内容含「项目管家」关键词', String(r.data?.text ?? '').includes('项目管家'),
  String(r.data?.text ?? '').slice(0, 40))
check('插件自带那份字节数对得上',
  r.data?.bytes === Buffer.byteLength(String(r.data?.text ?? ''), 'utf8'), String(r.data?.bytes))

// 7b. 工作区那份放回来 → 又优先用工作区的（证明不是缓存，是每次现查）
renameSync(join(tmpRoot, '管家开机词.md.ws-bak'), WS_BOOTWORD)
r = await hit('bootword')
check('工作区那份放回来后立刻优先用它', r.data?.from === 'workspace' && String(r.data?.path ?? '').startsWith(tmpRoot),
  String(r.data?.from) + ' | ' + String(r.data?.path))

// 7c. 工作区那份是空文件 → 不当数，继续落到插件那份（空文件不该挡住通用默认）
writeFileSync(WS_BOOTWORD, '   \n\n', 'utf8')
r = await hit('bootword')
check('工作区开机词是空文件时落到插件那份', r.data?.ok === true && r.data?.from === 'plugin',
  String(r.data?.from) + ' | ' + String(r.data?.ok))

// 7d. 两边都没有 → 明确错误，不 500。
// c55：原来是把真源码里的 管家开机词.md rename 走，进程崩在中间就把它留在备份名下。
// 现在换成「插件副本」：副本目录里那份删掉，插件侧就没有了，真源码一个字节不碰。
// 这一条验的是 **src/dsh-butler/ 的副本**（HERE 指向副本目录），不是真源码那份——
// 真源码那份只由收尾的 sha256 断言保证没被动过。
const copyWsRoot = mkdtempSync(join(tmpdir(), 'butler-appoint-copy-ws-'))
const copyBoardPath = join(copyWsRoot, 'board.json')
writeFileSync(copyBoardPath, JSON.stringify(makeBoard(), null, 2) + '\n', 'utf8')
// 这个工作区**故意不放**开机词：要的就是「工作区没有，插件目录也没有」。
const copyRoutes = []
copyApply(
  {
    connection: { requestRejection: () => undefined },
    effect: (fn) => fn(),
    webServer: { register: (route) => { copyRoutes.push(route); return { dispose() {} } } },
    sessionController: fakeOpenController,
  },
  { boardPath: copyBoardPath, workspaceCwd: copyWsRoot },
)
const hitCopy = async (action, init = {}) => {
  const route = copyRoutes.find((item) => item.path === '/butler/api')
  let raw = ''
  let status = 0
  const res = { statusCode: 0, setHeader() {}, end(t) { raw = String(t); status = this.statusCode } }
  const req = {
    method: init.method ?? 'GET',
    url: '/butler/api/' + action,
    on(event, fn) {
      if (init.body && event === 'data') fn(Buffer.from(JSON.stringify(init.body)))
      if (event === 'end') fn()
    },
  }
  await route.handler(req, res)
  let data = null
  try { data = JSON.parse(raw) } catch { /* 非 JSON */ }
  return { status, data }
}

// 先确认副本插件读的是副本目录那份（顺带证明「插件侧」确实指向副本，而不是真源码）。
r = await hitCopy('bootword')
check('副本插件自带那份就在副本目录里（不是真源码路径）',
  String(r.data?.path ?? '').startsWith(pluginCopyDir), String(r.data?.path))
check('副本插件读到的是插件自带那份', r.data?.from === 'plugin' && r.data?.bundled === true,
  String(r.data?.from) + ' | ' + String(r.data?.bundled))
check('副本里的开机词和真源码那份内容一致（拷的是真东西）',
  createHash('sha256').update(String(r.data?.text ?? ''), 'utf8').digest('hex') === bundledHash,
  String(r.data?.bytes))

// 7d. 副本那份也挪走（只在副本目录里改名，真源码不动）→ 两边都没有
const copyBootwordBak = join(pluginCopyDir, '管家开机词.md.c55-bak')
renameSync(pluginCopyBootword, copyBootwordBak)
try {
  r = await hitCopy('bootword')
  check('两边都没有时回 200（不是 500）', r.status === 200, 'status=' + r.status)
  check('两边都没有时 ok:false', r.data?.ok === false, JSON.stringify(r.data))
  check('两边都没有的报错点文件名', String(r.data?.error ?? '').includes('管家开机词.md'), String(r.data?.error))
  check('两边都没有的报错说清「工作区和插件目录都没有」',
    String(r.data?.error ?? '').includes('工作区') && String(r.data?.error ?? '').includes('插件'),
    String(r.data?.error))
  check('两边都没有时报错里带上找过的路径（至少两条）',
    Array.isArray(r.data?.paths) && r.data.paths.length >= 2, JSON.stringify(r.data?.paths))
  check('两边都没有时 tried 记了每一条的下场',
    Array.isArray(r.data?.tried) && r.data.tried.length >= 2 && r.data.tried.every((t) => t.error === 'missing' || t.error === 'empty'),
    JSON.stringify(r.data?.tried))
  // 「两边」都是副本范围内的路径：工作区在临时根下，插件在副本目录里。
  check('两边都没有时报的路径都在临时目录里（没碰真源码）',
    Array.isArray(r.data?.paths)
      && r.data.paths.every((p) => String(p).startsWith(copyWsRoot) || String(p).startsWith(pluginCopyDir)),
    JSON.stringify(r.data?.paths))
} finally {
  renameSync(copyBootwordBak, pluginCopyBootword)
}
check('副本那份放回来后又能读到（副本目录没被搞坏）',
  (await hitCopy('bootword')).data?.from === 'plugin', '')

// —— 8. 无板工作区任命管家：写侧，可以建板（跟 POST board 一个口径）——
const noBoardRoot = mkdtempSync(join(tmpdir(), 'butler-appoint-noboard-'))
const noBoardRoutes = []
apply(
  {
    connection: { requestRejection: () => undefined },
    effect: (fn) => fn(),
    webServer: { register: (route) => { noBoardRoutes.push(route); return { dispose() {} } } },
  },
  { boardPath: join(noBoardRoot, 'board.json'), workspaceCwd: noBoardRoot },
)
const hitNoBoard = async (action, init = {}) => {
  const route = noBoardRoutes.find((item) => item.path === '/butler/api')
  let raw = ''
  let status = 0
  const res = { statusCode: 0, setHeader() {}, end(t) { raw = String(t); status = this.statusCode } }
  const req = {
    method: init.method ?? 'GET',
    url: '/butler/api/' + action,
    on(event, fn) {
      if (init.body && event === 'data') fn(Buffer.from(JSON.stringify(init.body)))
      if (event === 'end') fn()
    },
  }
  await route.handler(req, res)
  return { status, data: JSON.parse(raw) }
}
r = await hitNoBoard('butler', { method: 'POST', body: { sessionId: 'session-first0' } })
check('无板工作区任命管家成功', r.data?.ok === true, JSON.stringify(r.data))
check('无板工作区任命之后建出了 board.json', (() => {
  try { return JSON.parse(readFileSync(join(noBoardRoot, 'board.json'), 'utf8')).butler.sessionId === 'session-first0' } catch { return false }
})())
// t43：无板工作区以前必然报「这个工作区没有开机词」；现在会退到插件自带那份，
// 所以这里断言的是「读得到，而且用的是插件目录那份」——这正是用户反馈的那个场景
// （另一个工作区点了没反应）。
r = await hitNoBoard('bootword')
check('无板工作区也能拿到开机词（退到插件自带那份）',
  r.data?.ok === true && r.data?.from === 'plugin', String(r.data?.ok) + ' | ' + String(r.data?.from))
check('无板工作区拿到的就是插件目录那份',
  /src[\\/]dsh-butler[\\/]管家开机词\.md$/.test(String(r.data?.path ?? '')), String(r.data?.path))
check('无板工作区拿到的内容含「项目管家」', String(r.data?.text ?? '').includes('项目管家'),
  String(r.data?.text ?? '').slice(0, 40))
// —— 9. 开张（POST /butler/api/open）：一次请求做三件事 ——
// 任命管家 + （没有板就建板）+ 把开机词直接推进那个会话。
//
// 这条流程上有一条**用户明确定的硬约束**（2026-11-22）：「不要重复写板子」。
// 意思是 board.json 在一次开张请求里只许写一遍，别「任命写完再补一次」。
// 直接数写入次数很难（writeJsonAtomic 是 tmp+rename，没有可观测的计数），
// 所以这里从结果侧兜：开张之后板上**只**多出 butler 和 updated 两个字段，
// 卡一张不多不少、没有冒出 openAt/openedBy 之类的新痕迹，
// 且 updated 就是 butler.claimedAt（同一次写入里的同一个时间戳）。
writeBoard()
// 上面 7c 把工作区那份开机词写成了空文件（验「空文件不当数」），这里换回正常内容，
// 否则下面断言「用的就是工作区那份」会落到插件自带那份上去。
writeFileSync(join(tmpRoot, '管家开机词.md'), '# 管家开机词\n\n你现在是一个【项目管家】。\n', 'utf8')
prompts.length = 0
r = await hit('open', { method: 'POST', body: { sessionId: 'session-open0001' } })
check('开张返回 ok', r.data?.ok === true, JSON.stringify(r.data))
check('开张没有 step（说明三步全过）', r.data?.step === undefined, String(r.data?.step))
check('开张回带 sessionId', r.data?.sessionId === 'session-open0001', String(r.data?.sessionId))
check('开张用的 mode 是 queue（给空会话发第一段指令，不是 steer 纠方向）',
  r.data?.mode === 'queue', String(r.data?.mode))
check('开张回 already=false（这次是新任命的）', r.data?.already === false, String(r.data?.already))
check('开张回 createdBoard=false（板子本来就在）', r.data?.createdBoard === false, String(r.data?.createdBoard))
check('开张回带开机词来源（工作区那份）',
  r.data?.bootwordFrom === 'workspace' && r.data?.bootwordBundled === false,
  String(r.data?.bootwordFrom) + ' | ' + String(r.data?.bootwordBundled))
check('开张之后 board.butler 落盘了', readTmp().butler?.sessionId === 'session-open0001',
  JSON.stringify(readTmp().butler))
check('开张把开机词推进了会话（prompt 被调了一次）', prompts.length === 1, 'got=' + prompts.length)
check('推给的是那个会话', prompts[0]?.request?.sessionId === 'session-open0001',
  String(prompts[0]?.request?.sessionId))
check('推进去的时候也是 queue', prompts[0]?.request?.mode === 'queue', String(prompts[0]?.request?.mode))
check('推进去的是真开机词（含「项目管家」）',
  String(prompts[0]?.request?.content?.[0]?.text ?? '').includes('项目管家'),
  String(prompts[0]?.request?.content?.[0]?.text ?? '').slice(0, 40))
check('推进去的是一条 text 消息（不是零条也不是一堆）',
  prompts[0]?.request?.content?.length === 1 && prompts[0]?.request?.content?.[0]?.type === 'text',
  JSON.stringify(prompts[0]?.request?.content?.map?.((item) => item?.type)))
check('每次开张用一个新的 requestId（不跟 say 撞）',
  typeof prompts[0]?.request?.requestId === 'string' && prompts[0].request.requestId.length > 8,
  String(prompts[0]?.request?.requestId))

// 「不要重复写板子」：板上除了 butler 和 updated，别的一处都不该动。
const openedBoard = readTmp()
check('开张没碰卡（还是一张 c1）',
  openedBoard.cards.length === 1 && openedBoard.cards[0].id === 'c1', JSON.stringify(openedBoard.cards))
check('开张没往板上加别的字段（只有 schemaVersion/project/mainline/butler/cards/proposals/updated）',
  JSON.stringify(Object.keys(openedBoard).sort())
    === JSON.stringify(['butler', 'cards', 'mainline', 'project', 'proposals', 'schemaVersion', 'updated']),
  JSON.stringify(Object.keys(openedBoard)))
check('开张一次请求只留一个时间戳（updated 就是 butler.claimedAt）',
  openedBoard.updated === openedBoard.butler?.claimedAt,
  String(openedBoard.updated) + ' vs ' + String(openedBoard.butler?.claimedAt))
check('开张没动 project / mainline',
  openedBoard.project === '任命测试' && openedBoard.mainline === '面板上直接任命管家',
  String(openedBoard.project) + ' | ' + String(openedBoard.mainline))

// ④ 开张顺便补 project.md 骨架（2026-11-27 加）。
// 用户拿 new-project skill 配合管家用时发现管家不写 project.md：开机词只说维护 board.md，
// 没人负责建 project.md。做法是「只建不覆盖」——已有就一个字不动。
const skeletonPath = join(tmpRoot, 'project.md')
check('开张顺手建了 project.md 骨架', r.data?.projectFile?.created === true,
  JSON.stringify(r.data?.projectFile))
check('project.md 真的落在工作区根上', r.data?.projectFile?.path === skeletonPath,
  String(r.data?.projectFile?.path))
check('project.md 骨架里有那五节', (() => {
  try {
    const text = readFileSync(skeletonPath, 'utf8')
    return ['# 项目', '## 目标', '## 现状', '## 踩坑与教训', '## 待办'].every((h) => text.includes(h))
  } catch { return false }
})(), '')
check('project.md 骨架只写标题和待填说明（不编内容）', (() => {
  try {
    const text = readFileSync(skeletonPath, 'utf8')
    // 4 节正文都该是「（…）」这种待填占位，不该出现具体项目名/结论。
    return !text.includes('任命测试') && !text.includes('session-')
  } catch { return false }
})(), '')

// —— 10. 已经是管家的会话再点开张：只补开机词，不重写板子 ——
const openClaimedAt = readTmp().butler.claimedAt
const openBoardRaw = readFileSync(tmpBoardPath, 'utf8')
prompts.length = 0
r = await hit('open', { method: 'POST', body: { sessionId: 'session-open0001' } })
check('再开张一次也是 ok', r.data?.ok === true, JSON.stringify(r.data))
check('再开张标记 already=true（面板据此换句话）', r.data?.already === true, String(r.data?.already))
check('再开张没刷新 claimedAt', readTmp().butler?.claimedAt === openClaimedAt,
  openClaimedAt + ' -> ' + String(readTmp().butler?.claimedAt))
check('再开张 board.json 一个字节没变（already 时压根不写盘）',
  readFileSync(tmpBoardPath, 'utf8') === openBoardRaw)
check('再开张仍然把开机词推进去（用户点它就是要它知道）', prompts.length === 1, 'got=' + prompts.length)

// 已有 project.md 时一个字都不许动——那是用户的文件，哪怕只有一行也是他写的。
const customProject = '# 我的项目\n\n这行是我自己写的，别动。\n'
writeFileSync(skeletonPath, customProject, 'utf8')
prompts.length = 0
r = await hit('open', { method: 'POST', body: { sessionId: 'session-open0001' } })
check('已有 project.md 时开张报 created=false', r.data?.projectFile?.created === false,
  JSON.stringify(r.data?.projectFile))
check('已有 project.md 时一个字节都没被改', readFileSync(skeletonPath, 'utf8') === customProject,
  JSON.stringify(readFileSync(skeletonPath, 'utf8').slice(0, 30)))
rmSync(skeletonPath, { force: true })

// —— 11. 开张的错法：明确报错、不动盘、不推消息 ——
const beforeOpenBad = readFileSync(tmpBoardPath, 'utf8')
prompts.length = 0
r = await hit('open', { method: 'POST', body: {} })
check('开张缺 sessionId 回 ok:false', r.data?.ok === false, JSON.stringify(r.data))
// 参数就不对时压根没开始做，所以不带 step——step 只用来告诉面板「做了一半」。
check('开张缺 sessionId 不带 step（一步都没开始，没有半成品要交代）',
  r.data?.step === undefined, String(r.data?.step))
check('开张缺 sessionId 的报错点名 sessionId', String(r.data?.error ?? '').includes('sessionId'),
  String(r.data?.error))
check('开张缺 sessionId 没动盘', readFileSync(tmpBoardPath, 'utf8') === beforeOpenBad)
check('开张缺 sessionId 没推消息', prompts.length === 0, 'got=' + prompts.length)

r = await hit('open', { method: 'POST', body: { sessionId: 'session bad/../x' } })
check('开张 sessionId 形状不对被拒', r.data?.ok === false && String(r.data?.error ?? '').includes('形状'),
  String(r.data?.error))
check('开张形状不对也没推消息', prompts.length === 0, 'got=' + prompts.length)

r = await hit('open', { method: 'GET' })
check('GET /butler/api/open 走 404（只认 POST）', r.status === 404, 'status=' + r.status)

// —— 12. 开张半成功：板子和管家好了，但开机词拿不到 ——
// 这种时候必须说清「卡在哪一步」，不能假装成功——用户要知道是「开了一半」。
// c55：跟 7d 一样，走插件副本，把「工作区那份」和「插件目录那份」都在**临时目录里**
// 挪走，不碰真源码。
const copyOpenWsBoot = join(copyWsRoot, '管家开机词.md')
writeFileSync(copyOpenWsBoot, '# 管家开机词\n\n你现在是一个【项目管家】。\n', 'utf8')
writeFileSync(copyBoardPath, JSON.stringify(makeBoard(), null, 2) + '\n', 'utf8')
rmSync(join(copyWsRoot, 'project.md'), { force: true })
renameSync(copyOpenWsBoot, join(copyWsRoot, '管家开机词.md.open-bak'))
renameSync(pluginCopyBootword, copyBootwordBak)
try {
  prompts.length = 0
  r = await hitCopy('open', { method: 'POST', body: { sessionId: 'session-half0001' } })
  check('开机词拿不到时开张回 ok:false', r.data?.ok === false, JSON.stringify(r.data))
  check('开机词拿不到时 step=bootword', r.data?.step === 'bootword', String(r.data?.step))
  check('开机词拿不到时说明「板子和管家都好了」',
    String(r.data?.error ?? '').includes('板子和管家'), String(r.data?.error))
  check('开机词拿不到时但任命已经生效（不回收已成功的部分）',
    JSON.parse(readFileSync(copyBoardPath, 'utf8')).butler?.sessionId === 'session-half0001',
    JSON.stringify(JSON.parse(readFileSync(copyBoardPath, 'utf8')).butler))
  check('开机词拿不到时没往会话推任何东西', prompts.length === 0, 'got=' + prompts.length)
  check('开机词拿不到时把已成功的 butler 带回给面板', r.data?.butler?.sessionId === 'session-half0001',
    JSON.stringify(r.data?.butler))
} finally {
  renameSync(copyBootwordBak, pluginCopyBootword)
  renameSync(join(copyWsRoot, '管家开机词.md.open-bak'), copyOpenWsBoot)
}

// —— 13. 开张半成功：sessionController 不可用 ——
// 宿主没提供 sessionController（或它还没就绪）时，前两步照样做，
// 第三步说清「没推进去」，而不是把整件事报成失败、让用户以为点错了。
const noCtlRoot = mkdtempSync(join(tmpdir(), 'butler-open-noctl-'))
const noCtlRoutes = []
apply(
  {
    connection: { requestRejection: () => undefined },
    effect: (fn) => fn(),
    webServer: { register: (route) => { noCtlRoutes.push(route); return { dispose() {} } } },
  },
  { boardPath: join(noCtlRoot, 'board.json'), workspaceCwd: noCtlRoot },
)
writeFileSync(join(noCtlRoot, '管家开机词.md'), '# 管家开机词\n\n你现在是一个【项目管家】。\n', 'utf8')
const hitNoCtl = async (action, init = {}) => {
  const route = noCtlRoutes.find((item) => item.path === '/butler/api')
  let raw = ''
  let status = 0
  const res = { statusCode: 0, setHeader() {}, end(t) { raw = String(t); status = this.statusCode } }
  const req = {
    method: init.method ?? 'GET',
    url: '/butler/api/' + action,
    on(event, fn) {
      if (init.body && event === 'data') fn(Buffer.from(JSON.stringify(init.body)))
      if (event === 'end') fn()
    },
  }
  await route.handler(req, res)
  return { status, data: JSON.parse(raw) }
}
r = await hitNoCtl('open', { method: 'POST', body: { sessionId: 'session-noctl0001' } })
check('没有 sessionController 时开张回 ok:false', r.data?.ok === false, JSON.stringify(r.data))
check('没有 sessionController 时 step=prompt', r.data?.step === 'prompt', String(r.data?.step))
check('没有 sessionController 时报错点名 sessionController',
  String(r.data?.error ?? '').includes('sessionController'), String(r.data?.error))
check('没有 sessionController 时板子和管家照样落地',
  (() => {
    try {
      return JSON.parse(readFileSync(join(noCtlRoot, 'board.json'), 'utf8')).butler.sessionId === 'session-noctl0001'
    } catch { return false }
  })(), '')
check('没有 sessionController 时回 200（不是 500）', r.status === 200, 'status=' + r.status)
rmSync(noCtlRoot, { recursive: true, force: true })

// —— 14. 无板工作区开张：板子是这次建出来的 ——
const freshRoot = mkdtempSync(join(tmpdir(), 'butler-open-fresh-'))
const freshRoutes = []
apply(
  {
    connection: { requestRejection: () => undefined },
    effect: (fn) => fn(),
    webServer: { register: (route) => { freshRoutes.push(route); return { dispose() {} } } },
    sessionController: fakeOpenController,
  },
  { boardPath: join(freshRoot, 'board.json'), workspaceCwd: freshRoot },
)
const hitFresh = async (action, init = {}) => {
  const route = freshRoutes.find((item) => item.path === '/butler/api')
  let raw = ''
  let status = 0
  const res = { statusCode: 0, setHeader() {}, end(t) { raw = String(t); status = this.statusCode } }
  const req = {
    method: init.method ?? 'GET',
    url: '/butler/api/' + action,
    on(event, fn) {
      if (init.body && event === 'data') fn(Buffer.from(JSON.stringify(init.body)))
      if (event === 'end') fn()
    },
  }
  await route.handler(req, res)
  return { status, data: JSON.parse(raw) }
}
prompts.length = 0
r = await hitFresh('open', { method: 'POST', body: { sessionId: 'session-first0001' } })
check('无板工作区开张成功', r.data?.ok === true, JSON.stringify(r.data))
check('无板工作区开张创建了板子（createdBoard=true）', r.data?.createdBoard === true, String(r.data?.createdBoard))
check('无板工作区开张后 board.json 在', (() => {
  try { return JSON.parse(readFileSync(join(freshRoot, 'board.json'), 'utf8')).butler.sessionId === 'session-first0001' } catch { return false }
})(), '')
// 新板子是空板：没有卡的工区也能开张，这正是「新工作区第一个会话」的场景。
check('新板子上一个卡都没有（空板也是合法起点）', (() => {
  try { return JSON.parse(readFileSync(join(freshRoot, 'board.json'), 'utf8')).cards.length === 0 } catch { return false }
})(), '')
check('无板工作区开张用的是插件自带那份开机词（工区里没有）',
  r.data?.bootwordFrom === 'plugin' && r.data?.bootwordBundled === true,
  String(r.data?.bootwordFrom) + ' | ' + String(r.data?.bootwordBundled))
check('无板工作区开张也把开机词推进去了', prompts.length === 1, 'got=' + prompts.length)
check('无板工作区开张推的是通用默认那份（含「项目管家」）',
  String(prompts[0]?.request?.content?.[0]?.text ?? '').includes('项目管家'),
  String(prompts[0]?.request?.content?.[0]?.text ?? '').slice(0, 40))
rmSync(freshRoot, { recursive: true, force: true })

rmSync(noBoardRoot, { recursive: true, force: true })

// ————————————————————————————————————————————————
// 二、前端 client.js：真渲染 Panel
// ————————————————————————————————————————————————
const states = []
const refs = []
const effectsRun = new Set()
let hookIdx = 0
let dirty = false
const react = {
  createElement: (type, props, ...children) => ({
    type,
    props: { ...(props || {}), children: children.filter((c) => c !== null && c !== undefined && c !== false) },
  }),
  useState(init) {
    const i = hookIdx++
    if (!(i in states)) states[i] = typeof init === 'function' ? init() : init
    const set = (value) => {
      const next = typeof value === 'function' ? value(states[i]) : value
      if (next !== states[i]) { states[i] = next; dirty = true }
    }
    return [states[i], set]
  },
  useRef(init) {
    const i = hookIdx++
    if (!(i in refs)) refs[i] = { current: init }
    return refs[i]
  },
  useEffect(fn) {
    const i = hookIdx++
    if (effectsRun.has(i)) return
    effectsRun.add(i)
    fn()
  },
}

// 假板：管家是 session-butler0，列表里还有两个别的会话（一个派过活、一个全新的）
const fakeBoard = {
  project: '前端任命测试',
  mainline: '面板上直接任命管家',
  butler: { sessionId: 'session-butler0', claimedAt: '2026-11-01T00:00:00.000Z' },
  cards: [
    { id: 'c1', title: '派过活的卡', status: 'doing', sessionId: 'session-work0001' },
  ],
  proposals: [],
}
const fakeSessions = [
  { id: 'session-butler0', bytes: 2048, mtime: Date.now(), title: '现在是管家' },
  { id: 'session-work0001', bytes: 4096, mtime: Date.now(), title: '派过活的会话' },
  { id: 'session-fresh001', bytes: 300, mtime: Date.now(), title: '' },
]

const noopEl = { addEventListener() {}, removeEventListener() {}, appendChild() {} }
globalThis.document = {
  baseURI: 'http://dsh.internal/',
  hidden: false,
  addEventListener() {},
  removeEventListener() {},
  getElementById: () => null,
  createElement: () => noopEl,
  body: noopEl,
}
globalThis.localStorage = { getItem: () => null, setItem() {} }
globalThis.location = { origin: 'http://127.0.0.1:60578' }
globalThis.window = globalThis
// 照真宿主：Electron 里 prompt() 直接抛，不是返回 null。
// 谁再把它请回来，运行时立刻炸——不只靠文本断言。
globalThis.prompt = () => { throw new Error('prompt() is not supported.') }

// 剪贴板桩：记下写进去的文本，好断言「复制的内容就是开机词全文」
const clipboardWrites = []
Object.defineProperty(globalThis, 'navigator', {
  value: { clipboard: { writeText: async (text) => { clipboardWrites.push(String(text)) } } },
  configurable: true,
  writable: true,
})

const requests = []
const BOOTWORD_TEXT = '# 管家开机词\n\n你现在是一个【项目管家】。\n'
globalThis.fetch = async (url, init) => {
  const path = String(url)
  requests.push({
    url: path,
    method: init?.method ?? 'GET',
    body: init?.body ? JSON.parse(init.body) : null,
  })
  // bootword 路由：回一段能认出来的开机词
  if (path.includes('/bootword')) {
    return { json: async () => ({ ok: true, text: BOOTWORD_TEXT, bytes: BOOTWORD_TEXT.length }) }
  }
  // 开张路由：回「三步全过」的成功体（面板据此换话术）
  if (path.includes('/open') && String(init?.method ?? '').toUpperCase() === 'POST') {
    return {
      json: async () => ({
        ok: true,
        already: false,
        createdBoard: false,
        sessionId: JSON.parse(init.body).sessionId,
        mode: 'queue',
        butler: { sessionId: 'x', claimedAt: new Date().toISOString() },
        bootwordFrom: 'workspace',
        bootwordBundled: false,
        bootwordBytes: BOOTWORD_TEXT.length,
      }),
    }
  }
  // 任命路由：回 ok
  if (path.includes('/butler') && String(init?.method ?? '').toUpperCase() === 'POST') {
    return { json: async () => ({ ok: true, already: false, butler: { sessionId: 'x', claimedAt: new Date().toISOString() } }) }
  }
  return { json: async () => ({ ok: true, board: fakeBoard, sessions: fakeSessions }) }
}

let captured = null
let panelEl = null
globalThis.window.__ModuleLoader__ = { load: (mod) => { captured = mod } }
const clientSource = readFileSync(new URL('../src/dsh-butler/client.js', import.meta.url), 'utf8')
// eslint-disable-next-line no-new-func
new Function('window', clientSource)(globalThis.window)
const mod = captured.factory((name) => {
  if (name === 'react') return react
  if (name === 'react-dom/client') return { createRoot: () => ({ render: (el) => { panelEl = el } }) }
  throw new Error('未知模块：' + name)
})
mod.apply({ get: () => undefined })
const Panel = panelEl.type

let tree = null
async function render() {
  for (let i = 0; i < 40; i += 1) {
    hookIdx = 0
    dirty = false
    tree = Panel({ ctx: { get: () => undefined } })
    if (!dirty) break
    await new Promise((r) => setTimeout(r, 5))
  }
  await new Promise((r) => setTimeout(r, 40))
  hookIdx = 0
  tree = Panel({ ctx: { get: () => undefined } })
}
const settle = () => new Promise((r) => setTimeout(r, 60))

function text(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(text).join('')
  const kids = node.props?.children ?? []
  return (Array.isArray(kids) ? kids : [kids]).map(text).join('')
}

function walk(node, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const kid of node) walk(kid, out)
    return out
  }
  out.push(node)
  const kids = node.props?.children ?? []
  for (const kid of Array.isArray(kids) ? kids : [kids]) walk(kid, out)
  return out
}

const nodes = () => walk(tree)
const buttons = (label) => nodes().filter((n) => n.type === 'button' && text(n) === label)
const postTo = (action) => requests.filter((r) => r.method === 'POST' && String(r.url).includes('butler/api/' + action))

await render()

// —— 1. 每个会话一行「开张」——
const appointBtns = buttons('开张')
check('会话列表里每个非管家会话都有「开张」按钮', appointBtns.length === fakeSessions.length - 1,
  'got=' + appointBtns.length + ' / 期望 ' + (fakeSessions.length - 1))

// —— 2. 当前管家那一行有「已开张」禁用按钮 + 「管家」胶囊 ——
const doneBtns = buttons('已开张')
check('当前管家那一行的按钮变成「已开张」', doneBtns.length === 1, 'got=' + doneBtns.length)
check('「已开张」按钮是禁用的', doneBtns[0]?.props?.disabled === true, String(doneBtns[0]?.props?.disabled))
const butlerChips = nodes().filter((n) => n.type === 'span' && text(n) === '管家' && String(n.props?.style?.borderRadius) === '999')
check('当前管家那一行有「管家」胶囊', butlerChips.length === 1, 'got=' + butlerChips.length)
check('「管家」胶囊带 accent 色', String(butlerChips[0]?.props?.style?.color ?? '') !== '', String(butlerChips[0]?.props?.style?.color))
// 整行高亮：管家那行左边框是 accent 实线，别的行是 transparent
const sessionRows = nodes().filter((n) => String(n.props?.style?.borderLeft ?? '').includes('2px solid'))
check('管家那一行整行有左边框高亮（accent）', sessionRows.some(
  (n) => String(n.props.style.borderLeft).includes('var(--butler-accent)'),
), JSON.stringify(sessionRows.map((n) => n.props.style.borderLeft)))
check('非管家那几行左边框是透明的（不整屏染色）', sessionRows.filter(
  (n) => String(n.props.style.borderLeft).includes('transparent'),
).length === fakeSessions.length - 1, String(sessionRows.length))

// —— 3. 「派过活」小标只挂在有卡认领的会话上 ——
const claimedTags = nodes().filter((n) => n.type === 'span' && text(n) === '派过活')
check('有卡认领的会话挂「派过活」小标（只有 1 个）', claimedTags.length === 1, 'got=' + claimedTags.length)

// —— 4. 全新会话（没标题、没派过活）也在列表里，也能任命 ——
const freshTitle = nodes().filter((n) => n.type === 'span' && text(n) === '会话 session-')
check('没标题的新会话也在列表里（回落到「会话 + 前 8 位」）', freshTitle.length >= 1, 'got=' + freshTitle.length)
check('会话列表列的是全部会话（' + fakeSessions.length + ' 条）',
  nodes().filter((n) => String(n.props?.style?.borderLeft ?? '').includes('2px solid')).length === fakeSessions.length,
  String(nodes().filter((n) => String(n.props?.style?.borderLeft ?? '').includes('2px solid')).length))

// —— 5. 点「开张」→ POST butler/api/open { sessionId } → 任命 + 推开机词一步到位 ——
requests.length = 0
appointBtns[0].props.onClick()
await settle()
const appointPost = postTo('open').at(-1)
check('点开张发了 POST butler/api/open', appointPost !== undefined, JSON.stringify(requests.map((r) => r.url)))
check('开张 body 带 sessionId', typeof appointPost?.body?.sessionId === 'string' && appointPost.body.sessionId.startsWith('session-'),
  JSON.stringify(appointPost?.body))
check('开张 body 只带 sessionId（不碰卡）', JSON.stringify(Object.keys(appointPost?.body ?? {})) === JSON.stringify(['sessionId']),
  JSON.stringify(Object.keys(appointPost?.body ?? {})))
// 开张不再走老的 butler 动作：一步到位之后，前端不该再发那个请求。
check('点开张不再单独发 POST api/butler', postTo('butler').length === 0,
  JSON.stringify(requests.filter((r) => r.method === 'POST').map((r) => r.url)))

// —— 6. 点「复制开机词」→ GET bootword → 写剪贴板 ——
await render()
requests.length = 0
clipboardWrites.length = 0
const copyBtn = buttons('复制开机词')[0]
check('会话区有「复制开机词」按钮', copyBtn !== undefined, JSON.stringify(buttons('复制开机词').map(text)))
copyBtn.props.onClick()
await settle()
const bootReq = requests.find((r) => String(r.url).includes('butler/api/bootword'))
check('点复制会去要开机词（GET bootword）', bootReq !== undefined, JSON.stringify(requests.map((r) => r.url)))
check('bootword 走的是 GET', bootReq?.method === 'GET', String(bootReq?.method))
check('开机词写进了剪贴板', clipboardWrites.length === 1 && clipboardWrites[0] === BOOTWORD_TEXT,
  JSON.stringify(clipboardWrites))
check('剪贴板里就是「项目管家」那段', String(clipboardWrites[0] ?? '').includes('项目管家'), String(clipboardWrites[0] ?? '').slice(0, 40))
// c121 起主线与短期目标各有一个常驻多行框，数 textarea 不能当「全文摊开了」。
// 开机词全文那个框是**只读**的（防误改），按这个认，不按「页面上有没有 textarea」。
const bootwordAreas = (list) => list.filter((n) => n.type === 'textarea' && n.props?.readOnly === true)
check('复制成功后不再摊开全文（剪贴板成了就不占地方）',
  bootwordAreas(nodes()).length === 0, 'got=' + bootwordAreas(nodes()).length)

// —— 7. 源码结构断言：剪贴板降级三档都在 ——
check('源码里有 navigator.clipboard 的路子', /navigator\??\.clipboard\??\.writeText/.test(clientSource))
check('源码里有 execCommand 的降级', /execCommand/.test(clientSource))
check('源码里有手动档（返回 manual）', /return 'manual'/.test(clientSource))
check('源码里开张走 open 动作', /call\('open'/.test(clientSource))
check('源码里复制走 bootword 动作', /call\('bootword'/.test(clientSource))
check('源码里有会话折叠上限（SESSION_LIMIT）', /const SESSION_LIMIT = \d+/.test(clientSource), '')
check('源码里当前管家那条永远保留（不被折叠掉）', /item\.id === butlerId/.test(clientSource), '')

// ————————————————————————————————————————————————
// 三、panel.html：只剩壳；面板行为改成真跑 client.js 的 Panel
// ————————————————————————————————————————————————
// 2026-11-28 起 panel.html 是 108 行启动壳：装 vendor/react.js + vendor/react-dom.js
// + client.js，然后 window.__butlerPanelApi.apply({})。原来那 1496 行「第二套 DOM 实现」
// 已经删了，所以「在 panel.html 源码里找 api/open、.badge-butler、SESSION_LIMIT」这一批
// 断言全部失效——那些东西现在只在 client.js 里。改成两半：
//   a) 壳该有的事实：脚本引用、standalone 标记、apply 调用、没有第二套写操作；
//   b) 真跑 client.js 的 Panel（桩法同 test/panel-review.mjs），验开张与复制开机词。
// client.js 里没有 CSS 类，所以下面一律按 type / 文案 / disabled / inline style 认节点。
const html = readFileSync(new URL('../src/dsh-butler/panel.html', import.meta.url), 'utf8')

check('panel.html 里有 <script src="client.js">', /<script src="client\.js"><\/script>/.test(html))
check('panel.html 里有 vendor/react.js', /<script src="vendor\/react\.js"><\/script>/.test(html))
check('panel.html 里有 vendor/react-dom.js', /<script src="vendor\/react-dom\.js"><\/script>/.test(html))
check('panel.html 标了独立窗口（window.__BUTLER_STANDALONE__ = true）',
  /window\.__BUTLER_STANDALONE__ = true/.test(html))
check('panel.html 点名调了 window.__butlerPanelApi.apply(', /__butlerPanelApi\.apply\(/.test(html))
check('panel.html 里没有第二套写操作实现（open/bootword/say/abort/review/board/archive）',
  !/api\/(open|bootword|say|abort|review|board|archive)/.test(html))
// 下面几条原来断言「panel.html 里有什么」，那些实现整段搬进了 client.js，改断 client.js。
// 卡上写的是 /api\/open/ 这种字面量，但 client.js 是 `API + action` 拼的（API = 'butler/api/'），
// 源码里没有 'api/open' 这个字符串；断 base + 动作名等价，而且下面真跑时还断完整 URL。
check('client.js 里接口前缀是 butler/api/', /const API = 'butler\/api\/'/.test(clientSource), '')
check('client.js 里开张走 open 动作（拼出 butler/api/open）', /call\('open'/.test(clientSource), '')
check('client.js 里开机词走 bootword 动作（拼出 butler/api/bootword）', /call\('bootword'/.test(clientSource), '')
check('client.js 里有 navigator.clipboard 的路子', /navigator\?\.clipboard\?\.writeText/.test(clientSource), '')
check('client.js 里有会话折叠上限（SESSION_LIMIT）', /const SESSION_LIMIT = \d+/.test(clientSource), '')

// —— 真跑一遍：壳就是这么把 client.js 拉起来的 ——
// 独立的 fake react（自己的 hook 存储）：上面第二节已经用掉 states/refs，
// 共用会让第二个 Panel 实例读到第一节的状态，断言全串。
const shellStates = []
const shellRefs = []
const shellEffectsRun = new Set()
let shellHookIdx = 0
let shellDirty = false
const shellReact = {
  createElement: (type, props, ...children) => ({
    type,
    props: { ...(props || {}), children: children.filter((c) => c !== null && c !== undefined && c !== false) },
  }),
  useState(init) {
    const i = shellHookIdx++
    if (!(i in shellStates)) shellStates[i] = typeof init === 'function' ? init() : init
    const set = (value) => {
      const next = typeof value === 'function' ? value(shellStates[i]) : value
      if (next !== shellStates[i]) { shellStates[i] = next; shellDirty = true }
    }
    return [shellStates[i], set]
  },
  useRef(init) {
    const i = shellHookIdx++
    if (!(i in shellRefs)) shellRefs[i] = { current: init }
    return shellRefs[i]
  },
  useEffect(fn) {
    const i = shellHookIdx++
    if (shellEffectsRun.has(i)) return
    shellEffectsRun.add(i)
    fn()
  },
}

// 假板 / 假会话：管家是 session-butler0，另一条派过活，再一条全新的（没标题）。
const shellBoard = {
  project: '独立窗口任命测试',
  mainline: '面板上直接任命管家',
  butler: { sessionId: 'session-butler0', claimedAt: '2026-11-01T00:00:00.000Z' },
  cards: [{ id: 'c1', title: '派过活的卡', status: 'doing', sessionId: 'session-work0001' }],
  proposals: [],
}
const shellSessions = [
  { id: 'session-butler0', bytes: 2048, mtime: Date.now(), title: '现在是管家' },
  { id: 'session-work0001', bytes: 4096, mtime: Date.now(), title: '派过活的会话' },
  { id: 'session-fresh001', bytes: 300, mtime: Date.now(), title: '' },
]

// 假 document：createElement 给的东西要能过 copyText 的旧路子（setAttribute/select/append/remove）。
const shellMakeEl = () => ({
  style: {}, value: '',
  setAttribute() {}, removeAttribute() {}, select() {}, focus() {}, blur() {},
  appendChild() {}, removeChild() {}, addEventListener() {}, removeEventListener() {},
})
const shellDoc = {
  baseURI: 'http://127.0.0.1:60578/',
  hidden: false,
  addEventListener() {},
  removeEventListener() {},
  getElementById: () => null,
  createElement: () => shellMakeEl(),
  body: { appendChild() {}, removeChild() {}, children: [] },
  // 旧路子明确走不通：手动档（返回 'manual'）才验得到「把全文摊出来」。
  execCommand: () => false,
}
const shellStorage = new Map()
const shellClipboardWrites = []
let shellClipboardThrows = false
const shellRequests = []
let shellReleaseOpen = null
let shellHoldOpen = null
const SHELL_BOOTWORD = '# 管家开机词（独立窗口那份）\n\n你现在是一个【项目管家】。\n'

globalThis.document = shellDoc
globalThis.localStorage = {
  getItem: (key) => (shellStorage.has(key) ? shellStorage.get(key) : null),
  setItem: (key, value) => { shellStorage.set(key, String(value)) },
  removeItem: (key) => { shellStorage.delete(key) },
}
globalThis.location = { origin: 'http://127.0.0.1:60578', search: '' }
Object.defineProperty(globalThis, 'navigator', {
  value: {
    clipboard: {
      writeText: async (value) => {
        if (shellClipboardThrows) throw new Error('NotAllowedError')
        shellClipboardWrites.push(String(value))
      },
    },
  },
  configurable: true,
  writable: true,
})
globalThis.fetch = async (url, init) => {
  const path = String(url)
  const method = String(init?.method ?? 'GET').toUpperCase()
  const body = init?.body ? JSON.parse(init.body) : null
  shellRequests.push({ url: path, method, body })
  if (path.includes('bootword')) {
    return { json: async () => ({ ok: true, text: SHELL_BOOTWORD, bytes: SHELL_BOOTWORD.length }) }
  }
  if (path.includes('/open') && method === 'POST') {
    // 「开张中…」那一档要看得到：把响应挂住，等断言完再放行。
    if (shellHoldOpen) await shellHoldOpen
    return {
      json: async () => ({
        ok: true,
        already: false,
        createdBoard: false,
        sessionId: body?.sessionId,
        mode: 'queue',
        butler: { sessionId: body?.sessionId, claimedAt: new Date().toISOString() },
        bootwordFrom: 'workspace',
        bootwordBundled: false,
        bootwordBytes: SHELL_BOOTWORD.length,
      }),
    }
  }
  return { json: async () => ({ ok: true, board: shellBoard, sessions: shellSessions }) }
}

// 壳里的两个事实照搬：window.__BUTLER_STANDALONE__ = true，以及 __ModuleLoader__ 接出口。
let shellCaptured = null
let shellPanelEl = null
const shellWindow = {
  __BUTLER_STANDALONE__: true,
  __ModuleLoader__: { load: (mod) => { shellCaptured = mod } },
}
// eslint-disable-next-line no-new-func
new Function('window', clientSource)(shellWindow)
const shellMod = shellCaptured.factory((name) => {
  if (name === 'react') return shellReact
  if (name === 'react-dom/client') return { createRoot: () => ({ render: (el) => { shellPanelEl = el } }) }
  throw new Error('未知模块：' + name)
})
shellMod.apply({ get: () => undefined })
const ShellPanel = shellPanelEl.type

let shellTree = null
const redrawShell = () => {
  shellHookIdx = 0
  shellTree = ShellPanel({ ctx: { get: () => undefined } })
  return shellTree
}
async function renderShell() {
  for (let i = 0; i < 40; i += 1) {
    shellHookIdx = 0
    shellDirty = false
    ShellPanel({ ctx: { get: () => undefined } })
    if (!shellDirty) break
    await new Promise((r) => setTimeout(r, 5))
  }
  await new Promise((r) => setTimeout(r, 40))
  return redrawShell()
}
const shellSettle = () => new Promise((r) => setTimeout(r, 60))
const shellNodes = () => walk(shellTree)
const shellButtons = (label) => shellNodes().filter((n) => n.type === 'button' && text(n) === label)

await renderShell()
await renderShell()

// —— 1. 会话列表：每条会话一行，管家那行整行高亮 + 胶囊 + 「派过活」小标 ——
const shellRows = () => shellNodes().filter((n) => String(n.props?.style?.borderLeft ?? '').startsWith('2px solid'))
check('会话区列的是全部会话（' + shellSessions.length + ' 行）',
  shellRows().length === shellSessions.length, 'got=' + shellRows().length)
check('管家那一行整行高亮（accent 左边框）',
  shellRows().some((n) => String(n.props.style.borderLeft).includes('var(--butler-accent)')),
  JSON.stringify(shellRows().map((n) => n.props.style.borderLeft)))
check('非管家那几行左边框是透明的（不整屏染色）',
  shellRows().filter((n) => String(n.props.style.borderLeft).includes('transparent')).length === shellSessions.length - 1,
  String(shellRows().length))
check('管家那一行有「管家」胶囊（无 CSS 类，按文案 + 圆角认）',
  shellNodes().filter((n) => n.type === 'span' && text(n) === '管家' && String(n.props?.style?.borderRadius) === '999').length === 1,
  '')
check('有卡认领的会话挂「派过活」小标',
  shellNodes().filter((n) => n.type === 'span' && text(n) === '派过活').length === 1,
  'got=' + shellNodes().filter((n) => n.type === 'span' && text(n) === '派过活').length)

// —— 2. 开张按钮：每个会话一颗，管家那颗「已开张」且禁用 ——
check('每个非管家会话一颗「开张」',
  shellButtons('开张').length === shellSessions.length - 1,
  'got=' + shellButtons('开张').length + ' / 期望 ' + (shellSessions.length - 1))
const shellDoneBtn = shellButtons('已开张')[0]
check('管家那一行的按钮是「已开张」', shellDoneBtn !== undefined, 'got=' + shellButtons('已开张').length)
check('「已开张」是禁用的', shellDoneBtn?.props?.disabled === true, String(shellDoneBtn?.props?.disabled))
check('「开张」都是可点的', shellButtons('开张').every((n) => !n.props?.disabled),
  JSON.stringify(shellButtons('开张').map((n) => n.props?.disabled)))

// —— 3. 复制开机词：先要全文，再走 navigator.clipboard.writeText ——
shellRequests.length = 0
shellClipboardWrites.length = 0
const shellCopyBtn = shellButtons('复制开机词')[0]
check('会话区有「复制开机词」按钮', shellCopyBtn !== undefined, JSON.stringify(shellButtons('复制开机词').map(text)))
shellCopyBtn.props.onClick()
await shellSettle()
check('点复制会去要开机词（GET butler/api/bootword）',
  shellRequests.some((r) => r.method === 'GET' && String(r.url).includes('butler/api/bootword')),
  JSON.stringify(shellRequests.map((r) => r.method + ' ' + r.url)))
check('开机词走 navigator.clipboard.writeText',
  shellClipboardWrites.length === 1 && shellClipboardWrites[0] === SHELL_BOOTWORD,
  JSON.stringify(shellClipboardWrites))
await renderShell()
check('剪贴板成了就不摊全文', bootwordAreas(shellNodes()).length === 0,
  'got=' + bootwordAreas(shellNodes()).length)

// 剪贴板被拒 → 退回手动档：全文摊出来、只读、toast 说清楚
shellClipboardThrows = true
await renderShell()
shellRequests.length = 0
shellButtons('复制开机词')[0].props.onClick()
await shellSettle()
await renderShell()
const shellAreas = bootwordAreas(shellNodes())
check('剪贴板被拒时把开机词全文摊出来', shellAreas.length === 1, 'got=' + shellAreas.length)
check('摊出来的就是开机词全文', shellAreas[0]?.props?.value === SHELL_BOOTWORD,
  JSON.stringify(String(shellAreas[0]?.props?.value ?? '').slice(0, 24)))
check('摊出来的文本框是只读的（防误改）', shellAreas[0]?.props?.readOnly === true,
  String(shellAreas[0]?.props?.readOnly))
check('剪贴板被拒时 toast 说明白了', text(shellTree).includes('自己选一下复制'), '')

// —— 4. 点「开张」→ POST butler/api/open { sessionId }，不再发 butler/api/butler ——
shellClipboardThrows = false
await renderShell()
shellRequests.length = 0
shellHoldOpen = new Promise((resolve) => { shellReleaseOpen = resolve })
const shellOpenBtn = shellButtons('开张')[0]
check('点之前有一颗可点「开张」', shellOpenBtn !== undefined, 'got=' + shellButtons('开张').length)
shellOpenBtn.props.onClick()
await new Promise((r) => setTimeout(r, 20))
redrawShell()
const shellOpeningBtn = shellButtons('开张中…')[0]
check('点下去按钮变「开张中…」', shellOpeningBtn !== undefined,
  JSON.stringify(shellButtons('开张中…').map(text)))
check('「开张中…」期间按钮禁用', shellOpeningBtn?.props?.disabled === true,
  String(shellOpeningBtn?.props?.disabled))
shellReleaseOpen()
shellHoldOpen = null
await shellSettle()
await renderShell()
const shellOpenReq = shellRequests.filter((r) => r.method === 'POST')
  .find((r) => String(r.url).includes('butler/api/open'))
check('点开张发 POST butler/api/open', shellOpenReq !== undefined,
  JSON.stringify(shellRequests.filter((r) => r.method === 'POST').map((r) => r.url)))
check('开张 body 带 sessionId', shellOpenReq?.body?.sessionId === 'session-work0001',
  JSON.stringify(shellOpenReq?.body))
check('开张 body 只有 sessionId（不碰卡）',
  JSON.stringify(Object.keys(shellOpenReq?.body ?? {})) === JSON.stringify(['sessionId']),
  JSON.stringify(Object.keys(shellOpenReq?.body ?? {})))
check('点开张不再单独发 POST butler/api/butler',
  shellRequests.filter((r) => r.method === 'POST' && String(r.url).includes('butler/api/butler')).length === 0,
  JSON.stringify(shellRequests.filter((r) => r.method === 'POST').map((r) => r.url)))

// ————————————————————————————————————————————————
// 四、收尾：真实 board.json / 插件自带开机词 一个字节没动
// ————————————————————————————————————————————————
checkRealBoardUnchanged(REAL_BOARD, check)
check('真实 管家开机词.md 还在（没被测试删掉）', (() => {
  try { return readFileSync(REAL_BOOTWORD, 'utf8').includes('项目管家') } catch { return false }
})())
// c55 的核心不变量：插件自带那份是真源码，跑完 sha256 必须跟跑之前一样。
// 这条比「文件还在」强——文件在但内容被改过（或根本没挪回来）同样算失败。
const bundledAfter = createHash('sha256').update(readFileSync(BUNDLED_BOOTWORD)).digest('hex')
check('真源码 src/dsh-butler/管家开机词.md 的 sha256 没变', bundledAfter === bundledHash,
  bundledAfter === bundledHash ? bundledHash.slice(0, 12) : bundledHash.slice(0, 12) + ' -> ' + bundledAfter.slice(0, 12))
// 备份名残留 = 上一次跑到一半被 kill 的痕迹（真源码被挪走过）。有就是有，不许当没看见。
check('真源码目录里没留下 .t43-bak 备份残骸',
  readdirSync(fileURLToPath(new URL('../src/dsh-butler/', import.meta.url)))
    .every((name) => !name.endsWith('.t43-bak')),
  JSON.stringify(readdirSync(fileURLToPath(new URL('../src/dsh-butler/', import.meta.url)))))

rmSync(tmpRoot, { recursive: true, force: true })
rmSync(pluginCopyRoot, { recursive: true, force: true })
rmSync(copyWsRoot, { recursive: true, force: true })

console.log(failures.length ? `\n${failures.length} 项失败` : `\n全绿（共 ${checks} 条断言）`)
process.exit(failures.length ? 1 : 0)
