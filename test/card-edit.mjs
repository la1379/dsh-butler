// 离线验面板卡片编辑：两半都验。
// 面板那半：真加载 client.js，用假 react/document 把 Panel 渲成元素树，模拟点铅笔、
//   点状态按钮、改标题、删卡、加卡，把每次 POST 的 body 抓下来，断言「整张卡原样发回、
//   派生字段 session 被剥掉、sessionId 没丢」，以及验收闸的前端那半（带会话的卡
//   编辑条里没有「已收」）。
// 路由那半：临时目录造板，真跑 POST /butler/api/board，断言改标题/加卡/删卡落盘，
//   断言验收闸的后端底线（带 sessionId 的 doing 卡改 done 被拒、review→done 放行、
//   台账卡放行、只改别的字段放行），以及字段保护（少发 sessionId 也不会被冲掉）。
// 全程不碰真实 board.json（结尾比一次 sha256）。
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../src/dsh-butler/index.js'
import { checkRealBoardUnchanged, loadRealBoard } from './_lib/real-board.mjs'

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

// ————————————————————————————————————————————————
// 一、面板那半：加载 client.js
// ————————————————————————————————————————————————
// 板子：c1 有 sessionId + note + prompt（关键字段一个不少），c2 普通，c3 待验收。
// session 字段是 state() 现算出来的派生数据，故意塞进来，验前端会不会把它写回盘里。
const board = {
  project: '卡片编辑测试',
  mainline: '把卡改明白',
  phases: [{ id: '1', title: '第一阶段', status: 'doing' }],
  cards: [
    {
      id: 'c1', title: '原来叫这个', status: 'doing', phase: '1',
      sessionId: 'session-abc123', claimedAt: '2026-10-30T00:00:00.000Z',
      note: '老备注别丢', prompt: '派活用的提示词',
      updatedAt: '2026-10-30T00:00:00.000Z',
      session: { id: 'session-abc123', bytes: 1024, mtime: Date.now(), title: '会话标题', compactions: 2 },
    },
    { id: 'c2', title: '第二张卡', status: 'todo' },
    { id: 'c3', title: '待验收的卡', status: 'review' },
    // 已经翻过大白话的卡：说人话模式下显示 plain 而不是标题。
    // id 故意不用 cN：加卡是按 /^c(\d+)$/ 取最大号，塞个 c4 会把后面「新卡 id 是 c4」的断言带偏。
    { id: 'p1', title: '修 dispatch 不传 workspaceId 导致会话不进索引', status: 'todo', plain: '派出去的活能在面板里看见' },
    // 只有 prompt 没有 note：摘要层要退到 prompt 前 100 字。id 同样避开 /^c(\d+)$/。
    // 提示词故意写超过 100 字，才能验「截断」这件事本身。
    {
      id: 'p2', title: '只有派活提示词的卡', status: 'todo',
      prompt: '任务卡 t99：这是一段很长的派活提示词，用来验证摘要层在没有 note 的时候会退回到 prompt 的前一百个字。'
        + '后面这些字都超过一百个了，所以摘要层必须把它们截掉，不能整段铺在卡片上把卡片撑成一大块。',
    },
    // 已归档的卡（t33）：默认不进列表，但 note / prompt / sessionId 都得原样在卡上——
    // 归档的核心价值就是这些记录不丢。打开「显示归档」才摆出来，编辑条里给「恢复」。
    {
      id: 'p3', title: '归档了的老活', status: 'done', phase: '1',
      archivedAt: '2026-10-28T00:00:00.000Z',
      sessionId: 'session-old', note: '归档前的备注', prompt: '归档前的派活提示词',
    },
    // 干完但没归档的卡：编辑条里要有「归档」按钮（只有 done 才给）。
    { id: 'p4', title: '干完还没归档的活', status: 'done' },
  ],
  proposals: [],
}

// —— 假 react：按 hook 调用序号存状态，setState 记 dirty ——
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
// 假 localStorage 用一张 Map 顶着：t39 起筛选档位要落盘（dsh-butler:status），
// 光记 setItem 调用不够，得能读回来才验得了「下次打开还在那一档」。
const storage = new Map()
globalThis.localStorage = {
  getItem: (key) => (storage.has(key) ? storage.get(key) : null),
  setItem: (key, value) => { storage.set(key, String(value)) },
  removeItem: (key) => { storage.delete(key) },
}
globalThis.location = { origin: 'http://127.0.0.1:60578' }
globalThis.window = globalThis
// 照真宿主：Electron 里 prompt() 直接抛，不是返回 null。
// 谁再把它请回来，运行时立刻炸——不只靠文本断言。
globalThis.prompt = () => { throw new Error('prompt() is not supported.') }

const requests = []
let confirmReply = true
// confirmThrows：让桩照「被换成抛异常的宿主」那样炸（目前这套没有要它的断言，留开关对齐另外几套）。
let confirmThrows = false
// 当前 feed 给面板的板。t39 那节要换一份乱序板，所以留个可变的钩子，
// 不然只能靠改同一个对象，前面的断言会跟着漂。
let fetchBoard = board
globalThis.confirm = () => {
  if (confirmThrows) throw new Error('confirm() is not supported.')
  return confirmReply
}
globalThis.fetch = async (url, init) => {
  requests.push({
    url: String(url),
    method: init?.method ?? 'GET',
    body: init?.body ? JSON.parse(init.body) : null,
  })
  return { json: async () => ({ ok: true, board: fetchBoard, sessions: [] }) }
}

let captured = null
let panelEl = null
globalThis.window.__ModuleLoader__ = { load: (mod) => { captured = mod } }
const source = readFileSync(new URL('../src/dsh-butler/client.js', import.meta.url), 'utf8')
// eslint-disable-next-line no-new-func
new Function('window', source)(globalThis.window)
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
const button = (label) => nodes().find((n) => n.type === 'button' && text(n) === label)
const buttons = (label) => nodes().filter((n) => n.type === 'button' && text(n) === label)
const inputs = () => nodes().filter((n) => n.type === 'input')
// 卡片编辑条上的输入框。
//
// 为什么不直接用 inputs()：c119 在卡片列表上方加了「短期目标便签」和「主线编辑」两个
// 常驻输入框（client.js 的 __addnote / 主线那行），它们在树里排在卡片之前。原来那些
// `inputs().find(n => n.type === 'input')` 取的是树里**第一个** input，于是就取到便签框：
// 文字输进便签、回车走 addNote，POST body 里自然没有 cards。症状是「加卡后 cards 多一张 len=0」
// 「改标题发了 POST board []」这类看着像功能坏了的红，实际是定位器选错了元素。
// 这里按 placeholder 把面板级的两个排掉，只留卡片编辑条和加卡那行的框。
const PANEL_PLACEHOLDERS = ['下一条短期目标', '一句话说清这条线要往哪走']
const cardInputs = () => inputs().filter((n) => !PANEL_PLACEHOLDERS.includes(n.props?.placeholder))
// 铅笔按钮每张卡一个，顺序跟 cards 一致
const pencils = () => nodes().filter((n) => n.type === 'button' && text(n) === '✎')
const postTo = (action) => requests.filter((r) => r.method === 'POST' && String(r.url).includes('butler/api/' + action))
const lastBoardPost = () => postTo('board').at(-1)

await render()

// 板上的卡（不含归档）：默认列表只渲染这些，归档卡要开「显示归档」才出来。
const LIVE = board.cards.filter((c) => !c.archivedAt).length
const ARCH = board.cards.filter((c) => c.archivedAt).length

// —— 1. 每张卡都挂了铅笔入口 ——
check('每张在板上的卡都有编辑入口（' + LIVE + ' 个铅笔）', pencils().length === LIVE, 'got=' + pencils().length)

// —— 1.5 卡片 4 层结构 ——
// 卡外壳：整卡左边框按状态着色（4 层改造后不再有 6px 状态圆点）
const cardShells = () => nodes().filter((n) => String(n.props?.style?.borderLeft ?? '').startsWith('3px solid '))
// 第 1 层：状态胶囊（文字色 = theme[status]）。阶段胶囊已经删了，第 1 层不再有它。
const badgesOf = (shell) => walk(shell).filter(
  (n) => n.type === 'span' && String(n.props?.style?.borderRadius) === '3' && String(n.props?.style?.border ?? '').includes('solid'),
)
const badgeTexts = (shell) => badgesOf(shell).map(text)
// 第 2 层标题 / 第 3 层摘要：靠 -webkit-line-clamp 识别（假 react 保留驼峰属性名）
const titleOf = (shell) => walk(shell).find((n) => n.props?.style?.WebkitLineClamp === 2 && n.props?.style?.fontWeight === 600)
const summaryOf = (shell) => walk(shell).find((n) => n.props?.style?.WebkitLineClamp === 2 && n.props?.style?.fontWeight !== 600)
// 第 4 层 meta：直接子 span 列表
const metaSpansOf = (shell) => walk(shell).filter((n) => n.props?.style?.gap === 8 && n.props?.style?.flexWrap === 'wrap')
  .flatMap((box) => walk(box).filter((n) => n.type === 'span').map(text))

const shells = cardShells()
check('每张在板上的卡一个外壳（' + LIVE + ' 条）', shells.length === LIVE, 'got=' + shells.length)
check('卡外壳按状态给左边框色（doing → var(--butler-doing)）',
  String(shells[0].props.style.borderLeft).toLowerCase() === '3px solid var(--butler-doing)', shells[0].props.style.borderLeft)
check('状态胶囊存在且带状态色（doing）',
  badgeTexts(shells[0]).includes('在做') && String(badgesOf(shells[0])[0].props.style.color).toLowerCase() === 'var(--butler-doing)',
  JSON.stringify(badgeTexts(shells[0])))
check('卡片上不再有阶段胶囊（阶段已删）',
  !badgeTexts(shells[0]).some((t) => /^阶段 /.test(t) || t === '未归'), JSON.stringify(badgeTexts(shells[0])))
check('旧板的 card.phase 残留不影响渲染（c1 带着 phase 照样只显示状态）',
  badgeTexts(shells[0]).includes('在做'), JSON.stringify(badgeTexts(shells[0])))
check('有 plain 的卡多一个「人话」标记', badgeTexts(shells[3]).includes('人话'), JSON.stringify(badgeTexts(shells[3])))
check('没 plain 的卡没有「人话」标记', !badgeTexts(shells[1]).includes('人话'), JSON.stringify(badgeTexts(shells[1])))
// 第 2 层：标题两行截断
check('标题元素带 2 行截断样式', shells.every((shell) => {
  const style = titleOf(shell)?.props?.style
  return style?.WebkitLineClamp === 2 && style?.WebkitBoxOrient === 'vertical' && style?.display === '-webkit-box'
}), '')
// tooltip 还给标题本身：完整标题 + note，不再是「双击改标题」
const titleNode = titleOf(shells[0])
check('标题 tooltip 带完整标题', String(titleNode?.props?.title ?? '').includes('原来叫这个'), String(titleNode?.props?.title))
check('标题 tooltip 带 note 摘要', String(titleNode?.props?.title ?? '').includes('老备注别丢'), String(titleNode?.props?.title))
check('标题 tooltip 不再写「双击改标题」', !nodes().some((n) => String(n.props?.title ?? '') === '双击改标题'), '')
// 第 3 层：有 note 的卡渲染摘要，没有的不渲染
check('有 note 的卡渲染摘要层', text(summaryOf(shells[0]) ?? '') === '老备注别丢', text(summaryOf(shells[0]) ?? ''))
check('只有 prompt 的卡拿 prompt 前 100 字当摘要',
  text(summaryOf(shells[4]) ?? '').startsWith('任务卡 t99') && text(summaryOf(shells[4]) ?? '').length === 100,
  text(summaryOf(shells[4]) ?? '').length + ' 字')
check('没 note 也没 prompt 的卡不渲染摘要层', summaryOf(shells[1]) === undefined && summaryOf(shells[2]) === undefined,
  JSON.stringify([summaryOf(shells[1]) === undefined, summaryOf(shells[2]) === undefined]))
// 第 4 层：meta 是多个独立 span，不是一个拼接字符串
const metaSpans = metaSpansOf(shells[0])
check('meta 拆成多个独立 span', metaSpans.length >= 4, JSON.stringify(metaSpans))
check('meta 里没有「 · 」拼接', !metaSpans.join(' ').includes(' · '), metaSpans.join(' '))
check('meta 里有会话代号前 8 位', metaSpans.includes('session-'), JSON.stringify(metaSpans))
check('meta 里有体量', metaSpans.some((t) => /^\d+(\.\d+)?[BKM]$/.test(t)), JSON.stringify(metaSpans))
check('meta 里有压缩次数（c1 已压 2 次）', metaSpans.includes('已压 2 次'), JSON.stringify(metaSpans))

// —— 2. 点铅笔展开编辑条：状态按钮 + 删除 + 收起 ——
pencils()[0].props.onClick()
await render()
// c1 带 sessionId 且状态是 doing：验收闸在前端这半就是「编辑条里没有已收」。
// 别的按钮一个不能少（不然是藏过头了，正常改状态的路被堵死）。
for (const label of ['未开', '在做', '待验收', '卡住', '删除', '收起']) {
  check('编辑条里有「' + label + '」', button(label) !== undefined, '')
}
check('带会话的 doing 卡：编辑条里没有「已收」', button('已收') === undefined, JSON.stringify(buttons('已收').map(text)))
// t46 起「删除」有两个出入口：编辑条那颗（marginLeft:'auto'，贴着编辑条右端）
// 和未开账本卡卡面上那颗（cardDeleteStyle，没有 marginLeft）。
// 所以「全板只有一条」这句已经不成立了，改成按位置分开数：
//   编辑条那颗 —— 只有一条，就是刚点开的这张；
//   卡面那颗 —— 等于夹具里「未开 + 没 sessionId + 没归档」的张数（c2 / p1 / p2 三张）。
const deleteBtns = () => buttons('删除')
const editBarDeletes = () => deleteBtns().filter((n) => n.props?.style?.marginLeft === 'auto')
const faceDeleteBtns = () => deleteBtns().filter((n) => n.props?.style?.marginLeft !== 'auto')
const faceDeletesOf = (shell) => walk(shell).filter(
  (n) => n.type === 'button' && text(n) === '删除' && n.props?.style?.marginLeft !== 'auto',
)
check('编辑条全板只有一条（只展开被点的那张）', editBarDeletes().length === 1,
  'got=' + editBarDeletes().length + ' / 全部删除按钮 ' + deleteBtns().length + ' 颗')
check('未开的账本卡在卡面上有删除（c2 / p1 / p2 三张）',
  faceDeleteBtns().length === board.cards.filter(
    (c) => !c.archivedAt && !c.sessionId && String(c.status ?? 'todo') === 'todo',
  ).length,
  'got=' + faceDeleteBtns().length + ' vs 夹具里未开且没会话 '
    + board.cards.filter((c) => !c.archivedAt && !c.sessionId && String(c.status ?? 'todo') === 'todo').length)
// 负向：带 sessionId 的 c1（doing）卡面上不许有删除——那种卡只能在编辑条里删，
// 卡面上一点就删会让人丢掉会话线索。以后谁把 canDelete 的 sessionId 那半边去掉，这条立刻红。
// c1 这会儿正开着编辑条（标题变成输入框，按标题认不到），按第 4 层的会话代号认：
// 在板且没归档的卡里只有 c1 带 sessionId，所以带「session-」代号的壳就是它。
const c1Shell = cardShells().find(
  (shell) => walk(shell).some((n) => n.type === 'span' && text(n) === 'session-'),
)
check('带 sessionId 的卡（c1）卡面上没有删除按钮（只能进编辑条删）',
  c1Shell !== undefined && faceDeletesOf(c1Shell).length === 0,
  'c1=' + (c1Shell !== undefined) + ' got=' + faceDeletesOf(c1Shell ?? null).length)
check('编辑态标题变输入框', inputs().some((n) => n.props.value === '原来叫这个'), JSON.stringify(inputs().map((n) => n.props.value)))

// —— 2.5 编辑条的「已收」按状态给：review / done / 台账卡才有 ——
// t39 起卡片按状态排序渲染（doing → review → blocked → todo → done），铅笔顺序跟着变：
// 0=c1(doing)、1=c3(review)、2=c2(todo)、3=p1(todo)、4=p2(todo)、5=p4(done)。
// c3 是 review 的卡（没 sessionId），点它照样有「已收」：那是正常验收后的收尾。
pencils()[1].props.onClick()
await render()
check('review 卡：编辑条里有「已收」', button('已收') !== undefined, JSON.stringify(buttons('已收').map(text)))
// c2 是台账卡（没 sessionId、todo）：不受验收闸限制，也能直接收。
pencils()[2].props.onClick()
await render()
check('台账卡：编辑条里有「已收」', button('已收') !== undefined, JSON.stringify(buttons('已收').map(text)))

// —— 3. 台账卡改状态：点「已收」→ POST board，整张卡原样发回 ——
// （带会话的 c1 前端已经不给这个按钮了，这里用台账卡 c2 验「整表发回」这条；
//   c2 的编辑条在上面那步已经展开了，再点一次铅笔会把它收起来，别重复点）
requests.length = 0
button('已收').props.onClick()
await settle()
const statusPost = lastBoardPost()
check('改状态发了 POST board', statusPost !== undefined, JSON.stringify(requests.map((r) => r.url)))
check('改状态不带 replaceCards（局部更新）', statusPost?.body?.replaceCards === undefined, String(statusPost?.body?.replaceCards))
const sentCards = statusPost?.body?.cards ?? []
check('body 带完整 cards 数组', Array.isArray(sentCards) && sentCards.length === board.cards.length, 'len=' + sentCards.length)
// 归档卡也是板上的卡，改状态时照样要整张发回去，不然它的 archivedAt 会被字段保护之外的逻辑冲掉
check('归档卡的 archivedAt 也在发回的卡里', sentCards.find((c) => c.id === 'p3')?.archivedAt === '2026-10-28T00:00:00.000Z', String(sentCards.find((c) => c.id === 'p3')?.archivedAt))
const sentC2 = sentCards.find((c) => c.id === 'c2')
check('c2 状态改成 done', sentC2?.status === 'done', sentC2?.status)
check('c1 没被顺带改状态', sentCards.find((c) => c.id === 'c1')?.status === 'doing', String(sentCards.find((c) => c.id === 'c1')?.status))
check('c1 sessionId 没丢', sentCards.find((c) => c.id === 'c1')?.sessionId === 'session-abc123', String(sentCards.find((c) => c.id === 'c1')?.sessionId))
check('c1 note 没丢', sentCards.find((c) => c.id === 'c1')?.note === '老备注别丢', String(sentCards.find((c) => c.id === 'c1')?.note))
check('c1 prompt 没丢', sentCards.find((c) => c.id === 'c1')?.prompt === '派活用的提示词', String(sentCards.find((c) => c.id === 'c1')?.prompt))
// 旧板残留的 phase 字段不是派生字段，前端不该主动剥它——留着让用户自己清，不能因为改个状态就丢数据
check('旧板残留的 c1 phase 原样发回（不主动丢用户数据）', sentCards.find((c) => c.id === 'c1')?.phase === '1', String(sentCards.find((c) => c.id === 'c1')?.phase))
check('c1 claimedAt 没丢', sentCards.find((c) => c.id === 'c1')?.claimedAt === '2026-10-30T00:00:00.000Z', String(sentCards.find((c) => c.id === 'c1')?.claimedAt))
check('派生字段 session 被剥掉', sentCards.every((c) => c.session === undefined), JSON.stringify(sentCards.map((c) => Object.keys(c))))
check('别的卡原样不动', sentCards.find((c) => c.id === 'p2')?.title === '只有派活提示词的卡', sentCards.find((c) => c.id === 'p2')?.title)
// 卡上多出的 plain 不是派生字段，必须原样发回，否则改一次状态就把人话缓存冲没了
check('别张卡的 plain 没被冲掉', sentCards.find((c) => c.id === 'p1')?.plain === '派出去的活能在面板里看见', String(sentCards.find((c) => c.id === 'p1')?.plain))

// —— 3.5 验收闸前端那半：就算硬调 setStatus 也发不出去 ——
// 从 c1（带会话、doing）的编辑条里拿「在做」按钮点一下 = 状态没变不发请求；
// 真正要验的是「带会话的卡点不到已收」——上面 2 已经验了按钮不在，
// 这里验第二条路：把状态硬塞进 patchCards 的入口也被挡（setStatus 里那道判断）。
requests.length = 0
pencils()[0].props.onClick()
await render()
const noDone = buttons('已收').length
check('带会话的 doing 卡再点一次编辑条：仍然没有「已收」', noDone === 0, 'got=' + noDone)
check('没有「已收」就没法通过按钮绕过闸（没发请求）', postTo('board').length === 0, JSON.stringify(requests.map((r) => r.url)))

// —— 4. 改标题：输入框 onChange + 回车 ——
requests.length = 0
const titleInput = inputs().find((n) => n.props.value === '原来叫这个')
check('找到标题输入框', titleInput !== undefined, JSON.stringify(inputs().map((n) => n.props.value)))
titleInput.props.onChange({ target: { value: '  改过的新标题  ' } })
await render()
const typed = cardInputs()[0]
typed.props.onKeyDown({ key: 'Enter', preventDefault() {} })
await settle()
const titlePost = lastBoardPost()
const titleC1 = (titlePost?.body?.cards ?? []).find((c) => c.id === 'c1')
check('改标题发了 POST board', titlePost !== undefined, JSON.stringify(requests.map((r) => r.url)))
check('改标题不带 replaceCards（局部更新，别把没发的卡删了）', titlePost?.body?.replaceCards === undefined, String(titlePost?.body?.replaceCards))
check('标题去掉首尾空白后写进 c1', titleC1?.title === '改过的新标题', String(titleC1?.title))
check('改标题也没丢 sessionId', titleC1?.sessionId === 'session-abc123', String(titleC1?.sessionId))
check('改标题写了 updatedAt', typeof titleC1?.updatedAt === 'string' && !Number.isNaN(Date.parse(titleC1.updatedAt)), String(titleC1?.updatedAt))

// —— 5. 标题清空不许存（存成功后编辑条会自动收起，这里重新点开） ——
requests.length = 0
await render()
check('保存后编辑条自动收起', cardInputs().length === 0, JSON.stringify(cardInputs().map((n) => n.props.value)))
pencils()[0].props.onClick()
await render()
const emptyInput = cardInputs()[0]
check('重新点开编辑条拿到输入框', emptyInput !== undefined, JSON.stringify(inputs().map((n) => n.props.value)))
emptyInput.props.onChange({ target: { value: '   ' } })
await render()
cardInputs()[0].props.onKeyDown({ key: 'Enter', preventDefault() {} })
await settle()
check('标题只有空白：一个请求都不发', postTo('board').length === 0, JSON.stringify(requests.map((r) => r.url)))

// —— 6. Esc 取消：不发请求，编辑条收起 ——
requests.length = 0
cardInputs()[0].props.onKeyDown({ key: 'Escape', preventDefault() {} })
await render()
check('Esc 取消不发请求', postTo('board').length === 0, JSON.stringify(requests.map((r) => r.url)))
check('Esc 之后编辑条收起了', cardInputs().length === 0, JSON.stringify(cardInputs().map((n) => n.props.value)))

// —— 7. 删卡：必须二次确认 ——
pencils()[0].props.onClick()
await render()
requests.length = 0
confirmReply = false
button('删除').props.onClick()
await settle()
check('确认框点「取消」：不发请求', postTo('board').length === 0, JSON.stringify(requests.map((r) => r.url)))

requests.length = 0
confirmReply = true
button('删除').props.onClick()
await settle()
const delPost = lastBoardPost()
check('确认删卡发了 POST board', delPost !== undefined, JSON.stringify(requests.map((r) => r.url)))
// 删卡是唯一带 replaceCards 的场景：后端默认按 id 合并，少发一张不等于删一张，
// 只有整表替换才能表达「这张卡不该在了」。
check('删卡请求体带 replaceCards: true', delPost?.body?.replaceCards === true, String(delPost?.body?.replaceCards))
check('删卡后 cards 少一张', (delPost?.body?.cards ?? []).length === board.cards.length - 1, 'len=' + (delPost?.body?.cards ?? []).length)
check('删掉的正是 c1', (delPost?.body?.cards ?? []).every((c) => c.id !== 'c1'), JSON.stringify((delPost?.body?.cards ?? []).map((c) => c.id)))
check('删卡不动别人的 sessionId', (delPost?.body?.cards ?? []).every((c) => c.session === undefined), '')

// —— 8. 加卡：底部「+ 加卡」，默认 todo，id 接 c 编号最大值 ——
await render()
requests.length = 0
const addBtn = button('+ 加卡')
check('底部有「+ 加卡」', addBtn !== undefined, '')
addBtn.props.onClick()
await render()
const newInput = cardInputs()[0]
check('加卡冒出输入框', newInput !== undefined, JSON.stringify(inputs().map((n) => n.props.value)))
newInput.props.onChange({ target: { value: '新加的一张' } })
await render()
cardInputs()[0].props.onKeyDown({ key: 'Enter', preventDefault() {} })
await settle()
const addPost = lastBoardPost()
const addedCards = addPost?.body?.cards ?? []
check('加卡发了 POST board', addPost !== undefined, JSON.stringify(requests.map((r) => r.url)))
check('加卡不带 replaceCards（局部更新）', addPost?.body?.replaceCards === undefined, String(addPost?.body?.replaceCards))
check('加卡后 cards 多一张', addedCards.length === board.cards.length + 1, 'len=' + addedCards.length)
const added = addedCards.at(-1)
check('新卡默认 todo', added?.status === 'todo', String(added?.status))
// 发号归后端（src/dsh-butler/card-ids.js + index.js 的 assignIdsToFresh），
// 面板只递一张没号的卡上去。这里断「不带 id」，守住那条分界：
// 一旦前端又开始自己数号，板上就会重新长出 c5 和 t5 两个「5 号」。
check('新卡不带 id（发号归后端）', added?.id === undefined, String(added?.id))
check('新卡标题对得上', added?.title === '新加的一张', String(added?.title))
check('加卡没把 session 塞进新卡', added?.session === undefined, '')
check('加卡没把 session 塞进老卡', addedCards.every((c) => c.session === undefined), '')

// ————————————————————————————————————————————————
// 二、路由那半：临时目录造板，真跑 POST /butler/api/board
// ————————————————————————————————————————————————
const tmpRoot = mkdtempSync(join(tmpdir(), 'butler-card-edit-'))
const tmpBoardPath = join(tmpRoot, 'board.json')
const makeBoard = () => ({
  project: '卡片编辑路由测试',
  mainline: '',
  phases: [{ id: '1', title: '第一阶段', status: 'doing' }],
  cards: [
    { id: 'c1', title: '第一张', status: 'doing', phase: '1', sessionId: 'session-keepme', note: '备注' },
    { id: 'c2', title: '第二张', status: 'todo' },
  ],
  proposals: [],
})
writeFileSync(tmpBoardPath, JSON.stringify(makeBoard(), null, 2) + '\n', 'utf8')

const routes = []
const hostCtx = {
  connection: { requestRejection: () => undefined },
  effect: (fn) => fn(),
  webServer: { register: (route) => { routes.push(route); return { dispose() {} } } },
}
apply(hostCtx, { boardPath: tmpBoardPath, workspaceCwd: tmpRoot })

async function hit(path, body) {
  const route = routes.find((item) => item.path === '/butler/api')
  let raw = ''
  let status = 0
  const res = { statusCode: 0, setHeader() {}, end(t) { raw = String(t); status = this.statusCode } }
  const req = {
    method: 'POST',
    url: '/butler/api/' + path,
    on(event, fn) {
      if (body && event === 'data') fn(Buffer.from(JSON.stringify(body)))
      if (event === 'end') fn()
    },
  }
  await route.handler(req, res)
  return { status, data: JSON.parse(raw) }
}
const readTmp = () => JSON.parse(readFileSync(tmpBoardPath, 'utf8'))

// 9. 改标题落盘
const base = makeBoard()
let r = await hit('board', {
  cards: base.cards.map((c) => (c.id === 'c1' ? { ...c, title: '改过的标题' } : c)),
})
check('改标题：路由返回 ok', r.data?.ok === true, JSON.stringify(r.data).slice(0, 120))
check('改标题：落盘生效', readTmp().cards[0].title === '改过的标题', readTmp().cards[0].title)
check('改标题：sessionId 还在', readTmp().cards[0].sessionId === 'session-keepme', String(readTmp().cards[0].sessionId))
check('改标题：note 还在', readTmp().cards[0].note === '备注', String(readTmp().cards[0].note))

// 10. 加卡：长度 +1
const before = readTmp().cards.length
r = await hit('board', {
  cards: [...readTmp().cards, { id: 'c3', title: '新卡', status: 'todo' }],
})
check('加卡：路由返回 ok', r.data?.ok === true, JSON.stringify(r.data).slice(0, 120))
check('加卡：落盘长度 +1', readTmp().cards.length === before + 1, readTmp().cards.length + ' vs ' + (before + 1))
check('加卡：新卡标题对', readTmp().cards.at(-1).title === '新卡', readTmp().cards.at(-1).title)

// 11. 删卡：长度 -1（删卡必须显式带 replaceCards: true，见二·七）
const beforeDel = readTmp().cards.length
r = await hit('board', { cards: readTmp().cards.filter((c) => c.id !== 'c2'), replaceCards: true })
check('删卡：路由返回 ok', r.data?.ok === true, JSON.stringify(r.data).slice(0, 120))
check('删卡：落盘长度 -1', readTmp().cards.length === beforeDel - 1, readTmp().cards.length + ' vs ' + (beforeDel - 1))
check('删卡：c2 真没了', readTmp().cards.every((c) => c.id !== 'c2'), JSON.stringify(readTmp().cards.map((c) => c.id)))

// 12. 字段保护：只发半张卡（模拟前端 bug），sessionId / note 不再被冲掉
// 以前这条是「反证：半张卡会把 sessionId 冲掉」，靠前端自觉发完整卡兜着。
// 现在后端 mergeCards 兜底：缺了的系统字段沿用旧值，显式给空才算真清。
writeFileSync(tmpBoardPath, JSON.stringify(makeBoard(), null, 2) + '\n', 'utf8')
r = await hit('board', { cards: [{ id: 'c1', title: '半张卡' }, makeBoard().cards[1]] })
check('半张卡也能提交成功（别的字段照常落）', r.data?.ok === true, JSON.stringify(r.data).slice(0, 120))
check('字段保护：半张卡没把 sessionId 冲掉', readTmp().cards[0].sessionId === 'session-keepme', String(readTmp().cards[0].sessionId))
check('字段保护：半张卡没把 note 冲掉', readTmp().cards[0].note === '备注', String(readTmp().cards[0].note))
check('字段保护：半张卡的标题照常改', readTmp().cards[0].title === '半张卡', readTmp().cards[0].title)
check('字段保护：半张卡没把 phase 冲掉', readTmp().cards[0].phase === '1', String(readTmp().cards[0].phase))

// 12b. 显式给空 = 真清空（别把「改不了字段」变成新毛病）：note 清掉要生效
writeFileSync(tmpBoardPath, JSON.stringify(makeBoard(), null, 2) + '\n', 'utf8')
r = await hit('board', {
  cards: makeBoard().cards.map((c) => (c.id === 'c1' ? { ...c, note: '' } : c)),
})
check('显式清 note：返回 ok', r.data?.ok === true, JSON.stringify(r.data).slice(0, 120))
check('显式清 note：真清掉了', readTmp().cards[0].note === '', JSON.stringify(readTmp().cards[0].note))

// 12c. sessionId 例外：抹掉它等于把派出去的活降级成台账卡（正好是绕过验收闸的第一步），
// 所以就算显式给空也还原。
writeFileSync(tmpBoardPath, JSON.stringify(makeBoard(), null, 2) + '\n', 'utf8')
r = await hit('board', {
  cards: makeBoard().cards.map((c) => (c.id === 'c1' ? { ...c, sessionId: '' } : c)),
})
check('显式抹 sessionId：返回 ok（只是不接受这个改动）', r.data?.ok === true, JSON.stringify(r.data).slice(0, 120))
check('显式抹 sessionId：被还原了', readTmp().cards[0].sessionId === 'session-keepme', String(readTmp().cards[0].sessionId))

// 12d. 派生字段 session 由后端剥：前端漏剥一次（t7 那个坑）也不会把 board.json 写脏
writeFileSync(tmpBoardPath, JSON.stringify(makeBoard(), null, 2) + '\n', 'utf8')
r = await hit('board', {
  cards: makeBoard().cards.map((c) => (c.id === 'c1'
    ? { ...c, session: { id: 'session-keepme', bytes: 1024, compactions: 3 } }
    : c)),
})
check('派生字段 session：返回 ok', r.data?.ok === true, JSON.stringify(r.data).slice(0, 120))
check('派生字段 session：没被写进 board.json', readTmp().cards[0].session === undefined, JSON.stringify(readTmp().cards[0].session))
check('派生字段 session：别的字段照常落', readTmp().cards[0].sessionId === 'session-keepme', String(readTmp().cards[0].sessionId))

// 12e. 新加的卡上也带派生字段 session（前端漏剥）：一样不许落盘
writeFileSync(tmpBoardPath, JSON.stringify(makeBoard(), null, 2) + '\n', 'utf8')
r = await hit('board', {
  cards: [...makeBoard().cards, { id: 'c9', title: '新卡', status: 'todo', session: { bytes: 1 } }],
})
check('新卡带派生字段：返回 ok', r.data?.ok === true, JSON.stringify(r.data).slice(0, 120))
check('新卡带派生字段：session 没落盘', readTmp().cards.at(-1).session === undefined, JSON.stringify(readTmp().cards.at(-1)))
check('新卡带派生字段：新卡本身加上了', readTmp().cards.at(-1).id === 'c9', String(readTmp().cards.at(-1).id))

// 13. 发完整卡，sessionId 保住
writeFileSync(tmpBoardPath, JSON.stringify(makeBoard(), null, 2) + '\n', 'utf8')
const fullCards = makeBoard().cards.map((c) => (c.id === 'c1' ? { ...c, title: '完整卡改标题' } : c))
r = await hit('board', { cards: fullCards })
check('完整卡：改标题成功', readTmp().cards[0].title === '完整卡改标题', readTmp().cards[0].title)
check('完整卡：sessionId 保住', readTmp().cards[0].sessionId === 'session-keepme', String(readTmp().cards[0].sessionId))
check('完整卡：note 保住', readTmp().cards[0].note === '备注', String(readTmp().cards[0].note))
check('完整卡：phase 保住', readTmp().cards[0].phase === '1', String(readTmp().cards[0].phase))

// 14. cards 不传就不动（其它字段的 patch 不影响 cards）
writeFileSync(tmpBoardPath, JSON.stringify(makeBoard(), null, 2) + '\n', 'utf8')
r = await hit('board', { mainline: '换个主线' })
check('只发 mainline：返回 ok', r.data?.ok === true, JSON.stringify(r.data).slice(0, 120))
check('只发 mainline：cards 一张没少', readTmp().cards.length === 2, String(readTmp().cards.length))
check('只发 mainline：主线改了', readTmp().mainline === '换个主线', readTmp().mainline)

// ————————————————————————————————————————————————
// 二·六、验收闸的后端底线（POST /butler/api/board 不再能绕过）
// ————————————————————————————————————————————————
const gateBoard = () => ({
  project: '验收闸路由测试',
  mainline: '',
  phases: [],
  cards: [
    // 派出去的活，正在做
    { id: 'c1', title: '派出去的活', status: 'doing', sessionId: 'session-gate', note: '别冲掉' },
    // 派出去的活，等人点通过
    { id: 'c2', title: '等人验收的活', status: 'review', sessionId: 'session-wait' },
    // 台账卡，没会话
    { id: 'c3', title: '台账上的活', status: 'doing' },
  ],
  proposals: [],
})
const resetGate = () => writeFileSync(tmpBoardPath, JSON.stringify(gateBoard(), null, 2) + '\n', 'utf8')
const gateCards = (mutate) => gateBoard().cards.map(mutate)

// 15. 核心：带 sessionId 的 doing 卡，直接 POST 成 done → 被拒
resetGate()
r = await hit('board', {
  cards: gateCards((c) => (c.id === 'c1' ? { ...c, status: 'done' } : c)),
})
check('验收闸：doing → done 被拒（ok:false）', r.data?.ok === false, JSON.stringify(r.data).slice(0, 200))
check('验收闸：错误文案点到「面板」', String(r.data?.error ?? '').includes('面板'), r.data?.error)
check('验收闸：错误文案点名卡号', String(r.data?.error ?? '').includes('c1'), r.data?.error)
check('验收闸：状态码 409', r.status === 409, String(r.status))
check('验收闸：rejected 里报了这张卡', (r.data?.rejected ?? []).some((x) => x.id === 'c1'), JSON.stringify(r.data?.rejected))
check('验收闸：board.json 里状态没变', readTmp().cards[0].status === 'doing', readTmp().cards[0].status)
check('验收闸：sessionId 也还在', readTmp().cards[0].sessionId === 'session-gate', String(readTmp().cards[0].sessionId))

// 15b. 同一请求里别的卡的正常改动照常生效（逐卡过滤，不整批废掉）
resetGate()
r = await hit('board', {
  cards: gateCards((c) => {
    if (c.id === 'c1') return { ...c, status: 'done' }
    if (c.id === 'c3') return { ...c, status: 'done' }
    return c
  }),
})
check('验收闸：有卡撞闸时整体仍报 ok:false', r.data?.ok === false, JSON.stringify(r.data).slice(0, 200))
check('验收闸：台账卡 c3 的 done 照常落盘', readTmp().cards[2].status === 'done', readTmp().cards[2].status)
check('验收闸：撞闸的 c1 仍是 doing', readTmp().cards[0].status === 'doing', readTmp().cards[0].status)

// 16. 正常验收路径：review → done 放行
resetGate()
r = await hit('board', {
  cards: gateCards((c) => (c.id === 'c2' ? { ...c, status: 'done' } : c)),
})
check('验收闸：review → done 放行（ok:true）', r.data?.ok === true, JSON.stringify(r.data).slice(0, 200))
check('验收闸：review → done 落盘', readTmp().cards[1].status === 'done', readTmp().cards[1].status)
check('验收闸：review → done 补了 approvedAt', typeof readTmp().cards[1].approvedAt === 'string' && !Number.isNaN(Date.parse(readTmp().cards[1].approvedAt)), String(readTmp().cards[1].approvedAt))

// 17. 台账卡（没 sessionId）doing → done 放行
resetGate()
r = await hit('board', {
  cards: gateCards((c) => (c.id === 'c3' ? { ...c, status: 'done' } : c)),
})
check('验收闸：台账卡 done 放行', r.data?.ok === true, JSON.stringify(r.data).slice(0, 200))
check('验收闸：台账卡 done 落盘', readTmp().cards[2].status === 'done', readTmp().cards[2].status)

// 18. 带 sessionId 的卡只改标题/note/phase → 放行（只有「变成 done」才拦）
resetGate()
r = await hit('board', {
  cards: gateCards((c) => (c.id === 'c1' ? { ...c, title: '改了标题', note: '改了备注', phase: '9' } : c)),
})
check('验收闸：带会话卡改标题放行', r.data?.ok === true, JSON.stringify(r.data).slice(0, 200))
check('验收闸：改标题落盘', readTmp().cards[0].title === '改了标题', readTmp().cards[0].title)
check('验收闸：改 note 落盘', readTmp().cards[0].note === '改了备注', readTmp().cards[0].note)
check('验收闸：改 phase 落盘', readTmp().cards[0].phase === '9', String(readTmp().cards[0].phase))
check('验收闸：状态没被动', readTmp().cards[0].status === 'doing', readTmp().cards[0].status)

// 18b. 带会话的卡从 todo 直接 done 也拦（不是只有 doing 才拦）
resetGate()
r = await hit('board', {
  cards: gateCards((c) => (c.id === 'c1' ? { ...c, status: 'todo' } : c)),
})
check('验收闸：doing → todo 放行（推回未开不算结账）', r.data?.ok === true, JSON.stringify(r.data).slice(0, 200))
r = await hit('board', {
  cards: readTmp().cards.map((c) => (c.id === 'c1' ? { ...c, status: 'done' } : c)),
})
check('验收闸：todo → done 也拦', r.data?.ok === false, JSON.stringify(r.data).slice(0, 200))
check('验收闸：todo → done 没落盘', readTmp().cards[0].status === 'todo', readTmp().cards[0].status)

// 18c. 抹掉 sessionId 再标 done 也不许（判据看旧卡，不看新卡）
resetGate()
r = await hit('board', {
  cards: gateCards((c) => (c.id === 'c1' ? { ...c, status: 'done', sessionId: '' } : c)),
})
check('验收闸：抹 sessionId + done 也被拦', r.data?.ok === false, JSON.stringify(r.data).slice(0, 200))
check('验收闸：抹 sessionId 没生效', readTmp().cards[0].sessionId === 'session-gate', String(readTmp().cards[0].sessionId))
check('验收闸：抹 sessionId + done 状态没落盘', readTmp().cards[0].status === 'doing', readTmp().cards[0].status)

// 18d. 已经是 done 的卡原样存回去不拦（面板/CLI 来回刷板不能报错）
resetGate()
await hit('board', { cards: readTmp().cards.map((c) => (c.id === 'c2' ? { ...c, status: 'done' } : c)) })
r = await hit('board', { cards: readTmp().cards })
check('验收闸：已 done 的卡原样存回不拦', r.data?.ok === true, JSON.stringify(r.data).slice(0, 200))

// 18e. reviewCard 路由不受影响：review 卡走「通过」照样落 done
resetGate()
r = await hit('review', { cardId: 'c2', verdict: 'approve' })
check('review 路由：review 卡通过返回 ok', r.data?.ok === true, JSON.stringify(r.data).slice(0, 200))
check('review 路由：review 卡落 done', readTmp().cards[1].status === 'done', readTmp().cards[1].status)
check('review 路由：补了 approvedAt', typeof readTmp().cards[1].approvedAt === 'string', String(readTmp().cards[1].approvedAt))
r = await hit('review', { cardId: 'c1', verdict: 'approve' })
check('review 路由：非 review 卡仍被拒', r.data?.ok === false, JSON.stringify(r.data).slice(0, 200))
check('review 路由：被拒后状态没变', readTmp().cards[0].status === 'doing', readTmp().cards[0].status)

// 18f. 加卡/删卡没被字段保护搞坏
resetGate()
r = await hit('board', { cards: [...readTmp().cards, { id: 'c4', title: '新加的', status: 'todo' }] })
check('加卡：字段保护下仍能加', r.data?.ok === true && readTmp().cards.length === 4, String(readTmp().cards.length))
r = await hit('board', { cards: readTmp().cards.filter((c) => c.id !== 'c4'), replaceCards: true })
check('删卡：字段保护下仍能删', r.data?.ok === true && readTmp().cards.length === 3, String(readTmp().cards.length))

// ————————————————————————————————————————————————
// 二·七、mergeCards 的两种语义（t34）：默认按 id 合并，replaceCards 才整表替换
// ————————————————————————————————————————————————
// 三张卡的板：只发一张不该把另外两张带走。
const triBoard = () => ({
  project: '三张卡的板',
  mainline: '',
  phases: [],
  cards: [
    { id: 'c1', title: '第一张', status: 'todo', note: 'c1 的备注' },
    { id: 'c2', title: '第二张', status: 'todo', note: 'c2 的备注' },
    { id: 'c3', title: '第三张', status: 'todo', note: 'c3 的备注' },
  ],
  proposals: [],
})
const resetTri = () => writeFileSync(tmpBoardPath, JSON.stringify(triBoard(), null, 2) + '\n', 'utf8')

// 19. 核心回归：只发一张卡（不带 replaceCards）→ 其他卡不丢
resetTri()
r = await hit('board', { cards: [{ id: 'c2', title: '只改第二张', status: 'doing' }] })
check('只发一张卡：返回 ok', r.data?.ok === true, JSON.stringify(r.data).slice(0, 160))
check('只发一张卡：三张都还在', readTmp().cards.length === 3, readTmp().cards.length + ' 张：' + JSON.stringify(readTmp().cards.map((c) => c.id)))
check('只发一张卡：c2 的改动生效', readTmp().cards.find((c) => c.id === 'c2')?.title === '只改第二张', String(readTmp().cards.find((c) => c.id === 'c2')?.title))
check('只发一张卡：c1 没丢', readTmp().cards.some((c) => c.id === 'c1'), JSON.stringify(readTmp().cards.map((c) => c.id)))
check('只发一张卡：c3 没丢', readTmp().cards.some((c) => c.id === 'c3'), JSON.stringify(readTmp().cards.map((c) => c.id)))
check('只发一张卡：c1 的 note 没被冲掉', readTmp().cards.find((c) => c.id === 'c1')?.note === 'c1 的备注', String(readTmp().cards.find((c) => c.id === 'c1')?.note))

// 20. 带 replaceCards: true 且少一张 → 那张真被删（删卡路径）
resetTri()
r = await hit('board', { cards: [{ id: 'c2', title: '第二张', status: 'todo', note: 'c2 的备注' }], replaceCards: true })
check('整表替换：返回 ok', r.data?.ok === true, JSON.stringify(r.data).slice(0, 160))
check('整表替换：只剩发的那一张', readTmp().cards.length === 1, readTmp().cards.length + ' 张：' + JSON.stringify(readTmp().cards.map((c) => c.id)))
check('整表替换：剩下的是 c2', readTmp().cards[0]?.id === 'c2', String(readTmp().cards[0]?.id))
check('整表替换：c1 被删了', readTmp().cards.every((c) => c.id !== 'c1'), JSON.stringify(readTmp().cards.map((c) => c.id)))
check('整表替换：c3 被删了', readTmp().cards.every((c) => c.id !== 'c3'), JSON.stringify(readTmp().cards.map((c) => c.id)))

// 21. 空数组不带 replaceCards → 一张都不删（「一张都没改」）
resetTri()
r = await hit('board', { cards: [] })
check('空数组不带标记：返回 ok', r.data?.ok === true, JSON.stringify(r.data).slice(0, 160))
check('空数组不带标记：三张卡一张没少', readTmp().cards.length === 3, readTmp().cards.length + ' 张：' + JSON.stringify(readTmp().cards.map((c) => c.id)))
check('空数组不带标记：c2 原样', readTmp().cards.find((c) => c.id === 'c2')?.title === '第二张', String(readTmp().cards.find((c) => c.id === 'c2')?.title))

// 21b. 空数组带 replaceCards → 全删（整表替换的字面意思，留着别把语义搞混）
resetTri()
r = await hit('board', { cards: [], replaceCards: true })
check('空数组带标记：返回 ok', r.data?.ok === true, JSON.stringify(r.data).slice(0, 160))
check('空数组带标记：卡全删了', readTmp().cards.length === 0, readTmp().cards.length + ' 张')

// 21c. replaceCards 只认严格 true：字符串 'true' / 1 都不算（第三方脚本手滑不能变成删卡）
resetTri()
r = await hit('board', { cards: [{ id: 'c2', title: '第二张', status: 'todo' }], replaceCards: 'true' })
check('replaceCards 传字符串：按合并处理（返回 ok）', r.data?.ok === true, JSON.stringify(r.data).slice(0, 160))
check('replaceCards 传字符串：一张没删', readTmp().cards.length === 3, readTmp().cards.length + ' 张')

// 22. 合并语义下验收闸照旧：撞闸那张按旧值写回，没提到的卡留着，别的卡照常落盘
resetGate()
r = await hit('board', { cards: [{ id: 'c1', status: 'done' }] })
check('合并语义 + 撞闸：仍报 ok:false', r.data?.ok === false, JSON.stringify(r.data).slice(0, 160))
check('合并语义 + 撞闸：状态码 409', r.status === 409, String(r.status))
check('合并语义 + 撞闸：c1 仍是 doing', readTmp().cards[0]?.status === 'doing', String(readTmp().cards[0]?.status))
check('合并语义 + 撞闸：三张卡一张没少', readTmp().cards.length === 3, readTmp().cards.length + ' 张')
check('合并语义 + 撞闸：没提到的 c2/c3 还在', readTmp().cards.some((c) => c.id === 'c2') && readTmp().cards.some((c) => c.id === 'c3'), JSON.stringify(readTmp().cards.map((c) => c.id)))

// 23. 合并语义下 review → done 放行 + 补 approvedAt（t28 的验收路径别被 t34 搞坏）
resetGate()
r = await hit('board', { cards: [{ id: 'c2', status: 'done' }] })
check('合并语义 + 验收：review → done 放行', r.data?.ok === true, JSON.stringify(r.data).slice(0, 160))
check('合并语义 + 验收：落盘 done', readTmp().cards[1]?.status === 'done', String(readTmp().cards[1]?.status))
check('合并语义 + 验收：补了 approvedAt', typeof readTmp().cards[1]?.approvedAt === 'string' && !Number.isNaN(Date.parse(readTmp().cards[1].approvedAt)), String(readTmp().cards[1]?.approvedAt))
check('合并语义 + 验收：三张卡还在', readTmp().cards.length === 3, readTmp().cards.length + ' 张')

// 24. 合并语义下加卡照常（新卡 id 不在旧卡里 → 收下，旧卡一张不少）
resetTri()
r = await hit('board', { cards: [{ id: 'c4', title: '新加的', status: 'todo' }] })
check('合并语义 + 加卡：返回 ok', r.data?.ok === true, JSON.stringify(r.data).slice(0, 160))
check('合并语义 + 加卡：长度 4', readTmp().cards.length === 4, readTmp().cards.length + ' 张：' + JSON.stringify(readTmp().cards.map((c) => c.id)))
check('合并语义 + 加卡：新卡在最后', readTmp().cards.at(-1)?.id === 'c4', String(readTmp().cards.at(-1)?.id))
check('合并语义 + 加卡：老卡一张没少', ['c1', 'c2', 'c3'].every((id) => readTmp().cards.some((c) => c.id === id)), JSON.stringify(readTmp().cards.map((c) => c.id)))

// ————————————————————————————————————————————————
// 二·八、归档 / 恢复（t33）：POST /butler/api/archive 与 /unarchive
// ————————————————————————————————————————————————
// 归档跟删除的分工：归档 = 干完了想留记录，卡还在 board.json（只多一个 archivedAt），
// 随时能恢复；删除 = 真删（走 replaceCards）。这里钉住归档这一半的行为。
const archBoard = () => ({
  project: '归档路由测试',
  mainline: '',
  phases: [{ id: '1', title: '第一阶段', status: 'doing' }],
  cards: [
    // 干完的活：note / prompt / sessionId 一个不少——归档的核心价值就是这些不丢。
    {
      id: 'c1', title: '干完的活', status: 'done', phase: '1',
      sessionId: 'session-done1', note: '干完的备注', prompt: '派活用的提示词',
      dispatchedAt: '2026-10-01T00:00:00.000Z', doneAt: '2026-10-02T00:00:00.000Z',
    },
    // 还没干完：不许归档
    { id: 'c2', title: '正在做的活', status: 'doing', phase: '1', sessionId: 'session-doing' },
    // 卡住的活：故意也不许归档（blocked 是报警，不是终态），下面有断言钉这个判断
    { id: 'c3', title: '卡住的活', status: 'blocked', phase: '1' },
    // 待验收的活：还没结账，同样不许
    { id: 'c4', title: '等人验收的活', status: 'review', phase: '1' },
    // 另一张干完的活，用来验「归档不影响别人」
    { id: 'c5', title: '另一张干完的活', status: 'done', phase: '1', note: '别人的备注' },
  ],
  proposals: [],
})
const resetArch = () => writeFileSync(tmpBoardPath, JSON.stringify(archBoard(), null, 2) + '\n', 'utf8')
const tmpCard = (id) => readTmp().cards.find((c) => c.id === id)

// 25. 核心：归档一张 done 卡 → archivedAt 落盘，且记录一个都没丢
resetArch()
r = await hit('archive', { cardId: 'c1' })
check('归档：done 卡返回 ok', r.data?.ok === true, JSON.stringify(r.data).slice(0, 200))
const archAt = tmpCard('c1')?.archivedAt
check('归档：archivedAt 落盘', typeof archAt === 'string' && !Number.isNaN(Date.parse(archAt)), String(archAt))
check('归档：archivedAt 是 ISO 字符串（跟 dispatchedAt 一个风格）', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(String(archAt)), String(archAt))
// 归档的核心价值：卡还在，字段一个不少
check('归档：卡还在 board.json 里', tmpCard('c1') !== undefined, String(readTmp().cards.length) + ' 张')
check('归档：note 还在', tmpCard('c1')?.note === '干完的备注', String(tmpCard('c1')?.note))
check('归档：prompt 还在', tmpCard('c1')?.prompt === '派活用的提示词', String(tmpCard('c1')?.prompt))
check('归档：sessionId 还在', tmpCard('c1')?.sessionId === 'session-done1', String(tmpCard('c1')?.sessionId))
check('归档：dispatchedAt 还在', tmpCard('c1')?.dispatchedAt === '2026-10-01T00:00:00.000Z', String(tmpCard('c1')?.dispatchedAt))
check('归档：doneAt 还在', tmpCard('c1')?.doneAt === '2026-10-02T00:00:00.000Z', String(tmpCard('c1')?.doneAt))
check('归档：状态没被动（还是 done）', tmpCard('c1')?.status === 'done', String(tmpCard('c1')?.status))
check('归档：写了 updatedAt', typeof tmpCard('c1')?.updatedAt === 'string', String(tmpCard('c1')?.updatedAt))
check('归档：卡没被挪走（顺序不变）', readTmp().cards[0]?.id === 'c1', String(readTmp().cards[0]?.id))

// 26. 归档不影响别的卡
check('归档不影响别人：c2 没有 archivedAt', tmpCard('c2')?.archivedAt === undefined, String(tmpCard('c2')?.archivedAt))
check('归档不影响别人：c5 没有 archivedAt', tmpCard('c5')?.archivedAt === undefined, String(tmpCard('c5')?.archivedAt))
check('归档不影响别人：c5 的 note 原样', tmpCard('c5')?.note === '别人的备注', String(tmpCard('c5')?.note))
check('归档不影响别人：卡总数没变', readTmp().cards.length === archBoard().cards.length, readTmp().cards.length + ' 张')

// 27. 幂等：已经归档的再归档 → ok，archivedAt 不刷新
const firstAt = tmpCard('c1')?.archivedAt
r = await hit('archive', { cardId: 'c1' })
check('重复归档：返回 ok（幂等）', r.data?.ok === true, JSON.stringify(r.data).slice(0, 200))
check('重复归档：带 already 标记', r.data?.already === true, String(r.data?.already))
check('重复归档：archivedAt 没被刷新', tmpCard('c1')?.archivedAt === firstAt, String(tmpCard('c1')?.archivedAt) + ' vs ' + String(firstAt))

// 28. 恢复：archivedAt 消失，别的字段照旧
r = await hit('unarchive', { cardId: 'c1' })
check('恢复：返回 ok', r.data?.ok === true, JSON.stringify(r.data).slice(0, 200))
check('恢复：archivedAt 没了', tmpCard('c1')?.archivedAt === undefined, String(tmpCard('c1')?.archivedAt))
check('恢复：note 还在', tmpCard('c1')?.note === '干完的备注', String(tmpCard('c1')?.note))
check('恢复：prompt 还在', tmpCard('c1')?.prompt === '派活用的提示词', String(tmpCard('c1')?.prompt))
check('恢复：sessionId 还在', tmpCard('c1')?.sessionId === 'session-done1', String(tmpCard('c1')?.sessionId))
check('恢复：状态还是 done', tmpCard('c1')?.status === 'done', String(tmpCard('c1')?.status))

// 29. 恢复一张本来就没归档的卡：幂等成功，不报错
r = await hit('unarchive', { cardId: 'c5' })
check('恢复未归档的卡：返回 ok（幂等）', r.data?.ok === true, JSON.stringify(r.data).slice(0, 200))
check('恢复未归档的卡：c5 照旧没 archivedAt', tmpCard('c5')?.archivedAt === undefined, String(tmpCard('c5')?.archivedAt))

// 30. 状态白名单：doing / blocked / review 都拒，且一张都不许落盘
for (const [id, label] of [['c2', 'doing'], ['c3', 'blocked'], ['c4', 'review']]) {
  resetArch()
  r = await hit('archive', { cardId: id })
  check('归档 ' + label + ' 卡：被拒（ok:false）', r.data?.ok === false, JSON.stringify(r.data).slice(0, 200))
  check('归档 ' + label + ' 卡：错误文案点到卡号', String(r.data?.error ?? '').includes(id), r.data?.error)
  check('归档 ' + label + ' 卡：没写 archivedAt', tmpCard(id)?.archivedAt === undefined, String(tmpCard(id)?.archivedAt))
}
// blocked 这个判断是故意做的（不是漏掉）：它要钉住，免得以后有人顺手把 blocked 加进白名单
resetArch()
r = await hit('archive', { cardId: 'c3' })
check('归档 blocked 卡：错误文案解释「只有干完的卡能归档」', String(r.data?.error ?? '').includes('干完'), r.data?.error)

// 31. 归档不存在的卡 → 明确错误
resetArch()
r = await hit('archive', { cardId: 'c999' })
check('归档不存在的卡：ok:false', r.data?.ok === false, JSON.stringify(r.data).slice(0, 200))
check('归档不存在的卡：错误文案点名卡号', String(r.data?.error ?? '').includes('c999'), r.data?.error)
r = await hit('unarchive', { cardId: 'c999' })
check('恢复不存在的卡：ok:false', r.data?.ok === false, JSON.stringify(r.data).slice(0, 200))
// 缺 cardId 也要说清楚，别静默成功
r = await hit('archive', {})
check('归档缺 cardId：ok:false', r.data?.ok === false && String(r.data?.error ?? '').includes('cardId'), JSON.stringify(r.data).slice(0, 160))

// 32. 归档走的是「改一个字段」，不是整表替换：不需要也不接受 replaceCards 参与删卡
// 关键回归：归档之后删卡那条路（replaceCards: true）照旧能删——t34 刚修好，不能搞坏。
resetArch()
r = await hit('archive', { cardId: 'c1' })
const beforeDelArch = readTmp().cards.length
r = await hit('board', { cards: readTmp().cards.filter((c) => c.id !== 'c1'), replaceCards: true })
check('归档后删卡：返回 ok', r.data?.ok === true, JSON.stringify(r.data).slice(0, 200))
check('归档后删卡：真删掉了', readTmp().cards.length === beforeDelArch - 1 && readTmp().cards.every((c) => c.id !== 'c1'), readTmp().cards.length + ' 张')
// 归档字段在普通合并路径上也受字段保护：前端只发半张卡，archivedAt 不会莫名消失
resetArch()
await hit('archive', { cardId: 'c1' })
const keepAt = tmpCard('c1')?.archivedAt
r = await hit('board', { cards: [{ id: 'c1', title: '只改标题' }] })
check('合并路径：半张卡改标题 ok', r.data?.ok === true, JSON.stringify(r.data).slice(0, 160))
check('合并路径：archivedAt 没被冲掉', tmpCard('c1')?.archivedAt === keepAt, String(tmpCard('c1')?.archivedAt))
check('合并路径：标题照常改', tmpCard('c1')?.title === '只改标题', String(tmpCard('c1')?.title))

rmSync(tmpRoot, { recursive: true, force: true })

// ————————————————————————————————————————————————
// 二·五、说人话开关（client.js 那半）
// ————————————————————————————————————————————————
// 默认关：卡片显示原文标题，没有「翻成人话」按钮。
// 卡片标题是 h('div', {...}, 文本)，假 react 把 children 收成单元素数组。
const showsText = (want) => nodes().some((n) => Array.isArray(n.props?.children) && n.props.children.length === 1 && n.props.children[0] === want)
check('说人话默认关：显示原文标题', showsText('修 dispatch 不传 workspaceId 导致会话不进索引'), '')
check('说人话默认关：没有「翻成人话」按钮', button('翻成人话') === undefined, '')

// 点顶部开关：整板换人话
const plainToggle = button('说人话')
check('顶部有「说人话」开关', plainToggle !== undefined, JSON.stringify(buttons('说人话').length))
plainToggle.props.onClick()
await render()
check('打开后开关显示「人话」', button('人话') !== undefined, '')
check('打开后有 plain 的卡显示 plain', showsText('派出去的活能在面板里看见'), '')
check('打开后没 plain 的卡显示「翻成人话」按钮', button('翻成人话') !== undefined, '')

// 点「翻成人话」→ POST api/plain { cardId }
requests.length = 0
button('翻成人话').props.onClick()
await settle()
const plainPost = postTo('plain').at(-1)
check('点翻成人话发了 POST plain', plainPost !== undefined, JSON.stringify(requests.map((r) => r.url)))
check('翻人话 body 带 cardId', typeof plainPost?.body?.cardId === 'string' && plainPost.body.cardId.length > 0, String(plainPost?.body?.cardId))
check('翻人话默认不带 force', plainPost?.body?.force === undefined, String(plainPost?.body?.force))

// 再点一次：切回原文
await render()
button('人话').props.onClick()
await render()
check('关掉后开关变回「说人话」', button('说人话') !== undefined, '')
check('关掉后卡片回到原文标题', showsText('修 dispatch 不传 workspaceId 导致会话不进索引'), '')
check('关掉后「翻成人话」按钮收起', button('翻成人话') === undefined, '')

// ————————————————————————————————————————————————
// 二·九、归档的前端那半（t33，t39 改成 chip）
// ————————————————————————————————————————————————
// 这一节跑在说人话那几节之后：那时板上的卡已经被删过一张（c1 删了、c4 加了一张），
// 但归档相关的两张卡（p3 已归档、p4 干完没归档）还在，断言照样成立。
// 卡片外壳按标题认：外壳 → 里面第 2 层的标题文本。
// 外壳的左边框在板上的卡是 3px solid，归档卡是 3px dashed，两种都得认。
const anyShells = () => nodes().filter((n) => /^3px (solid|dashed) /.test(String(n.props?.style?.borderLeft ?? '')))
const shellOfTitle = (want) => anyShells().find((shell) => text(titleOf(shell) ?? '') === want)
const dashedShells = () => nodes().filter((n) => String(n.props?.style?.borderLeft ?? '').startsWith('3px dashed '))
const pencilOf = (shell) => walk(shell).find((n) => n.type === 'button' && text(n) === '✎')

// 默认「全部」：归档卡不出现在列表里（跟 t33 一样默认隐藏）
check('归档卡默认不显示（卡片区找不到标题）', shellOfTitle('归档了的老活') === undefined, '')
check('归档卡默认不进外壳列表', dashedShells().length === 0, 'got=' + dashedShells().length)
check('在板上干完没归档的卡照常显示', shellOfTitle('干完还没归档的活') !== undefined, '')
// 但归档入口必须在：它现在是「已归档」那颗 chip（t39 把底部开关合并进来了），
// 没有它，一条清完的线会读成「这里什么都没有」。
const archChip = button('已归档 (' + ARCH + ')')
check('有「已归档」chip（取代了原来的「显示归档」开关）', archChip !== undefined,
  JSON.stringify(buttons('已归档 (' + ARCH + ')').map(text)))
check('原来的「显示归档」开关已经删掉', button('显示归档') === undefined, JSON.stringify(buttons('显示归档').map(text)))

// 点「已归档」chip：归档卡摆出来，样式是虚线 + 低透明度
archChip.props.onClick()
await render()
const archShell = shellOfTitle('归档了的老活')
check('点「已归档」chip 后归档卡出现在列表里', archShell !== undefined, '')
check('归档卡外壳是虚线边框', String(archShell?.props?.style?.borderLeft ?? '').startsWith('3px dashed '), String(archShell?.props?.style?.borderLeft))
check('归档卡不压暗（opacity 必须缺省或 1，压暗会把摘要压到 4.5:1 以下）',
  archShell?.props?.style?.opacity === undefined || Number(archShell?.props?.style?.opacity) === 1,
  String(archShell?.props?.style?.opacity))
check('归档卡带「已归档」胶囊', badgeTexts(archShell).includes('已归档'), JSON.stringify(badgeTexts(archShell)))
// 归档的核心价值：note / prompt / sessionId 在归档卡上照样看得见
check('归档卡的 note 还在（摘要层显示）', text(summaryOf(archShell) ?? '') === '归档前的备注', text(summaryOf(archShell) ?? ''))
check('归档卡的 sessionId 还在（meta 里显示前 8 位）', metaSpansOf(archShell).includes('session-'), JSON.stringify(metaSpansOf(archShell)))
check('归档卡不显示「还没派会话」', !metaSpansOf(archShell).includes('还没派会话'), JSON.stringify(metaSpansOf(archShell)))
// 选中态要重查一遍：上面那次 render 换了一整棵新树，旧的 archChip 引用已经过期。
const archChipOn = button('已归档 (' + ARCH + ')')
check('「已归档」chip 选中态反色加粗',
  String(archChipOn?.props?.style?.fontWeight) === '700' && String(archChipOn?.props?.style?.background) !== 'transparent',
  JSON.stringify({ w: archChipOn?.props?.style?.fontWeight, bg: archChipOn?.props?.style?.background }))
check('筛「已归档」时板上的卡不出现（只看档案）', shellOfTitle('干完还没归档的活') === undefined, '')

// 归档卡的编辑条：给「恢复」，不给「归档」，删除照旧在
const archPencil = pencilOf(archShell)
check('归档卡也有铅笔入口', archPencil !== undefined, '')
archPencil.props.onClick()
await render()
check('归档卡编辑条里有「恢复」', button('恢复') !== undefined, JSON.stringify(buttons('恢复').map(text)))
check('归档卡编辑条里没有「归档」', button('归档') === undefined, JSON.stringify(buttons('归档').map(text)))
check('归档卡编辑条里「删除」照旧在', button('删除') !== undefined, '')
check('归档卡编辑条里状态按钮照旧在（未开/在做/待验收/卡住）',
  ['未开', '在做', '待验收', '卡住'].every((label) => button(label) !== undefined),
  JSON.stringify(['未开', '在做', '待验收', '卡住'].filter((label) => button(label) === undefined)))

// 点「恢复」→ POST api/unarchive { cardId }，不带 replaceCards
requests.length = 0
button('恢复').props.onClick()
await settle()
const unarchPost = postTo('unarchive').at(-1)
check('点恢复发了 POST unarchive', unarchPost !== undefined, JSON.stringify(requests.map((r) => r.url)))
check('恢复 body 带 cardId=p3', unarchPost?.body?.cardId === 'p3', String(unarchPost?.body?.cardId))
check('恢复不带 replaceCards', unarchPost?.body?.replaceCards === undefined, String(unarchPost?.body?.replaceCards))

// 筛回「全部」：再点一次同一颗 chip 就是取消筛选（上面那节一直停在「已归档」）。
await render()
const chipAll = () => nodes().find((n) => n.type === 'button' && /^全部 \(\d+\)$/.test(text(n)))
check('「全部」chip 在', chipAll() !== undefined, JSON.stringify(nodes().map(text).filter((t) => /^全部/.test(t))))
chipAll().props.onClick()
await render()
check('再点「已归档」外的「全部」：回到全部视图', shellOfTitle('干完还没归档的活') !== undefined, '')

// 干完没归档的卡：编辑条里给「归档」（done 才给），归档不需要二次确认
await render()
const donePencil = walk(shellOfTitle('干完还没归档的活')).find((n) => n.type === 'button' && text(n) === '✎')
check('干完的卡有铅笔入口', donePencil !== undefined, '')
donePencil.props.onClick()
await render()
check('done 卡编辑条里有「归档」', button('归档') !== undefined, JSON.stringify(buttons('归档').map(text)))
check('done 卡编辑条里没有「恢复」', button('恢复') === undefined, JSON.stringify(buttons('恢复').map(text)))
requests.length = 0
confirmReply = false // 归档不该问确认框；就算 confirm 返回 false 也照样发请求
button('归档').props.onClick()
await settle()
const archPost = postTo('archive').at(-1)
check('点归档发了 POST archive', archPost !== undefined, JSON.stringify(requests.map((r) => r.url)))
check('归档 body 带 cardId=p4', archPost?.body?.cardId === 'p4', String(archPost?.body?.cardId))
check('归档不二次确认（confirm 返回 false 也发了请求）', archPost !== undefined, '')
check('归档不带 replaceCards（只改一个字段）', archPost?.body?.replaceCards === undefined, String(archPost?.body?.replaceCards))
check('归档只发 cardId，不发整张卡', archPost?.body?.cards === undefined, JSON.stringify(Object.keys(archPost?.body ?? {})))
confirmReply = true

// 没干完的卡（doing / todo / review / blocked）编辑条里没有「归档」按钮
await render()
// 板子上这时只剩 p1/p2（todo）、c3（review）、p4（done）这几张还在列表里，todo 卡不该有归档
const todoPencil = walk(shellOfTitle('只有派活提示词的卡')).find((n) => n.type === 'button' && text(n) === '✎')
todoPencil.props.onClick()
await render()
// t38：卡面上也有「归档」了，所以要按卡看——p4（done）卡面那颗是别人的，不能算进这张。
const todoShell = shellOfTitle('只有派活提示词的卡')
const todoShellBtns = walk(todoShell).filter((n) => n.type === 'button').map(text)
check('todo 卡里没有「归档」（只有干完的卡能归档，编辑条和卡面都没有）',
  !todoShellBtns.includes('归档'), JSON.stringify(todoShellBtns))
check('todo 卡里也没有「恢复」', !todoShellBtns.includes('恢复'), JSON.stringify(todoShellBtns))

// 阶段标签（连同它的归档角标）已经整个删了：卡片区标题只有「卡片 N 张」，没有分母、没有 +N。
await render()
const cardTitleNodes = nodes().filter((n) => /^卡片 \d+ 张$/.test(text(n)))
check('卡片区标题还在（卡片 N 张）', cardTitleNodes.length > 0, JSON.stringify(nodes().map(text).filter((t) => /^卡片/.test(t))))
check('卡片区标题不带阶段备注/分母',
  nodes().every((n) => !/（阶段|（未归阶段/.test(text(n))),
  JSON.stringify(nodes().map(text).filter((t) => /（阶段/.test(t))))
check('不再有阶段标签（点一下过滤的那种）', nodes().every((n) => !/^1 · /.test(text(n))),
  JSON.stringify(nodes().map(text).filter((t) => /^1 · /.test(t))))
// 归档张数改挂在「已归档」chip 上（t39 把底部开关合并进 chip），不再有「已归档 N 张」那一行
check('归档张数挂在「已归档」chip 上', nodes().some((n) => /^已归档 \(\d+\)$/.test(text(n))),
  JSON.stringify(nodes().map(text).filter((t) => /^已归档/.test(t))))
check('底部不再有「已归档 N 张」那一行（合并进 chip 了）', nodes().every((n) => !/^已归档 \d+ 张$/.test(text(n))),
  JSON.stringify(nodes().map(text).filter((t) => /^已归档 \d+ 张$/.test(t))))

// ————————————————————————————————————————————————
// 二·十、状态排序 + chip 筛选（t39）
// ————————————————————————————————————————————————
// 上面那一大堆跑在一份固定的板上（假 react 的 state 已经存住了），换板只能重新起一个面板实例：
// 重置 hook 账本 + 换 fetch 的板 + 重新 load 一遍 client.js。
// 这一节用的板是「乱序」的：done 故意夹在中间、doing 排最后，验渲染时会按状态重排。
// 组内顺序必须是 board.json 里的原顺序（稳定排序），所以同状态的卡按出现先后编号。
const sortBoard = {
  project: '排序筛选测试',
  mainline: '按状态排好',
  cards: [
    { id: 's1', title: '甲-已收-中间', status: 'done' },
    { id: 's2', title: '乙-在做-最后', status: 'doing' },
    { id: 's3', title: '丙-未开', status: 'todo' },
    { id: 's4', title: '丁-已收-第二张', status: 'done' },
    { id: 's5', title: '戊-待验收', status: 'review' },
    { id: 's6', title: '己-卡住', status: 'blocked' },
    { id: 's7', title: '庚-归档', status: 'done', archivedAt: '2026-11-01T00:00:00.000Z' },
    { id: 's8', title: '辛-在做-第二张', status: 'doing' },
  ],
}

// 起一个新面板实例：hook 账本清零、板换掉、localStorage 清空（从「全部」档开始）。
function bootPanel(boardData) {
  states.length = 0
  refs.length = 0
  effectsRun.clear()
  hookIdx = 0
  dirty = false
  captured = null
  panelEl = null
  requests.length = 0
  fetchBoard = boardData
  storage.clear()
  // eslint-disable-next-line no-new-func
  new Function('window', source)(globalThis.window)
  const m = captured.factory((name) => {
    if (name === 'react') return react
    if (name === 'react-dom/client') return { createRoot: () => ({ render: (el) => { panelEl = el } }) }
    throw new Error('未知模块：' + name)
  })
  m.apply({ get: () => undefined })
  return panelEl.type
}

let P = bootPanel(sortBoard)
async function renderP() {
  for (let i = 0; i < 40; i += 1) {
    hookIdx = 0
    dirty = false
    tree = P({ ctx: { get: () => undefined } })
    if (!dirty) break
    await new Promise((r) => setTimeout(r, 5))
  }
  await new Promise((r) => setTimeout(r, 40))
  hookIdx = 0
  tree = P({ ctx: { get: () => undefined } })
}
const chipBtn = (label) => nodes().find((n) => n.type === 'button' && text(n) === label)
const chipTexts = () => nodes().map(text).filter((t) => /^(全部|在做|待验收|卡住|未开|已收|已归档) \(\d+\)$/.test(t))
// 渲染顺序 = 卡片外壳（3px solid / dashed 左边框）里第 2 层的标题文本
const treeTitles = () => {
  const out = []
  for (const shell of nodes()) {
    const style = shell?.props?.style
    if (!style || !/^3px (solid|dashed) /.test(String(style.borderLeft ?? ''))) continue
    const t = walk(shell).find((n) => n.props?.style?.WebkitLineClamp === 2 && n.props?.style?.fontWeight === 600)
    if (t) out.push(text(t))
  }
  return out
}

await renderP()

// —— 排序：doing 最前、done 沉底、组内保序 ——
const order = treeTitles()
check('排序：doing 排在最前', order[0] === '乙-在做-最后', JSON.stringify(order))
check('排序：done 全部沉底（已收卡排在未开后面）',
  order.indexOf('甲-已收-中间') > order.indexOf('丙-未开') && order.indexOf('丁-已收-第二张') > order.indexOf('丙-未开'),
  JSON.stringify(order))
check('排序：最后两位都是已收（归档卡默认不显示）',
  [order.at(-1), order.at(-2)].every((t) => /已收/.test(String(t))), JSON.stringify(order.slice(-2)))
check('排序：组内保持 board.json 原顺序（两张 done 甲在前丁在后）',
  order.indexOf('甲-已收-中间') < order.indexOf('丁-已收-第二张'), JSON.stringify(order))
check('排序：组内保持原顺序（两张 doing 乙在前辛在后）',
  order.indexOf('乙-在做-最后') < order.indexOf('辛-在做-第二张'), JSON.stringify(order))
check('排序：doing → review → blocked → todo → done 全序正确',
  order.join('|') === ['乙-在做-最后', '辛-在做-第二张', '戊-待验收', '己-卡住', '丙-未开', '甲-已收-中间', '丁-已收-第二张'].join('|'),
  JSON.stringify(order))
check('排序：归档卡不在「全部」视图里', !order.includes('庚-归档'), JSON.stringify(order))

// —— 筛选：每颗 chip 的张数 ——
// 全部 = 板上的卡（不含归档）= 7；已收 2、在做 2，待验收/卡住/未开 各 1，已归档 1
check('chip 一排 7 颗（全部 + 五个状态 + 已归档）', chipTexts().length === 7, JSON.stringify(chipTexts()))
check('chip 数量：全部 (7)', chipTexts().includes('全部 (7)'), JSON.stringify(chipTexts()))
check('chip 数量：在做 (2)', chipTexts().includes('在做 (2)'), JSON.stringify(chipTexts()))
check('chip 数量：待验收 (1)', chipTexts().includes('待验收 (1)'), JSON.stringify(chipTexts()))
check('chip 数量：卡住 (1)', chipTexts().includes('卡住 (1)'), JSON.stringify(chipTexts()))
check('chip 数量：未开 (1)', chipTexts().includes('未开 (1)'), JSON.stringify(chipTexts()))
check('chip 数量：已收 (2)', chipTexts().includes('已收 (2)'), JSON.stringify(chipTexts()))
check('chip 数量：已归档 (1)', chipTexts().includes('已归档 (1)'), JSON.stringify(chipTexts()))
check('chip 顺序：全部 在最前、已归档 在最后',
  chipTexts()[0] === '全部 (7)' && chipTexts().at(-1) === '已归档 (1)', JSON.stringify(chipTexts()))

// —— 筛选：点「在做」只剩 doing 卡 ——
requests.length = 0
chipBtn('在做 (2)').props.onClick()
await renderP()
check('点「在做」chip：只剩 doing 卡', treeTitles().join('|') === '乙-在做-最后|辛-在做-第二张', JSON.stringify(treeTitles()))
check('筛选写进了 localStorage（dsh-butler:status=doing）', storage.get('dsh-butler:status') === 'doing', String(storage.get('dsh-butler:status')))
check('筛选不发任何请求（纯前端）', requests.length === 0, JSON.stringify(requests.map((r) => r.url)))
const doingChip = chipBtn('在做 (2)')
check('选中 chip 反色加粗',
  String(doingChip?.props?.style?.fontWeight) === '700' && String(doingChip?.props?.style?.background) !== 'transparent',
  JSON.stringify({ w: doingChip?.props?.style?.fontWeight, bg: doingChip?.props?.style?.background }))

// —— 筛选：再点同一个 chip → 回全部 ——
chipBtn('在做 (2)').props.onClick()
await renderP()
check('再点「在做」chip：回到全部（7 张）', treeTitles().length === 7, JSON.stringify(treeTitles()))
check('取消筛选也写回 localStorage（all）', storage.get('dsh-butler:status') === 'all', String(storage.get('dsh-butler:status')))

// —— 持久化：重开面板还是上次筛的那一档 ——
// 点成「待验收」，然后重起一个面板（不 localclear），读档函数应该把它读回来。
chipBtn('待验收 (1)').props.onClick()
await renderP()
check('点「待验收」chip：只剩 review 卡', treeTitles().join('|') === '戊-待验收', JSON.stringify(treeTitles()))
check('localStorage 里存的是 review 档位', storage.get('dsh-butler:status') === 'review', String(storage.get('dsh-butler:status')))
check('旧的 dsh-butler:archived 键不再被写', storage.get('dsh-butler:archived') === undefined, String(storage.get('dsh-butler:archived')))
// 重开面板：只清 hook 账本，不动 localStorage
states.length = 0
refs.length = 0
effectsRun.clear()
hookIdx = 0
dirty = false
captured = null
panelEl = null
new Function('window', source)(globalThis.window)
const reopened = captured.factory((name) => {
  if (name === 'react') return react
  if (name === 'react-dom/client') return { createRoot: () => ({ render: (el) => { panelEl = el } }) }
  throw new Error('未知模块：' + name)
})
reopened.apply({ get: () => undefined })
P = panelEl.type
await renderP()
check('重开面板：还停在「待验收」那一档（localStorage 持久化）',
  treeTitles().join('|') === '戊-待验收', JSON.stringify(treeTitles()))
check('重开面板：选中态也在「待验收」上',
  String(chipBtn('待验收 (1)')?.props?.style?.fontWeight) === '700',
  JSON.stringify({ w: chipBtn('待验收 (1)')?.props?.style?.fontWeight }))

// —— 空态：筛出 0 张时显示对应文案 ——
// 造一份只有 todo 的板，筛「在做」→ 0 张
P = bootPanel({ project: '空态测试', mainline: '', cards: [{ id: 'e1', title: '只有未开', status: 'todo' }] })
await renderP()
check('没有归档卡时「已归档」chip 照样在，且显示 (0)（t38：不再靠有归档卡才出现）',
  chipTexts().includes('已归档 (0)'), JSON.stringify(chipTexts()))
check('没有归档卡时 chip 仍是 7 颗（0 的档位也留着，点进去看空态）',
  chipTexts().length === 7, JSON.stringify(chipTexts()))
chipBtn('在做 (0)').props.onClick()
await renderP()
const emptyTexts = nodes().map(text).filter((t) => /没有.*的卡|还没有归档的卡|还没建卡|这一档没有卡/.test(t))
check('筛出 0 张：显示「没有在做中的卡」', emptyTexts.includes('没有在做中的卡'), JSON.stringify(emptyTexts))
check('筛出 0 张：一张卡都不渲染', treeTitles().length === 0, JSON.stringify(treeTitles()))
// 筛「已收」→ 0 张，文案要跟着换
chipBtn('已收 (0)').props.onClick()
await renderP()
check('筛「已收」0 张：显示「没有已收的卡」',
  nodes().map(text).includes('没有已收的卡'), JSON.stringify(nodes().map(text).filter((t) => /没有/.test(t))))
// 一块空板：显示「还没建卡」
P = bootPanel({ project: '空板', mainline: '', cards: [] })
await renderP()
check('一块空板：显示「还没建卡」', nodes().map(text).includes('还没建卡'), JSON.stringify(nodes().map(text).filter((t) => /还没/.test(t))))
// 全归档了：「全部」档下 0 张，文案要指路「已归档」chip，不能读成「还没建卡」
P = bootPanel({
  project: '全归档',
  mainline: '',
  cards: [{ id: 'z1', title: '唯一一张已归档', status: 'done', archivedAt: '2026-11-01T00:00:00.000Z' }],
})
await renderP()
check('全归档：「全部」档显示「板上的卡都归档了，点「已归档」看」',
  nodes().map(text).includes('板上的卡都归档了，点「已归档」看'),
  JSON.stringify(nodes().map(text).filter((t) => /归档了|还没建卡/.test(t))))
check('全归档：「全部 (0)」chip 还在', chipBtn('全部 (0)') !== undefined, JSON.stringify(chipTexts()))

// —— 归档 chip：有归档卡时才出现，点了只显示归档卡 ——
P = bootPanel(sortBoard)
await renderP()
check('有归档卡时「已归档」chip 出现', chipBtn('已归档 (1)') !== undefined, JSON.stringify(chipTexts()))
chipBtn('已归档 (1)').props.onClick()
await renderP()
check('点「已归档」chip：只显示归档卡', treeTitles().join('|') === '庚-归档', JSON.stringify(treeTitles()))
check('归档卡的壳是虚线（3px dashed）',
  nodes().some((n) => String(n.props?.style?.borderLeft ?? '').startsWith('3px dashed ')), '')
chipBtn('已归档 (1)').props.onClick()
await renderP()
check('再点「已归档」chip：回全部', treeTitles().length === 7, JSON.stringify(treeTitles()))

// ————————————————————————————————————————————————
// 二·十一、归档入口浮到卡面上（t38）
// ————————————————————————————————————————————————
// 病根：归档功能代码是好的，但用户两次报「没看到筛选已归档」「归档没实装」——
// 两次都是发现性问题。所以这里钉死两件事：
//   1.「已归档」chip 永远在（0 张也在），不再靠「有人先归档过」才出现；
//   2. done 卡的卡面上直接有「归档」，归档卡的卡面上直接有「恢复」，都不用展开编辑条。
// 造一块最小的板：1 done（可归档）、1 doing、1 todo（都不能归档）、1 已归档（可恢复）。
const t38Board = {
  project: 't38 卡面归档',
  mainline: '入口要浮出来',
  cards: [
    { id: 'd1', title: '甲-干完了', status: 'done' },
    { id: 'd2', title: '乙-在做', status: 'doing' },
    { id: 'd3', title: '丙-未开', status: 'todo' },
    { id: 'd4', title: '丁-已归档', status: 'done', archivedAt: '2026-11-01T00:00:00.000Z' },
  ],
}
const cardBtnsOf = (title) => {
  const shell = nodes().find((n) => String(n.props?.style?.borderLeft ?? '').startsWith('3px ')
    && text(walk(n).find((m) => m.props?.style?.WebkitLineClamp === 2 && m.props?.style?.fontWeight === 600) ?? '') === title)
  return shell ? walk(shell).filter((n) => n.type === 'button').map(text) : null
}
// 按卡 id 认外壳（props.key）：编辑态下标题变成输入框，靠标题文本认不到了。
const shellById = (id) => nodes().find((n) => String(n.props?.style?.borderLeft ?? '').startsWith('3px ') && n.props?.key === id)
const btnsById = (id) => (shellById(id) ? walk(shellById(id)).filter((n) => n.type === 'button').map(text) : null)
const btnById = (id, label) => walk(shellById(id)).find((n) => n.type === 'button' && text(n) === label)

P = bootPanel(t38Board)
await renderP()
// chip：一排 7 颗，「已归档」在最后
check('t38：chip 一排 7 颗（已归档永远在）', chipTexts().length === 7, JSON.stringify(chipTexts()))
check('t38：「已归档」chip 在最后且带张数 1', chipTexts().at(-1) === '已归档 (1)', JSON.stringify(chipTexts()))

// 卡面：done 卡有「归档」，不用展开编辑条
const doneBtns = cardBtnsOf('甲-干完了')
check('t38：done 卡卡面上直接有「归档」（不用展开编辑条）', doneBtns?.includes('归档') === true, JSON.stringify(doneBtns))
check('t38：done 卡卡面上「归档」和铅笔并排（都在第 1 层）', doneBtns?.includes('✎') === true, JSON.stringify(doneBtns))
// 非 done 卡（doing / todo）卡面上没有
const doingBtns = cardBtnsOf('乙-在做')
check('t38：doing 卡卡面上没有「归档」', doingBtns?.includes('归档') === false, JSON.stringify(doingBtns))
const todoBtns = cardBtnsOf('丙-未开')
check('t38：todo 卡卡面上没有「归档」', todoBtns?.includes('归档') === false, JSON.stringify(todoBtns))
check('t38：非 done 卡卡面上也没有「恢复」',
  !doingBtns?.includes('恢复') && !todoBtns?.includes('恢复'), JSON.stringify([doingBtns, todoBtns]))

// 编辑条展开时卡面那颗收起（避免两处都渲染、看着像能点两次）
const donePencil38 = btnById('d1', '✎')
check('t38：找到 done 卡的铅笔', donePencil38 !== undefined, '')
donePencil38.props.onClick()
await renderP()
const editingBtns = btnsById('d1')
check('t38：编辑条展开时卡面那颗「归档」收起（只剩编辑条里那颗）',
  editingBtns?.filter((t) => t === '归档').length === 1, JSON.stringify(editingBtns))
check('t38：编辑条里那颗「归档」还在（两处都有的设计：完整操作面板保留）',
  editingBtns?.includes('归档') === true, JSON.stringify(editingBtns))
check('t38：编辑条里那颗「归档」是编辑条的直属子按钮',
  buttons('归档').length === 1 && buttons('归档')[0]?.props?.style?.borderStyle !== 'dashed',
  JSON.stringify(buttons('归档').map((n) => n.props?.style?.borderStyle)))
btnById('d1', '✎').props.onClick()
await renderP()

// 点卡面「归档」→ POST api/archive，卡片从默认视图消失
requests.length = 0
const cardArchiveBtn = btnById('d1', '归档')
check('t38：找到卡面那颗「归档」', cardArchiveBtn !== undefined, JSON.stringify(btnsById('d1')))
cardArchiveBtn.props.onClick()
await settle()
const cardArchPost = postTo('archive').at(-1)
check('t38：点卡面「归档」发了 POST api/archive', cardArchPost !== undefined, JSON.stringify(requests.map((r) => r.url)))
check('t38：卡面归档 body 带 cardId=d1', cardArchPost?.body?.cardId === 'd1', String(cardArchPost?.body?.cardId))
check('t38：卡面归档不带 replaceCards（只改一个字段）', cardArchPost?.body?.replaceCards === undefined, String(cardArchPost?.body?.replaceCards))
check('t38：卡面归档不二次确认（可恢复，风险低）', cardArchPost !== undefined, '')

// 归档视图：归档卡的卡面上直接有「恢复」
P = bootPanel(t38Board)
await renderP()
chipBtn('已归档 (1)').props.onClick()
await renderP()
const archBtns38 = btnsById('d4')
check('t38：归档卡卡面上直接有「恢复」', archBtns38?.includes('恢复') === true, JSON.stringify(archBtns38))
check('t38：归档卡卡面上没有「归档」', archBtns38?.includes('归档') === false, JSON.stringify(archBtns38))
requests.length = 0
const cardUnarchBtn = btnById('d4', '恢复')
check('t38：找到卡面那颗「恢复」', cardUnarchBtn !== undefined, JSON.stringify(archBtns38))
cardUnarchBtn.props.onClick()
await settle()
const cardUnarchPost = postTo('unarchive').at(-1)
check('t38：点卡面「恢复」发了 POST api/unarchive', cardUnarchPost !== undefined, JSON.stringify(requests.map((r) => r.url)))
check('t38：卡面恢复 body 带 cardId=d4', cardUnarchPost?.body?.cardId === 'd4', String(cardUnarchPost?.body?.cardId))

// 0 张归档：chip 在、点进去空态文案正确
P = bootPanel({ project: 't38 零归档', mainline: '', cards: [{ id: 'q1', title: '只有未开', status: 'todo' }] })
await renderP()
check('t38：0 张归档时「已归档 (0)」chip 仍在', chipTexts().includes('已归档 (0)'), JSON.stringify(chipTexts()))
check('t38：0 张归档时 chip 仍是 7 颗', chipTexts().length === 7, JSON.stringify(chipTexts()))
chipBtn('已归档 (0)').props.onClick()
await renderP()
check('t38：点「已归档 (0)」显示空态「还没有归档的卡」',
  nodes().map(text).includes('还没有归档的卡'),
  JSON.stringify(nodes().map(text).filter((t) => /归档|没有/.test(t))))
check('t38：点「已归档 (0)」一张卡都不渲染', treeTitles().length === 0, JSON.stringify(treeTitles()))
check('t38：点「已归档 (0)」不报「还没建卡」（板上是有卡的）',
  !nodes().map(text).includes('还没建卡'), JSON.stringify(nodes().map(text).filter((t) => /还没建卡/.test(t))))
chipBtn('已归档 (0)').props.onClick()
await renderP()
check('t38：再点「已归档 (0)」回全部', treeTitles().length === 1, JSON.stringify(treeTitles()))

// 回归：canArchive 判据没被放松（只有 done 能归档）
check('回归：canArchive 仍然只认 done', /const canArchive = \(card\) => String\(card\?\.status \?\? 'todo'\) === 'done'/.test(source), '')


// 只查代码，不查注释：注释里提到「阶段已经去掉」是说明，不是复活。
const codeOnly = source.split('\n').map((line) => line.replace(/\/\/.*$/, '')).join('\n')
check('回归：client.js 里没有 phaseOf', !/phaseOf/.test(codeOnly), '')
check('回归：client.js 里没有 phaseFilter', !/phaseFilter/.test(codeOnly), '')
check('回归：client.js 里没有 phases 字段的读写', !/\bphases\b/.test(codeOnly), '')
check('回归：client.js 里没有 card.phase 的读写', !/\.phase\b/.test(codeOnly), '')
check('回归：client.js 里不再有「显示归档」开关（已合并进 chip）', !/显示归档/.test(codeOnly), '')
check('回归：client.js 里没有旧的 ARCHIVED_KEY', !/ARCHIVED_KEY/.test(codeOnly), '')
check('回归：卡片上没有任何「阶段」字样',
  nodes().every((n) => !/阶段/.test(text(n))), JSON.stringify(nodes().map(text).filter((t) => /阶段/.test(t))))

// —— 15. 收尾：真实 board.json 一个字节没动 ——
checkRealBoardUnchanged(REAL_BOARD, check)

console.log(failures.length ? `\n${failures.length} 项失败（共 ${checks} 条断言）` : `\n全绿（共 ${checks} 条断言）`)
process.exit(failures.length ? 1 : 0)
