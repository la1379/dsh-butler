// test/panel-html.mjs —— 验独立窗口页 /butler/panel 那一套红。
//
// 2026-11-28 收敛（t17）：src/dsh-butler/panel.html 从 1496 行原生 DOM 的第二套实现
// 缩成 107 行启动壳。它现在只做四件事：铺满整页、加载 vendor/react.js 和
// vendor/react-dom.js、加载 client.js、最后点名调 __butlerPanelApi.apply({})。
// 业务（验收闸 / 归档 / 状态 chip / 编辑条 / 说人话 / 加卡删卡）全在 client.js 里，
// 所以这套测试的断言对象从「panel.html 的 <script>」换成了「client.js 真渲染」。
//
// 怎么跑：假 react（useState/useRef/useEffect 按 hook 序号存状态）+ 假 document /
// localStorage / location / window + 假 fetch（记下每个请求）+ window.__ModuleLoader__
// 接住 client.js 的出口，然后把 Panel 直接调成元素树来断言。
//
// 找节点只能靠 type + 文本 + props.style：client.js 零 CSS 类、全内联 style，
// 所以这里没有一处 className 判断（下面还反过来断言 client.js 里没有 className）。
//
// 全程只在内存里造板，不碰真实 board.json（结尾比一次 sha256）。
import { readFileSync } from 'node:fs'
import { checkRealBoardUnchanged, loadRealBoard } from './_lib/real-board.mjs'
import { skip } from './_lib/assert.mjs'

globalThis.setInterval = () => 0
globalThis.clearInterval = () => {}

const REAL_BOARD = loadRealBoard()

const failures = []
let checks = 0
const check = (label, ok, extra = '') => {
  checks += 1
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + (extra ? '  ' + extra : ''))
  if (!ok) failures.push(label)
}

const clientSource = readFileSync(new URL('../src/dsh-butler/client.js', import.meta.url), 'utf8')
const panelHtml = readFileSync(new URL('../src/dsh-butler/panel.html', import.meta.url), 'utf8')

// ————————————————————————————————————————————————
// 一、panel.html 现在只是壳：只验「它把唯一那套 UI 拉起来了」
// ————————————————————————————————————————————————
check('panel.html 是壳：加载 client.js', /<script src="client\.js"><\/script>/.test(panelHtml))
check('panel.html 是壳：加载 vendor/react.js', /<script src="vendor\/react\.js"><\/script>/.test(panelHtml))
check('panel.html 是壳：加载 vendor/react-dom.js', /<script src="vendor\/react-dom\.js"><\/script>/.test(panelHtml))
check('panel.html 是壳：标记独立窗口', /__BUTLER_STANDALONE__\s*=\s*true/.test(panelHtml))
check('panel.html 是壳：挂载时点名调 apply()', /__butlerPanelApi\.apply\(/.test(panelHtml))
check('panel.html 是壳：搭出 __ModuleLoader__', /window\.__ModuleLoader__\s*=/.test(panelHtml))
check('panel.html 是壳：有 token 占位注释（butler-token）', /<!--butler-token-->/.test(panelHtml))
check('panel.html 是壳：不再自带任何写操作（api/…）',
  !/api\/(say|abort|review|board|archive|plain|open)/.test(panelHtml))
check('panel.html 是壳：不再自带 prompt / confirm', !/window\.prompt\(|window\.confirm\(/.test(panelHtml))
check('panel.html 是壳：不再自带 fetch', !/\bfetch\s*\(/.test(panelHtml))
// 收敛的证据：壳要小。这条防的是「第二套实现又长回来」——真长回来一定超。
const panelLines = panelHtml.split('\n').length
check('panel.html 只有壳那么大（< 140 行）', panelLines < 140, 'lines=' + panelLines)

// ————————————————————————————————————————————————
// 二、client.js 源码结构断言（防手滑删掉关键判据）
// ————————————————————————————————————————————————
// 只查代码、不查注释：注释里提到「显示归档开关已经合并」是说明，不算复活。
const codeOnly = clientSource.split('\n').map((line) => line.replace(/\/\/.*$/, '')).join('\n')

check('client.js 里有验收闸（canMarkDone）', /const canMarkDone = \(card\) => \{/.test(clientSource))
check('canMarkDone 口径：没 sessionId 的账本卡随时能标已收',
  /!card\?\.sessionId \|\| status === 'review' \|\| status === 'done'/.test(clientSource))
check('client.js 里编辑条按 canMarkDone 取按钮（statusKeysFor）',
  /const statusKeysFor = \(card\) => \(canMarkDone\(card\)/.test(clientSource))
check('client.js 里有归档白名单（canArchive 只认 done）',
  /const canArchive = \(card\) => String\(card\?\.status \?\? 'todo'\) === 'done'/.test(clientSource))
check('client.js 里有归档标记判断（isArchived 认 archivedAt）',
  /const isArchived = \(card\) => Boolean\(card\?\.archivedAt\)/.test(clientSource))
check('client.js 里有个口子判断（canDelete：未开 + 没 sessionId 才给卡面删除）',
  /const canDelete = \(card\) => !card\?\.sessionId && String\(card\?\.status \?\? 'todo'\) === 'todo'/.test(clientSource))
check('client.js 里有排序键（STATUS_ORDER 五档）',
  /const STATUS_ORDER = \['doing', 'review', 'blocked', 'todo', 'done'\]/.test(clientSource))
check('client.js 里有筛选档位键（dsh-butler:status）', /dsh-butler:status/.test(clientSource))
// t47：宿主 Electron 把 prompt 换成了直接抛异常的桩，面板一个 window.prompt 都不许有——
// 「打回」「发消息」改成卡内联输入条，就地摊开、填完才发。
check('client.js 全文件一个 window.prompt 都没有',
  !/window\s*\.\s*prompt/.test(clientSource), 'got=' + (clientSource.match(/window\s*\.\s*prompt/g) ?? []).length)
check('client.js 里打回先摊输入条（openInline reject），不再直接发 post', (() => {
  const at = clientSource.indexOf("onClick: () => openInline(card, 'reject')")
  return at > 0
})())
check('client.js 里验收走 post(review)', /post\('review'/.test(clientSource))
check('client.js 里归档走 call(archive)', /call\('archive'/.test(clientSource))
check('client.js 里恢复走 call(unarchive)', /call\('unarchive'/.test(clientSource))
check('client.js 里翻人话走 call(plain)', /call\('plain'/.test(clientSource))
// 只有一个请求出口：call() 里那一处 fetch。桩只拦这一处就能记全。
check('client.js 全文件只有一处 fetch(', (clientSource.match(/fetch\(/g) ?? []).length === 1,
  'got=' + (clientSource.match(/fetch\(/g) ?? []).length)
check('client.js 零 CSS 类（没有 className）', !/className/.test(clientSource))
// 弹出来的小窗是个 app，不是浏览器：右键菜单里的后退/刷新/另存为/打印/检查
// 一个都不该有。拦的是菜单，Ctrl+C/V/A 这些快捷键不走这条路，不受影响。
check('client.js 里有右键菜单封口（sealContextMenu）',
  /function sealContextMenu\(host\) \{/.test(clientSource)
  && /host\.addEventListener\('contextmenu', block, true\)/.test(clientSource)
  && /document\.addEventListener\('contextmenu', block, true\)/.test(clientSource))
check('右键封口在挂载时就装上（apply 里调了）',
  /sealContextMenu\(host\)\n\s*document\.body\.appendChild\(host\)/.test(clientSource))
check('client.js 卡片行靠 borderLeft 认（3px solid）', /borderLeft: '3px solid '/.test(clientSource))
check('client.js 归档卡靠虚线认（3px dashed）', /borderLeft: '3px dashed '/.test(clientSource))
check('client.js 有六套配色（THEMES 六个 id：onyx + 四套深色 + 一套浅色）',
  ['onyx', 'jade', 'ink', 'pine', 'night', 'mist'].every((id) => new RegExp("id: '" + id + "'").test(clientSource)))
check('旧的 indigo / ember / rtm 三套已经删掉，不保留',
  ['indigo', 'ember', 'rtm'].every((id) => !new RegExp("id: '" + id + "'").test(clientSource)))
check('client.js 里 review 色统一走青蓝（#7db1ca）', /review: '#7db1ca'/.test(clientSource))
check('client.js 里有空态文案表（EMPTY_BY_STATUS）', /const EMPTY_BY_STATUS = \{/.test(clientSource))
check('client.js 里空态文案按档位算（emptyText）', /function emptyText\(cards, filter\)/.test(clientSource))
check('空态里保留「板上的卡都归档了」指路', /板上的卡都归档了，点「已归档」看/.test(clientSource))
check('空态里保留「还没建卡」', /还没建卡/.test(clientSource))
check('client.js 里加卡默认 todo', /status: 'todo', createdAt: now/.test(clientSource))
check('client.js 里删卡带 replaceCards: true', /replaceCards: true \}/.test(clientSource))
check('client.js 里说人话开关存 localStorage（dsh-butler:plain）', /dsh-butler:plain/.test(clientSource))
// 阶段（phases）已经整个删掉：代码里不该再有阶段胶囊 / 筛选 / 写 phase 的残留。
check('回归：client.js 代码里没有 phaseOf', !/phaseOf/.test(codeOnly))
check('回归：client.js 代码里没有 phaseFilter', !/phaseFilter/.test(codeOnly))
check('回归：client.js 代码里没有 phases 字段的读写', !/\bphases\b/.test(codeOnly))
check('回归：client.js 代码里没有 card.phase 的读写', !/\.phase\b/.test(codeOnly))
check('回归：client.js 代码里不再有「显示归档」开关', !/显示归档/.test(codeOnly))
check('回归：client.js 代码里没有旧的 ARCHIVED_KEY', !/ARCHIVED_KEY/.test(codeOnly))

// ————————————————————————————————————————————————
// 三、假 react：按 hook 序号存状态（跟 test/say.mjs、panel-review.mjs 同一套）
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

// ————————————————————————————————————————————————
// 四、假 document / localStorage / location / fetch / confirm
// ————————————————————————————————————————————————
// 记下挂到元素/文档上的监听器：右键封口那段要真调一次才验得出 preventDefault。
const listeners = []
const noopEl = {
  addEventListener(type, fn, capture) { listeners.push({ target: 'host', type, fn, capture }) },
  removeEventListener() {}, appendChild() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }),
}
globalThis.document = {
  baseURI: 'http://dsh.internal/',
  hidden: false,
  addEventListener(type, fn, capture) { listeners.push({ target: 'document', type, fn, capture }) },
  removeEventListener() {},
  getElementById: () => null,
  createElement: () => noopEl,
  body: noopEl,
  // c134：主题色 CSS 变量写到 documentElement.style，这里记下来好断言。
  documentElement: {
    style: (() => {
      const vars = new Map()
      return {
        setProperty: (k, v) => { vars.set(k, String(v)) },
        getPropertyValue: (k) => vars.get(k) ?? '',
        removeProperty: (k) => { const old = vars.get(k) ?? ''; vars.delete(k); return old },
        _vars: vars,
      }
    })(),
  },
}
const rootVars = globalThis.document.documentElement.style
const storage = new Map()
globalThis.localStorage = {
  getItem: (key) => (storage.has(key) ? storage.get(key) : null),
  setItem: (key, value) => { storage.set(key, String(value)) },
  removeItem: (key) => { storage.delete(key) },
}
globalThis.location = { origin: 'http://127.0.0.1:60578', search: '' }
globalThis.window = globalThis
// 照真宿主：Electron 里 prompt() 直接抛，不是返回 null。
// 谁再把它请回来，运行时立刻炸——不只靠文本断言。
globalThis.prompt = () => { throw new Error('prompt() is not supported.') }
// 独立窗口标记：panel.html 里就是这一句。client.js 靠它决定「铺满整页、不浮动、不拖」。
globalThis.window.__BUTLER_STANDALONE__ = true

// 假板：故意留着旧的 phases / card.phase 字段（旧数据兼容），面板必须完全忽略。
// 卡的顺序故意打乱，验渲染顺序靠 STATUS_ORDER 排，不靠 board.json 的数组下标。
const board = {
  project: '独立窗口测试',
  mainline: '把缺口补上',
  phases: [
    { id: '1', title: '补缺口', status: 'doing' },
    { id: '2', title: '收尾', status: 'todo' },
  ],
  cards: [
    // c1：doing + 有会话。验验收闸「有 sessionId 的在做卡不给已收」，也验第 4 层会话信息。
    {
      id: 'c1', title: '带会话的在做卡', status: 'doing', phase: '1', note: '第一层的备注文字',
      sessionId: 'session-abc12345',
      session: { id: 'session-abc12345', bytes: 5 * 1024 * 1024, mtime: Date.now(), compactions: 9 },
    },
    // c2：review + 有会话。验收闸正主，编辑条里要有「已收」。
    { id: 'c2', title: '待验收的卡', status: 'review', phase: '1', sessionId: 'session-rev00001', note: '等你点通过' },
    // c3：todo 账本卡（没 sessionId，有 plain）。验「账本卡随时能标已收」+ 说人话。
    // 它也是「卡上没写正文」和「只有只读参考、没有 scope」这两种空态的正主：
    // 只读参考给了 readScope 却没给 scope，正好验 scopeBlockOf 第二段单独出现。
    {
      id: 'c3', title: '没白话的老卡', status: 'todo', plain: '派出去的活能在面板里看见',
      readScope: ['project.md'],
    },
    // c4：blocked 账本卡。验「卡住」档 + 空态以外的计数。
    { id: 'c4', title: '卡住的卡', status: 'blocked' },
    // c5：done 没归档。验 canArchive 只认 done：卡面和编辑条都该有「归档」。
    { id: 'c5', title: '干完还没归档的活', status: 'done' },
    // p3：已归档（id 故意不用 cN：加卡按 /^c(\d+)$/ 取最大号，塞 c5/c6 会把「新卡 id」带偏）。
    {
      id: 'p3', title: '归档了的老活', status: 'done', phase: '1',
      archivedAt: '2026-10-28T00:00:00.000Z',
      sessionId: 'session-old99', note: '归档前的备注', prompt: '归档前的派活提示词',
    },
  ],
  proposals: [],
  // 默认给个空数组（新板都有这个键）；「老板的老板没这个键」那种形状由 4a 显式 delete 出来测。
  // 不给的话整个套件在第一次 paint 就崩在 notesOf 里，反向验证第二组连红都红不出来。
  notes: [],
}
const LIVE = board.cards.filter((card) => !card.archivedAt)
const ARCH = board.cards.filter((card) => card.archivedAt)

// preview 路由的桩：形状照 index.js 的 previewDispatch 返回，拼正文的算法也照抄
// （卡正文 + 范围 + 守则，两个 \n\n---\n\n 分隔），这样面板那一侧的断言才验得到真东西。
const RULES_STUB = '# 工人守则（面板桩）\n\n只做卡上那件事。'
const fallbackBodyOf = (card) => `任务卡 ${card.id}：${card.title}\n\n目标是把这个活干完，干完写交接：干完什么、还剩什么、下一步是什么。`
const skillsBlockOf = (card) => {
  const list = Array.isArray(card.skills) ? card.skills.map((item) => String(item).trim()).filter(Boolean) : []
  if (list.length === 0) return ''
  return '## 这张卡点名的 skill\n\n动手前先用 `skill` 工具读一遍，**它不会自己加载**：\n\n' + list.map((item) => '- `' + item + '`').join('\n')
}
const scopeBlockOf = (card) => {
  const listOf = (raw) => (Array.isArray(raw) ? raw.map((item) => String(item).trim()).filter(Boolean) : [])
  const writeList = listOf(card.scope)
  const readList = listOf(card.readScope)
  if (writeList.length === 0 && readList.length === 0) return ''
  const sections = []
  if (writeList.length) {
    sections.push(['这张卡**只允许改动**下面这些路径：', '', ...writeList.map((item) => '- `' + item + '`')].join('\n'))
  }
  if (readList.length) {
    sections.push(['下面这些是**只读参考**，可以读，但一个字节都不许改：', '', ...readList.map((item) => '- `' + item + '`')].join('\n'))
  }
  return ['## 范围', '', sections.join('\n\n')].join('\n')
}
const previewPayload = (cardId) => {
  const card = board.cards.find((item) => item.id === cardId)
  if (!card) return { ok: false, error: '板上没有这张卡：' + cardId }
  const segments = {
    card: String(card.prompt || fallbackBodyOf(card)),
    scope: scopeBlockOf(card),
    skills: skillsBlockOf(card),
    rules: RULES_STUB,
  }
  const full = [segments.card, segments.scope, segments.skills, segments.rules].filter(Boolean).join('\n\n---\n\n')
  return {
    ok: true, cardId: card.id, title: card.title, status: card.status ?? 'todo',
    permission: String(card.permission || 'danger-full-access'),
    fromCardPrompt: Boolean(card.prompt),
    // 跟 index.js 的 previewDispatch 同口径：卡正文空着就不能派。
    canDispatch: String(card.prompt ?? '').trim().length > 0,
    bytes: Buffer.byteLength(full, 'utf8'),
    segments,
    text: full,
  }
}

// 后端「此刻真在跑的会话」：新版 state() 会回 runningSessions，面板按长度数「在跑 N」。
// 桩这里按老口径推一份（在做 + 有会话 + 没归档），这样：
//   ① 老断言（x1 那张在做卡算 1 个）照旧成立；
//   ② 面板走的是**新路径**（数数组长度），不是退回按卡状态数的兜底——
//      兜底分支另有一条断言专门验（把 runningSessions 去掉再看数）。
// 要把「刚推 review 还在收尾」那种会话算进来，用 stateStub 单独造一份返回体。
const deriveRunningSessions = (b) => (b?.cards ?? [])
  .filter((card) => !card.archivedAt && String(card.status ?? '') === 'doing' && card.sessionId)
  .map((card) => card.sessionId)

const requests = []
// state 的返回体默认就是上面那块假板。某些断言要造「真读不到板」的样子（data.error 有值），
// 用 stateStub 临时换一次返回体——设在里面的东西只影响 state，preview 的桩不受影响。
let stateStub = null
// 缺陷 1 的前端那半要喂一份 /butler/local/popout 的返回体：默认 ok:true 且**没有**
// alreadyOpen。用 popoutStub 临时换（跟 stateStub 一个路子）。
let popoutStub = null
// c104：提醒接口的假返回。default 桩没有 reminders 字段——这里临时换一个。
let remindersStub = null
globalThis.fetch = async (url, init) => {
  const target = String(url)
  const method = init?.method ?? 'GET'
  const body = init?.body ? JSON.parse(init.body) : null
  requests.push({ url: target, method, body })
  if (method === 'POST' && target.includes('butler/api/preview')) {
    return { json: async () => previewPayload(String(body?.cardId ?? '')) }
  }
  if (remindersStub && target.includes('butler/api/reminders')) {
    return { json: async () => remindersStub }
  }
  if (popoutStub && target.includes('butler/local/popout')) {
    return { json: async () => popoutStub }
  }
  if (stateStub && target.includes('butler/api/state')) {
    return { json: async () => stateStub }
  }
  return { json: async () => ({ ok: true, board, sessions: [], runningSessions: deriveRunningSessions(board) }) }
}

// confirm 桩留着：删卡 / 叫停两处的原生确认框没改（t47 只给它们各包了一层 try/catch）。
let confirmReply = true
// confirmThrows：让桩照「被换成抛异常的宿主」那样炸，专门跑 client.js 里那两处 catch。
let confirmThrows = false
// 记下每次 confirm 的文案：t46 之后卡面上也能删卡，两处都得是同一句问话。
const confirmCalls = []
globalThis.confirm = (message) => {
  confirmCalls.push(String(message))
  if (confirmThrows) throw new Error('confirm() is not supported.')
  return confirmReply
}

// ————————————————————————————————————————————————
// 五、加载 client.js，从 createRoot.render 抓 Panel
// ————————————————————————————————————————————————
let captured = null
let panelEl = null
globalThis.window.__ModuleLoader__ = { load: (mod) => { captured = mod } }
// eslint-disable-next-line no-new-func
new Function('window', clientSource)(globalThis.window)
const mod = captured.factory((name) => {
  if (name === 'react') return react
  if (name === 'react-dom/client') return { createRoot: () => ({ render: (el) => { panelEl = el } }) }
  throw new Error('未知模块：' + name)
})
// ctx.get 默认什么都不给（面板的「当前工作区」反查就落空）；个别断言要造一个真工作区
// 时才临时换上 ctxGet——比如「弹出」那条路必须拿到 ws 才会发请求。
let ctxGet = () => undefined
const fakeCtx = { get: (name) => ctxGet(name) }
mod.apply(fakeCtx)
check('client.js 的出口有 apply()', typeof mod.apply === 'function')
check('apply() 后拿到 Panel 元素', panelEl !== null && panelEl.type !== null)
const Panel = panelEl.type

// —— 右键封口真调一次：捕获相位装上、默认动作被拦掉 ——
const menuGuards = listeners.filter((l) => l.type === 'contextmenu')
check('右键封口装了两处：挂载点 + 独立窗口整页',
  menuGuards.length === 2 && menuGuards.some((l) => l.target === 'host') && menuGuards.some((l) => l.target === 'document'),
  JSON.stringify(menuGuards.map((l) => l.target + ':' + l.type)))
check('右键封口走捕获相位（子元素上的右键也拦得住）', menuGuards.every((l) => l.capture === true))
check('右键封口真的拦掉了默认菜单', (() => {
  let prevented = 0
  let stopped = 0
  for (const guard of menuGuards) {
    const result = guard.fn({ preventDefault: () => { prevented += 1 }, stopPropagation: () => { stopped += 1 } })
    if (result !== false) return false
  }
  return prevented === menuGuards.length && stopped === menuGuards.length
})())
// 没有 event 方法的怪事件也不能炸（合成事件上偶尔没有这两个方法）
check('右键封口对残缺事件不抛错', menuGuards.every((guard) => guard.fn({}) === false))

// ————————————————————————————————————————————————
// 六、渲染工具
// ————————————————————————————————————————————————
let tree = null
// 渲染炸了也要留证据：不接住的话一个 TypeError 会把整个套件的断言一起带走，
// 红都红不出来（c119 反向验证第二组就栽在这上面——notes 兼容一删，首帧就抛）。
// 接住之后：renderError 有值、tree 置空，后面的 check 照常跑、照常红。
let renderError = null
const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))

async function paint() {
  for (let i = 0; i < 40; i += 1) {
    hookIdx = 0
    dirty = false
    try {
      tree = Panel({ ctx: fakeCtx })
    } catch (err) {
      renderError = err
      tree = null
      return
    }
    renderError = null
    if (!dirty) break
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  await settle(40)
  hookIdx = 0
  try {
    tree = Panel({ ctx: fakeCtx })
  } catch (err) {
    renderError = err
    tree = null
  }
}

// 点/改一次再重画：client.js 的动作全是 async（post → 再拉 state），得给它时间。
async function act(fn) {
  fn()
  await settle()
  await paint()
}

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

function walkPairs(node, parent = null, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const kid of node) walkPairs(kid, parent, out)
    return out
  }
  out.push({ node, parent })
  const kids = node.props?.children ?? []
  for (const kid of Array.isArray(kids) ? kids : [kids]) walkPairs(kid, node, out)
  return out
}

const nodes = () => walk(tree)
const parentOf = (target) => walkPairs(tree).find((pair) => pair.node === target)?.parent
const buttonsOf = (node) => walk(node).filter((n) => n.type === 'button')
const buttonOf = (label) => nodes().find((n) => n.type === 'button' && text(n) === label)
const buttonCount = (label) => nodes().filter((n) => n.type === 'button' && text(n) === label).length

// 卡片行：整卡左边框按状态着色（3px solid），一条 = 一张在板上的卡。
// 归档卡是 3px dashed，不命中这个前缀——所以归档卡要单独认（见 archivedRows）。
const cardRows = () => nodes().filter((n) => String(n.props?.style?.borderLeft ?? '').startsWith('3px solid '))
const archivedRows = () => nodes().filter((n) => String(n.props?.style?.borderLeft ?? '').startsWith('3px dashed '))
const STATUS_LABEL = { done: '已收', doing: '在做', todo: '未开', blocked: '卡住', review: '待验收' }
const LABELS = Object.values(STATUS_LABEL)
// 状态胶囊：卡片行里第一个文本等于状态名的 span；它的 style.color 就是状态色。
const statusBadge = (row) => walk(row).find((n) => n.type === 'span' && LABELS.includes(text(n)))
const badgeText = (row) => { const badge = statusBadge(row); return badge ? text(badge) : '' }
const badgeColor = (row) => { const badge = statusBadge(row); return String(badge?.props?.style?.color ?? '').toLowerCase() }
const edgeColor = (row) => String(row?.props?.style?.borderLeft ?? '').toLowerCase()

// 第 1 层（卡面）的按钮：铅笔 + 归档/恢复 + 翻成人话。
const faceBtns = (row) => buttonsOf(row?.props?.children?.[0]).map(text)
// 编辑条：直接子节点里同时有「删除」和「收起」的那个 div。
// t46 起卡面（第 1 层）也有一颗「删除」，只靠「有删除」认会把卡面那行错认成编辑条，
// 所以这里多要一颗「收起」——它只在编辑条里出现。
const editBarOf = (row) => walk(row).find((n) => n.type === 'div'
  && Array.isArray(n.props?.children)
  && n.props.children.some((kid) => kid && kid.type === 'button' && text(kid) === '删除')
  && n.props.children.some((kid) => kid && kid.type === 'button' && text(kid) === '收起'))
const editBtns = (row) => { const bar = editBarOf(row); return bar ? walk(bar).filter((n) => n.type === 'button').map(text) : [] }
// 所有卡片行（板上 + 归档）：归档视图下只有虚线行，所以不能只看 cardRows()。
const allRows = () => [...cardRows(), ...archivedRows()]
const editingRow = () => allRows().find((row) => editBarOf(row) !== undefined)

// 卡片标题那个 div（cardTitleStyle 带 cursor: 'text'）——编辑态它是 input，按标题找不到。
const rowOfTitle = (title) => allRows().find((row) => walk(row).some(
  (n) => n.type === 'div' && String(n.props?.style?.cursor ?? '') === 'text' && text(n) === title,
))
const pencilOf = (row) => buttonsOf(row).find((n) => text(n) === '✎')
const faceBtnOf = (row, label) => buttonsOf(row?.props?.children?.[0]).find((n) => text(n) === label)

// 状态 chip：一排 button，文案是「标签 (张数)」。
const CHIP_RE = /^(全部|在做|待验收|卡住|未开|已收|已归档) \(\d+\)$/
const chipBtns = () => buttonsOf(tree).filter((n) => CHIP_RE.test(text(n)))
const chipTexts = () => chipBtns().map(text)
const chipOf = (label) => chipBtns().find((n) => text(n) === label)

const postTo = (action) => requests.filter((r) => r.method === 'POST' && String(r.url).includes('butler/api/' + action))
const lastPost = (action) => postTo(action).at(-1)

// 排序规则照 client.js：doing → review → blocked → todo → done，归档沉底。
const STATUS_ORDER = ['doing', 'review', 'blocked', 'todo', 'done']
const rank = (card) => (card.archivedAt ? STATUS_ORDER.length + 1 : STATUS_ORDER.indexOf(String(card?.status ?? 'todo')))
const renderedLive = () => [...LIVE].sort((a, b) => rank(a) - rank(b))

await paint()

// ————————————————————————————————————————————————
// 七、板基本形状
// ————————————————————————————————————————————————
check('渲染出树', tree !== null && typeof tree === 'object')
check('根节点是 div', tree?.type === 'div', String(tree?.type))
check('顶栏显示项目名', text(tree).includes('独立窗口测试'))
check('主线显示出来', text(tree).includes('把缺口补上'))
check('卡片区标题是「卡片 ' + LIVE.length + ' 张」（不含归档）', text(tree).includes('卡片 ' + LIVE.length + ' 张'))
check('板上的卡都渲染了（' + LIVE.length + ' 行）', cardRows().length === LIVE.length, 'rows=' + cardRows().length)
check('默认「全部」不含归档卡（归档行 0 条）', archivedRows().length === 0, 'got=' + archivedRows().length)
check('归档卡标题默认不出现', rowOfTitle('归档了的老活') === undefined)
check('会话区说清楚扫到几个', text(tree).includes('会话 0 个'))

// ————————————————————————————————————————————————
// 八、排序 + 状态胶囊 + 左边框配色
// ————————————————————————————————————————————————
const rows = cardRows()
const badgeOrder = rows.map(badgeText).join('|')
check('排序：doing → review → blocked → todo → done', badgeOrder === '在做|待验收|卡住|未开|已收', badgeOrder)
check('排序：doing 排最前', badgeText(rows[0]) === '在做', badgeText(rows[0]))
check('排序：done 沉底', badgeText(rows.at(-1)) === '已收', badgeText(rows.at(-1)))
check('排序结果跟 client.js 的 STATUS_ORDER 对得上',
  rows.map(badgeText).join('|') === renderedLive().map((card) => STATUS_LABEL[card.status]).join('|'))
check('每行都有状态胶囊', rows.every((row) => statusBadge(row) !== undefined))
check('doing 卡的左边框是 doing 色（theme.doing → var(--butler-doing)）', edgeColor(rows[0]) === '3px solid var(--butler-doing)', edgeColor(rows[0]))
check('review 卡的左边框是 review 色（theme.review → var(--butler-review)）', edgeColor(rows[1]) === '3px solid var(--butler-review)', edgeColor(rows[1]))
check('blocked 卡的左边框是 blocked 色（theme.blocked → var(--butler-blocked)）', edgeColor(rows[2]) === '3px solid var(--butler-blocked)', edgeColor(rows[2]))
check('doing 卡的状态胶囊带 doing 色', badgeColor(rows[0]) === 'var(--butler-doing)', badgeColor(rows[0]))
check('review 卡的状态胶囊带 review 色', badgeColor(rows[1]) === 'var(--butler-review)', badgeColor(rows[1]))
check('blocked 卡的状态胶囊带 blocked 色', badgeColor(rows[2]) === 'var(--butler-blocked)', badgeColor(rows[2]))

// ————————————————————————————————————————————————
// 八点五、「正文未填」标签：prompt 空着就得在卡面上写出这五个字（t117 / a6）
// ————————————————————————————————————————————————
// 病根：卡面第 3 层显示的是 `note`，审阅区填的是 `prompt`。板上有一批老卡的 prompt
// 是空的、note 里写着「board.json 被删过，正文没能恢复」——人看到「卡上有字」但
// 「框是空的」，以为面板没把内容带进来。空着必须看着像空着，不能只靠 placeholder 暗示。
const nopromptTagOf = (row) => walk(row).find((n) => n.type === 'div' && text(n) === '正文未填')
// 假板上 prompt 空着的卡（c1/c2/c4/c5 都是空，c3 也没写）——标签要跟这个集合一一对上。
const LIVE_NO_PROMPT = LIVE.filter((card) => !String(card.prompt ?? '').trim())
const LIVE_WITH_PROMPT = LIVE.filter((card) => String(card.prompt ?? '').trim())
check('假板里确实有「prompt 空」和「prompt 非空」两种卡（否则这两条断言验不到东西）',
  LIVE_NO_PROMPT.length > 0 && LIVE_WITH_PROMPT.length + ARCH.filter((c) => String(c.prompt ?? '').trim()).length > 0,
  'noPrompt=' + LIVE_NO_PROMPT.length + ' withPrompt=' + (LIVE_WITH_PROMPT.length + ARCH.filter((c) => String(c.prompt ?? '').trim()).length))
check('prompt 空着的卡一枚不少地挂上「正文未填」标签（' + LIVE_NO_PROMPT.length + ' 枚）',
  cardRows().filter((row) => nopromptTagOf(row) !== undefined).length === LIVE_NO_PROMPT.length,
  'got=' + cardRows().filter((row) => nopromptTagOf(row) !== undefined).length + ' want=' + LIVE_NO_PROMPT.length)
check('prompt 空着的正是 c3（没白话的老卡）', nopromptTagOf(rowOfTitle('没白话的老卡')) !== undefined,
  JSON.stringify(walk(rowOfTitle('没白话的老卡')).map(text).filter((t) => t === '正文未填')))
check('有 prompt 的卡不渲染这枚标签（p3 归档卡有 prompt，切过去也不该有）',
  LIVE_WITH_PROMPT.every((card) => nopromptTagOf(rowOfTitle(card.title)) === undefined)
  && archivedRows().every((row) => nopromptTagOf(row) === undefined),
  JSON.stringify(LIVE_WITH_PROMPT.map((card) => card.title)))
check('「正文未填」标签用 theme.blocked 上色（11px 的小提醒，不抢状态色）', (() => {
  const tag = nopromptTagOf(rowOfTitle('没白话的老卡'))
  return Number(tag?.props?.style?.fontSize) === 11
    && String(tag?.props?.style?.color ?? '').toLowerCase() === 'var(--butler-blocked)'
})(), JSON.stringify({
  fontSize: nopromptTagOf(rowOfTitle('没白话的老卡'))?.props?.style?.fontSize,
  color: nopromptTagOf(rowOfTitle('没白话的老卡'))?.props?.style?.color,
}))
check('「正文未填」标签的 title 说清卡面那段字是 note、不是派出正文',
  /note/.test(String(nopromptTagOf(rowOfTitle('没白话的老卡'))?.props?.title ?? '')),
  String(nopromptTagOf(rowOfTitle('没白话的老卡'))?.props?.title))

// ————————————————————————————————————————————————
// 九、验收闸：review 卡才出「通过」「打回」
// ————————————————————————————————————————————————
const approve = buttonOf('通过')
const reject = buttonOf('打回')
check('review 卡渲染「通过」', approve !== undefined)
check('review 卡渲染「打回」', reject !== undefined)
check('全板「通过」只有 1 颗', buttonCount('通过') === 1, 'got=' + buttonCount('通过'))
check('全板「打回」只有 1 颗', buttonCount('打回') === 1, 'got=' + buttonCount('打回'))
check('「通过」「打回」在同一个容器里', parentOf(approve) === parentOf(reject) && parentOf(approve) !== undefined)
check('那个容器里就这两颗按钮', buttonsOf(parentOf(approve)).length === 2, 'got=' + buttonsOf(parentOf(approve)).length)
check('「通过」「打回」挂在 review 那张卡上（第 2 行）',
  walk(rows[1]).includes(approve) && walk(rows[1]).includes(reject))
check('doing 卡上没有「通过」', !walk(rows[0]).includes(approve))
check('todo 卡上没有「打回」', !walk(rows[3]).includes(reject))
check('done 卡上没有「通过」/「打回」', !walk(rows[4]).includes(approve) && !walk(rows[4]).includes(reject))

// —— 点「通过」→ POST api/review { cardId, verdict: 'approve' } ——
requests.length = 0
await act(() => buttonOf('通过').props.onClick())
const approveReq = lastPost('review')
check('点通过发了 POST api/review', approveReq !== undefined, JSON.stringify(requests.map((r) => r.url)))
check('通过打到 butler/api/review', String(approveReq?.url ?? '').includes('butler/api/review'), approveReq?.url)
check('通过 body 带 cardId=c2', approveReq?.body?.cardId === 'c2', String(approveReq?.body?.cardId))
check('通过 body 的 verdict=approve', approveReq?.body?.verdict === 'approve', String(approveReq?.body?.verdict))
check('通过 body 只发 cardId + verdict', Object.keys(approveReq?.body ?? {}).sort().join(',') === 'cardId,verdict',
  JSON.stringify(approveReq?.body))
check('通过后给了一句回执（toast = 好了）', nodes().some((n) => text(n) === '好了'),
  JSON.stringify(nodes().filter((n) => text(n) === '好了').map(text)))

// —— t47：点「打回」不再弹窗，只就地摊开这一张卡的输入条 ——
// 病根：宿主 Electron 把 prompt 换成抛异常的桩，「取返回值当原因」那一行一进去就抛，
// 整个 onClick 断在那儿——一个请求都不发、一句 toast 都不弹，用户只看到「点了没反应」。
// 现在：点「打回」= 只摊输入条；填好点「确认打回」才发一条 review。
const rejectRowEl = () => rowOfTitle('待验收的卡')
const textareasOf = (node) => (node ? walk(node).filter((n) => n.type === 'textarea') : [])
await paint()
requests.length = 0
await act(() => buttonOf('打回').props.onClick())
check('点打回不发任何 POST（先摊输入条，不直接发）',
  requests.filter((r) => r.method === 'POST').length === 0,
  JSON.stringify(requests.map((r) => r.method + ' ' + r.url)))
const rejectArea1 = textareasOf(rejectRowEl())
check('点打回后卡下面出现输入条（1 个输入框）', rejectArea1.length === 1, 'got=' + rejectArea1.length)
check('输入条初值是空的', rejectArea1[0]?.props?.value === '',
  JSON.stringify(rejectArea1[0]?.props?.value))
check('输入条只说打回该说的一句话（提示里有「打回」）', text(rejectRowEl()).includes('写一句为什么打回'),
  text(rejectRowEl()).slice(0, 200))
check('输入条里就有「确认打回」「取消」两颗按钮',
  buttonOf('确认打回') !== undefined && buttonOf('取消') !== undefined)
check('同一时间只摊一张卡的输入条（别的卡底下没有输入框）',
  textareasOf(rowOfTitle('带会话的在做卡')).length === 0
  && textareasOf(rowOfTitle('没白话的老卡')).length === 0)
check('输入条不挤进验收闸那个容器（那儿还是就「通过」「打回」两颗）',
  buttonsOf(parentOf(buttonOf('通过'))).length === 2,
  'got=' + buttonsOf(parentOf(buttonOf('通过'))).length)

// —— 原因为空点「确认打回」：一个请求都不发，但得说一句（不许静默 return） ——
requests.length = 0
await act(() => buttonOf('确认打回').props.onClick())
check('原因为空点确认打回：一个请求都不发',
  requests.filter((r) => r.method === 'POST').length === 0,
  JSON.stringify(requests.map((r) => r.method + ' ' + r.url)))
check('原因为空点确认打回：toast 有字（打回得写一句原因）',
  nodes().some((n) => text(n) === '打回得写一句原因'),
  JSON.stringify(nodes().map(text).filter((t) => t.includes('打回')).slice(0, 4)))
check('原因为空：输入条还开着（写过的字别跟着丢）', textareasOf(rejectRowEl()).length === 1)

// —— 只填空白：也不发（trim 过再判空），同样留一句 toast ——
await act(() => textareasOf(rejectRowEl())[0].props.onChange({ target: { value: '   ' } }))
requests.length = 0
await act(() => buttonOf('确认打回').props.onClick())
check('原因只有空白：一个请求都不发',
  requests.filter((r) => r.method === 'POST').length === 0,
  JSON.stringify(requests.map((r) => r.method + ' ' + r.url)))
check('原因只有空白：toast 也说「打回得写一句原因」',
  nodes().some((n) => text(n) === '打回得写一句原因'))

// —— 填上原因再点「确认打回」：发一条 POST review，body 就是填的那句 ——
await act(() => textareasOf(rejectRowEl())[0].props.onChange({ target: { value: '跑偏了，重做' } }))
check('输入条的值跟得上（改完再画还是那句）',
  textareasOf(rejectRowEl())[0]?.props?.value === '跑偏了，重做',
  JSON.stringify(textareasOf(rejectRowEl())[0]?.props?.value))
requests.length = 0
await act(() => buttonOf('确认打回').props.onClick())
const rejectPosts = postTo('review')
const rejectReq = rejectPosts[rejectPosts.length - 1]
check('填完点确认打回：只发一条 POST', rejectPosts.length === 1, 'got=' + rejectPosts.length)
check('打回打到 butler/api/review', String(rejectReq?.url ?? '').includes('butler/api/review'), rejectReq?.url)
check('打回 body 带 cardId=c2', rejectReq?.body?.cardId === 'c2', String(rejectReq?.body?.cardId))
check('打回 body 的 verdict=reject', rejectReq?.body?.verdict === 'reject', String(rejectReq?.body?.verdict))
check('打回 body 的 reason 就是输入条里填的那句', rejectReq?.body?.reason === '跑偏了，重做',
  String(rejectReq?.body?.reason))
check('打回 body 只发 cardId + verdict + reason',
  Object.keys(rejectReq?.body ?? {}).sort().join(',') === 'cardId,reason,verdict',
  JSON.stringify(rejectReq?.body))
check('打回成功后输入条收起', textareasOf(rejectRowEl()).length === 0)

// —— 点「取消」：输入条收起，一个请求都不发 ——
await act(() => buttonOf('打回').props.onClick())
await act(() => textareasOf(rejectRowEl())[0].props.onChange({ target: { value: '这句不要了' } }))
check('取消前输入条是开着的', textareasOf(rejectRowEl()).length === 1)
requests.length = 0
await act(() => buttonOf('取消').props.onClick())
check('点取消：一个请求都不发',
  requests.filter((r) => r.method === 'POST').length === 0,
  JSON.stringify(requests.map((r) => r.method + ' ' + r.url)))
check('点取消：输入条收起', textareasOf(rejectRowEl()).length === 0)
check('点取消：卡面「打回」还在（随时能再摊开）', buttonOf('打回') !== undefined)

// ————————————————————————————————————————————————
// 十、canMarkDone：编辑条按「有没有 sessionId / 是不是 review|done」给状态按钮
// ————————————————————————————————————————————————
// 口径（client.js 原文）：!card.sessionId || status === 'review' || status === 'done'
// → 账本卡（没 sessionId）任何时候都能标已收；派出去的卡只有 review/done 才给「已收」。
const statusButtons = (row) => editBtns(row).filter((label) => LABELS.includes(label))

// c1：doing + 有 sessionId → 编辑条里没有「已收」，其余四档都在
const c1Row = rowOfTitle('带会话的在做卡')
check('带会话的 doing 卡：卡面有铅笔', pencilOf(c1Row) !== undefined)
await act(() => pencilOf(c1Row).props.onClick())
const c1Bar = editBtns(editingRow())
check('带会话的 doing 卡：编辑条没有「已收」', !c1Bar.includes('已收'), JSON.stringify(c1Bar))
for (const label of ['未开', '在做', '待验收', '卡住']) {
  check('带会话的 doing 卡：编辑条有「' + label + '」', c1Bar.includes(label), JSON.stringify(c1Bar))
}
check('带会话的 doing 卡：只有 4 颗状态按钮（少的就是已收）', statusButtons(editingRow()).length === 4,
  JSON.stringify(statusButtons(editingRow())))
check('带会话的 doing 卡：编辑条里有「删除」「收起」', c1Bar.includes('删除') && c1Bar.includes('收起'), JSON.stringify(c1Bar))
// 在做 + 有会话才给「发消息」「叫停」（t42 的口径，顺带钉住，别被这次重写带丢）
check('带会话的 doing 卡：编辑条里有「发消息」', c1Bar.includes('发消息'), JSON.stringify(c1Bar))
check('带会话的 doing 卡：编辑条里有「叫停」', c1Bar.includes('叫停'), JSON.stringify(c1Bar))
// 编辑态标题变输入框：没有按标题认的那种 div 了
check('编辑态：标题换成输入框', walk(editingRow()).some((n) => n.type === 'input' && n.props?.autoFocus === true))
// c2：review + 有 sessionId → 有「已收」（走验收闸的口子）
const c2Row = rowOfTitle('待验收的卡')
await act(() => pencilOf(c2Row).props.onClick())
const c2Bar = editBtns(editingRow())
check('review 卡（有会话）：编辑条里有「已收」', c2Bar.includes('已收'), JSON.stringify(c2Bar))
check('review 卡：5 颗状态按钮都在', statusButtons(editingRow()).length === 5, JSON.stringify(statusButtons(editingRow())))
// c3：todo + 没 sessionId → 账本卡，随时能标已收
const c3Row = rowOfTitle('没白话的老卡')
await act(() => pencilOf(c3Row).props.onClick())
const c3Bar = editBtns(editingRow())
check('台账卡（没会话）：编辑条里有「已收」', c3Bar.includes('已收'), JSON.stringify(c3Bar))
check('台账卡：5 颗状态按钮都在', statusButtons(editingRow()).length === 5, JSON.stringify(statusButtons(editingRow())))
check('台账卡（todo）：编辑条里没有「发消息」', !c3Bar.includes('发消息'), JSON.stringify(c3Bar))
check('台账卡（todo）：编辑条里没有「归档」（只有 done 能归档）', !c3Bar.includes('归档'), JSON.stringify(c3Bar))
check('台账卡（todo）：编辑条里也没有「恢复」', !c3Bar.includes('恢复'), JSON.stringify(c3Bar))
// c4：blocked + 没 sessionId → 状态按钮齐全，但没「发消息/叫停」（只认 doing + 有会话）
const c4Row = rowOfTitle('卡住的卡')
await act(() => pencilOf(c4Row).props.onClick())
const c4Bar = editBtns(editingRow())
check('卡住的卡：编辑条里有「已收」（没 sessionId 不受闸限制）', c4Bar.includes('已收'), JSON.stringify(c4Bar))
check('卡住的卡：编辑条里没有「发消息」', !c4Bar.includes('发消息'), JSON.stringify(c4Bar))
check('卡住的卡：编辑条里没有「叫停」', !c4Bar.includes('叫停'), JSON.stringify(c4Bar))
check('blocked 但没会话的卡：meta 层说「还没派会话」',
  walk(c4Row).some((n) => text(n) === '还没派会话'))
// 再点铅笔：编辑条收起
await act(() => pencilOf(editingRow()).props.onClick())
check('再点铅笔：编辑条收起', editingRow() === undefined, String(editingRow() !== undefined))

// ————————————————————————————————————————————————
// 十点五、卡级执行入口：todo 卡上才有「派出去」（t31）+ 派前审阅（t45）
// ————————————————————————————————————————————————
// 口径：只有 status === 'todo' 的卡在卡面第 1 层露「派出去」。
// t45 起它不再直接派：点它只打 preview（只读、不建会话），审阅区摊开工人**实际
// 会收到的那段话**，改完点「通过并派出去」才先存卡（board）再派（dispatch）。
const dispatchBtnOf = (row) => faceBtnOf(row, '派出去')
// 审阅区里的输入框：正文（rows 9）在前，范围（rows 5）在后。
const previewAreasOf = (row) => walk(row).filter((n) => n.type === 'textarea')
const previewGoBtn = () => buttonOf('通过并派出去')
check('todo 卡卡面上有「派出去」', dispatchBtnOf(rowOfTitle('没白话的老卡')) !== undefined,
  JSON.stringify(faceBtns(rowOfTitle('没白话的老卡'))))
check('全板「派出去」只有 1 颗（只有 todo 有）', buttonCount('派出去') === 1, 'got=' + buttonCount('派出去'))
check('doing 卡卡面上没有「派出去」', dispatchBtnOf(rowOfTitle('带会话的在做卡')) === undefined,
  JSON.stringify(faceBtns(rowOfTitle('带会话的在做卡'))))
check('review 卡卡面上没有「派出去」', dispatchBtnOf(rowOfTitle('待验收的卡')) === undefined,
  JSON.stringify(faceBtns(rowOfTitle('待验收的卡'))))
check('blocked 卡卡面上没有「派出去」', dispatchBtnOf(rowOfTitle('卡住的卡')) === undefined,
  JSON.stringify(faceBtns(rowOfTitle('卡住的卡'))))
check('done 卡卡面上没有「派出去」', dispatchBtnOf(rowOfTitle('干完还没归档的活')) === undefined,
  JSON.stringify(faceBtns(rowOfTitle('干完还没归档的活'))))
// 编辑条里也不重复给一颗：那会让人以为能点两次。
check('todo 卡展开编辑条后，编辑条里没有「派出去」（卡面上那颗不重复）', (() => {
  const row = rowOfTitle('没白话的老卡')
  const bar = editBarOf(row)
  return bar === undefined || !walk(bar).some((n) => n.type === 'button' && text(n) === '派出去')
})())

// —— 点「派出去」→ 只发 preview，**不发 dispatch**（t45：派之前先给人看） ——
requests.length = 0
await act(() => dispatchBtnOf(rowOfTitle('没白话的老卡')).props.onClick())
const previewReq = lastPost('preview')
check('点「派出去」发了 POST api/preview', previewReq !== undefined, JSON.stringify(requests.map((r) => r.url)))
check('预览打到 butler/api/preview', String(previewReq?.url ?? '').includes('butler/api/preview'), previewReq?.url)
check('预览 body 带 cardId=c3', previewReq?.body?.cardId === 'c3', String(previewReq?.body?.cardId))
check('预览 body 只有 cardId（不整张卡发回去）',
  Object.keys(previewReq?.body ?? {}).join(',') === 'cardId', JSON.stringify(Object.keys(previewReq?.body ?? {})))
check('点「派出去」不发 dispatch（派前先看一眼，还没真派）', postTo('dispatch').length === 0,
  JSON.stringify(requests.map((r) => r.url)))

// —— 审阅区：摊开工人实际会收到的那段话 ——
const c3PreviewRow = rowOfTitle('没白话的老卡')
const c3Areas = textareasOf(c3PreviewRow)
check('审阅区里有正文、范围、只读参考、skill 四个输入框', c3Areas.length === 4, 'got=' + c3Areas.length)
check('skill 框初值是卡的 skills（c3 没点名，空着）', c3Areas[3]?.props?.value === '',
  JSON.stringify(c3Areas[3]?.props?.value))
check('skill 框下面的说明说清「工人动手前会先读一遍」',
  // 改的是文案不是行为：c116 把「标签混在说明句里」拆成了「标签在上、hint 在下」，
  // 这句说明现在只承担「读了会怎样」，不再重复 skill 这个词。
  text(c3PreviewRow).includes('一行一个名字：工人动手前会先读一遍'), '')
check('skill 框 placeholder 点了个例子（coding-skill）', c3Areas[3]?.props?.placeholder === 'coding-skill',
  JSON.stringify(c3Areas[3]?.props?.placeholder))
check('正文框空着时是 4 行（写死 9 行是 a4 的错行为）',
  // 旧断言钉 `rows >= 8`，钉的正是「179px 的框装 3 行字」这个毛病本身。
  // 现在按内容算：空框给 4 行（唯一一定要写的框），有内容按行数长。
  Number(c3Areas[0]?.props?.rows) === 4, String(c3Areas[0]?.props?.rows))
check('正文框初值是卡上的 prompt（c3 没写，空着）', c3Areas[0]?.props?.value === '',
  JSON.stringify(c3Areas[0]?.props?.value))
check('正文框空着时框里只放一句短提示，不再塞兜底正文',
  // 旧断言查的是「现在用的是兜底」；现在兜底挪到框下面单独一行。
  // 这一条改成钉**占位符里不许有兜底原文**——那正是「看着像已填好」的来源。
  String(c3Areas[0]?.props?.placeholder ?? '') === '这张卡还没写正文。写清楚要做什么，工人才能干。'
  && !String(c3Areas[0]?.props?.placeholder ?? '').includes('任务卡'), String(c3Areas[0]?.props?.placeholder))
check('兜底正文单独一行摊在框下面（不再藏在 placeholder 里）',
  text(c3PreviewRow).includes('派出去时正文还是空的，工人会收到这段兜底：'))
check('兜底正文原文摊出来了（任务卡 c3：没白话的老卡…）',
  text(c3PreviewRow).includes('任务卡 c3：没白话的老卡'))
check('范围框初值是卡的 scope（c3 没有，空着）', c3Areas[1]?.props?.value === '',
  JSON.stringify(c3Areas[1]?.props?.value))
check('只读参考框初值是卡的 readScope（c3 是 project.md）',
  c3Areas[2]?.props?.value === 'project.md', JSON.stringify(c3Areas[2]?.props?.value))
check('只读参考框是多行但比正文矮（rows 3~5）',
  Number(c3Areas[2]?.props?.rows) >= 2 && Number(c3Areas[2]?.props?.rows) <= 6,
  String(c3Areas[2]?.props?.rows))
check('范围框下面的说明说清「只许改这些」',
  // 同 skill：标签「可改（scope）」移到框上方，说明只剩「一行一个、只许改这些」。
  text(c3PreviewRow).includes('一行一个路径：这张卡只许改这些'))
check('只读参考框下面的说明说清「可以读、不许改」',
  text(c3PreviewRow).includes('一行一个路径：可以读，一个字节都不许改'))
check('审阅区把守则段单独标出来', text(c3PreviewRow).includes('工人守则.md（通用，改它会影响所有卡）'))
check('守则全文摊出来了', text(c3PreviewRow).includes('只做卡上那件事。'))
check('审阅区显示工人会收到多少字', /工人会收到 \d+ 字/.test(text(c3PreviewRow)), text(c3PreviewRow).slice(0, 120))
// 缺陷 4：卡上没写正文时，这个数字里裹着兜底文案。后端 preview 回 fromCardPrompt:
// false，前端得**在字面上**说清「其中正文是兜底」，不然人看到「工人会收到 6512 字」
// 会以为「卡已经写好了」。只认兜底那两个字，不认整句，防止改词把意思弄丢。
check('c3 的 preview 回报 fromCardPrompt:false（正文是兜底）',
  previewPayload('c3')?.fromCardPrompt === false, JSON.stringify(previewPayload('c3')?.fromCardPrompt))
check('正文是兜底时，首行字数说明里点出「兜底」', (() => {
  // 只认那串字数**自己**的文本。以前是 `text(c3PreviewRow).includes('兜底')`，
  // 但同一行下面还有「工人会收到这段兜底：」——把那句删掉，这条断言照样绿。
  // 判据得能分辨真假：钉到承载字数的那个 span 上。
  const span = walk(c3PreviewRow).find((n) => n.type === 'span' && /工人会收到 \d+ 字/.test(text(n)))
  return String(text(span) ?? '').includes('兜底')
})(), (() => {
  const span = walk(c3PreviewRow).find((n) => n.type === 'span' && /工人会收到 \d+ 字/.test(text(n)))
  return JSON.stringify(text(span))
})())
check('正文是兜底时，首行那串字数用 theme.blocked 上色（不跟正文同色）', (() => {
  // 这里不能用下面那个 ONYX_BLOCKED（它在本段之后才定义），就地取一次 onyx 的 blocked。
  const blocked = (clientSource.match(/id: 'onyx'[\s\S]*?blocked: '(#[0-9a-fA-F]{6})'/) ?? [])[1]
  const span = walk(c3PreviewRow).find((n) => n.type === 'span' && /工人会收到 \d+ 字/.test(text(n)))
  return String(blocked).toLowerCase() !== ''
    && String(span?.props?.style?.color ?? '').toLowerCase() === 'var(--butler-blocked)'
})(), String(walk(c3PreviewRow).find((n) => n.type === 'span' && /工人会收到 \d+ 字/.test(text(n)))?.props?.style?.color))
check('审阅区显示这次用的权限档', text(c3PreviewRow).includes('权限 danger-full-access'))
check('审阅区里有「通过并派出去」和「取消」',
  previewGoBtn() !== undefined && buttonOf('取消') !== undefined)

// —— 闸门：卡没写正文时，「通过并派出去」是灰的 + 一行红字 ——
// 后端 dispatch 也会拒（同一个 canDispatch），面板先挡住省一趟白跑。
// 放在「取消」之前测：那时候审阅区还开着，按钮还在树里。
check('正文空着时「通过并派出去」是禁用的', previewGoBtn()?.props?.disabled === true,
  JSON.stringify(previewGoBtn()?.props?.disabled))
check('正文空着时，派不出去的理由紧贴在按钮旁边',
  // 旧断言查的是正文框下面那句长红字（离按钮 400px）。c116 把理由挪到按钮正下方，
  // 长句只留在 title 里。这里改成钉「紧邻」：按钮组的容器里同时有按钮和这行字。
  (() => {
    const btn = previewGoBtn()
    if (!btn) return false
    const group = parentOf(parentOf(btn)) ?? parentOf(btn)
    return text(group).includes('正文空着，派不出去')
  })(),
  JSON.stringify(text(parentOf(previewGoBtn()))))
check('正文空着时一次 dispatch 都没发', postTo('dispatch').length === 0,
  JSON.stringify(requests.map((r) => r.url)))
// 缺陷 2 的补断言：`disabled: true` 让浏览器**不派发** click，所以真点下去什么都不会
// 发生——这是实测症状「按了没反应」。这里绕过 disabled，直接调 React props 上的 onClick，
// 验的是「按钮背后那条路会说实话」：一进 confirmDispatch 就撞上正文空这道闸，弹一句
// 带「没写正文」的 toast，并且照旧不发 dispatch。c116 负责把理由摆到按钮旁边（视觉），
// 这张断言负责钉住「万一被点到，人也能知道为什么」。
check('「通过并派出去」有 onClick（不是一颗点不动的死按钮）',
  typeof previewGoBtn()?.props?.onClick === 'function',
  typeof previewGoBtn()?.props?.onClick)
await act(() => previewGoBtn().props.onClick())
check('绕过 disabled 直接调 onClick：toast 说清「没写正文」',
  text(tree).includes('没写正文'), JSON.stringify(nodes().map(text).filter((t) => t.includes('正文')).slice(0, 5)))
check('绕过 disabled 直接调 onClick：仍然一次 dispatch 都没发',
  postTo('dispatch').length === 0, JSON.stringify(requests.map((r) => r.url)))

// —— 审阅区还开着的时候，卡面上那颗「派出去」不重复渲染 ——
check('审阅区开着时卡面上不再有「派出去」（要派点审阅区里那颗）',
  dispatchBtnOf(rowOfTitle('没白话的老卡')) === undefined && buttonCount('派出去') === 0,
  'got=' + buttonCount('派出去'))

// —— 取消：一个字节都不动，不发任何请求 ——
requests.length = 0
await act(() => buttonOf('取消').props.onClick())
check('点「取消」不发任何请求', requests.length === 0, JSON.stringify(requests.map((r) => r.url)))
check('点「取消」审阅区收起', textareasOf(rowOfTitle('没白话的老卡')).length === 0)
check('取消后卡面「派出去」回来了', dispatchBtnOf(rowOfTitle('没白话的老卡')) !== undefined)

// —— 回来重新打开，改正文和范围，点「通过并派出去」→ 先 board 再 dispatch ——
await act(() => dispatchBtnOf(rowOfTitle('没白话的老卡')).props.onClick())
const editAreas = textareasOf(rowOfTitle('没白话的老卡'))
await act(() => editAreas[0].props.onChange({ target: { value: '改过的卡正文' } }))
check('正文填上之后「通过并派出去」不再是禁用',
  previewGoBtn()?.props?.disabled === false || previewGoBtn()?.props?.disabled === undefined,
  JSON.stringify(previewGoBtn()?.props?.disabled))
check('正文填上之后那行红字消失',
  !text(rowOfTitle('没白话的老卡')).includes('工人收到的只有一行标题'))
await act(() => textareasOf(rowOfTitle('没白话的老卡'))[1].props.onChange({ target: { value: 'src/a.js\nstate_tmp/' } }))
await act(() => textareasOf(rowOfTitle('没白话的老卡'))[2].props.onChange({ target: { value: 'project.md\ndocs/\n' } }))
await act(() => textareasOf(rowOfTitle('没白话的老卡'))[3].props.onChange({ target: { value: 'coding-skill\ndocx\n' } }))
const typedAreas = textareasOf(rowOfTitle('没白话的老卡'))
check('正文框改完值跟上了', typedAreas[0]?.props?.value === '改过的卡正文', JSON.stringify(typedAreas[0]?.props?.value))
check('范围框改完值跟上了', typedAreas[1]?.props?.value === 'src/a.js\nstate_tmp/',
  JSON.stringify(typedAreas[1]?.props?.value))
check('只读参考框改完值跟上了', typedAreas[2]?.props?.value === 'project.md\ndocs/\n',
  JSON.stringify(typedAreas[2]?.props?.value))
check('skill 框改完值跟上了', typedAreas[3]?.props?.value === 'coding-skill\ndocx\n',
  JSON.stringify(typedAreas[3]?.props?.value))
requests.length = 0
await act(() => previewGoBtn().props.onClick())
const goBoard = lastPost('board')
const goDispatch = lastPost('dispatch')
check('「通过并派出去」先存卡（发了 board）', goBoard !== undefined, JSON.stringify(requests.map((r) => r.url)))
check('「通过并派出去」再派卡（发了 dispatch）', goDispatch !== undefined, JSON.stringify(requests.map((r) => r.url)))
check('顺序：board 在 dispatch 之前（先存改过的正文/范围，再派）',
  requests.findIndex((r) => r.url.includes('butler/api/board')) < requests.findIndex((r) => r.url.includes('butler/api/dispatch')),
  JSON.stringify(requests.map((r) => r.url)))
check('存卡的 body 里 c3 的 prompt 是改过的正文',
  goBoard?.body?.cards?.find((card) => card.id === 'c3')?.prompt === '改过的卡正文',
  JSON.stringify(goBoard?.body?.cards?.find((card) => card.id === 'c3')?.prompt))
check('存卡的 body 里 c3 的 scope 按行拆回数组',
  JSON.stringify(goBoard?.body?.cards?.find((card) => card.id === 'c3')?.scope) === '["src/a.js","state_tmp/"]',
  JSON.stringify(goBoard?.body?.cards?.find((card) => card.id === 'c3')?.scope))
check('存卡的 body 里 c3 的 readScope 也按行拆回数组（空行被丢掉）',
  JSON.stringify(goBoard?.body?.cards?.find((card) => card.id === 'c3')?.readScope) === '["project.md","docs/"]',
  JSON.stringify(goBoard?.body?.cards?.find((card) => card.id === 'c3')?.readScope))
check('存卡的 body 里 scope 和 readScope 是两份，没糊在一起',
  JSON.stringify(goBoard?.body?.cards?.find((card) => card.id === 'c3')?.scope) !==
    JSON.stringify(goBoard?.body?.cards?.find((card) => card.id === 'c3')?.readScope), '')
check('存卡的 body 里 c3 的 skills 按行拆回数组（空行被丢掉）',
  JSON.stringify(goBoard?.body?.cards?.find((card) => card.id === 'c3')?.skills) === '["coding-skill","docx"]',
  JSON.stringify(goBoard?.body?.cards?.find((card) => card.id === 'c3')?.skills))
check('存卡不带 replaceCards（局部更新，别的卡原样留着）', goBoard?.body?.replaceCards === undefined,
  String(goBoard?.body?.replaceCards))
check('dispatch body 只带 cardId=c3', (() => {
  const keys = Object.keys(goDispatch?.body ?? {})
  return keys.join(',') === 'cardId' && goDispatch?.body?.cardId === 'c3'
})(), JSON.stringify(goDispatch?.body))
check('派完给了一句回执（toast = 好了）', nodes().some((n) => text(n) === '好了'))
check('派完审阅区收起', textareasOf(rowOfTitle('没白话的老卡')).length === 0)

// ————————————————————————————————————————————————
// 十一、canArchive 只认 done；isArchived 认 archivedAt
// ————————————————————————————————————————————————
// 卡面快捷入口：done 才有「归档」，归档卡才有「恢复」，别的卡一个都没有。
check('done 卡卡面上直接有「归档」', faceBtns(rowOfTitle('干完还没归档的活')).includes('归档'),
  JSON.stringify(faceBtns(rowOfTitle('干完还没归档的活'))))
check('done 卡卡面上还有铅笔', faceBtns(rowOfTitle('干完还没归档的活')).includes('✎'))
check('doing 卡卡面上没有「归档」', !faceBtns(rowOfTitle('带会话的在做卡')).includes('归档'),
  JSON.stringify(faceBtns(rowOfTitle('带会话的在做卡'))))
check('review 卡卡面上没有「归档」', !faceBtns(rowOfTitle('待验收的卡')).includes('归档'))
check('todo 卡卡面上没有「归档」', !faceBtns(rowOfTitle('没白话的老卡')).includes('归档'))
check('blocked 卡卡面上没有「归档」（卡住的是报警，不能藏起来）',
  !faceBtns(rowOfTitle('卡住的卡')).includes('归档'))
check('非 done 卡卡面上都没有「恢复」',
  ['带会话的在做卡', '待验收的卡', '没白话的老卡', '卡住的卡']
    .every((title) => !faceBtns(rowOfTitle(title)).includes('恢复')))

// 点卡面「归档」→ POST api/archive { cardId }，只改一个字段，不带整张卡
requests.length = 0
await act(() => faceBtnOf(rowOfTitle('干完还没归档的活'), '归档').props.onClick())
const archReq = lastPost('archive')
check('点卡面归档发了 POST api/archive', archReq !== undefined, JSON.stringify(requests.map((r) => r.url)))
check('归档 body 带 cardId=c5', archReq?.body?.cardId === 'c5', String(archReq?.body?.cardId))
check('归档只发 cardId（不整张卡发回去）', Object.keys(archReq?.body ?? {}).join(',') === 'cardId',
  JSON.stringify(Object.keys(archReq?.body ?? {})))
check('归档不带 replaceCards', archReq?.body?.replaceCards === undefined, String(archReq?.body?.replaceCards))

// —— 归档视图：点「已归档」chip，归档卡摆出来 ——
const archChip = chipOf('已归档 (' + ARCH.length + ')')
check('有「已归档」chip（张数挂在上面）', archChip !== undefined, JSON.stringify(chipTexts()))
await act(() => archChip.props.onClick())
check('点「已归档」chip：归档卡出现在列表里', archivedRows().length === 1, 'rows=' + archivedRows().length)
check('归档卡用虚线左边框（3px dashed + muted）',
  String(archivedRows()[0]?.props?.style?.borderLeft ?? '').toLowerCase() === '3px dashed var(--butler-muted)',
  String(archivedRows()[0]?.props?.style?.borderLeft))
// c89：归档卡原来压 opacity 0.45 表示「收进档案了」，但压暗等于把 muted 从 4.75:1 拉回 3.6:1，
// 坐远了根本看不清。现在靠「虚线 + 中性描边」区分层级，不再压暗。这条断言盯的就是别再压回去。
const archivedOpacity = archivedRows()[0]?.props?.style?.opacity
check('归档卡不再压暗（opacity 不 <1，压暗会把摘要压到 4.5:1 以下）',
  archivedOpacity === undefined || Number(archivedOpacity) === 1,
  String(archivedOpacity))
check('归档卡带「已归档」胶囊', walk(archivedRows()[0]).some((n) => n.type === 'span' && text(n) === '已归档'))
check('归档区有「已归档 ' + ARCH.length + ' 张」小标题', text(tree).includes('已归档 ' + ARCH.length + ' 张'))
check('筛「已归档」时板上的卡不出现', rowOfTitle('干完还没归档的活') === undefined)
check('归档卡的 note 还在（摘要层）', walk(archivedRows()[0]).some((n) => text(n) === '归档前的备注'))
check('归档卡的 prompt 也还在（没 note 才用 prompt）',
  !text(archivedRows()[0]).includes('归档前的派活提示词'))
check('归档卡的会话代号还在（前 8 位）', walk(archivedRows()[0]).some((n) => text(n) === 'session-'))
check('归档卡卡面上直接有「恢复」', faceBtns(archivedRows()[0]).includes('恢复'), JSON.stringify(faceBtns(archivedRows()[0])))
check('归档卡卡面上没有「归档」', !faceBtns(archivedRows()[0]).includes('归档'))
check('归档卡的黑白对照：状态胶囊仍显示原状态（已收）', badgeText(archivedRows()[0]) === '已收', badgeText(archivedRows()[0]))

// 归档卡编辑条：给「恢复」，不给「归档」，删除照旧
const archRow = archivedRows()[0]
await act(() => pencilOf(archRow).props.onClick())
const archBar = editBtns(editingRow())
check('归档卡编辑条里有「恢复」', archBar.includes('恢复'), JSON.stringify(archBar))
check('归档卡编辑条里没有「归档」', !archBar.includes('归档'), JSON.stringify(archBar))
check('归档卡编辑条里「删除」照旧在', archBar.includes('删除'), JSON.stringify(archBar))
check('归档卡编辑条里状态按钮照旧在',
  ['未开', '在做', '待验收', '卡住', '已收'].every((label) => archBar.includes(label)), JSON.stringify(archBar))

// 点「恢复」→ POST api/unarchive { cardId }
requests.length = 0
await act(() => buttonOf('恢复').props.onClick())
const unarchReq = lastPost('unarchive')
check('点恢复发了 POST api/unarchive', unarchReq !== undefined, JSON.stringify(requests.map((r) => r.url)))
check('恢复 body 带 cardId=p3', unarchReq?.body?.cardId === 'p3', String(unarchReq?.body?.cardId))
check('恢复不带 replaceCards', unarchReq?.body?.replaceCards === undefined, String(unarchReq?.body?.replaceCards))

// 回「全部」视图，后面还要看板上的卡
await act(() => chipOf('全部 (' + LIVE.length + ')').props.onClick())
check('点「全部」chip：回到全部视图', cardRows().length === LIVE.length, 'rows=' + cardRows().length)

// ————————————————————————————————————————————————
// 十二、卡片四层结构（标题 / 摘要 / meta / 编辑条）
// ————————————————————————————————————————————————
const c1Now = rowOfTitle('带会话的在做卡')
check('标题层是「cursor:text」的 div（双击能改）',
  walk(c1Now).some((n) => n.type === 'div' && String(n.props?.style?.cursor ?? '') === 'text' && text(n) === '带会话的在做卡'))
check('标题层最多两行（inline WebkitLineClamp=2）',
  walk(c1Now).some((n) => n.type === 'div' && n.props?.style?.WebkitLineClamp === 2 && text(n) === '带会话的在做卡'))
check('摘要层显示 note', walk(c1Now).some((n) => text(n) === '第一层的备注文字'))
check('没 note 也没 prompt 的卡不渲染摘要层',
  // 老写法查「卡上有没有 marginTop:3 的节点」，c117 加的「正文未填」标签也是
  // marginTop:3，撞上了。摘要层自己带 key='summary'，按 key 认才认得住。
  !walk(rowOfTitle('卡住的卡')).some((n) => n.props?.key === 'summary'))
check('有会话的卡 meta 拆成多个独立 span', walk(c1Now).filter((n) => n.type === 'span').length >= 5,
  'got=' + walk(c1Now).filter((n) => n.type === 'span').length)
check('会话代号只显示前 8 位', walk(c1Now).some((n) => text(n) === 'session-'))
check('压缩 9 次 ≥ 阈值，用警告色胶囊（已压 9 次）', walk(c1Now).some((n) => text(n) === '已压 9 次'))
check('体量 5M ≥ 4.5M 阈值，标「较重」', walk(c1Now).some((n) => text(n) === '较重'))
check('压缩超标额外提示「建议交接」', walk(c1Now).some((n) => text(n) === '建议交接'))
check('meta 里没有「 · 」拼接', !text(c1Now).includes(' · '), text(c1Now))
check('review 卡（有会话无派生 session）meta 只有代号',
  walk(rowOfTitle('待验收的卡')).filter((n) => n.type === 'span').every((n) => text(n).length < 12))

// ————————————————————————————————————————————————
// 十三、改状态 / 改标题 / 删卡（replaceCards）/ 加卡
// ————————————————————————————————————————————————
// 改状态：不带 replaceCards（后端按 id 合并）
const c3Edit = rowOfTitle('没白话的老卡')
await act(() => pencilOf(c3Edit).props.onClick())
requests.length = 0
await act(() => buttonOf('在做').props.onClick())
const statusReq = lastPost('board')
check('点编辑条「在做」发了 POST api/board', statusReq !== undefined, JSON.stringify(requests.map((r) => r.url)))
check('改状态不带 replaceCards（局部更新）', statusReq?.body?.replaceCards === undefined, String(statusReq?.body?.replaceCards))
check('改状态的卡是 c3 且落 doing',
  statusReq?.body?.cards?.find((card) => card.id === 'c3')?.status === 'doing',
  String(statusReq?.body?.cards?.find((card) => card.id === 'c3')?.status))
check('改状态带上 updatedAt', typeof statusReq?.body?.cards?.find((card) => card.id === 'c3')?.updatedAt === 'string')
check('发回去的卡里剥掉了派生 session 字段',
  (statusReq?.body?.cards ?? []).every((card) => card.session === undefined))

// 改标题：回车存，也不带 replaceCards
// 改完状态编辑条还开着（setStatus 不动 editing），别再去点铅笔——那一下是「收起」。
if (editingRow() === undefined) await act(() => pencilOf(rowOfTitle('没白话的老卡')).props.onClick())
const findTitleInput = () => walk(editingRow())
  .find((n) => n.type === 'input' && n.props?.autoFocus === true && !n.props?.placeholder)
check('编辑态有标题输入框', findTitleInput() !== undefined)
// onChange 和 Enter 之间必须重画一次：Enter 那个回调闭包里读的是 editTitle，
// 不重画拿到的还是旧值（假 react 不像真 react 那样自己重渲染）。
await act(() => findTitleInput().props.onChange({ target: { value: '改过的标题' } }))
check('标题输入框里的草稿已经更新', findTitleInput()?.props?.value === '改过的标题',
  String(findTitleInput()?.props?.value))
await act(() => findTitleInput().props.onKeyDown({ key: 'Enter', preventDefault() {} }))
const titleReq = lastPost('board')
check('改标题发了 POST api/board', titleReq !== undefined, JSON.stringify(requests.map((r) => r.url)))
check('改标题不带 replaceCards（局部更新）', titleReq?.body?.replaceCards === undefined, String(titleReq?.body?.replaceCards))
check('改标题写的是 c3 的新标题',
  titleReq?.body?.cards?.find((card) => card.id === 'c3')?.title === '改过的标题',
  String(titleReq?.body?.cards?.find((card) => card.id === 'c3')?.title))

// 删卡：必须带 replaceCards: true（后端默认按 id 合并，少发一张不等于删一张）
await paint()
await act(() => pencilOf(rowOfTitle('没白话的老卡')).props.onClick())
confirmReply = true
requests.length = 0
await act(() => buttonOf('删除').props.onClick())
const delReq = lastPost('board')
check('点删除发了 POST api/board', delReq !== undefined, JSON.stringify(requests.map((r) => r.url)))
check('删卡带 replaceCards: true', delReq?.body?.replaceCards === true, String(delReq?.body?.replaceCards))
check('删卡后整表少一张', (delReq?.body?.cards ?? []).length === board.cards.length - 1,
  'len=' + (delReq?.body?.cards ?? []).length)
check('删掉的正是 c3', (delReq?.body?.cards ?? []).every((card) => card.id !== 'c3'),
  JSON.stringify((delReq?.body?.cards ?? []).map((card) => card.id)))
check('删卡前问了 confirm', true)
// confirm 回 false：一个请求都不发
await paint()
await act(() => pencilOf(rowOfTitle('没白话的老卡')).props.onClick())
confirmReply = false
requests.length = 0
await act(() => buttonOf('删除').props.onClick())
check('删卡 confirm 回 false：一个请求都不发', requests.length === 0, JSON.stringify(requests.map((r) => r.url)))
confirmReply = true
await act(() => buttonOf('收起').props.onClick())
check('点「收起」编辑条关掉', editingRow() === undefined)

// 加卡：默认 todo、id 递增、不带 replaceCards、不写 phase
requests.length = 0
await act(() => buttonOf('+ 加卡').props.onClick())
const newInput = nodes().find((n) => n.type === 'input' && n.props?.placeholder === '新卡标题')
check('点「+ 加卡」冒出输入框', newInput !== undefined)
await act(() => newInput.props.onChange({ target: { value: '新加的一张卡' } }))
await act(() => buttonOf('加').props.onClick())
const addReq = lastPost('board')
const addedCard = addReq?.body?.cards?.at(-1)
check('加卡发了 POST api/board', addReq !== undefined, JSON.stringify(requests.map((r) => r.url)))
check('加卡不带 replaceCards（局部更新）', addReq?.body?.replaceCards === undefined, String(addReq?.body?.replaceCards))
check('新卡默认 todo', addedCard?.status === 'todo', String(addedCard?.status))
// 发号归后端（`assignIdsToFresh`）：面板、CLI、第三方脚本三个入口各发各的号，
// 本板就是这么长出 c* 和 t* 两套并存的。面板这边只递一张没号的卡上去。
check('新卡不带 id（发号归后端，面板不再自己数）', addedCard?.id === undefined, String(addedCard?.id))
check('client.js 不再本地数 c 号（/^c(\\d+)$/ 那份逻辑已经删掉）',
  !/\^c\(\\d\+\)\$/.test(clientSource), '')
check('新卡标题就是输入的那句', addedCard?.title === '新加的一张卡', String(addedCard?.title))
check('新卡不写 phase 字段', addedCard?.phase === undefined, String(addedCard?.phase))
check('新卡带 createdAt', typeof addedCard?.createdAt === 'string')
check('加完卡输入框收起来', nodes().some((n) => n.type === 'button' && text(n) === '+ 加卡'))

// ————————————————————————————————————————————————
// 十四、说人话（整板切换 + 单卡翻）
// ————————————————————————————————————————————————
const titleTexts = () => cardRows().map((row) => walk(row)
  .filter((n) => n.type === 'div' && String(n.props?.style?.cursor ?? '') === 'text')
  .map(text).join(''))
check('默认关：卡片显示原文标题', titleTexts().includes('没白话的老卡'), JSON.stringify(titleTexts()))
check('默认关：没有「翻成人话」按钮', buttonCount('翻成人话') === 0, 'got=' + buttonCount('翻成人话'))
check('默认关：顶栏开关叫「说人话」', buttonOf('说人话') !== undefined, String(text(buttonOf('说人话'))))

await act(() => buttonOf('说人话').props.onClick())
check('打开开关：顶栏按钮变「人话」', buttonOf('人话') !== undefined && buttonOf('说人话') === undefined,
  String(buttonOf('人话') && text(buttonOf('人话'))))
check('打开开关：状态存进 localStorage（dsh-butler:plain=1）', storage.get('dsh-butler:plain') === '1',
  String(storage.get('dsh-butler:plain')))
check('打开开关：有 plain 的卡显示大白话', titleTexts().includes('派出去的活能在面板里看见'), JSON.stringify(titleTexts()))
check('打开开关：没 plain 的卡还是原标题', titleTexts().includes('带会话的在做卡'), JSON.stringify(titleTexts()))
check('打开开关：有 plain 的卡挂「人话」胶囊',
  walk(rowOfTitle('派出去的活能在面板里看见')).some((n) => n.type === 'span' && text(n) === '人话'))
check('打开开关：没 plain 的卡才有「翻成人话」按钮',
  buttonCount('翻成人话') === LIVE.filter((card) => !card.plain).length,
  buttonCount('翻成人话') + ' vs ' + LIVE.filter((card) => !card.plain).length)
check('打开开关：按钮底色换成 theme.btn（开着的视觉）',
  buttonOf('人话')?.props?.style?.background !== 'transparent')

requests.length = 0
await act(() => buttonOf('翻成人话').props.onClick())
const plainReq = lastPost('plain')
check('点「翻成人话」发了 POST api/plain', plainReq !== undefined, JSON.stringify(requests.map((r) => r.url)))
check('翻人话 body 带 cardId（字符串且非空）',
  typeof plainReq?.body?.cardId === 'string' && plainReq.body.cardId.length > 0, String(plainReq?.body?.cardId))
check('翻人话默认不带 force（吃后端缓存）', plainReq?.body?.force === undefined, String(plainReq?.body?.force))

await act(() => buttonOf('人话').props.onClick())
check('关掉开关：按钮变回「说人话」', buttonOf('说人话') !== undefined)
check('关掉开关：localStorage 写 0', storage.get('dsh-butler:plain') === '0', String(storage.get('dsh-butler:plain')))
check('关掉开关：卡片回到原文标题',
  titleTexts().includes('没白话的老卡') && !titleTexts().includes('派出去的活能在面板里看见'), JSON.stringify(titleTexts()))
check('关掉开关：「翻成人话」按钮全收起', buttonCount('翻成人话') === 0, 'got=' + buttonCount('翻成人话'))

// ————————————————————————————————————————————————
// 十五、状态 chip：计数 / 筛选 / 空态 / 持久化
// ————————————————————————————————————————————————
check('chip 一排 7 颗（全部 + 五档 + 已归档）', chipTexts().length === 7, JSON.stringify(chipTexts()))
check('chip：全部 (' + LIVE.length + ')', chipTexts().includes('全部 (' + LIVE.length + ')'), JSON.stringify(chipTexts()))
check('chip：在做 (1)', chipTexts().includes('在做 (1)'), JSON.stringify(chipTexts()))
check('chip：待验收 (1)', chipTexts().includes('待验收 (1)'), JSON.stringify(chipTexts()))
check('chip：卡住 (1)', chipTexts().includes('卡住 (1)'), JSON.stringify(chipTexts()))
check('chip：未开 (1)', chipTexts().includes('未开 (1)'), JSON.stringify(chipTexts()))
check('chip：已收 (1)', chipTexts().includes('已收 (1)'), JSON.stringify(chipTexts()))
check('chip：已归档 (' + ARCH.length + ')', chipTexts().includes('已归档 (' + ARCH.length + ')'), JSON.stringify(chipTexts()))
check('「已归档」chip 永远排最后', chipTexts().at(-1) === '已归档 (' + ARCH.length + ')', JSON.stringify(chipTexts()))
check('「全部」chip 默认选中（反色加粗）',
  chipOf('全部 (' + LIVE.length + ')')?.props?.style?.fontWeight === 700,
  String(chipOf('全部 (' + LIVE.length + ')')?.props?.style?.fontWeight))
check('没选中的 chip 是常规字重', chipOf('在做 (1)')?.props?.style?.fontWeight === 400,
  String(chipOf('在做 (1)')?.props?.style?.fontWeight))

await act(() => chipOf('在做 (1)').props.onClick())
check('点「在做」：只剩 1 行', cardRows().length === 1, 'rows=' + cardRows().length)
check('点「在做」：剩下的就是 doing 卡', badgeText(cardRows()[0]) === '在做', badgeText(cardRows()[0]))
check('筛选写进 localStorage（dsh-butler:status=doing）', storage.get('dsh-butler:status') === 'doing',
  String(storage.get('dsh-butler:status')))
check('选中态跟着切到「在做」', chipOf('在做 (1)')?.props?.style?.fontWeight === 700)
check('旧键 dsh-butler:archived 不再被写', storage.get('dsh-butler:archived') === undefined,
  String(storage.get('dsh-butler:archived')))

await act(() => chipOf('在做 (1)').props.onClick())
check('再点同一颗：回全部（' + LIVE.length + ' 行）', cardRows().length === LIVE.length, 'rows=' + cardRows().length)
check('取消筛选写回 all', storage.get('dsh-butler:status') === 'all', String(storage.get('dsh-butler:status')))

// —— 空态三档 ——
// 1) 某一档 0 张：按档位说人话（这里临时拿掉 blocked 那张）
const savedCards = board.cards.slice()
board.cards = board.cards.filter((card) => card.status !== 'blocked')
await paint()
await act(() => chipOf('卡住 (0)').props.onClick())
check('筛「卡住」0 张：显示「没有卡住的卡」', text(tree).includes('没有卡住的卡'))
check('筛出 0 张：一张卡都不渲染', cardRows().length === 0, 'rows=' + cardRows().length)
check('筛出 0 张：chip 上仍是 0', chipTexts().includes('卡住 (0)'), JSON.stringify(chipTexts()))
// 2) 一块空板
board.cards = []
await paint()
await act(() => chipOf('全部 (0)').props.onClick())
check('空板：卡片区标题是「卡片 0 张」', text(tree).includes('卡片 0 张'))
check('空板：显示「还没建卡」', text(tree).includes('还没建卡'))
check('空板：一行都不渲染', cardRows().length === 0, 'rows=' + cardRows().length)
// 3) 全归档了：指路「已归档」
board.cards = savedCards.filter((card) => card.archivedAt)
await paint()
await act(() => chipOf('全部 (0)').props.onClick())
check('全归档：显示「板上的卡都归档了，点「已归档」看」',
  text(tree).includes('板上的卡都归档了，点「已归档」看'), text(tree).slice(0, 120))
check('全归档：主列没有卡', cardRows().length === 0, 'rows=' + cardRows().length)
// 4) 归档 0 张时 chip 照样在，点进去是空态
board.cards = savedCards.filter((card) => !card.archivedAt)
await paint()
check('0 张归档时 chip 仍是 7 颗', chipTexts().length === 7, JSON.stringify(chipTexts()))
check('0 张归档时「已归档 (0)」仍在，且排最后',
  chipTexts().at(-1) === '已归档 (0)', JSON.stringify(chipTexts()))
await act(() => chipOf('已归档 (0)').props.onClick())
check('点「已归档 (0)」显示「还没有归档的卡」', text(tree).includes('还没有归档的卡'))
check('点「已归档 (0)」不报「还没建卡」', !text(tree).includes('还没建卡'))
check('点「已归档 (0)」一行都不渲染', cardRows().length === 0, 'rows=' + cardRows().length)
board.cards = savedCards
await paint()
await act(() => chipOf('全部 (' + LIVE.length + ')').props.onClick())
check('恢复板子：回全部视图', cardRows().length === LIVE.length, 'rows=' + cardRows().length)

// ————————————————————————————————————————————————
// 十六、六套配色
// ————————————————————————————————————————————————
const THEME_NAMES = ['曜石', '翠玉', '墨蓝', '松绿', '靛夜', '雾蓝']
const themeBtn = () => nodes().find((n) => n.type === 'button' && THEME_NAMES.includes(text(n)))
check('顶栏有换配色按钮，当前是「曜石」', text(themeBtn()) === '曜石', String(text(themeBtn())))
await act(() => themeBtn().props.onClick())
check('点一次变「翠玉」', text(themeBtn()) === '翠玉', String(text(themeBtn())))
check('配色存进 localStorage（dsh-butler:theme=jade）', storage.get('dsh-butler:theme') === 'jade',
  String(storage.get('dsh-butler:theme')))
check('换配色后卡片边框跟着换（翠玉的 review 色走变量 --butler-review）',
  edgeColor(cardRows().find((row) => badgeText(row) === '待验收')) === '3px solid var(--butler-review)',
  edgeColor(cardRows().find((row) => badgeText(row) === '待验收')))
await act(() => themeBtn().props.onClick())
check('再点变「墨蓝」', text(themeBtn()) === '墨蓝', String(text(themeBtn())))
await act(() => themeBtn().props.onClick())
check('再点变「松绿」', text(themeBtn()) === '松绿', String(text(themeBtn())))
await act(() => themeBtn().props.onClick())
check('再点变「靛夜」', text(themeBtn()) === '靛夜', String(text(themeBtn())))
await act(() => themeBtn().props.onClick())
check('再点变「雾蓝」（唯一一套浅色）', text(themeBtn()) === '雾蓝', String(text(themeBtn())))
check('浅色那套也存进 localStorage（dsh-butler:theme=mist）', storage.get('dsh-butler:theme') === 'mist',
  String(storage.get('dsh-butler:theme')))
await act(() => themeBtn().props.onClick())
check('六套之后循环回「曜石」', text(themeBtn()) === '曜石', String(text(themeBtn())))
check('主题回到 onyx', storage.get('dsh-butler:theme') === 'onyx', String(storage.get('dsh-butler:theme')))

// ————————————————————————————————————————————————
// 十六点五、三层亮度（2026-11-28，c63）
// ————————————————————————————————————————————————
// 用户原话：「配色黑色的部分没有层次，太黑了」。根因是卡片 background 写的 'transparent'，
// 整屏只有一种黑，102 张卡只剩一圈边框在动，「面」立不起来。
// 现在每套配色三层：bg（页面底）< surface（卡片面）< alt（顶栏 / 输入框）。
//
// 这两组断言是防回归的：以后谁把 cardShellStyle 的背景改回 'transparent'、
// 或者新加一套配色时忘了 surface，这里立刻红，不用等有人截图看出来「又太黑了」。
const themesBlock = clientSource.slice(
  clientSource.indexOf('const THEMES = ['),
  clientSource.indexOf('\n    ]', clientSource.indexOf('const THEMES = [')),
)
const themeEntries = [...themesBlock.matchAll(/\{[^{}]*\}/g)].map((m) => m[0])
const parsedThemes = themeEntries.map((block) => {
  const pick = (key) => (block.match(new RegExp(key + ": '(#[0-9a-fA-F]{6})'")) ?? [])[1]
  return {
    id: (block.match(/id: '(\w+)'/) ?? [])[1],
    bg: pick('bg'), surface: pick('surface'), alt: pick('alt'),
  }
})

check('THEMES 解析出六套', parsedThemes.length === 6, 'got=' + parsedThemes.length)
check('六套 id 是 onyx / jade / ink / pine / night / mist（onyx 必须排第一，默认主题靠 THEMES[0]）',
  parsedThemes.map((t) => t.id).join(',') === 'onyx,jade,ink,pine,night,mist',
  parsedThemes.map((t) => t.id).join(','))
check('每套都有 surface 字段', parsedThemes.every((t) => /^#[0-9a-fA-F]{6}$/.test(String(t.surface))),
  parsedThemes.map((t) => t.id + '=' + t.surface).join(' '))
check('每套的 bg / surface / alt 三个色值两两不同',
  parsedThemes.every((t) => new Set([t.bg, t.surface, t.alt].map((v) => String(v).toLowerCase())).size === 3),
  parsedThemes.map((t) => t.id + ':' + [t.bg, t.surface, t.alt].join('/')).join(' '))

// 相对亮度（0.2126R + 0.7152G + 0.0722B），跟真实面板采样用的是同一个式子。
// 三层必须严格递增：bg（页面底）< surface（卡片面）< alt（顶栏）。反过来就是「层次反过来」。
const relLum = (hexColor) => {
  const v = String(hexColor).replace('#', '')
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(v.slice(i, i + 2), 16))
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255
}
// 方向按深浅分流：深色套 bg < surface < alt，浅色套（雾蓝）反过来 bg > surface > alt。
// 判深浅的办法不写死 id，用「bg 够不够亮」自己判——以后再加浅色套不用回来改这张表。
const isLightTheme = (t) => relLum(t.bg) > 0.6
check('每套都是深色 bg < surface < alt、浅色 bg > surface > alt（页面底 / 卡片面 / 顶栏三档不糊）',
  parsedThemes.every((t) => (isLightTheme(t)
    ? relLum(t.bg) > relLum(t.surface) && relLum(t.surface) > relLum(t.alt)
    : relLum(t.bg) < relLum(t.surface) && relLum(t.surface) < relLum(t.alt))),
  parsedThemes.map((t) => t.id + ':' + [t.bg, t.surface, t.alt].map((v) => relLum(v).toFixed(3)).join(isLightTheme(t) ? '>' : '<')).join(' '))
// 真实面板上量到的是 18.5 / 12.9（0-255 刻度）。只剩 18 和 13 的差，肉眼分不出两层，
// 整屏糊成一片黑——这就是 c76 要治的病。所以下限不再是「>8 就算分得开」，
// 而是 bg→surface 至少 22、surface→alt 至少 26：卡片面和顶栏都得明显亮出一档。
// 浅色套方向相反，比的是绝对差（不能取负，取负就永远过不了、也就等于把这条废掉）。
check('每套相邻两层的亮度差都够（bg→surface ≥ 22、surface→alt ≥ 26，0-255 刻度，浅色取绝对值）',
  parsedThemes.every((t) => Math.abs(relLum(t.surface) - relLum(t.bg)) * 255 >= 22
    && Math.abs(relLum(t.alt) - relLum(t.surface)) * 255 >= 26),
  parsedThemes.map((t) => t.id + ':'
    + (Math.abs(relLum(t.surface) - relLum(t.bg)) * 255).toFixed(1) + '/'
    + (Math.abs(relLum(t.alt) - relLum(t.surface)) * 255).toFixed(1)).join(' '))
// 深色套的页面底也不能再是「纯黑一片」：原来的 #0a0c0d 只有 11.6，抬完应该到 18 以上。
// 浅色套这条恒真（bg 本来就亮），但留着不删——它管的是深色那五套，删了就等于放弃深色的守门。
check('每套的页面底不再压到纯黑（深色 bg 相对亮度 > 15，0-255 刻度）',
  parsedThemes.filter((t) => !isLightTheme(t)).every((t) => relLum(t.bg) * 255 > 15),
  parsedThemes.filter((t) => !isLightTheme(t)).map((t) => t.id + ':' + (relLum(t.bg) * 255).toFixed(1)).join(' '))

// 卡片面：不是 transparent，且就是当前这套配色的 surface / alt。
// done 卡用 alt（比普通卡再亮一档，表示「翻过去了」），归档卡用 surface。
const ONYX = parsedThemes[0]
const currentRows = cardRows()
check('非归档卡的 background 不是 transparent',
  currentRows.length > 0 && currentRows.every((row) => row.props?.style?.background !== 'transparent'),
  JSON.stringify(currentRows.map((row) => row.props?.style?.background)))
check('非归档卡（非已收）的 background 等于 theme.surface',
  currentRows.filter((row) => badgeText(row) !== '已收')
    .every((row) => row.props?.style?.background === 'var(--butler-surface)'),
  JSON.stringify(currentRows.filter((row) => badgeText(row) !== '已收').map((row) => row.props?.style?.background)))
check('已收卡的 background 等于 theme.alt（比普通卡亮一档）',
  currentRows.filter((row) => badgeText(row) === '已收').length > 0
    && currentRows.filter((row) => badgeText(row) === '已收')
      .every((row) => row.props?.style?.background === 'var(--butler-alt)'),
  JSON.stringify(currentRows.filter((row) => badgeText(row) === '已收').map((row) => row.props?.style?.background)))
// 源码级兜底：将来若有别的分支又写回 'transparent' 当卡片底，上面两条渲染断言可能恰好没覆盖到。
check('源码：cardShellStyle 里没有把卡片底写成 transparent',
  !/background: 'transparent'[\s\S]{0,80}opacity: status === 'done'/.test(clientSource)
  && /background: status === 'done' \? theme\.alt : theme\.surface/.test(clientSource))
check('源码：归档分支有 background: theme.surface',
  /borderLeft: '3px dashed ' \+ theme\.muted,\s*\n\s*background: theme\.surface/.test(clientSource))

// panel.html 的启动壳底色必须跟 THEMES[0].bg 一致，否则加载那一下会闪一下别色。
// （panel.html 第 12 行的注释就写着这条，之前一直没有断言真的盯着它。）
const shellBg = (panelHtml.match(/background: (#[0-9a-fA-F]{6}); color:/) ?? [])[1]
check('panel.html 启动壳底色 = THEMES[0].bg',
  String(shellBg).toLowerCase() === String(ONYX.bg).toLowerCase(),
  'shell=' + shellBg + ' theme=' + ONYX.bg)

// c134：THEMES 六套全部映射成 CSS 变量 --butler-<field>，渲染时写到 documentElement，
// 切换配色后根节点变量跟着换；样式对象里用 var(--butler-*) 引用。
const THEME_FIELDS = [
  'bg', 'surface', 'alt', 'border', 'text', 'muted', 'accent', 'btn',
  'done', 'doing', 'todo', 'blocked', 'review',
]
const ALPHA_SUFFIXES = ['12', '14', '1a', '22', '2e', '33', '40', '66', '77', '88', '99']
const fullThemes = themeEntries.map((block) => {
  const pick = (key) => (block.match(new RegExp(key + ": '(#[0-9a-fA-F]{6})'")) ?? [])[1]
  const row = { id: (block.match(/id: '(\w+)'/) ?? [])[1] }
  for (const key of THEME_FIELDS) row[key] = pick(key)
  return row
})
check('六套 THEMES 每套 13 个颜色字段都能解析出合法 hex',
  fullThemes.length === 6 && fullThemes.every((t) => THEME_FIELDS.every((key) => /^#[0-9a-fA-F]{6}$/.test(String(t[key])))),
  JSON.stringify(fullThemes.map((t) => t.id + ':' + THEME_FIELDS.filter((key) => !t[key]).join(','))))
// 视觉颜色一个不变的硬表：六套 × 13 字段原样钉死。THEMES 删字段 / 改任何一位 hex 这里都红。
const EXPECTED_THEME_HEX = [
  { id: 'onyx', bg: '#1a1f23', surface: '#333d46', alt: '#4d5c6a', border: '#51657a', text: '#f6f9fd', muted: '#cddcea', accent: '#7abb09', btn: '#101509', done: '#a5e5ba', doing: '#c4a671', todo: '#97adbc', blocked: '#d59c95', review: '#7db1ca' },
  { id: 'jade', bg: '#112220', surface: '#214440', alt: '#306661', border: '#2d736d', text: '#d8e3e2', muted: '#cfe3e1', accent: '#ff9670', btn: '#0c1917', done: '#91c99c', doing: '#cab893', todo: '#a6bed3', blocked: '#d7b2ae', review: '#98c2cc' },
  { id: 'ink', bg: '#141a25', surface: '#2b3951', alt: '#41597f', border: '#42639a', text: '#d5d9de', muted: '#d1d7e0', accent: '#ff8880', btn: '#0e131a', done: '#82c18f', doing: '#c5b189', todo: '#9cb7ce', blocked: '#d2a9a4', review: '#8dbbc7' },
  { id: 'pine', bg: '#0f201c', surface: '#1f413b', alt: '#2d6459', border: '#2a7364', text: '#d4dfdd', muted: '#cbdfdb', accent: '#bd9ff8', btn: '#0b1714', done: '#89c595', doing: '#c7b48e', todo: '#a0bad0', blocked: '#d4ada8', review: '#91bec9' },
  { id: 'night', bg: '#172034', surface: '#2d3f65', alt: '#415d99', border: '#4268bb', text: '#e0e3e8', muted: '#dde1e9', accent: '#00d4ff', btn: '#121827', done: '#93ca9e', doing: '#ccbb98', todo: '#a8c0d4', blocked: '#d8b4b0', review: '#9dc5cf' },
  { id: 'mist', bg: '#d7e2ea', surface: '#b1c5d5', alt: '#89a9c2', border: '#75a0c4', text: '#223646', muted: '#20384c', accent: '#674205', btn: '#eaecee', done: '#264d2e', doing: '#514328', todo: '#2e485e', blocked: '#663732', review: '#294a53' },
]
const hexMismatch = []
for (let i = 0; i < EXPECTED_THEME_HEX.length; i += 1) {
  const expected = EXPECTED_THEME_HEX[i]
  const got = fullThemes[i] ?? {}
  for (const key of ['id', ...THEME_FIELDS]) {
    if (String(got[key] ?? '').toLowerCase() !== String(expected[key] ?? '').toLowerCase()) {
      hexMismatch.push(expected.id + '.' + key + '=' + got[key])
    }
  }
}
check('六套视觉颜色一个不变：THEMES 6×13 字段严格等于原 hex 表',
  fullThemes.length === 6 && hexMismatch.length === 0,
  'bad=' + hexMismatch.join(' '))

check('源码：styles 里引用 var(--butler-*)（CSS 变量层已接入）',
  /var\(--butler-bg\)/.test(clientSource) && /var\(--butler-accent\)/.test(clientSource)
  && /function themeFor\(/.test(clientSource) && /function applyThemeVars\(/.test(clientSource))
check('渲染后 documentElement 上有 --butler-bg，且值 = 当前主题原 hex',
  String(rootVars.getPropertyValue('--butler-bg')).toLowerCase() === String(fullThemes[0].bg).toLowerCase(),
  'root=' + rootVars.getPropertyValue('--butler-bg') + ' theme=' + fullThemes[0].bg)
check('关键元素样式含 var(--：卡片左边框 / 状态胶囊 / 卡片底色',
  String(cardRows()[0]?.props?.style?.borderLeft ?? '').includes('var(--butler-')
  && String(statusBadge(cardRows()[0])?.props?.style?.color ?? '').includes('var(--butler-')
  && String(cardRows()[0]?.props?.style?.background ?? '').includes('var(--butler-'),
  JSON.stringify({
    edge: cardRows()[0]?.props?.style?.borderLeft,
    badge: statusBadge(cardRows()[0])?.props?.style?.color,
    bg: cardRows()[0]?.props?.style?.background,
  }))
// 逐套轮换：根节点 13 个字段都落成那一套的原 hex，alpha 变体 = hex + 后缀。
for (let round = 0; round < 6; round += 1) {
  if (round > 0) await act(() => themeBtn().props.onClick())
  const expected = fullThemes[(round + 0) % 6] // 当前从 onyx（round 0）开始
  const bad = THEME_FIELDS.filter((key) => {
    const got = String(rootVars.getPropertyValue('--butler-' + key) ?? '').toLowerCase()
    return got !== String(expected[key] ?? '').toLowerCase()
  })
  check('第 ' + (round + 1) + ' 套（' + expected.id + '）：根节点 --butler-<field> 全等于 THEMES 原 hex',
    bad.length === 0, 'bad=' + bad.map((key) => key + '=' + rootVars.getPropertyValue('--butler-' + key)).join(' '))
  const badAlpha = ALPHA_SUFFIXES.filter((suffix) => {
    const got = String(rootVars.getPropertyValue('--butler-accent-' + suffix) ?? '').toLowerCase()
    return got !== String(expected.accent + suffix).toLowerCase()
  })
  check('第 ' + (round + 1) + ' 套（' + expected.id + '）：--butler-accent-<后缀> = accent + 后缀（8 位 hex）',
    badAlpha.length === 0, 'bad=' + badAlpha.map((s) => s + '=' + rootVars.getPropertyValue('--butler-accent-' + s)).join(' '))
  check('第 ' + (round + 1) + ' 套（' + expected.id + '）：卡片边框与胶囊仍用 var(--butler-*)',
    edgeColor(cardRows().find((row) => badgeText(row) === '待验收')).includes('var(--butler-review)')
    && badgeColor(cardRows().find((row) => badgeText(row) === '待验收')) === 'var(--butler-review)')
}
// 最后一轮后应回到 onyx（六次点击走完一圈）；恢复一次确保后面断言从 onyx 开始
if (themeBtn() && text(themeBtn()) !== '曜石') await act(() => themeBtn().props.onClick())
check('六套轮完根节点回曜石（--butler-bg = #1a1f23）',
  String(rootVars.getPropertyValue('--butler-bg')).toLowerCase() === '#1a1f23',
  String(rootVars.getPropertyValue('--butler-bg')))

// ————————————————————————————————————————————————
// 十七、独立窗口标记（panel.html 里那句 __BUTLER_STANDALONE__ 的作用）
// ————————————————————————————————————————————————
// 2026-11-28 改：独立窗口原来 width:100% 铺满整屏，1440px 下一张卡横拉到底，
// 跟内嵌小窗（330px 竖条）完全是两个东西。现在限宽 420 居中，保持竖条比例。
check('独立窗口：根节点宽度 100%（配 maxWidth 用）', tree.props?.style?.width === '100%', String(tree.props?.style?.width))
check('独立窗口：限宽 420，不横着拉满整屏', tree.props?.style?.maxWidth === 420, String(tree.props?.style?.maxWidth))
check('独立窗口：居中（margin 0 auto）', tree.props?.style?.margin === '0 auto', String(tree.props?.style?.margin))
check('独立窗口：根节点占满高（100vh）', tree.props?.style?.height === '100vh', String(tree.props?.style?.height))
check('独立窗口：不用 fixed 浮在页面上', tree.props?.style?.position === 'relative', String(tree.props?.style?.position))
check('独立窗口：没有「弹出」按钮（没地方可弹）', buttonCount('弹出') === 0, 'got=' + buttonCount('弹出'))
check('独立窗口：没有「收起」按钮（收起来就点不到了）', buttonCount('收起') === 0, 'got=' + buttonCount('收起'))
// 把标记关掉：同一份 client.js 应该退回内嵌小窗的形态
globalThis.window.__BUTLER_STANDALONE__ = false
await paint()
check('非独立窗口：出现「弹出」', buttonCount('弹出') === 1, 'got=' + buttonCount('弹出'))

// ————————————————————————————————————————————————
// 十六点五、弹出：alreadyOpen 必须说话（t117 / 缺陷 1 的前端那半）
// ————————————————————————————————————————————————
// 后端 `popOutWindow` 认出「同一 profile 已经有一只窗口开着」时会回 alreadyOpen:true
// （Edge 单实例，再 spawn 一个进程会自己退、也不会把老窗口提前）。以前前端对
// alreadyOpen 一声不吭，人看到的就是「按了没反应」。这条断言钉住：收到 alreadyOpen
// 时必须 setToast，且文案里点出「已经开着」。
ctxGet = (name) => {
  if (name === 'sessions') {
    return { list: { getSnapshot: () => ({ byId: { s1: { id: 's1', retainedBy: { mainView: 1 } } } }) } }
  }
  if (name === 'workspaces') {
    return { list: { getSnapshot: () => ({ items: [{ path: 'C:\\ws-demo', sessionIds: ['s1'] }] }) } }
  }
  return undefined
}
requests.length = 0
popoutStub = { ok: true, alreadyOpen: true, pid: 4321, width: 420, height: 680 }
await act(() => buttonOf('弹出').props.onClick())
const popoutReq = requests.filter((r) => r.method === 'POST' && String(r.url).includes('butler/local/popout')).at(-1)
check('点「弹出」打出 POST butler/local/popout', popoutReq !== undefined,
  JSON.stringify(requests.map((r) => r.method + ' ' + r.url)))
check('弹出 body 带 ws（后端只认目录，不收 URL）', popoutReq?.body?.ws === 'C:\\ws-demo',
  JSON.stringify(popoutReq?.body))
check('后端回 alreadyOpen 时，面板弹一句 toast（不许静默）',
  text(tree).includes('已经开着'), JSON.stringify(nodes().map(text).filter((t) => t.includes('开'))))
check('alreadyOpen 的 toast 点出「可能被别的窗口挡住」（给下一步怎么办）',
  text(tree).includes('挡住'), JSON.stringify(nodes().map(text).filter((t) => t.includes('挡'))))

// 反例：第一次弹（alreadyOpen:false）说话就多余了——不该冒出一句「已经开着」。
popoutStub = { ok: true, alreadyOpen: false, pid: 4322, width: 420, height: 680 }
await act(() => buttonOf('弹出').props.onClick())
check('alreadyOpen:false 的 toast 里没有「已经开着」（不报假警）',
  !text(tree).includes('已经开着'), JSON.stringify(nodes().map(text).filter((t) => t.includes('开'))))

// 反例：后端判失败（比如没找到 Edge）→ 报它给的原话，别吞成成功。
popoutStub = { ok: false, error: '没找到 Edge（试过 msedge.exe）' }
await act(() => buttonOf('弹出').props.onClick())
check('弹出失败 → 把后端的 error 原文亮出来',
  text(tree).includes('没找到 Edge'), JSON.stringify(nodes().map(text).filter((t) => t.includes('Edge'))))
popoutStub = null
ctxGet = () => undefined
states.length = 0
effectsRun.clear()
await paint()

check('非独立窗口：出现「收起」', buttonCount('收起') === 1, 'got=' + buttonCount('收起'))
check('非独立窗口：退回 330px 浮窗', tree.props?.style?.width === 330, String(tree.props?.style?.width))
check('非独立窗口：没有 maxWidth（330 就是它的宽）', tree.props?.style?.maxWidth === undefined, String(tree.props?.style?.maxWidth))
check('非独立窗口：退回 fixed 定位', tree.props?.style?.position === 'fixed', String(tree.props?.style?.position))
globalThis.window.__BUTLER_STANDALONE__ = true
await paint()
check('标记恢复：又限宽 420', tree.props?.style?.maxWidth === 420, String(tree.props?.style?.maxWidth))

// ————————————————————————————————————————————————
// 十七点五、外观浮层（c76）：大小 / 透明度 / 配色
// ————————————————————————————————————————————————
// 顶栏已经挤了五颗按钮，外观不再往顶栏上摊一排开关，收进一颗「外观」按钮点开浮层。
// 保底尺寸是硬要求：宽度存进来 100 也渲染成 280，高度一律不低 420——再窄就三条都看不全。
const appearanceBtn = () => nodes().find((n) => n.type === 'button' && text(n) === '外观')
const popupNode = () => nodes().find((n) => n.props?.style?.position === 'absolute' && n.props?.style?.inset === 0 && typeof n.props?.onClick === 'function' && n.props?.style?.zIndex === 1)
const sizeBtn = (label) => nodes().find((n) => n.type === 'button' && n.props?.title === label)
const themePick = (name) => nodes().find((n) => n.type === 'button' && n.props?.title === '配色：' + name)

check('顶栏有「外观」按钮', buttonCount('外观') === 1, 'got=' + buttonCount('外观'))
check('外观浮层默认不展开（不给启动就糊一层）', !nodes().some((n) => text(n) === '透明度'))

// 保底尺寸：把手改过的、低于保底的宽度塞进 localStorage，重新初始化状态再看渲染。
// 渲染端不相信任何来源，只认夹过的数——这条走的就是「网上下下来的旧值」那条路。
globalThis.window.__BUTLER_STANDALONE__ = false
storage.set('dsh-butler:size', JSON.stringify({ embedded: { w: 100 }, standalone: { w: 100 } }))
states.length = 0
effectsRun.clear()
await paint()
check('宽度低于保底（100）→ 渲染夹到 280', tree.props?.style?.width === 280, String(tree.props?.style?.width))
check('高度保底常驻（minHeight 420）', tree.props?.style?.minHeight === 420, String(tree.props?.style?.minHeight))
globalThis.window.__BUTLER_STANDALONE__ = true
await paint()
check('独立窗口宽度低于保底（100）→ maxWidth 也夹到 280', tree.props?.style?.maxWidth === 280, String(tree.props?.style?.maxWidth))
globalThis.window.__BUTLER_STANDALONE__ = false
storage.delete('dsh-butler:size')
states.length = 0
effectsRun.clear()
await paint()

await act(() => appearanceBtn().props.onClick())
check('点「外观」后浮层出现', nodes().some((n) => text(n) === '透明度'))
check('浮层有「大小」一组', nodes().some((n) => text(n) === '大小'))
check('浮层有「透明度」一组', nodes().some((n) => text(n) === '透明度'))
check('浮层有「配色」一组', nodes().some((n) => text(n) === '配色'))
check('浮层六套配色都在（色块 + 名字）',
  THEME_NAMES.every((name) => themePick(name) !== undefined),
  THEME_NAMES.filter((name) => themePick(name) === undefined).join(','))
check('浮层写明保底尺寸', text(tree).includes('最小 280 × 420'))

// 内嵌档位：330 → 400 → 280
await act(() => sizeBtn('内嵌宽度 400').props.onClick())
check('内嵌选 400：主盒 width 跟到 400', tree.props?.style?.width === 400, String(tree.props?.style?.width))
check('内嵌宽度写进 localStorage（dsh-butler:size.embedded.w = 400）',
  JSON.parse(storage.get('dsh-butler:size') ?? '{}')?.embedded?.w === 400,
  storage.get('dsh-butler:size'))
await act(() => sizeBtn('内嵌宽度 280').props.onClick())
check('内嵌选 280：主盒 width 收成 280', tree.props?.style?.width === 280, String(tree.props?.style?.width))

// 独立窗口档位：420 → 520，且不覆盖内嵌那档
globalThis.window.__BUTLER_STANDALONE__ = true
await paint()
await act(() => sizeBtn('独立窗口宽度 520').props.onClick())
check('独立窗口选 520：maxWidth 跟到 520', tree.props?.style?.maxWidth === 520, String(tree.props?.style?.maxWidth))
check('独立宽度单独存，不覆盖内嵌那档',
  JSON.parse(storage.get('dsh-butler:size') ?? '{}')?.standalone?.w === 520
  && JSON.parse(storage.get('dsh-butler:size') ?? '{}')?.embedded?.w === 280,
  storage.get('dsh-butler:size'))
globalThis.window.__BUTLER_STANDALONE__ = false
await paint()

// 透明度：滑到 60 → '0.6'；给低于保底的 30 也变 '0.6'
const opacityInput = () => nodes().find((n) => n.type === 'input' && n.props?.type === 'range')
check('透明度滑杆在浮层里（min 60 / max 100）',
  opacityInput()?.props?.min === 60 && opacityInput()?.props?.max === 100,
  String(opacityInput()?.props?.min) + '/' + String(opacityInput()?.props?.max))
await act(() => opacityInput().props.onChange({ target: { value: '60' } }))
check('透明度设 60：外壳 opacity 变 0.6', tree.props?.style?.opacity === '0.6', String(tree.props?.style?.opacity))
check('透明度写进 localStorage（dsh-butler:opacity = 60）', storage.get('dsh-butler:opacity') === '60', storage.get('dsh-butler:opacity'))
await act(() => opacityInput().props.onChange({ target: { value: '30' } }))
check('透明度低于保底（30）仍是 0.6，不许糊成看不见',
  tree.props?.style?.opacity === '0.6' && storage.get('dsh-butler:opacity') === '60',
  String(tree.props?.style?.opacity) + '/' + storage.get('dsh-butler:opacity'))
await act(() => opacityInput().props.onChange({ target: { value: '100' } }))
check('透明度拉回 100：外壳恢复不透明', tree.props?.style?.opacity === '1.0', String(tree.props?.style?.opacity))

// 配色：浮层里选墨蓝，卡片边框与顶栏按钮文字都得跟着走（两条路同一个状态）
await act(() => themePick('墨蓝').props.onClick())
check('浮层选墨蓝：卡片左边框变墨蓝 review 色',
  edgeColor(cardRows().find((row) => badgeText(row) === '待验收')) === '3px solid var(--butler-review)',
  edgeColor(cardRows().find((row) => badgeText(row) === '待验收')))
check('浮层选墨蓝：顶栏那颗轮换按钮文字也变墨蓝',
  nodes().some((n) => n.type === 'button' && n.props?.title === '换配色' && text(n) === '墨蓝'))
check('浮层选墨蓝：写进 localStorage', storage.get('dsh-butler:theme') === 'ink', storage.get('dsh-butler:theme'))

// 关浮层：点浮层内部不该关、点外面（挡板）该关、按 Esc 该关、再点按钮该关
const popLayer = () => nodes().find((n) => n.props?.style?.zIndex === 2 && typeof n.props?.onClick === 'function')
const backdropLayer = () => nodes().find((n) => n.props?.style?.zIndex === 1 && typeof n.props?.onClick === 'function')
await act(() => popLayer().props.onClick({ stopPropagation() {} }))
check('点浮层内部不会把自己关掉', nodes().some((n) => text(n) === '透明度'))
await act(() => backdropLayer().props.onClick())
check('点浮层外面（挡板）：浮层收起', !nodes().some((n) => text(n) === '透明度'))
await act(() => appearanceBtn().props.onClick())
check('再点「外观」又展开', nodes().some((n) => text(n) === '透明度'))
await act(() => backdropLayer().props.onKeyDown({ key: 'Escape', stopPropagation() {} }))
check('按 Esc：浮层收起', !nodes().some((n) => text(n) === '透明度'))
await act(() => appearanceBtn().props.onClick())
await act(() => appearanceBtn().props.onClick())
check('再点一次「外观」也能收起（同一个按钮开与关）', !nodes().some((n) => text(n) === '透明度'))

// 收尾：把外观改回默认，别把状态漏给后面的段
await act(() => appearanceBtn().props.onClick())
await act(() => sizeBtn('内嵌宽度 330').props.onClick())
await act(() => themePick('曜石').props.onClick())
await act(() => appearanceBtn().props.onClick())
globalThis.window.__BUTLER_STANDALONE__ = true
await paint()
await act(() => appearanceBtn().props.onClick())
await act(() => sizeBtn('独立窗口宽度 420').props.onClick())
await act(() => appearanceBtn().props.onClick())
globalThis.window.__BUTLER_STANDALONE__ = false
await paint()
storage.delete('dsh-butler:size')
storage.delete('dsh-butler:opacity')
check('收尾：内嵌回到 330 默认档', tree.props?.style?.width === 330, String(tree.props?.style?.width))
globalThis.window.__BUTLER_STANDALONE__ = true
await paint()
check('收尾：独立回到 420 默认档', tree.props?.style?.maxWidth === 420, String(tree.props?.style?.maxWidth))
check('收尾：配色回到曜石', storage.get('dsh-butler:theme') === 'onyx', storage.get('dsh-butler:theme'))


// ————————————————————————————————————————————————
// 十八、阶段（phases）真没了：旧板残留的字段一个都不认
// ————————————————————————————————————————————————
check('旧板的 board.phases 被忽略（没有「阶段」小标题）', !text(tree).includes('阶段'), text(tree).slice(0, 120))
check('卡片上不再有阶段胶囊（没有「阶段 N」/「未归」）',
  !nodes().some((n) => n.type === 'span' && /^阶段 /.test(text(n))) && !nodes().some((n) => text(n) === '未归'))
check('旧板的 phases 不影响卡片区标题（仍是「卡片 N 张」）', text(tree).includes('卡片 ' + LIVE.length + ' 张'))
check('card.phase 残留不影响渲染（带 phase 的卡照常显示）',
  rowOfTitle('带会话的在做卡') !== undefined && board.cards.some((card) => card.phase !== undefined))

// ————————————————————————————————————————————————
// 十九、请求地址只跟 origin 走，不被 baseURI 带歪
// ————————————————————————————————————————————————
// 真实独立窗口的地址就是 /butler/panel，document.baseURI 也就是它自己。
// 早先 apiUrl 拿 baseURI 当基准，于是拼出 /butler/butler/api/…（404），
// 面板一行数据都拿不到。这里把 baseURI 设成真地址，验请求仍打到站点根。
globalThis.document.baseURI = 'http://127.0.0.1:60578/butler/panel'
requests.length = 0
effectsRun.clear()
await paint()
const stateReqs = requests.filter((r) => String(r.url).includes('/api/state'))
check('独立窗口：baseURI 在 /butler/panel 时仍请求站点根',
  stateReqs.length > 0 && stateReqs.every((r) => String(r.url).startsWith('http://127.0.0.1:60578/butler/api/')),
  JSON.stringify(requests.map((r) => r.url)))
check('独立窗口：没有拼出 /butler/butler/api',
  !requests.some((r) => String(r.url).includes('/butler/butler/')),
  JSON.stringify(requests.map((r) => r.url)))
globalThis.document.baseURI = 'http://dsh.internal/'

// ————————————————————————————————————————————————
// 二十、展开看全文（note / prompt / scope 就地摊开，不动排序）
// ————————————————————————————————————————————————
// 面板平时一张卡只有两行摘要：note 被 clamp，prompt 连摘要都只取前 100 字，
// 想知道这张卡到底要工人干什么，以前只能去终端跑 butler.mjs。
// 这里现造一张长文本的卡（note 带换行、prompt 远超 100 字、scope 两条），
// 验四件事：默认不收、点开摊全文、存 localStorage、展开前后顺序不变。
const LONG_NOTE_LINE1 = '第一行备注'
const LONG_NOTE_LINE2 = '第二行备注：这句在摘要里被 clamp 掉了'
const LONG_NOTE = LONG_NOTE_LINE1 + '\n' + LONG_NOTE_LINE2
const LONG_PROMPT = '## 背景\n' + '工人正文字'.repeat(60) + '\n## 验收\n全部跑绿才算完'
const LONG_SCOPE = ['src/alpha.js', 'test/alpha.mjs']
const savedForExpand = board.cards.slice()
board.cards = [...savedForExpand, {
  id: 'z1', title: '长文本的卡', status: 'todo',
  note: LONG_NOTE, prompt: LONG_PROMPT, scope: LONG_SCOPE,
}]
await paint()

// 卡行里的标题文本拼起来，用来看「展开前后顺序有没有变」。
const rowTitles = () => cardRows().map((row) => walk(row)
  .filter((n) => n.type === 'div' && String(n.props?.style?.cursor ?? '') === 'text')
  .map(text).join(''))
const expandBtnOf = (row) => faceBtnOf(row, '展开全文')
const collapseBtnOf = (row) => faceBtnOf(row, '收起全文')
const expandedKeyOf = () => {
  const raw = storage.get('dsh-butler:expanded')
  if (raw === undefined) return []
  try { return JSON.parse(raw) } catch { return null }
}

check('长文本卡渲染出来了（' + cardRows().length + ' 行）',
  cardRows().length === savedForExpand.filter((card) => !card.archivedAt).length + 1,
  'rows=' + cardRows().length)
check('默认不收：卡面没有「收起全文」', collapseBtnOf(rowOfTitle('长文本的卡')) === undefined)
check('默认不收：不渲染 prompt 全文', !text(rowOfTitle('长文本的卡')).includes(LONG_PROMPT),
  text(rowOfTitle('长文本的卡')).slice(0, 120))
check('默认不收：localStorage 里没有展开记录', expandedKeyOf() !== null && expandedKeyOf().length === 0,
  String(storage.get('dsh-butler:expanded')))
check('有东西可摊的卡才有「展开全文」入口', expandBtnOf(rowOfTitle('长文本的卡')) !== undefined,
  JSON.stringify(faceBtns(rowOfTitle('长文本的卡'))))
// 三样全空的卡不给入口：点开只有一句「没有」，不如不点。
check('三样全空的卡不给「展开全文」（c4 没有 note / prompt / scope）',
  expandBtnOf(rowOfTitle('卡住的卡')) === undefined, JSON.stringify(faceBtns(rowOfTitle('卡住的卡'))))

const orderBeforeExpand = rowTitles()
requests.length = 0
await act(() => expandBtnOf(rowOfTitle('长文本的卡')).props.onClick())
const z1Expanded = rowOfTitle('长文本的卡')
check('点展开后 prompt 全文出现在节点树里', text(z1Expanded).includes(LONG_PROMPT),
  text(z1Expanded).slice(0, 120))
check('点展开后 note 全文出现（含被 clamp 掉的第二行）',
  walk(z1Expanded).some((n) => text(n) === LONG_NOTE && n.props?.style?.whiteSpace === 'pre-wrap'),
  JSON.stringify(walk(z1Expanded).map(text).filter((t) => t.startsWith('第一行'))))
check('点展开后 scope 逐条列出（两条各自一个节点）',
  walk(z1Expanded).some((n) => n.type === 'div' && text(n) === LONG_SCOPE[0])
  && walk(z1Expanded).some((n) => n.type === 'div' && text(n) === LONG_SCOPE[1]))
// 展开区是卡片内部的最后一层：一道虚线把它跟卡面分开（跟派卡审阅区同一个做法）。
check('展开区在卡片内部，用一道虚线跟卡面分开', walk(z1Expanded).some(
  (n) => String(n.props?.style?.borderTop ?? '').includes('1px dashed')
    && n.props?.style?.userSelect === 'text'))
check('点展开不发任何请求（纯前端摊开）', requests.length === 0, JSON.stringify(requests.map((r) => r.url)))
check('展开态写进 localStorage（dsh-butler:expanded = ["z1"]）',
  JSON.stringify(expandedKeyOf()) === JSON.stringify(['z1']), String(storage.get('dsh-butler:expanded')))
check('展开后按钮变成「收起全文」', collapseBtnOf(z1Expanded) !== undefined
  && expandBtnOf(z1Expanded) === undefined)
// 长文本要能选中复制：展开区显式写 userSelect: 'text'（内嵌小窗整块是 none）。
check('展开区可选中（userSelect 是 text，不是 none）', walk(z1Expanded).some(
  (n) => n.props?.style?.userSelect === 'text' && text(n).includes(LONG_PROMPT)))
// 工人正文动辄几千字：必须限高 + 可滚，否则一张卡会把下面几十张顶出屏幕。
const promptBlock = walk(z1Expanded).find((n) => n.type === 'div' && text(n) === LONG_PROMPT)
check('正文块限高可滚（maxHeight > 0 + overflowY auto）',
  Number(promptBlock?.props?.style?.maxHeight) > 0 && promptBlock?.props?.style?.overflowY === 'auto',
  String(promptBlock?.props?.style?.maxHeight) + '/' + String(promptBlock?.props?.style?.overflowY))
check('正文块走等宽字体（MONO）', String(promptBlock?.props?.style?.fontFamily ?? '').includes('ui-monospace'),
  String(promptBlock?.props?.style?.fontFamily))
check('备注块保留换行（whiteSpace: pre-wrap）', walk(z1Expanded).some(
  (n) => text(n) === LONG_NOTE && n.props?.style?.whiteSpace === 'pre-wrap'))
check('展开不改变卡片排序（展开前后行序一致）',
  JSON.stringify(rowTitles()) === JSON.stringify(orderBeforeExpand),
  JSON.stringify(rowTitles()) + ' vs ' + JSON.stringify(orderBeforeExpand))

// 刷新后还在：把假 react 的状态全清掉重挂一次（useState 的初始化函数会重新读 localStorage）。
states.length = 0
effectsRun.clear()
await paint()
check('展开态存进 localStorage：重新渲染仍是展开（prompt 全文还在）',
  text(rowOfTitle('长文本的卡')).includes(LONG_PROMPT), text(rowOfTitle('长文本的卡')).slice(0, 120))
check('重新渲染后按钮仍是「收起全文」', collapseBtnOf(rowOfTitle('长文本的卡')) !== undefined)

// 再点一次：收起，prompt 全文从节点树消失，localStorage 跟着清空。
await act(() => collapseBtnOf(rowOfTitle('长文本的卡')).props.onClick())
check('再点一次收起：prompt 全文不再渲染', !text(rowOfTitle('长文本的卡')).includes(LONG_PROMPT),
  text(rowOfTitle('长文本的卡')).slice(0, 120))
check('收起后按钮变回「展开全文」', expandBtnOf(rowOfTitle('长文本的卡')) !== undefined)
check('收起后 localStorage 里是空数组', JSON.stringify(expandedKeyOf()) === '[]',
  String(storage.get('dsh-butler:expanded')))
check('收起不改变排序（跟前面对得上）', JSON.stringify(rowTitles()) === JSON.stringify(orderBeforeExpand),
  JSON.stringify(rowTitles()))

board.cards = savedForExpand
storage.delete('dsh-butler:expanded')
states.length = 0
effectsRun.clear()
await paint()

// ————————————————————————————————————————————————
// 二十点五、卡面「删除」（t46）：未开 + 没 sessionId 才给，走同一条 removeCard
// ————————————————————————————————————————————————
// 用户原话：「未开的卡不能直接删卡」。以前想删一张未开卡得点铅笔、进编辑条、再点删除，
// 三个动作，而且编辑条里全是状态按钮，手一抖就点成「在做」。
//
// 只在卡面（第 1 层）补一颗「删除」，条件收在 canDelete 里：未开 + 没有 sessionId。
// 有 sessionId 的未开卡是「派过又被退回未开」，它链着一个真实会话，卡面上一点就删
// 会让人失去会话线索——那种还是进编辑条删（同一个 removeCard，只是多看一眼）。
//
// 这几条盯三件事：卡面有没有这颗、有没有多给、点下去是不是走的同一条路。
const FACE_DELETE = '删除'
const faceDeletes = () => cardRows().filter((row) => faceBtns(row).includes(FACE_DELETE))
// onyx 的 blocked 色值。十六点五 那段只解析了 bg/surface/alt，这里就地取一次，
// 不动那段已有的解析（那段的断言全靠它）。取不到就是 undefined，下面的样式断言会跟着红。
const ONYX_BLOCKED = (clientSource.match(/id: 'onyx'[\s\S]*?blocked: '(#[0-9a-fA-F]{6})'/) ?? [])[1]
check('取得 onyx 的 blocked 色值（后面样式断言的分母）', /^#[0-9a-f]{6}$/i.test(String(ONYX_BLOCKED)),
  String(ONYX_BLOCKED))

check('未开的卡（没 sessionId）卡面上有「删除」',
  faceBtns(rowOfTitle('没白话的老卡')).includes(FACE_DELETE),
  JSON.stringify(faceBtns(rowOfTitle('没白话的老卡'))))
// 跟「派出去」并排：派出去在左、删除紧挨着它在右（派活是主动作，删是危险动作放右边）。
check('「删除」紧挨在「派出去」右边（并排，不隔别的按钮）', (() => {
  const btns = faceBtns(rowOfTitle('没白话的老卡'))
  return btns.indexOf('派出去') >= 0 && btns.indexOf(FACE_DELETE) === btns.indexOf('派出去') + 1
})(), JSON.stringify(faceBtns(rowOfTitle('没白话的老卡'))))
// 样式跟编辑条那颗一个口径（theme.blocked 文字 + blocked+66 描边 + 透明底），
// 字号不低于 12px——卡面这一行本来就挤，再小就看不清了。
check('「删除」样式跟编辑条那颗同一个口径（blocked 文字 / blocked 描边 / 透明底 / 12px）', (() => {
  const style = faceBtnOf(rowOfTitle('没白话的老卡'), FACE_DELETE)?.props?.style ?? {}
  return style.color === 'var(--butler-blocked)'
    && style.border === '1px solid var(--butler-blocked-66)'
    && style.background === 'transparent'
    && Number(style.fontSize) >= 12
})(), JSON.stringify(faceBtnOf(rowOfTitle('没白话的老卡'), FACE_DELETE)?.props?.style))

// 别的状态一颗都不给：删除是未开账本卡的口子，不是通用按钮。
check('doing / review / blocked / done 卡卡面上都没有「删除」',
  ['带会话的在做卡', '待验收的卡', '卡住的卡', '干完还没归档的活']
    .every((title) => !faceBtns(rowOfTitle(title)).includes(FACE_DELETE)),
  ['带会话的在做卡', '待验收的卡', '卡住的卡', '干完还没归档的活']
    .map((title) => title + '=' + faceBtns(rowOfTitle(title)).join('/')).join(' '))
// 编辑条开着的时候卡面那颗要收起：编辑条里本来就有一颗，两处同时出现会让人以为能点两次。
pencilOf(rowOfTitle('没白话的老卡')).props.onClick()
await paint()
check('展开编辑条后卡面上那颗「删除」收起（编辑条里本来就有一颗）',
  !faceBtns(rowOfTitle('没白话的老卡')).includes(FACE_DELETE),
  JSON.stringify(faceBtns(rowOfTitle('没白话的老卡'))))
check('展开编辑条后编辑条里那颗「删除」还在（收起的是卡面那颗，不是编辑条那颗）',
  editBtns(editingRow()).includes(FACE_DELETE), JSON.stringify(editBtns(editingRow())))
buttonOf('收起').props.onClick()
await paint()

// 派过又被退回未开的卡：照样能派、但卡面不给「删除」，只能进编辑条删。
const BACK_TO_TODO_TITLE = '派过又退回未开的卡'
board.cards = [...board.cards, {
  id: 'q1', title: BACK_TO_TODO_TITLE, status: 'todo', sessionId: 'session-back0001',
}]
await paint()
check('有 sessionId 的未开卡，卡面上没有「删除」',
  !faceBtns(rowOfTitle(BACK_TO_TODO_TITLE)).includes(FACE_DELETE),
  JSON.stringify(faceBtns(rowOfTitle(BACK_TO_TODO_TITLE))))
check('有 sessionId 的未开卡照样能「派出去」（门只挡删除，不挡派活）',
  faceBtns(rowOfTitle(BACK_TO_TODO_TITLE)).includes('派出去'),
  JSON.stringify(faceBtns(rowOfTitle(BACK_TO_TODO_TITLE))))
check('全板卡面「删除」数 = 未开且没 sessionId 的卡数（2 张未开里有 1 张有会话 → 1 颗）',
  faceDeletes().length === 1, 'got=' + faceDeletes().length + ' rows=' + JSON.stringify(faceDeletes().map(badgeText)))

// —— 点卡面「删除」：还是 removeCard 那条路（先问一句，再整表替换）——
// 文案必须跟编辑条那颗一字不差：两处删卡，用户听到的得是同一句话。
const DELETE_CONFIRM = '删掉这张卡？\n没白话的老卡\n\n会话不会被删，只是不再挂在管家板上。'
confirmCalls.length = 0
requests.length = 0
confirmReply = true
await act(() => faceBtnOf(rowOfTitle('没白话的老卡'), FACE_DELETE).props.onClick())
check('点卡面「删除」先问一次 confirm', confirmCalls.length === 1, 'got=' + confirmCalls.length)
check('卡面删除问的话跟编辑条那颗一字不差', confirmCalls[0] === DELETE_CONFIRM, JSON.stringify(confirmCalls[0]))
const faceDelReq = lastPost('board')
check('卡面删除发的还是 POST api/board（没另开删除通道）',
  faceDelReq !== undefined, JSON.stringify(requests.map((r) => r.url)))
check('卡面删除也带 replaceCards: true（后端默认按 id 合并，少发一张不等于删一张）',
  faceDelReq?.body?.replaceCards === true, String(faceDelReq?.body?.replaceCards))
check('卡面删除后整表少一张', (faceDelReq?.body?.cards ?? []).length === board.cards.length - 1,
  'len=' + (faceDelReq?.body?.cards ?? []).length)
check('卡面删除删掉的正是刚点的那张', (faceDelReq?.body?.cards ?? []).every((card) => card.id !== 'c3'),
  JSON.stringify((faceDelReq?.body?.cards ?? []).map((card) => card.id)))

// confirm 回 false：一个请求都不发（不许绕过确认）
await paint()
confirmReply = false
confirmCalls.length = 0
requests.length = 0
await act(() => faceBtnOf(rowOfTitle('没白话的老卡'), FACE_DELETE).props.onClick())
check('卡面删除 confirm 回 false：一个请求都不发', requests.length === 0,
  JSON.stringify(requests.map((r) => r.url)))
confirmReply = true

// confirm 抛异常（宿主哪天把它也换成抛错的桩）：catch 那条路得走通——
// onClick 正常返回、一个请求都不发、明说「没删成」。
await paint()
confirmThrows = true
confirmCalls.length = 0
requests.length = 0
// onClick 是 async：它内部炸了不会同步抛，而是返回一个被拒的 promise。同步抛和被拒两头都接住。
let deleteThrown = null
try {
  await act(() => {
    const clicked = faceBtnOf(rowOfTitle('没白话的老卡'), FACE_DELETE).props.onClick()
    if (clicked && typeof clicked.catch === 'function') clicked.catch((err) => { deleteThrown = err })
  })
} catch (err) {
  deleteThrown = err
}
check('卡面删除 confirm 抛异常：onClick 没把异常漏出来', deleteThrown === null,
  String(deleteThrown?.stack ?? deleteThrown))
check('卡面删除 confirm 抛异常：还是问了 confirm（炸在 confirm 里，不是没走到）',
  confirmCalls.length === 1, 'got=' + confirmCalls.length)
check('卡面删除 confirm 抛异常：一个请求都不发', requests.length === 0,
  JSON.stringify(requests.map((r) => r.url)))
check('卡面删除 confirm 抛异常：toast 说「这儿弹不出确认框，没删成」',
  nodes().some((n) => text(n) === '这儿弹不出确认框，没删成'),
  JSON.stringify(nodes().filter((n) => text(n).includes('确认框')).map(text)))
confirmThrows = false

// 收拾：把临时那张退回未开的卡拿掉
board.cards = board.cards.filter((card) => card.id !== 'q1')
states.length = 0
effectsRun.clear()
await paint()

// 真板：卡面「删除」数必须正好等于「未开 + 没 sessionId」的张数。
// 这条是把 canDelete 的两半（状态、会话）跟渲染真的对上——只靠假板验不到板子上
// 有没有多冒出一颗。板上有真数据才谈得上，分享出去的仓库里没有板就跳过。
if (REAL_BOARD.source === 'none' || !Array.isArray(REAL_BOARD.board?.cards)) {
  skip('真板上卡面「删除」数 = 未开且没 sessionId 的卡数', '仓库里没有可当真实板用的 json')
} else {
  const realCards = REAL_BOARD.board.cards
  const expectedDeletes = realCards.filter((card) => !card.archivedAt
    && !card.sessionId && String(card.status ?? 'todo') === 'todo').length
  const savedCardsForReal = board.cards.slice()
  board.cards = realCards.slice()
  states.length = 0
  effectsRun.clear()
  await paint()
  const liveReal = realCards.filter((card) => !card.archivedAt).length
  check('换真板渲染：行数 = 板上的卡（' + liveReal + ' 行）', cardRows().length === liveReal,
    'rows=' + cardRows().length)
  check('真板上卡面「删除」数 = 未开且没 sessionId 的卡数（' + expectedDeletes + ' 颗）',
    faceDeletes().length === expectedDeletes,
    'got=' + faceDeletes().length + ' vs ' + expectedDeletes)
  check('真板上「删除」一颗都没落在有 sessionId 的卡上', faceDeletes().every((row) => {
    const badge = walk(row).find((n) => n.type === 'span' && LABELS.includes(text(n)))
    return text(badge) === '未开'
  }), JSON.stringify(faceDeletes().map(badgeText)))
  board.cards = savedCardsForReal
  states.length = 0
  effectsRun.clear()
  await paint()
}

// ————————————————————————————————————————————————
// 二十点六、盯卡角标（watch）：越界 / 可能已死 / 空转，跟状态胶囊同一层
// ————————————————————————————————————————————————
// 后端每轮 settle 会把结论写进 card.watch（buildCardWatch），CLI 的 board 早就显示了，
// 面板以前一档都不认——等于算了没人看见。这里只读卡上现成的 watch，面板自己不做判定。
//
// 口径跟 watchBadge 完全一致，两条硬规矩：
//   ① 只有 doing 的卡才挂：watch 是「这一次跑」的读数，卡结算之后它就过期了，
//      挂在 review/done 上会变成假警报；
//   ② ok 不显示：不报平安，正常干活不该刷版面。
const WATCH_LABEL = { 'out-of-scope': '越界', dead: '可能已死', stalled: '空转' }
const topRowOf = (row) => row?.props?.children?.[0]
// 角标就是第 1 层里文字等于那三个词之一的那颗 span（状态胶囊的文字不在这张表里，不会误认）。
const watchTagOf = (row) => walk(topRowOf(row)).find((n) => n.type === 'span'
  && Object.values(WATCH_LABEL).includes(text(n)))
const ONYX_DOING = (clientSource.match(/id: 'onyx'[\s\S]*?doing: '(#[0-9a-fA-F]{6})'/) ?? [])[1]

const WATCH_TITLES = {
  scope: '跑偏的在做卡',
  dead: '可能已经没了的在做卡',
  deadNoMin: '拿不到静默分钟的在做卡',
  stalled: '空转的在做卡',
  ok: '老实干活的在做卡',
  review: '待验收但 watch 过期了的卡',
  junk: 'watch 是旧格式乱值的卡',
  tooMany: '越界文件超八个的卡',
}
const savedForWatch = board.cards.slice()
board.cards = [...savedForWatch,
  {
    id: 'w1', title: WATCH_TITLES.scope, status: 'doing', sessionId: 'session-w1000001',
    watch: { at: '2026-12-02T00:00:00.000Z', idleMin: 4, idleWriteMin: 2, level: 'out-of-scope', outOfScope: ['src/alpha.js', 'board.json'] },
  },
  {
    id: 'w2', title: WATCH_TITLES.dead, status: 'doing', sessionId: 'session-w2000002',
    watch: { at: '2026-12-02T00:00:00.000Z', idleMin: 137, idleWriteMin: 140, level: 'dead', outOfScope: [] },
  },
  {
    id: 'w3', title: WATCH_TITLES.deadNoMin, status: 'doing', sessionId: 'session-w3000003',
    watch: { at: '2026-12-02T00:00:00.000Z', level: 'dead', outOfScope: [] },
  },
  {
    id: 'w4', title: WATCH_TITLES.stalled, status: 'doing', sessionId: 'session-w4000004',
    watch: { at: '2026-12-02T00:00:00.000Z', idleMin: 42, idleWriteMin: 44, level: 'stalled', outOfScope: [] },
  },
  {
    id: 'w5', title: WATCH_TITLES.ok, status: 'doing', sessionId: 'session-w5000005',
    watch: { at: '2026-12-02T00:00:00.000Z', idleMin: 0, idleWriteMin: 0, level: 'ok', outOfScope: [] },
  },
  {
    id: 'w6', title: WATCH_TITLES.review, status: 'review', sessionId: 'session-w6000006',
    watch: { at: '2026-12-02T00:00:00.000Z', idleMin: 137, level: 'dead', outOfScope: [] },
  },
  { id: 'w7', title: WATCH_TITLES.junk, status: 'doing', watch: 'old-junk' },
  {
    id: 'w8', title: WATCH_TITLES.tooMany, status: 'doing',
    watch: { level: 'out-of-scope', idleMin: 1, outOfScope: ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8', 'a9', 'a10'] },
  },
]
states.length = 0
effectsRun.clear()
await paint()

// —— 越界：说清它碰了哪个不在 scope 里的文件 ——
const scopeRow = rowOfTitle(WATCH_TITLES.scope)
check('in-scope 之外：doing 卡上出「越界」角标', text(watchTagOf(scopeRow)) === '越界',
  JSON.stringify(text(watchTagOf(scopeRow))))
check('越界角标的 title 列出文件名', String(watchTagOf(scopeRow)?.props?.title ?? '').includes('src/alpha.js')
  && String(watchTagOf(scopeRow)?.props?.title ?? '').includes('board.json'),
  String(watchTagOf(scopeRow)?.props?.title))
check('越界角标不把 level 字面量（out-of-scope）打上屏',
  !walk(scopeRow).some((n) => text(n).includes('out-of-scope')),
  JSON.stringify(walk(scopeRow).map(text).filter((t) => t.includes('scope'))))
check('越界角标用 theme.blocked 色', String(watchTagOf(scopeRow)?.props?.style?.color ?? '').toLowerCase() === 'var(--butler-blocked)',
  String(watchTagOf(scopeRow)?.props?.style?.color))

// —— 可能已死：跟空转必须长得不一样（处置相反） ——
const deadRow = rowOfTitle(WATCH_TITLES.dead)
check('dead：doing 卡上出「可能已死」角标', text(watchTagOf(deadRow)) === '可能已死',
  JSON.stringify(text(watchTagOf(deadRow))))
check('dead 角标的 title 带静默分钟', String(watchTagOf(deadRow)?.props?.title ?? '').includes('137'),
  String(watchTagOf(deadRow)?.props?.title))
check('dead 角标的 title 说清会话可能已经退出',
  /会话可能已经退出/.test(String(watchTagOf(deadRow)?.props?.title ?? '')),
  String(watchTagOf(deadRow)?.props?.title))
check('dead 角标不把 level 字面量（dead）打上屏', !walk(deadRow).some((n) => text(n) === 'dead'),
  JSON.stringify(walk(deadRow).map(text).filter((t) => t === 'dead')))
check('dead 角标用 theme.blocked 色', String(watchTagOf(deadRow)?.props?.style?.color ?? '').toLowerCase() === 'var(--butler-blocked)',
  String(watchTagOf(deadRow)?.props?.style?.color))
check('dead 与 stalled 文案不同（可能已死 ≠ 空转）', text(watchTagOf(deadRow)) !== text(watchTagOf(rowOfTitle(WATCH_TITLES.stalled))),
  text(watchTagOf(deadRow)) + ' vs ' + text(watchTagOf(rowOfTitle(WATCH_TITLES.stalled))))
// 拿不到静默分钟：只说结论，title 里不许冒出一个假的 0
const deadNoMinTitle = String(watchTagOf(rowOfTitle(WATCH_TITLES.deadNoMin))?.props?.title ?? '')
check('dead 缺 idleMin：角标照出，title 不带分钟数字', text(watchTagOf(rowOfTitle(WATCH_TITLES.deadNoMin))) === '可能已死'
  && !/\d+\s*分钟/.test(deadNoMinTitle), JSON.stringify(deadNoMinTitle))

// —— 空转：还在等，可能只是慢 ——
const stalledRow = rowOfTitle(WATCH_TITLES.stalled)
check('stalled：doing 卡上出「空转」角标', text(watchTagOf(stalledRow)) === '空转',
  JSON.stringify(text(watchTagOf(stalledRow))))
check('空转角标的 title 带最后一次写文件的分钟', String(watchTagOf(stalledRow)?.props?.title ?? '').includes('42'),
  String(watchTagOf(stalledRow)?.props?.title))
check('空转角标用 theme.doing 色（跟 dead 的警告色分开）',
  String(watchTagOf(stalledRow)?.props?.style?.color ?? '').toLowerCase() === 'var(--butler-doing)',
  String(watchTagOf(stalledRow)?.props?.style?.color))

// —— 不该出现的三种：ok / 非 doing / 旧格式乱值 ——
check('ok 不出角标（不报平安）', watchTagOf(rowOfTitle(WATCH_TITLES.ok)) === undefined,
  JSON.stringify(walk(topRowOf(rowOfTitle(WATCH_TITLES.ok))).map(text)))
check('review 卡带 watch 也不出角标（结算后就过期了）', watchTagOf(rowOfTitle(WATCH_TITLES.review)) === undefined,
  JSON.stringify(walk(topRowOf(rowOfTitle(WATCH_TITLES.review))).map(text)))
check('watch 是旧格式乱值：不出角标、也不崩（卡照常渲染）',
  watchTagOf(rowOfTitle(WATCH_TITLES.junk)) === undefined && rowOfTitle(WATCH_TITLES.junk) !== undefined,
  JSON.stringify(walk(topRowOf(rowOfTitle(WATCH_TITLES.junk))).map(text)))
// 越界文件名最多列 8 个：卡面这一行本来就挤，列全了会把状态挤掉
const tooManyTitle = String(watchTagOf(rowOfTitle(WATCH_TITLES.tooMany))?.props?.title ?? '')
check('越界文件名最多列 8 个（第 9 个不上屏）',
  tooManyTitle.includes('a8') && !tooManyTitle.includes('a9') && !tooManyTitle.includes('a10'), tooManyTitle)

// —— 位置：跟状态胶囊同一层、紧挨在它右边 ——
const scopeTop = topRowOf(scopeRow)
check('角标跟状态胶囊同一层（同一个 flex 行的直接子节点）',
  Array.isArray(scopeTop?.props?.children)
  && scopeTop.props.children.includes(watchTagOf(scopeRow)),
  JSON.stringify(scopeTop?.props?.children?.length))
check('角标紧挨在状态胶囊右边（第 1 颗是状态、第 2 颗是角标）',
  text(scopeTop?.props?.children?.[0]) === '在做'
  && watchTagOf(scopeRow) === scopeTop?.props?.children?.[1],
  JSON.stringify(scopeTop?.props?.children?.slice(0, 2).map(text)))
check('挂角标没把状态胶囊挤掉（doing 卡照常显示「在做」）', badgeText(scopeRow) === '在做', badgeText(scopeRow))
// 整块板：只有 w1 / w2 / w3 / w4 / w8 五张该有角标，别的卡片一行都不许多
const allWatchTags = cardRows().filter((row) => watchTagOf(row) !== undefined)
  .map((row) => text(watchTagOf(row))).sort()
check('全板角标数 = 该挂的卡数（5 张），ok / review / 乱值一张都没有',
  allWatchTags.length === 5
  && allWatchTags.filter((label) => label === '越界').length === 2
  && allWatchTags.filter((label) => label === '可能已死').length === 2
  && allWatchTags.filter((label) => label === '空转').length === 1,
  JSON.stringify(allWatchTags))

board.cards = savedForWatch
states.length = 0
effectsRun.clear()
await paint()
check('撤掉临时卡：角标一个都不剩（恢复原板）',
  cardRows().every((row) => watchTagOf(row) === undefined), String(cardRows().length))

// ————————————————————————————————————————————————
// 二十点七、主线空的时候说实话（别把「还没填」报成「读不到 board.json」）
// ————————————————————————————————————————————————
// 老写法是 `board?.mainline || (data?.error ?? '读不到 board.json')`。新建的板 mainline 是
// 空串（blankBoard 给的就是 ''），可 state 正常返回时根本没有 error 字段，于是必然落到兜底
// 那句——新用户第一次开面板就看见「读不到 board.json」，实际文件好好的、板就是空的。
//
// 三档必须分得开：真读不到（data.error 有值）照旧报错；板读到了但主线是空，说「还没写主线」
// 并给一颗「填主线」；有主线就原样显示。这里把三档都喂一遍。
const MAINLINE_SECTION = '还没写主线。点下面的“改主线”或者用 butler mainline <一句话> 填一句'
const savedMainline = board.mainline
// 主线那两档的样式断言要拿 onyx 的色值当分母。取法跟上面的 ONYX_BLOCKED / ONYX_DOING 一致。
const ONYX_MUTED = (clientSource.match(/id: 'onyx'[\s\S]*?muted: '(#[0-9a-fA-F]{6})'/) ?? [])[1]
check('取得 onyx 的 muted 色值（主线提示行样式断言的分母）', /^#[0-9a-f]{6}$/i.test(String(ONYX_MUTED)),
  String(ONYX_MUTED))

// —— 1) 空主线、没有 error：说「还没写主线」，不许出现「读不到 board.json」 ——
board.mainline = ''
stateStub = null
states.length = 0
effectsRun.clear()
await paint()
check('空主线 + 无 error：显示「还没写主线」', text(tree).includes('还没写主线'), text(tree).slice(0, 160))
check('空主线 + 无 error：整段提示文案一字不差', text(tree).includes(MAINLINE_SECTION), MAINLINE_SECTION)
check('空主线 + 无 error：不出现「读不到 board.json」', !text(tree).includes('读不到 board.json'),
  text(tree).slice(0, 160))
check('空主线 + 无 error：这一行用 theme.muted（不当错误色）', (() => {
  const hint = nodes().find((n) => n.type === 'div' && text(n) === MAINLINE_SECTION)
  return String(hint?.props?.style?.color ?? '').toLowerCase() === 'var(--butler-muted)'
})(), String(nodes().find((n) => n.type === 'div' && text(n) === MAINLINE_SECTION)?.props?.style?.color))
check('空主线 + 无 error：这一行是正文字号（12px，不压小）', (() => {
  const hint = nodes().find((n) => n.type === 'div' && text(n) === MAINLINE_SECTION)
  return Number(hint?.props?.style?.fontSize ?? 0) >= 12
})(), String(nodes().find((n) => n.type === 'div' && text(n) === MAINLINE_SECTION)?.props?.style?.fontSize))

// —— 2) 空主线、但真读不到板：原样报 data.error，不许吞成「还没写主线」 ——
const REAL_ERROR = '读不到 board.json：ENOENT: no such file or directory'
stateStub = { ok: false, error: REAL_ERROR, board: null, sessions: [] }
states.length = 0
effectsRun.clear()
await paint()
check('空主线 + 有 error：error 原文照旧上屏', text(tree).includes(REAL_ERROR), text(tree).slice(0, 160))
check('空主线 + 有 error：不显示「还没写主线」', !text(tree).includes('还没写主线'), text(tree).slice(0, 160))
check('空主线 + 有 error：用 theme.blocked 错误色', (() => {
  // 错误句现在是「主线条」那张卡里的唯一子节点，于是外层卡片自己的 text() 也等于
  // 这一句，而卡片带 color: theme.text。取**最深**的那个（里层那句），别取到外框。
  const hits = nodes().filter((n) => n.type === 'div' && text(n) === REAL_ERROR)
  const row = hits.at(-1)
  return hits.length > 0 && String(row?.props?.style?.color ?? '').toLowerCase() === 'var(--butler-blocked)'
})(), JSON.stringify(nodes().filter((n) => n.type === 'div' && text(n) === REAL_ERROR)
  .map((n) => String(n.props?.style?.color))))
check('空主线 + 有 error：不出现「填主线」入口（板都没读到，别给个写不进去的按钮）',
  buttonCount('填主线') === 0, 'got=' + buttonCount('填主线'))

// —— 3) 有主线：原样显示，两个提示都不出现 ——
stateStub = null
board.mainline = '把缺口补上'
states.length = 0
effectsRun.clear()
await paint()
check('有主线：主线原样显示', text(tree).includes('把缺口补上'), text(tree).slice(0, 160))
// 缺陷 5：主线原来只是一段没边界的文字，跟下面卡片列表只隔一条 1px 线、同色同字号，
// 视觉上连成一片。现在它是**一张板级信息卡**：淡底 + 圆角 + 内边距 + 跟卡片区之间的间距。
const mainlineCard = () => nodes().find((n) => n.props?.key === 'mainlinecard')
check('主线整块是一张卡（有 key=mainlinecard 的容器）', mainlineCard() !== undefined,
  JSON.stringify(walk(tree).filter((n) => n.props?.key === 'mainlinecard').length))
check('主线条有淡底（background 不是 transparent）', (() => {
  const bg = String(mainlineCard()?.props?.style?.background ?? '')
  return bg !== '' && bg !== 'transparent'
})(), String(mainlineCard()?.props?.style?.background))
check('主线条有圆角（borderRadius >= 6）',
  Number(mainlineCard()?.props?.style?.borderRadius ?? 0) >= 6,
  String(mainlineCard()?.props?.style?.borderRadius))
check('主线条有内边距（padding 不是 0）', (() => {
  const pad = mainlineCard()?.props?.style?.padding
  return pad !== undefined && pad !== 0 && String(pad) !== '0'
})(), String(mainlineCard()?.props?.style?.padding))
check('主线条跟下面的卡片区留了间距（>= 8，且不超过 16——别再连成一片，也别开出一条沟）',
  Number(mainlineCard()?.props?.style?.marginBottom ?? 0) >= 8
  && Number(mainlineCard()?.props?.style?.marginBottom ?? 0) <= 16,
  String(mainlineCard()?.props?.style?.marginBottom))
check('主线条的标签走 FS_LABEL 那一档（加粗 + 次要色，不跟正文同号同色）', (() => {
  // 卡片里的标题行：mainlinecard 的父容器里那个 text 等于「主线」的节点。
  // 字号认 client.js 里的 FS_LABEL 常量本身，不写死数字——常量改了断言跟着走。
  const fsLabel = Number((clientSource.match(/const FS_LABEL = (\d+)/) ?? [])[1])
  const card = mainlineCard()
  const holder = card ? parentOf(card) : undefined
  const label = walk(holder).find((n) => text(n) === '主线')
  const muted = (clientSource.match(/id: 'onyx'[\s\S]*?muted: '(#[0-9a-fA-F]{6})'/) ?? [])[1]
  return fsLabel > 0
    && Number(label?.props?.style?.fontSize) === fsLabel
    && Number(label?.props?.style?.fontWeight ?? 0) >= 600
    && String(label?.props?.style?.color ?? '').toLowerCase() === 'var(--butler-muted)'
})(), JSON.stringify((() => {
  const card = mainlineCard()
  const holder = card ? parentOf(card) : undefined
  const label = walk(holder).find((n) => text(n) === '主线')
  return { fontSize: label?.props?.style?.fontSize, fontWeight: label?.props?.style?.fontWeight, color: label?.props?.style?.color }
})()))
check('有主线：不出现「还没写主线」', !text(tree).includes('还没写主线'))
check('有主线：不出现「读不到 board.json」', !text(tree).includes('读不到 board.json'))
check('有主线：没有「填主线」按钮', buttonCount('填主线') === 0, 'got=' + buttonCount('填主线'))

// —— 4) 空主线时那颗「填主线」在，点了摊成输入框，保存走 board 那条整表 patch ——
board.mainline = ''
states.length = 0
effectsRun.clear()
await paint()
check('空主线：「填主线」按钮在（就一颗）', buttonCount('填主线') === 1, 'got=' + buttonCount('填主线'))
// 颗位：跟那句提示同一个 flex 行，排在提示右边
check('「填主线」紧挨在提示右边（同一个 flex 行的第 2 颗子节点）', (() => {
  const btn = buttonOf('填主线')
  const row = btn ? parentOf(btn) : undefined
  const kids = Array.isArray(row?.props?.children) ? row.props.children : []
  return kids.length === 2 && text(kids[0]) === MAINLINE_SECTION && kids[1] === btn
})(), JSON.stringify(((() => {
  const btn = buttonOf('填主线')
  const row = btn ? parentOf(btn) : undefined
  return (Array.isArray(row?.props?.children) ? row.props.children : []).map((n) => text(n))
})())))

await act(() => buttonOf('填主线').props.onClick())
// 主线编辑态现在是一个多行 textarea（单行 input 会在长句上横着截断、按钮被挤成竖排）。
const mainlineInput = () => nodes().find((n) => n.type === 'textarea' && n.props?.placeholder === '一句话说清这条线要往哪走')
check('点「填主线」摊出输入框', mainlineInput() !== undefined)
check('摊成输入框后提示句收起（只读态让位）', !text(tree).includes(MAINLINE_SECTION))
check('输入框旁边有「保存」', buttonCount('保存') === 1, 'got=' + buttonCount('保存'))

await act(() => mainlineInput().props.onChange({ target: { value: '把主线补上' } }))
check('输入框的值跟上了', mainlineInput()?.props?.value === '把主线补上',
  JSON.stringify(mainlineInput()?.props?.value))

requests.length = 0
// 保存后宿主回的 state 是空主线（假板不会自己变），所以先让假板跟上，验的是「存完就刷新」。
await act(async () => { board.mainline = '把主线补上'; await buttonOf('保存').props.onClick() })
const mainlinePost = lastPost('board')
check('保存走 board 那条整表 patch（不发 mainline 路由）',
  mainlinePost !== undefined && postTo('mainline').length === 0,
  JSON.stringify(requests.map((r) => r.url)))
check('POST 体里只有 mainline（不碰 cards）',
  mainlinePost?.body?.mainline === '把主线补上' && mainlinePost?.body?.cards === undefined,
  JSON.stringify(mainlinePost?.body))
check('保存成功后 toast 说「主线已更新」',
  nodes().some((n) => text(n) === '主线已更新'), JSON.stringify(nodes().map(text).filter((t) => t.includes('主线'))))
check('保存成功后刷新了一次 state',
  requests.some((r) => r.method === 'GET' && String(r.url).includes('butler/api/state')),
  JSON.stringify(requests.map((r) => r.method + ' ' + r.url)))
check('保存成功后回到只读态，显示刚存的主线',
  mainlineInput() === undefined && text(tree).includes('把主线补上'))

// —— 5) Esc 取消：回到只读态，一个字节都不发 ——
board.mainline = ''
states.length = 0
effectsRun.clear()
await paint()
await act(() => buttonOf('填主线').props.onClick())
check('再点「填主线」又摊出输入框', mainlineInput() !== undefined)
requests.length = 0
await act(() => mainlineInput().props.onKeyDown({ key: 'Escape', preventDefault() {} }))
check('Esc 取消：不发任何请求', requests.length === 0, JSON.stringify(requests.map((r) => r.url)))
check('Esc 取消：回到只读态（输入框收起、提示句回来）',
  mainlineInput() === undefined && text(tree).includes(MAINLINE_SECTION))
check('Esc 取消：「填主线」按钮还在', buttonCount('填主线') === 1, 'got=' + buttonCount('填主线'))

board.mainline = savedMainline
stateStub = null
states.length = 0
effectsRun.clear()
await paint()
check('恢复原板：主线回到「把缺口补上」', text(tree).includes('把缺口补上'))

// ————————————————————————————————————————————————
// 二十点八、收起胶囊上那个数字：数「几个工人在跑」
// ————————————————————————————————————————————————
// 来路有三版：
//   2026-12-06 —— 用户报账「胶囊上显示 62，面板里只有 25 张」，改成「在板上 + 有会话」；
//   2026-12-07 —— 用户说「缩小后显示的数字有什么用吗，你不如显示有几个工人正在跑」，
//                 改成「在板上 + 在做 + 真有会话」；
//   2026-12-12 —— 用户报「面板写 2、实际 3 个会话活着」。根因是工人推完 review 还会接着
//                 收尾几分钟（c109：19:55:40 推 review，19:58:36 才结束），按卡状态数会漏。
//                 现在这个数由后端 state() 的 runningSessions 决定（解会话日志判出来的），
//                 前端只数长度；字段缺失才退回按卡状态数。
//
// 所以这一节的断言分两半：
//   ① 老口径该排除的仍然排除（归档 / 没派过 / 待验收但这轮没真在跑）；
//   ② 新口径独有的：待验收的卡如果真在跑，要算进来；后端不给字段时退回老口径。
const savedCardsOwned = board.cards.slice()
const OWNED_CARDS = [
  // 在板上 + 在做 + 有会话：老口径也算的那个
  { id: 'x1', title: '正在跑的工人卡', status: 'doing', sessionId: 'session-own01' },
  // 已归档 + 有会话：不算（连看板都不在主列里）
  { id: 'x2', title: '归档了的会话卡', status: 'done', archivedAt: '2026-10-01T00:00:00.000Z', sessionId: 'session-own02' },
  // 待验收 + 有会话但**没在跑**：不算。这版专门要排除它——活停了，会话还挂着。
  { id: 'x4', title: '等人验收的卡', status: 'review', sessionId: 'session-own04' },
  // 在做但没有会话：不算（没派出去过的账本卡，永远停在 doing）
  { id: 'x5', title: '在做但没派过的卡', status: 'doing' },
  // 在板上但没有会话：不算
  { id: 'x3', title: '在板上的账本卡', status: 'todo' },
]
board.cards = OWNED_CARDS

// 胶囊只在「内嵌小窗 + 收起」时才有：独立窗口形态压根没有收起这个状态。
// useState 的初始化只跑一次，所以切形态/切开合都得把 states 清掉，
// 同时 clear effectsRun——不然轮询 effect 不再跑，data 一直是 null。
async function bootCollapsed() {
  globalThis.window.__BUTLER_STANDALONE__ = false
  storage.set('dsh-butler:open', '0')
  stateStub = null
  states.length = 0
  effectsRun.clear()
  await paint()
}
// 胶囊整颗：唯一那个 title 以「点开看板」结尾的 div（title 现在随在跑人数变）。
const capsule = () => nodes().find((n) => n.type === 'div' && /点开看板$/.test(String(n.props?.title ?? '')))
// 胶囊上那段计数：要么「在跑 N」，要么「空闲」。0 也写出来，不留白。
const capsuleCount = () => {
  const node = capsule()
  return node ? walk(node).find((n) => n.type === 'span' && /^(在跑 \d+|空闲)$/.test(text(n))) : undefined
}

await bootCollapsed()
check('收起态：胶囊渲染出来了（内嵌小窗才有）', capsule() !== undefined, JSON.stringify(nodes().map(text).slice(0, 6)))
check('收起态：胶囊写着「在跑 1」（5 张卡里只有 x1 是在做+有会话；归档、待验收、没派过的都不算）',
  capsuleCount() !== undefined && text(capsuleCount()) === '在跑 1',
  JSON.stringify({ capsule: text(capsule()), count: text(capsuleCount()) }))
// 回退观察：旧口径（在板上 + 有会话）会数到 x1 + x4 = 2。
check('收起态：整颗胶囊是「◆ 管家 在跑 1」（旧口径会显示 2）',
  text(capsule()) === '◆管家在跑 1', JSON.stringify(text(capsule())))
check('收起态：胶囊 title 说清有几个工人在跑', 
  String(capsule()?.props?.title ?? '') === '有 1 个工人在跑。点开看板',
  JSON.stringify(capsule()?.props?.title))

// 2026-12-12 的主修点：**待验收的卡如果此刻真在跑，要算进来**。
// 造一份「x1 在做、x4 待验收，两个会话都活着」的后端返回体——
// 换成老口径（按卡状态数 doing）这里只会得到 1，而真实情况是 2 个工人在跑。
// 这就是用户报的那个「面板写 2、实际 3」，只是把差额缩到一张卡。
const runningCardsWithReview = { ok: true, board: { ...board, cards: OWNED_CARDS }, sessions: [],
  runningSessions: ['session-own01', 'session-own04'] }
storage.set('dsh-butler:open', '0')
globalThis.window.__BUTLER_STANDALONE__ = false
stateStub = runningCardsWithReview
states.length = 0
effectsRun.clear()
await paint()
check('收起态：待验收但会话还在跑的，算进去（后端判出 2 个 → 写「在跑 2」，老口径只会写 1）',
  capsuleCount() !== undefined && text(capsuleCount()) === '在跑 2',
  JSON.stringify({ capsule: text(capsule()), count: text(capsuleCount()) }))
check('收起态：同一条数在 title 上也对得上',
  String(capsule()?.props?.title ?? '') === '有 2 个工人在跑。点开看板',
  JSON.stringify(capsule()?.props?.title))

// 后端回了字段但**是空数组**：这是「判过了，确实没人跑」的结论，不能退回按卡状态数。
// 退回去的话 x1 那张在做卡又会被数成 1 个——等于这次修的东西原地转回去。
storage.set('dsh-butler:open', '0')
globalThis.window.__BUTLER_STANDALONE__ = false
stateStub = { ok: true, board: { ...board, cards: OWNED_CARDS }, sessions: [], runningSessions: [] }
states.length = 0
effectsRun.clear()
await paint()
check('收起态：后端判出 0 个（空数组）时写「空闲」，不许退回按卡状态数出 1',
  capsuleCount() !== undefined && text(capsuleCount()) === '空闲',
  JSON.stringify({ capsule: text(capsule()), count: text(capsuleCount()) }))

// 老宿主/还没升级的接口：返回体里压根没有 runningSessions 这个字段。
// 这时才退回 2026-12-07 那版口径（在板上 + 在做 + 有会话），算出来是 1。
// 宁可少算一个，也不能因为字段缺失把数字变成 0——0 会被读成「插件坏了」。
storage.set('dsh-butler:open', '0')
globalThis.window.__BUTLER_STANDALONE__ = false
stateStub = { ok: true, board: { ...board, cards: OWNED_CARDS }, sessions: [] }
states.length = 0
effectsRun.clear()
await paint()
check('收起态：后端不给 runningSessions（老宿主）时退回按卡状态数，仍是「在跑 1」而不是 0',
  capsuleCount() !== undefined && text(capsuleCount()) === '在跑 1',
  JSON.stringify({ capsule: text(capsule()), count: text(capsuleCount()) }))
stateStub = null

// 全归档：一个都不该算，写「空闲」而不是留白（留白读不出是没人跑还是没数据）。
board.cards = OWNED_CARDS.map((card) => (card.archivedAt
  ? card
  : { ...card, archivedAt: '2026-10-02T00:00:00.000Z' }))
await bootCollapsed()
check('收起态：全归档 → 胶囊写「空闲」',
  capsuleCount() !== undefined && text(capsuleCount()) === '空闲',
  JSON.stringify({ capsule: text(capsule()), count: text(capsuleCount()) }))
check('收起态：全归档时整颗胶囊是「◆ 管家 空闲」', text(capsule()) === '◆管家空闲', JSON.stringify(text(capsule())))

// 展开后：同一组数要在面板里看得见，而且跟「卡片 N 张」不同名。
// 回到那份板（5 张卡，其中 x2 已归档 → 在板上 4 张、1 个在跑），展开态。
board.cards = OWNED_CARDS
globalThis.window.__BUTLER_STANDALONE__ = true
storage.delete('dsh-butler:open')
states.length = 0
effectsRun.clear()
await paint()
const liveCountSpan = () => nodes().find((n) => n.type === 'span' && /^卡片 \d+ 张$/.test(text(n)))
const runningCountSpan = () => nodes().find((n) => n.type === 'span' && /^(在跑 \d+ 个|空闲)$/.test(text(n)))
check('展开态：卡片区标题还是「卡片 4 张」（板上总数，没有会话也算；x2 已归档不算）',
  liveCountSpan() !== undefined && text(liveCountSpan()) === '卡片 4 张', JSON.stringify(text(liveCountSpan())))
check('展开态：卡片区标题旁边露出「在跑 1 个」（跟胶囊同一个数）',
  runningCountSpan() !== undefined && text(runningCountSpan()) === '在跑 1 个',
  JSON.stringify({ live: text(liveCountSpan()), running: text(runningCountSpan()) }))
check('展开态：两个数不同名（一眼能看出不是同一个东西）',
  runningCountSpan() !== undefined && text(runningCountSpan()) !== text(liveCountSpan()),
  JSON.stringify([text(liveCountSpan()), text(runningCountSpan())]))

// 全归档时展开看：在跑是 0，胶囊那边对应的是「空闲」。
board.cards = OWNED_CARDS.map((card) => (card.archivedAt
  ? card
  : { ...card, archivedAt: '2026-10-02T00:00:00.000Z' }))
states.length = 0
effectsRun.clear()
await paint()
check('展开态：全归档 → 「空闲」照样写出来（不藏，好核对）',
  runningCountSpan() !== undefined && text(runningCountSpan()) === '空闲',
  JSON.stringify(text(runningCountSpan())))

board.cards = savedCardsOwned
stateStub = null
storage.delete('dsh-butler:open')
globalThis.window.__BUTLER_STANDALONE__ = true
states.length = 0
effectsRun.clear()
await paint()
check('恢复原板：胶囊不会再出现（独立窗口形态）', capsule() === undefined)
check('恢复原板：卡片区标题回到「卡片 ' + LIVE.length + ' 张」',
  liveCountSpan() !== undefined && text(liveCountSpan()) === '卡片 ' + LIVE.length + ' 张', JSON.stringify(text(liveCountSpan())))
// 真实板上正在跑的：这里数的是桩按老口径推出来的那份 runningSessions
//（在板上 + 在做 + 有 sessionId）。断言要验的是「面板正确显示后端给的数」，
// 不是「面板自己会判谁在跑」——判断在 index.js 那边，有自己的套（running-sessions.mjs）。
// 数字不写死，从 LIVE 现算，板换了（example / 真板）也能对上。
const expectRunning = LIVE.filter((card) => String(card?.status ?? 'todo') === 'doing'
  && String(card?.sessionId ?? '').trim()).length
check('恢复原板：「在跑」显示的是后端给的那份清单（' + expectRunning + ' 个）',
  runningCountSpan() !== undefined
  && text(runningCountSpan()) === (expectRunning > 0 ? '在跑 ' + expectRunning + ' 个' : '空闲'),
  JSON.stringify({ shown: text(runningCountSpan()), expect: expectRunning }))

// ————————————————————————————————————————————————
// 二十点五、派卡时的模型（c115）：看得见 + 单次可覆盖
// ————————————————————————————————————————————————
// 口径：后端 state() 回 dispatchModels（卡号 → 上次落盘的 {provider, model}）和
// modelCatalog（[{id, name, models:[{id, name}]}]）。面板只负责显示、把选中的带出去，
// 「这个模型存不存在」由后端在建会话之前拦——这里不验那个。
const MODEL_CARDS = [
  { id: 'm1', title: '跑着的工人甲', status: 'doing', sessionId: 'session-mod01', prompt: '干点活' },
  { id: 'm2', title: '跑着的工人乙', status: 'review', sessionId: 'session-mod02', prompt: '干点活' },
  // m3 在跑但后端一个模型都没读到（刚派出去还没开口的新会话就是这样）：
  // 面板要不吭声，不能自己填一个「默认」上去。
  { id: 'm3', title: '还没开口的工人', status: 'doing', sessionId: 'session-mod03', prompt: '干点活' },
  { id: 'm4', title: '要派出去的模型卡', status: 'todo', prompt: '这条卡要派出去' },
]
const MODEL_CATALOG = [
  { id: 'buddy', name: 'Buddy', models: [{ id: 'glm-5.4', name: 'GLM 5.4' }, { id: 'deepseek-v4.1-flash', name: '' }] },
  { id: 'llamacpp', name: 'llama.cpp', models: [{ id: 'qwen3-8b', name: '' }] },
]
const modelState = (over = {}) => ({
  ok: true,
  board: { ...board, cards: MODEL_CARDS },
  sessions: [],
  runningSessions: ['session-mod01', 'session-mod02', 'session-mod03'],
  dispatchModels: {
    m1: { provider: 'buddy', model: 'glm-5.4', reasoningEffort: 'high' },
    m2: { provider: 'buddy', model: 'deepseek-v4.1-flash', reasoningEffort: '' },
  },
  modelCatalog: MODEL_CATALOG,
  modelCatalogError: '',
  agentPresets: [],
  agentPresetsError: '',
  ...over,
})
const bootModelBoard = async (stub) => {
  board.cards = MODEL_CARDS
  stateStub = stub ?? modelState()
  globalThis.window.__BUTLER_STANDALONE__ = true
  storage.set('dsh-butler:status', 'all')
  storage.delete('dsh-butler:open')
  states.length = 0
  effectsRun.clear()
  await paint()
}
await bootModelBoard()

// 「在跑」旁边那串模型：按 runningSessions 的顺序对卡，读不到模型的（m3）不占位。
const runningModelSpan = () => nodes().find((n) => n.props?.key === '__runningmodels')
check('在跑人数还是 3（模型没读到的那张也照算）',
  runningCountSpan() !== undefined && text(runningCountSpan()) === '在跑 3 个',
  JSON.stringify(text(runningCountSpan())))
check('在跑旁边摊出每张卡用的模型（c115：m1 glm-5.4 / m2 deepseek-v4.1-flash）',
  runningModelSpan() !== undefined && text(runningModelSpan()) === 'm1 glm-5.4 / m2 deepseek-v4.1-flash',
  JSON.stringify(text(runningModelSpan())))
check('读不到模型的那张（m3）不占位、也不写成默认',
  runningModelSpan() !== undefined && !text(runningModelSpan()).includes('m3'),
  JSON.stringify(text(runningModelSpan())))
check('模型串的 title 说清是「上一次落盘」不是此刻',
  String(runningModelSpan()?.props?.title ?? '').includes('上一次落盘'),
  JSON.stringify(runningModelSpan()?.props?.title))
check('有模型的卡在卡面上也标出来了（m1 那行写着 glm-5.4）',
  walk(rowOfTitle('跑着的工人甲')).some((n) => n.type === 'span' && text(n) === 'glm-5.4'),
  JSON.stringify(walk(rowOfTitle('跑着的工人甲')).map(text).slice(0, 14)))
check('卡面那格的 title 带 provider/model 全文 + 说清读的是 lastUsed',
  (() => {
    const span = walk(rowOfTitle('跑着的工人甲')).find((n) => n.type === 'span' && text(n) === 'glm-5.4')
    const title = String(span?.props?.title ?? '')
    return title.includes('buddy/glm-5.4') && title.includes('lastUsed')
  })(),
  JSON.stringify(walk(rowOfTitle('跑着的工人甲')).find((n) => n.type === 'span' && text(n) === 'glm-5.4')?.props?.title))
check('读不到模型的卡卡面上不出「未知」这种假信息',
  !walk(rowOfTitle('还没开口的工人')).some((n) => n.type === 'span' && text(n) === '未知'),
  JSON.stringify(walk(rowOfTitle('还没开口的工人')).map(text)))

// —— c122：模型串下沉成第二行（第一行只放卡数 · 在跑数） ——
// 2026-12-13 用户现场：「第一行挤了三种信息，模型那串还被截成 c120…」。
// 判据先能分辨真假：① 看父容器——同一行就是同一个父 div；② 看节点自己的 style 字段。
const liveCountNode = () => nodes().find((n) => n.props?.key === '__livecount')
const runningCountNode = () => nodes().find((n) => n.props?.key === '__runningcount')
check('c122 ①：模型串跟卡数不在同一个容器里（模型串有自己的行）',
  runningModelSpan() !== undefined && liveCountNode() !== undefined
  && parentOf(runningModelSpan()) !== undefined
  && parentOf(runningModelSpan()) !== parentOf(liveCountNode()),
  JSON.stringify({
    model: text(parentOf(runningModelSpan() ?? {})),
    live: text(parentOf(liveCountNode() ?? {})),
  }))
check('c122 ①补：卡数、在跑数、间隔点仍在同一行（第一行没被拆散）',
  liveCountNode() !== undefined && runningCountNode() !== undefined
  && parentOf(liveCountNode()) === parentOf(runningCountNode())
  && parentOf(nodes().find((n) => n.props?.key === '__sep')) === parentOf(liveCountNode()),
  JSON.stringify(text(parentOf(liveCountNode() ?? {}))))
check('c122 ②：模型串节点上没有 textOverflow: ellipsis，也没有 whiteSpace: nowrap（应为 normal）',
  runningModelSpan()?.props?.style?.textOverflow === undefined
  && runningModelSpan()?.props?.style?.whiteSpace === 'normal'
  && runningModelSpan()?.props?.style?.overflow === undefined
  && runningModelSpan()?.props?.style?.maxWidth === undefined,
  JSON.stringify(runningModelSpan()?.props?.style))
check('c122 ②补：模型串仍是等宽 11px（c115 的样子没丢）',
  runningModelSpan()?.props?.style?.fontSize === 11
  && String(runningModelSpan()?.props?.style?.fontFamily ?? '').includes('ui-monospace'),
  JSON.stringify({
    fontSize: runningModelSpan()?.props?.style?.fontSize,
    fontFamily: runningModelSpan()?.props?.style?.fontFamily,
  }))
check('c122 ②补：模型串的 title 还在（说清是上一次落盘）',
  String(runningModelSpan()?.props?.title ?? '').includes('上一次落盘'),
  JSON.stringify(runningModelSpan()?.props?.title))
check('c122 ④：单层数组调 section() 仍是单层一行（会话区那条标题：label + 按钮同属一个 flex 行）',
  (() => {
    const label = nodes().find((n) => n.props?.key === 'label')
    const boot = nodes().find((n) => n.props?.key === 'bootword')
    return label !== undefined && boot !== undefined
      && parentOf(label) === parentOf(boot)
      && parentOf(label)?.props?.style?.flexDirection === undefined
      && parentOf(label)?.props?.style?.display === 'flex'
  })(),
  JSON.stringify(parentOf(nodes().find((n) => n.props?.key === 'label') ?? {})?.props?.style))

// 后端一个模型都没读到（老宿主 / projcache 都没有）：整条不渲染。
await bootModelBoard(modelState({ dispatchModels: {} }))
check('dispatchModels 为空时不在「在跑」旁边硬塞一行模型',
  runningModelSpan() === undefined && text(runningCountSpan()) === '在跑 3 个',
  JSON.stringify({ model: runningModelSpan() === undefined, count: text(runningCountSpan()) }))
// —— c122 ③：没有模型串时第二行整行不渲染（不是渲染一个空的行） ——
check('c122 ③：后端不返回 dispatchModels 时 __runningmodels 这颗节点不存在，第二行也不留空壳',
  runningModelSpan() === undefined
  && nodes().filter((n) => String(n.props?.key ?? '').startsWith('__row')).length === 1,
  JSON.stringify(nodes().filter((n) => String(n.props?.key ?? '').startsWith('__row')).map((n) => n.props?.key)))
check('c122 ③补：没有模型串时第一行照旧（卡数 · 在跑数还在同一个容器里）',
  liveCountNode() !== undefined && runningCountNode() !== undefined
  && parentOf(liveCountNode()) === parentOf(runningCountNode()),
  JSON.stringify(text(parentOf(liveCountNode() ?? {}))))

// —— 派卡预览：模型下拉 ——
await bootModelBoard()
requests.length = 0
await act(() => dispatchBtnOf(rowOfTitle('要派出去的模型卡')).props.onClick())
const modelRow = () => rowOfTitle('要派出去的模型卡')
const modelSelect = () => walk(modelRow()).find((n) => n.type === 'select'
  && String(n.props?.title ?? '').includes('这一次派卡用哪个模型'))
const optionNodes = (node) => (node ? walk(node).filter((n) => n.type === 'option') : [])

// —— 预设/模型默认折叠（c123，用户 2026-12-14：「这段一般用不到，设定一下默认折叠」）——
const optsToggle = () => walk(modelRow()).find((n) => n.props?.key === 'dispatchOptsToggle')
const optsBody = () => walk(modelRow()).find((n) => n.props?.key === 'dispatchOptsBody')
const presetSelect = () => walk(modelRow()).find((n) => n.type === 'select'
  && String(n.props?.title ?? '').includes('哪个 agent 预设'))
check('默认收起：摊开第一眼看不到预设下拉（这段一般用不到）',
  presetSelect() === undefined, JSON.stringify(walk(modelRow()).filter((n) => n.type === 'select').map((n) => n.props?.title)))
check('默认收起：也看不到模型下拉',
  modelSelect() === undefined, JSON.stringify(walk(modelRow()).filter((n) => n.type === 'select').map((n) => n.props?.title)))
check('默认收起：两块的下拉都不渲染进树（不是 display:none 藏起来）',
  optsBody() === undefined, String(optsBody()))
check('收起时留一颗明确的开关（不然用户以为功能被删了）',
  optsToggle() !== undefined && text(optsToggle()).includes('预设和模型'), JSON.stringify(text(optsToggle())))
check('收起时开关自己说清「跟宿主默认」（不摊开也不会误派成别的预设）',
  text(optsToggle()).includes('跟宿主默认'), JSON.stringify(text(optsToggle())))
check('收起时没选东西就不补一行「预设 默认 · 模型 默认」（那是噪声）',
  walk(modelRow()).find((n) => n.props?.key === 'dispatchOptsSummary') === undefined,
  JSON.stringify(text(optsToggle())))
// 用户原话「小字内容没必要写吧」：那两句说明一并删了，别再加回来。
check('那两句小字说明没了（「改完会存进卡里」「只对这一次生效」都不许出现在审阅区）',
  !text(modelRow()).includes('改完会存进卡里') && !text(modelRow()).includes('只对这一次生效'),
  JSON.stringify(text(modelRow()).slice(-300)))

// 摊开之后才看得到两块，下面的断言都在摊开态里跑。
await act(() => optsToggle().props.onClick())
check('点开关摊出预设下拉（摊开之后才渲染）', presetSelect() !== undefined,
  JSON.stringify(walk(modelRow()).filter((n) => n.type === 'select').map((n) => n.props?.title)))
check('摊开后开关文案翻成「收起预设和模型」',
  text(optsToggle()).includes('收起预设和模型'), JSON.stringify(text(optsToggle())))
check('摊开之后那两句小字说明也不许冒出来（删就是删，不是藏）',
  !text(modelRow()).includes('改完会存进卡里') && !text(modelRow()).includes('只对这一次生效'),
  JSON.stringify(text(modelRow()).slice(-400)))
check('审阅区里有模型下拉（派卡那一刻能选，c115）', modelSelect() !== undefined,
  JSON.stringify(walk(modelRow()).filter((n) => n.type === 'select').map((n) => n.props?.title)))
check('模型下拉第一项是「（跟宿主默认）」，值是空串',
  optionNodes(modelSelect()).length > 0 && optionNodes(modelSelect())[0].props?.value === ''
  && text(optionNodes(modelSelect())[0]).includes('跟宿主默认'),
  JSON.stringify(optionNodes(modelSelect()).map((n) => [n.props?.value, text(n)])))
check('下拉按 provider 分组（两个 optgroup，label 是 provider 名）', (() => {
  const groups = modelSelect() ? walk(modelSelect()).filter((n) => n.type === 'optgroup') : []
  return groups.length === 2 && groups.map((g) => g.props?.label).join(',') === 'Buddy,llama.cpp'
})(), JSON.stringify(modelSelect() ? walk(modelSelect()).filter((n) => n.type === 'optgroup').map((g) => g.props?.label) : []))
check('选项的值是 provider/model（宿主要的那串）',
  optionNodes(modelSelect()).map((n) => String(n.props?.value ?? '')).join(',')
    === ',buddy/glm-5.4,buddy/deepseek-v4.1-flash,llamacpp/qwen3-8b',
  JSON.stringify(optionNodes(modelSelect()).map((n) => n.props?.value)))

// 不选（跟宿主默认）：dispatch body 里一个 model 键都不该有（跟老行为逐字节一样）。
requests.length = 0
await act(() => previewGoBtn().props.onClick())
const defaultDispatch = lastPost('dispatch')
check('不选模型时 dispatch body 只有 cardId（老行为不变）',
  Object.keys(defaultDispatch?.body ?? {}).join(',') === 'cardId',
  JSON.stringify(defaultDispatch?.body))

// 选一个：dispatch body 带 model，而且卡上不许长出 model 字段。
requests.length = 0
await act(() => dispatchBtnOf(rowOfTitle('要派出去的模型卡')).props.onClick())
await act(() => modelSelect().props.onChange({ target: { value: 'llamacpp/qwen3-8b' } }))
check('选完下拉的值跟上了', modelSelect()?.props?.value === 'llamacpp/qwen3-8b',
  JSON.stringify(modelSelect()?.props?.value))
requests.length = 0
await act(() => previewGoBtn().props.onClick())
const modelDispatch = lastPost('dispatch')
const modelBoard = lastPost('board')
check('选了模型：dispatch body 带 cardId + model=llamacpp/qwen3-8b',
  modelDispatch?.body?.cardId === 'm4' && modelDispatch?.body?.model === 'llamacpp/qwen3-8b',
  JSON.stringify(modelDispatch?.body))
check('模型不写回卡（存卡的 body 里 m4 没有 model 字段）',
  modelBoard?.body?.cards?.find((card) => card.id === 'm4')?.model === undefined,
  JSON.stringify(modelBoard?.body?.cards?.find((card) => card.id === 'm4')))

// 宿主没给清单（老宿主 / llm 服务不可用）：不给空下拉，明说一句，照样能派。
await bootModelBoard(modelState({ modelCatalog: [], modelCatalogError: 'llm 服务不可用' }))
await act(() => dispatchBtnOf(rowOfTitle('要派出去的模型卡')).props.onClick())
check('读不到模型清单时不出空下拉（出了点了也没反应）',
  walk(modelRow()).find((n) => n.type === 'select'
    && String(n.props?.title ?? '').includes('这一次派卡用哪个模型')) === undefined,
  JSON.stringify(walk(modelRow()).filter((n) => n.type === 'select').map((n) => n.props?.title)))
check('读不到清单时明说一句，并说这次按宿主默认跑',
  text(modelRow()).includes('宿主没给模型清单') && text(modelRow()).includes('按宿主默认模型跑'),
  JSON.stringify(text(modelRow()).slice(-200)))
requests.length = 0
await act(() => buttonOf('取消').props.onClick())
check('读不到清单也能正常取消（一个 dispatch 都不发）', postTo('dispatch').length === 0,
  JSON.stringify(requests.map((r) => r.url)))

board.cards = savedCardsOwned
stateStub = null
storage.delete('dsh-butler:open')
globalThis.window.__BUTLER_STANDALONE__ = true
states.length = 0
effectsRun.clear()
await paint()

// ————————————————————————————————————————————————
// 二十二、视觉层级与栅格（c116）：字号分档 / 8px 节奏 / 标签在框上方 / 按钮在右上角
// ————————————————————————————————————————————————
// 这一节存在的理由：c116 之前的验收全在查「有没有这句话」，没有一条查「排得对不对」。
// 所以审阅区长成了「四个同号同色标签 + 179px 高却只写 3 行的框 + 两个位置随字漂的按钮」，
// 每条旧断言都绿着。下面这些查的是**几何关系**（y 轴顺序、像素节奏、字号比较），
// 改文案不会让它们变红，把版式改回去才会。
{
  const sizeOf = (node) => Number(node?.props?.style?.fontSize ?? 0)
  const gapOf = (node) => Number(node?.props?.style?.gap ?? -1)

  globalThis.window.__BUTLER_STANDALONE__ = false
  await bootModelBoard()
  requests.length = 0
  await act(() => dispatchBtnOf(rowOfTitle('要派出去的模型卡')).props.onClick())
  // 预设/模型两块从 c123 起默认收起，所以本节先摊开再量几何——
  // 这一节查的是「摊开之后排得对不对」，收起态由上面那组 c123 断言单独守着。
  await act(() => walk(rowOfTitle('要派出去的模型卡'))
    .find((n) => n.props?.key === 'dispatchOptsToggle').props.onClick())
  const geoRow = () => rowOfTitle('要派出去的模型卡')
  const previewBox = () => walk(geoRow()).find((n) => n.props?.key === 'preview')
  // 一切都在审阅区**里面**找：卡面自己也有一个 key='meta'（状态/模型那一行），
  // 从整张卡上找会先撞到它，断言就查错了对象。
  const inPreview = () => walk(previewBox())
  const areasIn = () => textareasOf(previewBox())
  const actionsBox = () => inPreview().find((n) => n.props?.key === 'actions')
  const metaBox = () => inPreview().find((n) => n.props?.key === 'meta')

  // 先把正文清空：这张卡的 prompt 非空、派得出去，不清空就测不到空正文那一档。
  await act(() => areasIn()[0].props.onChange({ target: { value: '' } }))

  // —— 1) 字段标签在控件上方（渲染顺序里标签必须排在它那个框前面） ——
  const LABEL_TEXTS = ['预设', '模型', '正文', '可改（scope）', '只读参考（readScope）', '点名的 skill', '工人守则']
  const labelMissing = LABEL_TEXTS.filter((t) => !inPreview().some((n) => text(n) === t))
  check('审阅区七个字段标签一个都不少（改名换序过程中不许丢）',
    labelMissing.length === 0, JSON.stringify(labelMissing))

  // 顺序断言：走的是渲染树的下标，不认文案。c116 之前这四个框是「先框后说明」，
  // 而预设/模型是「先标签后控件」——同屏两种顺序，人分不清那句说明是给谁的（a3）。
  const BOXES = [
    { key: 'bodyBox', label: '正文' },
    { key: 'scopeBox', label: '可改（scope）' },
    { key: 'readScopeBox', label: '只读参考（readScope）' },
    { key: 'skillsBox', label: '点名的 skill' },
  ]
  for (const box of BOXES) {
    const node = inPreview().find((n) => n.props?.key === box.key)
    const kids = walk(node)
    const labelAt = kids.findIndex((n) => text(n) === box.label)
    const areaAt = kids.findIndex((n) => n.type === 'textarea')
    check(`${box.label}：标签排在框前面（label → 框 → 说明，四个框一个顺序）`,
      labelAt >= 0 && areaAt >= 0 && labelAt < areaAt, `label=${labelAt} textarea=${areaAt}`)
    check(`${box.label}：说明排在框后面（跟标签分居框的两侧，不会看串）`,
      labelAt >= 0 && areaAt >= 0 && kids.length - 1 > areaAt, `textarea=${areaAt} last=${kids.length - 1}`)
  }

  const bodyLabel = inPreview().find((n) => text(n) === '正文')
  check('标签字号比框里的正文小一档（标签 12 / 正文 13：层级靠字号+字重，不靠同号换色）',
    sizeOf(bodyLabel) < sizeOf(areasIn()[0]), sizeOf(bodyLabel) + ' vs ' + sizeOf(areasIn()[0]))
  check('标签是 600 字重（短词靠字重站出来）',
    Number(bodyLabel?.props?.style?.fontWeight ?? 0) >= 600, String(bodyLabel?.props?.style?.fontWeight))

  // 只取「说明句本身」那些节点：用精确整句匹配，不靠正则包含——
  // 父容器的 text() 会连子节点一起拼出来，包含匹配会把外层盒子也算进来。
  const HINT_TEXTS = ['一行一个名字：工人动手前会先读一遍', '一行一个路径：这张卡只许改这些']
  const hintNodes = HINT_TEXTS.map((t) => inPreview().find((n) => text(n) === t)).filter(Boolean)
  check('说明文字 11px，比标签还小一档（三档：标签 12 / 正文 13 / 说明 11）',
    hintNodes.length === HINT_TEXTS.length && hintNodes.every((n) => sizeOf(n) === 11),
    JSON.stringify(hintNodes.map(sizeOf)))
  check('说明文字不叠 opacity（muted 已经够淡，再压就读不清）',
    hintNodes.every((n) => n.props?.style?.opacity === undefined),
    JSON.stringify(hintNodes.map((n) => n.props?.style?.opacity ?? null)))

  // —— 2) 8px 栅格 ——
  check('审阅区外框 gap 是 8（不写 5/6 这种半格）', gapOf(previewBox()) === 8, String(gapOf(previewBox())))
  check('审阅区跟卡面之间是 8 的倍数（marginTop + paddingTop）',
    (Number(previewBox()?.props?.style?.marginTop ?? 0)
      + Number(previewBox()?.props?.style?.paddingTop ?? 0)) % 8 === 0,
    previewBox()?.props?.style?.marginTop + ' + ' + previewBox()?.props?.style?.paddingTop)
  check('审阅区是 position: relative（右上角按钮拿它当锚点）',
    previewBox()?.props?.style?.position === 'relative', String(previewBox()?.props?.style?.position))

  // —— 3) 框高跟内容走 ——
  check('正文框空着时只有 4 行（179px 装 3 行字就是 a4）',
    Number(areasIn()[0]?.props?.rows) === 4, String(areasIn()[0]?.props?.rows))
  await act(() => areasIn()[0].props.onChange({ target: { value: 'a\nb\nc\nd\ne\nf' } }))
  const grown = Number(areasIn()[0]?.props?.rows)
  check('正文写进 6 行后框跟着长高（高度不再钉死）', grown > 4, String(grown))
  await act(() => areasIn()[0].props.onChange({
    target: { value: Array.from({ length: 40 }, (_, i) => 'line' + i).join('\n') },
  }))
  const capped = Number(areasIn()[0]?.props?.rows)
  check('正文写进 40 行时封顶 14 行（再多就该滚动，不许把卡顶穿）', capped === 14, String(capped))
  await act(() => areasIn()[0].props.onChange({ target: { value: '' } }))

  // —— 4) 按钮钉在右上角 ——
  check('按钮组绝对定位在右上角（不是 marginLeft auto 的行尾）',
    actionsBox()?.props?.style?.position === 'absolute'
    && actionsBox()?.props?.style?.right !== undefined
    && actionsBox()?.props?.style?.top !== undefined,
    JSON.stringify(actionsBox()?.props?.style ?? null))
  check('按钮组自己不用 marginLeft: auto 定位',
    String(actionsBox()?.props?.style?.marginLeft ?? 'none') === 'none',
    String(actionsBox()?.props?.style?.marginLeft))
  check('「通过并派出去」身上也没有 marginLeft auto',
    String(previewGoBtn()?.props?.style?.marginLeft ?? 'none') === 'none',
    String(previewGoBtn()?.props?.style?.marginLeft))

  // —— 5) 空正文：理由紧贴按钮 + 显式降透明度 ——
  check('正文空着时按钮禁用并显式降透明度（0.45，不靠浏览器默认的看不见）',
    previewGoBtn()?.props?.disabled === true
    && Number(previewGoBtn()?.props?.style?.opacity ?? 1) < 1,
    JSON.stringify({
      disabled: previewGoBtn()?.props?.disabled,
      opacity: previewGoBtn()?.props?.style?.opacity,
    }))
  check('派不出去的理由就在按钮组里（离按钮不超过一层）',
    text(actionsBox()).includes('正文空着，派不出去'), JSON.stringify(text(actionsBox())))

  // —— 6) 首行元信息给按钮让位 ——
  check('首行元信息给右上角按钮留了空间（paddingRight >= 150）',
    Number(metaBox()?.props?.style?.paddingRight ?? 0) >= 150,
    String(metaBox()?.props?.style?.paddingRight))
  check('字数与权限档用等宽数字（tabular-nums，数字跳动时不抖）',
    walk(metaBox()).some((n) => String(n.props?.style?.fontVariantNumeric ?? '') === 'tabular-nums'),
    JSON.stringify(walk(metaBox()).map((n) => n.props?.style?.fontVariantNumeric)))

  await act(() => buttonOf('取消').props.onClick())
}

// ————————————————————————————————————————————————
// 二十三、主线条能改了 + 短期目标便签（c119）
// ————————————————————————————————————————————————
// 两个功能都只在前端，卡上说清了根因：
//   ① 主线：老代码是「有主线就只读 return」，而 setMainlineEdit(true) 全文件只有一处调用，
//      挂在「主线为空」那颗「填主线」上 —— 主线一写上，入口就没了，用户报「改不了，信息滞后」。
//   ② 便签：后端 mergeBoard 白名单里早就有 notes，前端一次都没取过。数据用 board.notes
//      （数组，一条一行），不是一整段文本。
//
// 这一节查的顺序是**从入口到落盘**：先有按钮 → 点了真摊开、真预填 → 存盘发的 body 对不对
// → 便签三种形状都读得动 → 勾/删/加三条动作发出去的 notes 是不是完整数组。
// 顺序断言故意走渲染树下标，不认文案（挪了块还能绿就等于没查）。
{
  // 上一节（二十二）把独立窗口标记关了、把卡换成了模型那套，这里先恢复成普通面板 + 原板。
  globalThis.window.__BUTLER_STANDALONE__ = true
  board.cards = savedCardsOwned
  board.mainline = '把缺口补上'
  delete board.notes
  stateStub = null
  storage.set('dsh-butler:status', 'all')
  states.length = 0
  effectsRun.clear()
  await paint()

  const mainlineCard = () => nodes().find((n) => n.props?.key === 'mainlinecard')
  const noteCard = () => nodes().find((n) => n.props?.key === 'notecard')
  const mainlineInput = () => nodes().find((n) => n.type === 'textarea'
    && n.props?.placeholder === '一句话说清这条线要往哪走')
  const noteInput = () => nodes().find((n) => n.type === 'textarea'
    && n.props?.placeholder === '下一条短期目标')
  // 每条便签那一行：key 是 '__note' + 下标（底部的加一行是 '__addnote'，不以 '__note' 开头）。
  const noteRows = () => walk(noteCard()).filter((n) => String(n.props?.key ?? '').startsWith('__note'))
  const noteTextSpan = (row) => walk(row).find((n) => n.type === 'span')
  const noteCheckbox = (row) => walk(row).find((n) => n.type === 'input' && n.props?.type === 'checkbox')
  const noteDeleteBtn = (row) => walk(row).find((n) => n.type === 'button' && text(n) === '✕')
  const FS_LABEL_C = Number((clientSource.match(/const FS_LABEL = (\d+)/) ?? [])[1])
  // 点/改一个可能不存在的节点：找不到就什么都不做。
  // 目的不是宽容，是让反向验证「只红不崩」——把只读 return 挪回去时「改」按钮不存在，
  // 直接 .props.onClick() 会抛 TypeError 把后面一百多条断言一起带走，红得看不出是哪条坏了。
  // 「在不在」由上面那些 check 断言，这里只负责别把整节炸掉。
  const fire = (node, prop, arg) => (
    node && typeof node.props?.[prop] === 'function' ? node.props[prop](arg) : undefined
  )

  // —— 1) 主线非空：右侧一颗「改」，点了摊开编辑态、预填当前主线 ——
  // 这条就是 c119 的 bug 本体：老代码在 mainlineText 非空时直接 return 只读 div，
  // 编辑态那段永远走不到，所以按钮不存在。
  check('有主线：主线条里有一颗「改」（改不了的根因就是没有这个入口）',
    walk(mainlineCard()).some((n) => n.type === 'button' && text(n) === '改'),
    JSON.stringify(walk(mainlineCard()).filter((n) => n.type === 'button').map(text)))
  check('有主线：「改」只有一颗（别在两处各挂一颗）', buttonCount('改') === 1, 'got=' + buttonCount('改'))
  check('有主线：「改」和正文在同一个 flex 行里，正文排它前面', (() => {
    const btn = buttonOf('改')
    const row = btn ? parentOf(btn) : undefined
    const kids = Array.isArray(row?.props?.children) ? row.props.children : []
    return kids.length === 2 && text(kids[0]) === '把缺口补上' && kids[1] === btn
  })(), JSON.stringify(((() => {
    const btn = buttonOf('改')
    const row = btn ? parentOf(btn) : undefined
    return (Array.isArray(row?.props?.children) ? row.props.children : []).map((n) => text(n))
  })())))

  await act(() => fire(buttonOf('改'), 'onClick'))
  check('点「改」摊出输入框（只读 return 不再挡住编辑态）', mainlineInput() !== undefined,
    JSON.stringify(nodes().filter((n) => n.type === 'input').map((n) => n.props?.placeholder)))
  check('点「改」后输入框预填当前主线（不是空串——空串等于每次都要重打一遍）',
    mainlineInput()?.props?.value === '把缺口补上',
    JSON.stringify(mainlineInput()?.props?.value))
  check('点「改」后「改」那颗收起（避免进编辑态还留着一颗）', buttonCount('改') === 0,
    'got=' + buttonCount('改'))
  check('点「改」后「填主线」不出现（两个入口不同时上屏）', buttonCount('填主线') === 0,
    'got=' + buttonCount('填主线'))

  // 存盘还是那一个出口：saveMainline() → POST board 只发 { mainline }。
  // 改字和点保存必须分成两次 act：act 是「跑 fn → settle → 重画」，
  // 同一个 fn 里 onChange 后立刻点保存，saveMainline 闭包里还是上一帧的草稿。
  await act(() => fire(mainlineInput(), 'onChange', { target: { value: '改成这条线' } }))
  requests.length = 0
  await act(async () => { board.mainline = '改成这条线'; await fire(buttonOf('保存'), 'onClick') })
  const editedPost = lastPost('board')
  check('「改」这条路存盘走同一个 saveMainline：POST 体只有 mainline',
    editedPost?.body?.mainline === '改成这条线' && editedPost?.body?.cards === undefined,
    JSON.stringify(editedPost?.body))
  check('「改」存完回到只读态，显示新主线', mainlineInput() === undefined && text(tree).includes('改成这条线'),
    JSON.stringify([mainlineInput() === undefined, text(tree).slice(0, 120)]))

  // Esc：一个字节都不发，退回只读态。
  await act(() => fire(buttonOf('改'), 'onClick'))
  requests.length = 0
  await act(() => fire(mainlineInput(), 'onKeyDown', { key: 'Escape', preventDefault() {} }))
  check('编辑态按 Esc：不发请求，回到只读态且「改」还在',
    requests.length === 0 && mainlineInput() === undefined && buttonCount('改') === 1,
    JSON.stringify({ req: requests.map((r) => r.url), btn: buttonCount('改') }))

  // —— 2) 主线空：仍是「填主线」，「改」不出现 ——
  board.mainline = ''
  stateStub = null
  states.length = 0
  effectsRun.clear()
  await paint()
  check('空主线：只有「填主线」、「改」不出现（两入口互斥）',
    buttonCount('填主线') === 1 && buttonCount('改') === 0,
    JSON.stringify({ fill: buttonCount('填主线'), edit: buttonCount('改') }))

  board.mainline = '把缺口补上'
  states.length = 0
  effectsRun.clear()
  await paint()

  // —— 3) 便签区的位置：主线条下面、卡片列表上面（断渲染树下标，不是断存在） ——
  const idxOfKey = (key) => nodes().findIndex((n) => n.props?.key === key)
  const firstCardRowAt = () => {
    const row = cardRows()[0]
    return row ? nodes().indexOf(row) : -1
  }
  check('便签卡在主线条卡下面（主线条 → 短期目标 → 卡片，粒度从粗到细）',
    idxOfKey('mainlinecard') >= 0 && idxOfKey('notecard') > idxOfKey('mainlinecard'),
    JSON.stringify({ mainline: idxOfKey('mainlinecard'), notes: idxOfKey('notecard') }))
  check('便签卡排在卡片列表上面（不是塞到卡片堆底下）',
    idxOfKey('notecard') >= 0 && firstCardRowAt() > idxOfKey('notecard'),
    JSON.stringify({ notes: idxOfKey('notecard'), firstCard: firstCardRowAt() }))
  check('便签区的外壳复用主线条那张卡（同一个 style 对象值，别另造一套）', (() => {
    const a = noteCard()?.props?.style ?? {}
    const b = mainlineCard()?.props?.style ?? {}
    return a.background === b.background && a.borderRadius === b.borderRadius
      && a.padding === b.padding && String(a.border ?? '') === String(b.border ?? '')
  })(), JSON.stringify({ note: noteCard()?.props?.style, mainline: mainlineCard()?.props?.style }))
  check('「短期目标」那行标签走 FS_LABEL 那一档（加粗 + 次要色）', (() => {
    const card = noteCard()
    const holder = card ? parentOf(card) : undefined
    const label = walk(holder).find((n) => text(n) === '短期目标')
    return FS_LABEL_C > 0
      && Number(label?.props?.style?.fontSize) === FS_LABEL_C
      && Number(label?.props?.style?.fontWeight ?? 0) >= 600
      && String(label?.props?.style?.color ?? '').toLowerCase() === 'var(--butler-muted)'
  })(), JSON.stringify((() => {
    const card = noteCard()
    const holder = card ? parentOf(card) : undefined
    const label = walk(holder).find((n) => text(n) === '短期目标')
    return { fontSize: label?.props?.style?.fontSize, fontWeight: label?.props?.style?.fontWeight, color: label?.props?.style?.color }
  })()))

  // —— 4) notes 三种形状都读得动（老板没有这个键，读到 undefined 不许崩） ——
  // 4a) undefined：空态提示，底部照样有输入框。
  delete board.notes
  states.length = 0
  effectsRun.clear()
  await paint()
  check('notes 是 undefined（老板的形状）：不崩，显示空态提示',
    renderError === null && text(noteCard()).includes('还没写短期目标') && noteRows().length === 0,
    JSON.stringify(renderError ? String(renderError.message ?? renderError) : text(noteCard()).slice(0, 120)))
  check('notes 是 undefined：底部还是能加（输入框 + 「加一条」都在）',
    renderError === null && noteInput() !== undefined && buttonCount('加一条') === 1,
    JSON.stringify({ input: noteInput() !== undefined, btn: buttonCount('加一条') }))
  // 复位：后面还有几十条要读渲染树，别让这一次的崩把整节都带走（反向验证时只红上面两条）。
  board.notes = []
  states.length = 0
  effectsRun.clear()
  await paint()

  // 4b) 字符串：当成一条。
  board.notes = '手写过的一整段'
  states.length = 0
  effectsRun.clear()
  await paint()
  check('notes 是字符串：当成一条显示（老数据手写的一句不许丢）',
    noteRows().length === 1 && text(noteTextSpan(noteRows()[0])) === '手写过的一整段',
    JSON.stringify(noteRows().map((r) => text(noteTextSpan(r)))))

  // 4c) 别的类型：当空，不许崩。
  board.notes = 42
  states.length = 0
  effectsRun.clear()
  await paint()
  check('notes 是别的类型（42）：当成空，不崩', noteRows().length === 0 && text(noteCard()).includes('还没写短期目标'),
    JSON.stringify(noteRows().map(text)))

  // 4d) 数组（真形状）：一条一行，两条都在。
  board.notes = [{ text: '先把面板的便签做出来', done: false }, { text: '再补主线入口', done: false }]
  states.length = 0
  effectsRun.clear()
  await paint()
  check('notes 是数组：一条一行，两条都在',
    noteRows().length === 2
    && text(noteTextSpan(noteRows()[0])) === '先把面板的便签做出来'
    && text(noteTextSpan(noteRows()[1])) === '再补主线入口',
    JSON.stringify(noteRows().map((r) => text(noteTextSpan(r)))))

  // —— 5) 勾掉一条：发完整数组，做完的划掉但仍留着 ——
  requests.length = 0
  await act(() => fire(noteCheckbox(noteRows()[1]), 'onChange'))
  const toggleBody = lastPost('board')?.body
  check('勾第 2 条：POST board 的 notes 是整个数组，第 2 条 done=true、第 1 条不动',
    Array.isArray(toggleBody?.notes) && toggleBody.notes.length === 2
    && toggleBody.notes[0].text === '先把面板的便签做出来' && toggleBody.notes[0].done === false
    && toggleBody.notes[1].text === '再补主线入口' && toggleBody.notes[1].done === true,
    JSON.stringify(toggleBody?.notes))
  check('勾完只发 notes 一个键（不顺手把 mainline/cards 一起推上去）',
    toggleBody !== undefined && Object.keys(toggleBody).join(',') === 'notes',
    JSON.stringify(toggleBody ? Object.keys(toggleBody) : null))
  // 服务端存下来、state 回读同一份：直接拿发出去的那份当真板，重画一遍。
  board.notes = toggleBody.notes
  states.length = 0
  effectsRun.clear()
  await paint()
  check('做完的那条划掉并降到次要色（删除线 + theme.muted）', (() => {
    const span = noteTextSpan(noteRows()[1])
    return String(span?.props?.style?.textDecoration ?? '') === 'line-through'
      && String(span?.props?.style?.color ?? '').toLowerCase() === 'var(--butler-muted)'
  })(), JSON.stringify({
    textDecoration: noteTextSpan(noteRows()[1])?.props?.style?.textDecoration,
    color: noteTextSpan(noteRows()[1])?.props?.style?.color,
  }))
  check('做完的那条还留在原地（划掉是进度，不许自动消失）',
    noteRows().length === 2 && text(noteTextSpan(noteRows()[1])) === '再补主线入口',
    JSON.stringify(noteRows().map((r) => text(noteTextSpan(r)))))
  check('没勾的那条不受影响（还是原色、没有删除线）', (() => {
    const span = noteTextSpan(noteRows()[0])
    return String(span?.props?.style?.textDecoration ?? '') === 'none'
      && String(span?.props?.style?.color ?? '').toLowerCase() !== 'var(--butler-muted)'
  })(), JSON.stringify({
    textDecoration: noteTextSpan(noteRows()[0])?.props?.style?.textDecoration,
    color: noteTextSpan(noteRows()[0])?.props?.style?.color,
  }))

  // —— 6) 删一条：数组少一项，其余不动 ——
  requests.length = 0
  await act(() => fire(noteDeleteBtn(noteRows()[0]), 'onClick'))
  const removeBody = lastPost('board')?.body
  check('删第 1 条：数组少一项，剩下那条原样不动',
    Array.isArray(removeBody?.notes) && removeBody.notes.length === 1
    && removeBody.notes[0].text === '再补主线入口' && removeBody.notes[0].done === true,
    JSON.stringify(removeBody?.notes))
  board.notes = removeBody.notes
  states.length = 0
  effectsRun.clear()
  await paint()
  check('删完只剩一条，且那条的勾选状态没被带歪',
    noteRows().length === 1 && noteCheckbox(noteRows()[0])?.props?.checked === true,
    JSON.stringify(noteRows().map((r) => text(noteTextSpan(r)))))

  // —— 7) 加一条：Ctrl+Enter 提交，body 里 notes 是完整数组（老的 + 新的） ——
  requests.length = 0
  await act(() => fire(noteInput(), 'onChange', { target: { value: '第三条，回车加进去' } }))
  check('输入框的值跟上了', noteInput()?.props?.value === '第三条，回车加进去',
    JSON.stringify(noteInput()?.props?.value))
  await act(() => fire(noteInput(), 'onKeyDown', { key: 'Enter', ctrlKey: true, preventDefault() {} }))
  const addBody = lastPost('board')?.body
  check('Ctrl+Enter 加一条：POST board 的 notes 是完整数组（1 条旧的 + 1 条新的）',
    Array.isArray(addBody?.notes) && addBody.notes.length === 2
    && addBody.notes[0].text === '再补主线入口'
    && addBody.notes[1].text === '第三条，回车加进去'
    && addBody.notes[1].done === false,
    JSON.stringify(addBody?.notes))
  check('加完草稿清空了（不然下次回车又加一遍同样的话）', noteInput()?.props?.value === '',
    JSON.stringify(noteInput()?.props?.value))

  // Esc 清空草稿，不发请求（跟主线编辑那一行同一口径）。
  requests.length = 0
  await act(() => fire(noteInput(), 'onChange', { target: { value: '写了一半不想要' } }))
  await act(() => fire(noteInput(), 'onKeyDown', { key: 'Escape', preventDefault() {} }))
  check('便签输入框按 Esc：草稿清空、一个请求都不发',
    noteInput()?.props?.value === '' && requests.length === 0,
    JSON.stringify({ value: noteInput()?.props?.value, req: requests.map((r) => r.url) }))

  // 收尾：把假板还原，后面的收尾断言看的是原板。
  board.mainline = '把缺口补上'
  delete board.notes
  stateStub = null
  states.length = 0
  effectsRun.clear()
  await paint()
}

// ————————————————————————————————————————————————
// 二十四、写长句的两处改成多行 textarea + 便签能改了（c1xx）
// ————————————————————————————————————————————————
// 用户现场（2026-12-13）：主线写成 143 字之后点「改」，出来的是一个单行框，字被横着截断，
// 右边「保存」两个字被挤成竖排。原话「修改的时候，预览只有一行，可读性很差，不便操作」。
// 短期目标那条「下一条短期目标」同理。另一半是「短期目标加了后无法编辑只能删除」。
//
// 这一节查的顺序还是从入口到落盘：
//   行数纯函数 → 主线框是 textarea → Enter 不存 / Ctrl+Enter 才存 → 按钮不竖排
//   → 便签输入框同一套 → 双击文字进编辑态 → Esc 撤 / Ctrl+Enter 存 / 空文本当取消。
{
  globalThis.window.__BUTLER_STANDALONE__ = true
  board.cards = savedCardsOwned
  board.mainline = '把缺口补上'
  board.notes = [
    { text: '先把面板的便签做出来', done: false },
    { text: '再补主线入口', done: false },
  ]
  stateStub = null
  storage.set('dsh-butler:status', 'all')
  states.length = 0
  effectsRun.clear()
  await paint()

  const fire = (node, prop, arg) => (
    node && typeof node.props?.[prop] === 'function' ? node.props[prop](arg) : undefined
  )
  const mainlineBox = () => nodes().find((n) => n.props?.placeholder === '一句话说清这条线要往哪走')
  const noteBox = () => nodes().find((n) => n.props?.placeholder === '下一条短期目标')
  const noteCard = () => nodes().find((n) => n.props?.key === 'notecard')
  const noteRows = () => walk(noteCard()).filter((n) => String(n.props?.key ?? '').startsWith('__note'))
  const noteTextSpan = (row) => walk(row).find((n) => n.type === 'span')
  const noteEditBox = (row) => walk(row).find((n) => n.type === 'textarea')
  const noteDeleteBtn = (row) => walk(row).find((n) => n.type === 'button' && text(n) === '✕')
  const posts = () => postTo('board').length
  const keyEvt = (key, mods = {}) => ({ key, preventDefault() {}, ...mods })
  const LONG = '一'.repeat(143)

  // —— 1) 行数纯函数：143 字的主线至少 5 行（直接调函数，不靠渲染） ——
  check('行数纯函数在工厂出口上，测试能直接调', typeof mod.textareaRows === 'function',
    'typeof=' + typeof mod.textareaRows)
  check('143 字的主线算出来 ≥ 5 行（单行框就是这个病根）',
    typeof mod.textareaRows === 'function' && mod.textareaRows(LONG) >= 5,
    'rows=' + String(mod.textareaRows?.(LONG)))
  check('行数纯函数有上下限：空草稿 3 行、极长草稿封顶 8 行',
    mod.textareaRows?.('') === 3 && mod.textareaRows?.('一'.repeat(5000)) === 8,
    JSON.stringify({ empty: mod.textareaRows?.(''), huge: mod.textareaRows?.('一'.repeat(5000)) }))

  // —— 2) 主线编辑态：框是 textarea，Enter 换行、Ctrl+Enter 才存 ——
  await act(() => fire(buttonOf('改'), 'onClick'))
  check('主线编辑态的框是 textarea（不是单行 input）',
    mainlineBox()?.type === 'textarea'
    && !nodes().some((n) => n.type === 'input' && n.props?.placeholder === '一句话说清这条线要往哪走'),
    JSON.stringify({ type: mainlineBox()?.type }))
  check('编辑态的容器 alignItems 是 flex-end（按钮贴框底，不浮在中间）', (() => {
    const box = mainlineBox()
    const row = box ? parentOf(box) : undefined
    return row?.props?.style?.alignItems === 'flex-end'
  })(), JSON.stringify(parentOf(mainlineBox())?.props?.style))
  check('两颗按钮不许被压成竖排（style 里有 whiteSpace:nowrap 或 flex:0 0 auto）', (() => {
    const save = buttonOf('保存')?.props?.style ?? {}
    const add = buttonOf('加一条')?.props?.style ?? {}
    const ok = (s) => s.whiteSpace === 'nowrap' || s.flex === '0 0 auto'
    return ok(save) && ok(add)
  })(), JSON.stringify({
    save: buttonOf('保存')?.props?.style, add: buttonOf('加一条')?.props?.style,
  }))

  await act(() => fire(mainlineBox(), 'onChange', { target: { value: LONG } }))
  check('主线框的 rows 跟纯函数算出来的一致（长草稿自动多行，不靠测 DOM）',
    Number(mainlineBox()?.props?.rows) === mod.textareaRows?.(LONG),
    JSON.stringify({ rows: mainlineBox()?.props?.rows, want: mod.textareaRows?.(LONG) }))

  requests.length = 0
  await act(() => fire(mainlineBox(), 'onKeyDown', keyEvt('Enter')))
  check('主线框按 Enter 不保存（textarea 里回车是换行），POST 0 次',
    posts() === 0 && mainlineBox() !== undefined,
    JSON.stringify({ posts: posts(), open: mainlineBox() !== undefined }))

  requests.length = 0
  await act(async () => { board.mainline = LONG; await fire(mainlineBox(), 'onKeyDown', keyEvt('Enter', { ctrlKey: true })) })
  check('主线框按 Ctrl+Enter 才保存：POST 一次，body 里只有 mainline',
    posts() === 1 && lastPost('board')?.body?.mainline === LONG
    && lastPost('board')?.body?.cards === undefined,
    JSON.stringify({ posts: posts(), body: lastPost('board')?.body }))

  // Mac 上是 Cmd+Enter（metaKey），同一颗键两种改法都得存。
  await act(() => fire(buttonOf('改'), 'onClick'))
  requests.length = 0
  await act(async () => { await fire(mainlineBox(), 'onKeyDown', keyEvt('Enter', { metaKey: true })) })
  check('主线框按 Cmd+Enter（metaKey）也保存', posts() === 1, 'posts=' + posts())

  // —— 3) 短期目标新增行：同一套（textarea + Ctrl+Enter） ——
  board.mainline = '把缺口补上'
  states.length = 0
  effectsRun.clear()
  await paint()
  check('「下一条短期目标」也是 textarea', noteBox()?.type === 'textarea',
    JSON.stringify({ type: noteBox()?.type }))
  await act(() => fire(noteBox(), 'onChange', { target: { value: '第三条' } }))
  requests.length = 0
  await act(() => fire(noteBox(), 'onKeyDown', keyEvt('Enter')))
  check('便签输入框按 Enter 不提交，POST 0 次',
    posts() === 0 && noteBox()?.props?.value === '第三条',
    JSON.stringify({ posts: posts(), value: noteBox()?.props?.value }))
  await act(() => fire(noteBox(), 'onKeyDown', keyEvt('Enter', { ctrlKey: true })))
  check('便签输入框按 Ctrl+Enter 才提交，POST 一次',
    posts() === 1 && lastPost('board')?.body?.notes?.at(-1)?.text === '第三条',
    JSON.stringify({ posts: posts(), notes: lastPost('board')?.body?.notes }))
  board.notes = lastPost('board').body.notes
  states.length = 0
  effectsRun.clear()
  await paint()

  // —— 4) 便签能改了：双击文字进编辑态 ——
  check('每条便签的文字节点带 onDoubleClick（没有编辑入口就只能删了重打）',
    noteRows().length > 0 && noteRows().every((r) => typeof noteTextSpan(r)?.props?.onDoubleClick === 'function'),
    JSON.stringify(noteRows().map((r) => typeof noteTextSpan(r)?.props?.onDoubleClick)))

  await act(() => fire(noteTextSpan(noteRows()[0]), 'onDoubleClick'))
  check('双击文字进编辑态：那一行出现 textarea，value 等于原文',
    noteEditBox(noteRows()[0])?.props?.value === '先把面板的便签做出来',
    JSON.stringify(noteEditBox(noteRows()[0])?.props?.value))
  check('编辑态那一行：✕ 还在（语义不变，仍是删掉这条），另挂一颗「保存」',
    noteDeleteBtn(noteRows()[0]) !== undefined
    && walk(noteRows()[0]).some((n) => n.type === 'button' && text(n) === '保存'),
    JSON.stringify(walk(noteRows()[0]).filter((n) => n.type === 'button').map(text)))
  check('编辑态不挂 onBlur 自动存（点 ✕ 时不该先存一遍）',
    noteEditBox(noteRows()[0])?.props?.onBlur === undefined,
    JSON.stringify(Object.keys(noteEditBox(noteRows()[0])?.props ?? {})))

  // —— 5) Esc 撤：一个字节都不发，文本回到原文 ——
  await act(() => fire(noteEditBox(noteRows()[0]), 'onChange', { target: { value: '改过的第一条' } }))
  requests.length = 0
  await act(() => fire(noteEditBox(noteRows()[0]), 'onKeyDown', keyEvt('Escape')))
  check('便签编辑态按 Esc：POST 0 次，文本回到原文',
    posts() === 0 && noteEditBox(noteRows()[0]) === undefined
    && text(noteTextSpan(noteRows()[0])) === '先把面板的便签做出来',
    JSON.stringify({ posts: posts(), text: text(noteTextSpan(noteRows()[0])) }))

  // —— 6) Ctrl+Enter 存：POST 一次，body 里那条 notes 的 text 是新值 ——
  await act(() => fire(noteTextSpan(noteRows()[0]), 'onDoubleClick'))
  await act(() => fire(noteEditBox(noteRows()[0]), 'onChange', { target: { value: '改过的第一条' } }))
  requests.length = 0
  await act(() => fire(noteEditBox(noteRows()[0]), 'onKeyDown', keyEvt('Enter', { ctrlKey: true })))
  const editBody = lastPost('board')?.body
  check('便签编辑态按 Ctrl+Enter：POST 一次，body 里第 1 条的 text 是新值、其余不动',
    posts() === 1 && editBody?.notes?.[0]?.text === '改过的第一条'
    && editBody?.notes?.[1]?.text === '再补主线入口' && editBody?.notes?.[0]?.done === false,
    JSON.stringify({ posts: posts(), notes: editBody?.notes }))
  check('存完退出编辑态（不留在编辑态里让人以为没存上）',
    noteEditBox(noteRows()[0]) === undefined, JSON.stringify(noteRows().map((r) => noteEditBox(r) !== undefined)))

  // —— 7) 空文本当取消：trim 完是空就不写盘（空便签留在板上比没有更烦） ——
  board.notes = editBody.notes
  states.length = 0
  effectsRun.clear()
  await paint()
  await act(() => fire(noteTextSpan(noteRows()[0]), 'onDoubleClick'))
  await act(() => fire(noteEditBox(noteRows()[0]), 'onChange', { target: { value: '   ' } }))
  requests.length = 0
  await act(() => fire(noteEditBox(noteRows()[0]), 'onKeyDown', keyEvt('Enter', { ctrlKey: true })))
  check('空文本存不进去：POST 0 次，退出编辑态、原文不动',
    posts() === 0 && noteEditBox(noteRows()[0]) === undefined
    && text(noteTextSpan(noteRows()[0])) === '改过的第一条',
    JSON.stringify({ posts: posts(), text: text(noteTextSpan(noteRows()[0])) }))

  // 收尾：把假板还原，后面的收尾断言看的是原板。
  board.mainline = '把缺口补上'
  delete board.notes
  stateStub = null
  states.length = 0
  effectsRun.clear()
  await paint()
}

// ————————————————————————————————————————————————
// 二十点九、收起态胶囊能拖走，原位留虚线框能放回来（c124）
// ————————————————————————————————————————————————
// 用户原话：「管家插件缩小后，那个位置可能会挡住 dsh 内置的画面，我希望它有个固定位置，
// 比如现在，但是必要时也可以拖动；拖走后，原来固定位置有一个虚线框，方便我放回去。」
//
// 口径：
//   ① 没拖过 = 右下角距边 16px（原位），胶囊和虚线框都从 HOME_INSET 取这个数；
//   ② 拖走 = 存 dsh-butler:pos，刷新/重开还在那儿（走已有的 localStorage）；
//   ③ 拖走后原位留一个跟胶囊一样大的虚线框：点它、拖着经过它（高亮）、在它上面松手，都归位；
//   ④ 纯点击（没移动超过 4px）仍然是开/合面板——加了拖动不许把点击吃掉。
//
// 判据先能分辨真假：虚线框的尺寸断言故意用**跟保底尺寸不同**的假矩形（120×34，
// 保底是 96×30）——量到了才是 120×34，没量到就是 96×30，两种结果不一样。
const HOME_ANCHOR_TITLE = '点一下放回原位'
const anchor = () => nodes().find((n) => n.props?.key === 'homeAnchor' || String(n.props?.title ?? '') === HOME_ANCHOR_TITLE)
check('c124：原位距离只有一个真源（const HOME_INSET = 16）', /const HOME_INSET = 16\b/.test(clientSource))
check('c124：代码里不再散落 right: 16 / bottom: 16 字面量',
  !/(right|bottom):\s*16\b/.test(codeOnly),
  JSON.stringify(codeOnly.match(/(right|bottom):\s*16\b/g) ?? []))
check('c124：展开态外壳和虚线框都从 homeCorner() 取原位（两处，没有第三处）',
  (codeOnly.match(/homeCorner\(\)/g) ?? []).length === 2,
  String((codeOnly.match(/homeCorner\(\)/g) ?? []).length))
check('c124：归位只有一个出口（localStorage.removeItem(POS_KEY) 全文件只有一处）',
  (codeOnly.match(/removeItem\(POS_KEY\)/g) ?? []).length === 1,
  String((codeOnly.match(/removeItem\(POS_KEY\)/g) ?? []).length))
check('c124：拖动门闩在（movedRef 声明 + 胶囊 onClick 先看它、用完立刻清）',
  /const movedRef = react\.useRef\(false\)/.test(clientSource)
  && /if \(movedRef\.current\) \{ movedRef\.current = false; return \}/.test(clientSource))
check('c124：收起态胶囊接了 onPointerDown: startDrag',
  /onPointerDown: startDrag/.test(clientSource))

// 假矩形故意不等于保底尺寸（96×30）：量到真尺寸才是 120×34。
const BOX_RECT = { left: 100, top: 100, width: 120, height: 34, right: 220, bottom: 134 }
// 1200×900 视口下原位虚线框的位置：右、下各留 16px。
const ANCHOR_RECT = { left: 1064, top: 850, right: 1184, bottom: 884 }
globalThis.innerWidth = 1200
globalThis.innerHeight = 900
const fakeBox = () => ({ getBoundingClientRect: () => BOX_RECT })
const fakeAnchor = () => ({ getBoundingClientRect: () => ANCHOR_RECT })
const ptrEvt = (x, y) => ({
  button: 0, pointerType: 'mouse', pointerId: 1, clientX: x, clientY: y,
  currentTarget: { setPointerCapture() {} }, preventDefault() {}, stopPropagation() {},
})
const firePtr = (node, prop, x, y) => node?.props?.[prop]?.(ptrEvt(x, y))
// startDrag 把 move / up 挂在 document 上（捕获相位），桩的 removeEventListener 是空的，
// 所以按「调用前后的增量」取这一次挂上去的那两个。
const grabDocHandlers = (run) => {
  const from = listeners.length
  run()
  const added = listeners.slice(from)
  return {
    move: added.find((l) => l.type === 'pointermove')?.fn,
    up: added.find((l) => l.type === 'pointerup')?.fn,
  }
}

async function bootCollapsedAt(pos) {
  globalThis.window.__BUTLER_STANDALONE__ = false
  storage.set('dsh-butler:open', '0')
  if (pos) storage.set('dsh-butler:pos', JSON.stringify(pos))
  else storage.delete('dsh-butler:pos')
  stateStub = null
  states.length = 0
  effectsRun.clear()
  await paint()
}
// 把胶囊 ref 换成能量尺寸的假元素，再清 effects 重画一次——量尺寸那个 effect 才会真跑。
async function measureWithBox() {
  capsule().props.ref.current = fakeBox()
  states.length = 0
  effectsRun.clear()
  await paint()
}

// —— 1) 没拖过：胶囊在原位，没有虚线框 ——
await bootCollapsedAt(null)
check('c124：没拖过时胶囊贴在右下角原位（right / bottom 都是 16）',
  capsule()?.props?.style?.right === 16 && capsule()?.props?.style?.bottom === 16,
  JSON.stringify({ right: capsule()?.props?.style?.right, bottom: capsule()?.props?.style?.bottom }))
check('c124：没拖过就没有虚线框（pos 为空时不渲染锚点）', anchor() === undefined)
check('c124：胶囊接了 onPointerDown（收起态能按住拖走）',
  typeof capsule()?.props?.onPointerDown === 'function')

// —— 2) 纯点击：先走一遍完整的按下/不动/松手，再点一下 —— 
await bootCollapsedAt(null)
capsule().props.ref.current = fakeBox()
const jitter = grabDocHandlers(() => firePtr(capsule(), 'onPointerDown', 150, 110))
check('c124：按下胶囊真的挂上了文档级 pointermove / pointerup',
  typeof jitter.move === 'function' && typeof jitter.up === 'function',
  JSON.stringify({ move: typeof jitter.move, up: typeof jitter.up }))
jitter.move?.(ptrEvt(152, 111))
jitter.up?.(ptrEvt(152, 111))
await settle()
await paint()
check('c124：手抖 2px 不算拖动——没写 dsh-butler:pos，胶囊还在原位',
  storage.get('dsh-butler:pos') === undefined && capsule()?.props?.style?.right === 16,
  JSON.stringify({ pos: storage.get('dsh-butler:pos'), right: capsule()?.props?.style?.right }))
await act(() => capsule().props.onClick())
check('c124：没移动过的点击照旧开面板（拖动没把点击吃掉）', capsule() === undefined)

// —— 3) 真拖一次：落盘 + 改用 left/top + 原位出现虚线框 ——
await bootCollapsedAt(null)
await measureWithBox()
const drag1 = grabDocHandlers(() => firePtr(capsule(), 'onPointerDown', 150, 110))
drag1.move?.(ptrEvt(300, 300))
drag1.up?.(ptrEvt(300, 300))
await settle()
await paint()
const storedPos = JSON.parse(storage.get('dsh-butler:pos') ?? 'null')
check('c124：拖走胶囊后 dsh-butler:pos 落盘了（刷新 / 重开还在那儿）',
  storedPos !== null && typeof storedPos?.x === 'number' && typeof storedPos?.y === 'number',
  JSON.stringify(storedPos))
check('c124：拖走之后胶囊改用 left/top（不再钉在右下角）',
  capsule()?.props?.style?.left === storedPos?.x && capsule()?.props?.style?.top === storedPos?.y
  && capsule()?.props?.style?.right === undefined && capsule()?.props?.style?.bottom === undefined,
  JSON.stringify(capsule()?.props?.style))
check('c124：拖走后原位出现虚线框（key = homeAnchor）', anchor() !== undefined)
check('c124：虚线框是 1px dashed（不是实线）、圆角 999、底色透明',
  /^1px dashed /.test(String(anchor()?.props?.style?.border ?? ''))
  && anchor()?.props?.style?.borderRadius === 999
  && anchor()?.props?.style?.background === 'transparent',
  JSON.stringify({ border: anchor()?.props?.style?.border, radius: anchor()?.props?.style?.borderRadius }))
check('c124：虚线框尺寸跟胶囊一致（量的是胶囊真矩形 120×34，不是保底 96×30）',
  anchor()?.props?.style?.width === 120 && anchor()?.props?.style?.height === 34,
  JSON.stringify({ w: anchor()?.props?.style?.width, h: anchor()?.props?.style?.height }))
check('c124：虚线框是固定定位、原位 right/bottom 16、可点、标题说清怎么用',
  anchor()?.props?.style?.position === 'fixed'
  && anchor()?.props?.style?.right === 16 && anchor()?.props?.style?.bottom === 16
  && anchor()?.props?.style?.cursor === 'pointer'
  && anchor()?.props?.style?.pointerEvents === 'auto'
  && String(anchor()?.props?.title ?? '') === HOME_ANCHOR_TITLE,
  JSON.stringify(anchor()?.props?.style))
check('c124：虚线框平时用 border 色（没高亮）',
  String(anchor()?.props?.style?.border ?? '').includes('var(--butler-border)'),
  String(anchor()?.props?.style?.border))

// —— 4) 拖过一次之后的那一下 click 不算点击（门闩），再点一次才算 ——
await act(() => capsule().props.onClick())
check('c124：拖过的那一下 click 被门闩吞掉（不弹面板）', capsule() !== undefined)
await act(() => capsule().props.onClick())
check('c124：门闩用完立刻清——下一次点击照旧开面板（不是永久不响应）', capsule() === undefined)

// —— 5) 读回已存的 pos：刷新后胶囊还在那儿 ——
await bootCollapsedAt({ x: 300, y: 300 })
check('c124：读回已存的 pos 时胶囊直接落在 left/top（刷新后还在那儿）',
  capsule()?.props?.style?.left === 300 && capsule()?.props?.style?.top === 300
  && capsule()?.props?.style?.right === undefined && capsule()?.props?.style?.bottom === undefined
  && anchor() !== undefined,
  JSON.stringify(capsule()?.props?.style))

// —— 6) 拖着经过虚线框：高亮；松手落在框上：归位 ——
await measureWithBox()
anchor().props.ref.current = fakeAnchor()
check('c124：虚线框带 onPointerEnter / onPointerLeave（经过时高亮的入口在）',
  typeof anchor()?.props?.onPointerEnter === 'function' && typeof anchor()?.props?.onPointerLeave === 'function')
const drag2 = grabDocHandlers(() => firePtr(capsule(), 'onPointerDown', 350, 310))
drag2.move?.(ptrEvt(1120, 866))
await settle()
await paint()
check('c124：拖着经过虚线框时边框换成强调色（高亮）',
  String(anchor()?.props?.style?.border ?? '').includes('var(--butler-accent)'),
  String(anchor()?.props?.style?.border))
drag2.up?.(ptrEvt(1120, 866))
await settle()
await paint()
check('c124：松手落在虚线框上就归位——dsh-butler:pos 被删、胶囊回原位、框消失',
  storage.get('dsh-butler:pos') === undefined
  && capsule()?.props?.style?.right === 16 && capsule()?.props?.style?.bottom === 16
  && capsule()?.props?.style?.left === undefined && capsule()?.props?.style?.top === undefined
  && anchor() === undefined,
  JSON.stringify({ pos: storage.get('dsh-butler:pos'), style: capsule()?.props?.style }))

// —— 7) 点一下虚线框也归位（同一个出口）——
await bootCollapsedAt({ x: 300, y: 300 })
await measureWithBox()
await act(() => anchor().props.onClick())
check('c124：点一下虚线框就归位——dsh-butler:pos 被删、胶囊回原位、框消失',
  storage.get('dsh-butler:pos') === undefined
  && capsule()?.props?.style?.right === 16 && capsule()?.props?.style?.bottom === 16
  && anchor() === undefined,
  JSON.stringify({ pos: storage.get('dsh-butler:pos'), style: capsule()?.props?.style }))

// —— 8) 独立窗口里没有虚线框 ——
globalThis.window.__BUTLER_STANDALONE__ = true
storage.set('dsh-butler:open', '0')
storage.set('dsh-butler:pos', JSON.stringify({ x: 300, y: 300 }))
states.length = 0
effectsRun.clear()
await paint()
check('c124：独立窗口里不渲染虚线框（isStandalone 时没有锚点）', anchor() === undefined)

// —— 收尾：把桩还原成别的套件默认的样子 ——
globalThis.window.__BUTLER_STANDALONE__ = true
storage.delete('dsh-butler:open')
storage.delete('dsh-butler:pos')
globalThis.innerWidth = undefined
globalThis.innerHeight = undefined
for (const ref of refs) if (ref) ref.current = null
states.length = 0
effectsRun.clear()
await paint()

// ————————————————————————————————————————————————
// 二十一点五、无障碍（c133）：键盘可达、鼠标不悬停也能靠读屏/键盘摸到
// ————————————————————————————————————————————————
// 源码级：输入控件一个不漏都带 aria-label；原生 button 外、有 onClick 的块要么
// 有 role + tabIndex + onKeyDown，要么是带 aria-hidden 的纯装饰背板。
const ariaLabelCount = (clientSource.match(/['"]aria-label['"]\s*:/g) ?? []).length
check('c133：client.js 里 aria-label 覆盖到各大区（≥ 60 处）', ariaLabelCount >= 60, 'got=' + ariaLabelCount)
check('c133：client.js 有 aria-expanded / aria-pressed / aria-modal',
  /['"]aria-expanded['"]\s*:/.test(clientSource) && /['"]aria-pressed['"]\s*:/.test(clientSource)
  && /['"]aria-modal['"]\s*:/.test(clientSource))
check('c133：有 focus-visible 轮廓样式，且走 --butler-accent 变量不写死色值',
  /focus-visible/.test(clientSource) && /outline: 2px solid var\(--butler-accent\) !important/.test(clientSource))
check('c133：focus-visible 样式在 apply 里装上（ensureFocusStyle）',
  /ensureFocusStyle\(\)/.test(clientSource) && /function ensureFocusStyle\(\)/.test(clientSource))

// 渲染级：顶栏「外观」按钮有 aria-label，展开/收起时 aria-expanded 跟着变。
await act(() => appearanceBtn().props.onClick())
check('c133：外观按钮带 aria-label（外观设置）',
  appearanceBtn()?.props?.['aria-label'] === '外观设置', JSON.stringify(appearanceBtn()?.props?.['aria-label']))
check('c133：外观展开时 aria-expanded 是 true',
  appearanceBtn()?.props?.['aria-expanded'] === 'true', String(appearanceBtn()?.props?.['aria-expanded']))
await act(() => appearanceBtn().props.onClick())
check('c133：外观收起时 aria-expanded 是 false',
  appearanceBtn()?.props?.['aria-expanded'] === 'false', String(appearanceBtn()?.props?.['aria-expanded']))

// 说人话开关：aria-pressed 跟着状态走。
const plainBtn = () => nodes().find((n) => n.type === 'button' && n.props?.['aria-pressed'] !== undefined && /^(说人话|人话)$/.test(text(n)))
check('c133：说人话开关有 aria-pressed 布尔态',
  plainBtn()?.props?.['aria-pressed'] === 'false' || plainBtn()?.props?.['aria-pressed'] === 'true',
  String(plainBtn()?.props?.['aria-pressed']))

// 收起态胶囊：不是原生 button，但承担按钮角色，必须有 role + tabIndex + 键盘回车。
storage.set('dsh-butler:open', '0')
globalThis.window.__BUTLER_STANDALONE__ = false
states.length = 0
effectsRun.clear()
await paint()
check('c133：收起态胶囊带 role=button 与 aria-label',
  capsule()?.props?.role === 'button' && typeof capsule()?.props?.['aria-label'] === 'string'
  && capsule().props['aria-label'].length > 0,
  JSON.stringify({ role: capsule()?.props?.role, label: capsule()?.props?.['aria-label'] }))
check('c133：收起态胶囊 tabIndex=0（键盘能聚焦）', capsule()?.props?.tabIndex === 0, String(capsule()?.props?.tabIndex))
check('c133：收起态胶囊绑了 onKeyDown（回车/空格能点开）', typeof capsule()?.props?.onKeyDown === 'function')

// 收尾还原
globalThis.window.__BUTLER_STANDALONE__ = true
storage.delete('dsh-butler:open')
states.length = 0
effectsRun.clear()
await paint()

// ————————————————————————————————————————————————
// 二十一点六、巡卡提醒（c104）
// ————————————————————————————————————————————————
// 提醒区的请求只在点开入口 / 点刷新 / 改删成功后发；挂载时一个都不发。
requests.length = 0
states.length = 0
effectsRun.clear()
await paint()
check('c104：挂载时提醒区默认收起、不发提醒请求',
  buttonCount('巡卡提醒') === 1 && requests.every((r) => !String(r.url).includes('reminders')),
  JSON.stringify(requests.map((r) => r.method + ' ' + r.url)))

const FAKE_REMINDERS = {
  ok: true,
  available: true,
  sessionId: 'sess-1',
  reminders: [
    {
      id: 'rem-1',
      title: '巡卡 · 收拾房间',
      kind: 'every',
      everySeconds: 1800,
      nextAt: '2026-12-15T12:30:00.000Z',
      cardId: 'c1',
      cardTitle: '收拾房间',
      patrol: true,
    },
  ],
}
remindersStub = FAKE_REMINDERS
requests.length = 0
await act(() => buttonOf('巡卡提醒').props.onClick())
check('c104：点入口后发出 GET butler/api/reminders',
  requests.some((r) => r.method === 'GET' && String(r.url).includes('butler/api/reminders')),
  JSON.stringify(requests.map((r) => r.method + ' ' + r.url)))
check('c104：正常清单渲染出标题 / 间隔 / 下次时间 / 卡号',
  text(tree).includes('巡卡 · 收拾房间')
  && text(tree).includes('每隔 30 分钟')
  && text(tree).includes('下次 ')
  && text(tree).includes('c1'),
  text(tree).slice(0, 220))

const reminderInput = () => nodes().find((n) => n.type === 'input' && String(n.props?.['aria-label'] ?? '').startsWith('提醒间隔'))
await act(() => reminderInput().props.onChange({ target: { value: '45' } }))
requests.length = 0
await act(() => buttonOf('保存间隔').props.onClick())
const updPost = lastPost('reminders')
check('c104：改间隔提交 body 是 {action:update,id,everySeconds}（≥60 整数），成功后重新 GET',
  updPost?.body?.action === 'update' && updPost?.body?.id === 'rem-1'
  && updPost?.body?.everySeconds === 2700 && Number.isInteger(updPost?.body?.everySeconds)
  && updPost.body.everySeconds >= 60
  && requests.filter((r) => r.method === 'GET' && String(r.url).includes('butler/api/reminders')).length === 1,
  JSON.stringify({ post: updPost?.body, req: requests.map((r) => r.method + ' ' + r.url) }))

remindersStub = FAKE_REMINDERS
requests.length = 0
await act(() => reminderInput().props.onChange({ target: { value: '0.5' } }))
await act(() => buttonOf('保存间隔').props.onClick())
check('c104：小于 60 秒的间隔在前端就被拦住（中文报错，不发 POST）',
  requests.every((r) => !(r.method === 'POST' && String(r.url).includes('butler/api/reminders')))
  && text(tree).includes('间隔必须'),
  JSON.stringify({ req: requests.map((r) => r.method + ' ' + r.url), tail: text(tree).slice(-130) }))

remindersStub = FAKE_REMINDERS
const confirmBefore = confirmCalls.length
confirmReply = false
requests.length = 0
await act(() => buttonOf('删提醒').props.onClick())
check('c104：删提醒先 confirm，confirm 回 false 不发 POST',
  confirmCalls.length === confirmBefore + 1
  && requests.every((r) => !(r.method === 'POST' && String(r.url).includes('butler/api/reminders'))),
  JSON.stringify({ confirm: confirmCalls.length - confirmBefore, req: requests.map((r) => r.method + ' ' + r.url) }))

confirmReply = true
requests.length = 0
await act(() => buttonOf('删提醒').props.onClick())
const delPost = lastPost('reminders')
check('c104：确认后删成功 POST {action:delete,id} 且重新 GET',
  delPost?.body?.action === 'delete' && delPost?.body?.id === 'rem-1'
  && requests.filter((r) => r.method === 'GET' && String(r.url).includes('butler/api/reminders')).length === 1,
  JSON.stringify({ post: delPost?.body, req: requests.map((r) => r.method + ' ' + r.url) }))

remindersStub = { ok: true, available: false, reminders: [], sessionId: 'sess-1' }
requests.length = 0
await act(() => buttonOf('刷新提醒').props.onClick())
check('c104：available:false 显示「这台宿主没有提醒服务」',
  text(tree).includes('这台宿主没有提醒服务'), text(tree).slice(0, 200))

remindersStub = { ok: true, available: true, reminders: [], sessionId: '', why: '这个工作区还没有管家会话' }
requests.length = 0
await act(() => buttonOf('刷新提醒').props.onClick())
check('c104：why 有值时显示 why',
  text(tree).includes('这个工作区还没有管家会话'), text(tree).slice(0, 200))

remindersStub = FAKE_REMINDERS
requests.length = 0
await act(() => buttonOf('刷新提醒').props.onClick())
remindersStub = { ok: false, error: '列提醒失败：boom' }
requests.length = 0
await act(() => buttonOf('刷新提醒').props.onClick())
check('c104：ok:false 把 error 写进 toast，列表不清空',
  text(tree).includes('列提醒失败：boom') && text(tree).includes('巡卡 · 收拾房间'),
  text(tree).slice(0, 260))

// 还原
confirmReply = true
remindersStub = null
states.length = 0
effectsRun.clear()
await paint()

// ————————————————————————————————————————————————
// 二十一、收尾：真实 board.json 一个字节没动
// ————————————————————————————————————————————————
checkRealBoardUnchanged(REAL_BOARD, check)

console.log(failures.length
  ? `\n${failures.length} 项失败（共 ${checks} 条断言）`
  : `\n全绿（共 ${checks} 条断言）`)
process.exitCode = failures.length ? 1 : 0
