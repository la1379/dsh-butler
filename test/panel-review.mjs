// 离线验面板验收按钮 + 宿主 review 路由。
// 面板那半：真的加载 client.js，用假 react/document 把 Panel 渲染成元素树，板只用内存副本。
// 路由那半：临时目录造板，真跑 approve / reject。跑完比真实 board.json 的指纹，证明没被写。
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../src/dsh-butler/index.js'
import { skip } from './_lib/assert.mjs'
import { checkRealBoardUnchanged, loadRealBoard } from './_lib/real-board.mjs'

globalThis.setInterval = () => 0
globalThis.clearInterval = () => {}

const REAL_BOARD = loadRealBoard()
const HAS_REAL_BOARD = REAL_BOARD.source === 'real'

// 面板那半要拿真板当渲染输入（c1 这张真卡、真实的 review/doing 分布、真实卡数），
// 示例板（3 张 example-* 卡）造不出等价场景，所以没真板时整段跳过，只跑路由那半。
// board 仍要给个空板，否则下面 Panel() 渲染会炸在 board.cards 上。
const reviewBoard = REAL_BOARD.board ?? {
  project: '（没有真板）',
  mainline: '',
  butler: {},
  cards: [],
  proposals: [],
  updated: '2026-01-01T00:00:00.000Z',
}
const board = reviewBoard
// 内存里造一张待验收的卡：优先用板上真实存在的 review 卡（现在是 c81），
// 没有就退化到第一张未归档卡。判据是「恰好一张 review 卡」，不绑死某个卡号。
const REVIEW_CARD = board.cards.find((c) => c.status === 'review')?.id
  ?? board.cards.find((c) => !c.archivedAt)?.id
if (HAS_REAL_BOARD) {
  for (const card of board.cards) {
    if (card.id === REVIEW_CARD) card.status = 'review'
    else if (card.status === 'review') card.status = 'done'
  }
}

const failures = []
const check = (label, ok, extra = '') => {
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + (extra ? '  ' + extra : ''))
  if (!ok) failures.push(label)
}

// —— 假 react：按 hook 序号存状态（这套最初从已删的 test/panel-phase.mjs 挪过来的） ——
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

// —— 假 document / localStorage / fetch：fetch 记下每次请求，好断言面板发了什么 ——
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

const requests = []
globalThis.fetch = async (url, init) => {
  requests.push({
    url: String(url),
    method: init?.method ?? 'GET',
    body: init?.body ? JSON.parse(init.body) : null,
  })
  return { json: async () => ({ ok: true, board, sessions: [] }) }
}

// —— 加载 client.js，从 createRoot.render 抓 Panel 元素 ——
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

const settle = () => new Promise((r) => setTimeout(r, 40))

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

const button = (label) => walk(tree).find((n) => n.type === 'button' && text(n) === label)
const buttonCount = (label) => walk(tree).filter((n) => n.type === 'button' && text(n) === label).length
// 卡片行：4 层结构之后不再有 6px 状态圆点，改成整卡左边框按状态着色。
// 找 borderLeft 以 '3px solid ' 开头的外壳节点，一条 = 一张卡。
const cardRows = () => walk(tree).filter((n) => String(n.props?.style?.borderLeft ?? '').startsWith('3px solid '))
// 每张卡的状态胶囊：第一层里的第一个 span，文本就是状态名（已收/在做/…）。
const statusBadges = () => cardRows().map((row) => walk(row).find(
  (n) => n.type === 'span' && Object.values({ done: '已收', doing: '在做', todo: '未开', blocked: '卡住', review: '待验收' }).includes(text(n)),
))
if (HAS_REAL_BOARD) {
  await render()

  // —— 1. 待验收的卡渲染出两个按钮；非 review 卡一个都没有 ——
  check('review 卡渲染「通过」按钮', button('通过') !== undefined, text(button('通过')))
  check('review 卡渲染「打回」按钮', button('打回') !== undefined, text(button('打回')))
  check('「通过」全板只有 1 颗（其它卡没有）', buttonCount('通过') === 1, 'got=' + buttonCount('通过'))
  check('「打回」全板只有 1 颗', buttonCount('打回') === 1, 'got=' + buttonCount('打回'))
  // 默认 all 档位只渲染「在板上」的卡：归档卡（archivedAt）是 3px 虚线边框，
  // 而且 client.js 的 filterCards 在 all 档位就把它们滤掉了，要点「已归档」chip 才出现。
  // 所以行数跟 board.cards.length 不能比——要比的是板上还活着的卡数。
  const liveCards = board.cards.filter((card) => !card.archivedAt)
  check('全板卡片行 ' + liveCards.length + ' 条，按钮只挂在 1 张上', cardRows().length === liveCards.length, 'rows=' + cardRows().length)
  // 按钮所在那张卡的左边框必须是 review 色（theme.review = onyx #7db1ca），跟 doing 的 #c4a671 不一样。
  // 只比这一张卡自己的颜色：doing 的卡本来就该是黄的，比全板有没有黄等于在骂别的卡。
  // t39 起卡片按状态排序渲染（doing → review → blocked → todo → done），
  // 所以行号不能直接拿 board.json 的数组下标——要按同一套排序规则算出这张卡落在第几行。
  const STATUS_ORDER = ['doing', 'review', 'blocked', 'todo', 'done']
  const rank = (card) => {
    if (card.archivedAt) return STATUS_ORDER.length + 1
    const idx = STATUS_ORDER.indexOf(String(card?.status ?? 'todo'))
    return idx >= 0 ? idx : STATUS_ORDER.indexOf('todo')
  }
  // 归档卡默认不渲染（all 档位就滤掉了），排序输入也得先把它们剔掉，
  // 否则下标整体错位、下面按行号取的边框颜色会张冠李戴。
  const renderedCards = [...liveCards].sort((a, b) => rank(a) - rank(b))
  const edgeColors = cardRows().map((n) => String(n.props?.style?.borderLeft ?? '').toLowerCase())
  const reviewIndex = renderedCards.findIndex((card) => card.id === REVIEW_CARD)
  const shownCards = renderedCards
  check('review 卡左边框用 review 色', edgeColors[reviewIndex] === '3px solid var(--butler-review)', 'idx=' + reviewIndex + ' color=' + edgeColors[reviewIndex])
  const doingIndex = shownCards.findIndex((card) => card.status === 'doing')
  check('doing 卡左边框仍用 doing 的黄', doingIndex < 0 || edgeColors[doingIndex] === '3px solid var(--butler-doing)', 'idx=' + doingIndex + ' color=' + edgeColors[doingIndex])
  // 状态胶囊也带状态色：文字色 = theme[status]
  const reviewBadgeColor = String(statusBadges()[reviewIndex]?.props?.style?.color ?? '').toLowerCase()
  check('review 卡状态胶囊带 review 色', reviewBadgeColor === 'var(--butler-review)', 'color=' + reviewBadgeColor)

  // 状态文案
  check('卡片行显示「待验收」', text(tree).includes('待验收'), '')
  check('其它卡不显示「待验收」', walk(tree).filter((n) => text(n) === '待验收').length === 1, '')

  // —— 2. 点「通过」→ post('review', {cardId, verdict:'approve'}) ——
  requests.length = 0
  button('通过').props.onClick()
  await settle()
  const approveReq = requests.find((r) => r.method === 'POST')
  check('点通过发了 POST', approveReq !== undefined, JSON.stringify(requests.map((r) => r.url)))
  check('通过打到 review 动作', String(approveReq?.url ?? '').includes('butler/api/review'), approveReq?.url)
  check('通过 body 带卡号', approveReq?.body?.cardId === REVIEW_CARD, JSON.stringify(approveReq?.body))
  check('通过 body verdict=approve', approveReq?.body?.verdict === 'approve', JSON.stringify(approveReq?.body))

  // —— 3. 打回：t47 起不再弹窗。点「打回」只摊本卡输入条，不发请求；
  //       填好点「确认打回」才 post('review', {verdict:'reject', reason})；留空要说一句。
  //       病根：宿主 Electron 的 prompt 是抛异常的桩，原来取返回值那一行一抛，onClick 就断在那儿。
  // c121 起，主线与短期目标各有一个**常驻**多行框（「一句话说清这条线要往哪走」
  // 「下一条短期目标」）。它们一直挂在树上，不能再拿「页面上有几个 textarea」
  // 当「打回输入条摊开了」——那是两个概念。这里按 placeholder 认输入条。
  const PERSISTENT_AREAS = ['下一条短期目标', '一句话说清这条线要往哪走']
  const textareas = () => walk(tree).filter(
    (n) => n.type === 'textarea' && !PERSISTENT_AREAS.includes(n.props?.placeholder))
  await render()
  requests.length = 0
  button('打回').props.onClick()
  await settle()
  await render()
  check('点打回不发任何请求（先摊输入条）', requests.length === 0, JSON.stringify(requests.map((r) => r.url)))
  check('点打回后摊出 1 个输入框', textareas().length === 1, 'got=' + textareas().length)
  check('输入条里就有「确认打回」「取消」', button('确认打回') !== undefined && button('取消') !== undefined, '')

  // 留空点确认：不发，toast 有字
  requests.length = 0
  button('确认打回').props.onClick()
  await settle()
  await render()
  check('打回原因留空则一个请求都不发', requests.length === 0, JSON.stringify(requests.map((r) => r.url)))
  check('打回原因留空时 toast 有字', text(tree).includes('打回得写一句原因'), '')

  // 只有空白：也不发
  textareas()[0].props.onChange({ target: { value: '   ' } })
  await render()
  requests.length = 0
  button('确认打回').props.onClick()
  await settle()
  await render()
  check('打回原因只有空白也不发', requests.length === 0, JSON.stringify(requests.map((r) => r.url)))

  // 填一句再确认：发一条 POST review
  textareas()[0].props.onChange({ target: { value: '跑偏了，重做' } })
  await render()
  requests.length = 0
  button('确认打回').props.onClick()
  await settle()
  await render()
  const rejectReq = requests.find((r) => r.method === 'POST')
  check('打回发了 POST', rejectReq !== undefined, JSON.stringify(requests.map((r) => r.url)))
  check('打回打到 review 动作', String(rejectReq?.url ?? '').includes('butler/api/review'), rejectReq?.url)
  check('打回 body verdict=reject', rejectReq?.body?.verdict === 'reject', JSON.stringify(rejectReq?.body))
  check('打回 body 带输入条里的原因', rejectReq?.body?.reason === '跑偏了，重做', JSON.stringify(rejectReq?.body))
} else {
  skip('面板渲染那半（真板当输入）', '本机没有 board.json，示例板里没有可当 review 卡的真卡，也造不出 review/doing 的真实分布')
}

// —— 4. 宿主路由 /butler/api/review：临时目录造板，真跑一遍 approve / reject ——
// 全在临时目录里，绝不写真实 board.json。
const tmpRoot = mkdtempSync(join(tmpdir(), 'butler-panel-review-'))
const tmpBoardPath = join(tmpRoot, 'board.json')
const makeBoard = () => ({
  project: '验收测试',
  mainline: '',
  cards: [
    { id: 'r1', title: '待验收的卡', status: 'review', sessionId: 'session-aaaa', note: '老备注' },
    { id: 'r2', title: '还在做', status: 'doing' },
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

async function hit(body) {
  const route = routes.find((item) => item.path === '/butler/api')
  let raw = ''
  let status = 0
  const res = { statusCode: 0, setHeader() {}, end(text) { raw = String(text); status = this.statusCode } }
  const req = {
    method: 'POST',
    url: '/butler/api/review',
    on(event, fn) {
      if (body && event === 'data') fn(Buffer.from(JSON.stringify(body)))
      if (event === 'end') fn()
    },
  }
  await route.handler(req, res)
  return { status, data: JSON.parse(raw) }
}
const readTmp = () => JSON.parse(readFileSync(tmpBoardPath, 'utf8'))

let r = await hit({ cardId: 'r1', verdict: 'approve' })
check('approve 返回 ok', r.data?.ok === true, JSON.stringify(r.data))
check('approve 卡落 done', r.data?.card?.status === 'done', r.data?.card?.status)
check('approve 写了 approvedAt', typeof r.data?.card?.approvedAt === 'string' && !Number.isNaN(Date.parse(r.data.card.approvedAt)), r.data?.card?.approvedAt)
check('approve 落盘', readTmp().cards[0].status === 'done' && readTmp().cards[0].approvedAt !== undefined)

// 卡不在 review：done 的再点通过得挨拒
r = await hit({ cardId: 'r1', verdict: 'approve' })
check('非 review 卡 approve 被拒', r.data?.ok === false, JSON.stringify(r.data))
check('被拒文案说得清', r.data?.error === '这张卡不在待验收', r.data?.error)

// 重置成 review，验 reject
writeFileSync(tmpBoardPath, JSON.stringify(makeBoard(), null, 2) + '\n', 'utf8')
r = await hit({ cardId: 'r1', verdict: 'reject' })
check('打回没写原因被拒', r.data?.ok === false && r.data?.error === '打回要写一句原因', JSON.stringify(r.data))
check('被拒后没动盘', readTmp().cards[0].status === 'review', readTmp().cards[0].status)

r = await hit({ cardId: 'r1', verdict: 'reject', reason: '   ' })
check('打回原因只有空白也算空', r.data?.ok === false && r.data?.error === '打回要写一句原因', JSON.stringify(r.data))

r = await hit({ cardId: 'r1', verdict: 'reject', reason: '跑偏了，重做' })
check('打回返回 ok', r.data?.ok === true, JSON.stringify(r.data))
check('打回卡退 todo', r.data?.card?.status === 'todo', r.data?.card?.status)
check('打回写了 rejectedAt', typeof r.data?.card?.rejectedAt === 'string' && !Number.isNaN(Date.parse(r.data.card.rejectedAt)), r.data?.card?.rejectedAt)
check('打回原因进 note', String(r.data?.card?.note ?? '').includes('跑偏了，重做'), r.data?.card?.note)
check('打回保留了老备注', String(r.data?.card?.note ?? '').includes('老备注'), r.data?.card?.note)
check('打回落盘', readTmp().cards[0].status === 'todo' && String(readTmp().cards[0].note).includes('跑偏了，重做'))

r = await hit({ cardId: 'r2', verdict: 'approve' })
check('非 review 卡点通过被拒', r.data?.ok === false && r.data?.error === '这张卡不在待验收', JSON.stringify(r.data))

r = await hit({ cardId: 'c99', verdict: 'approve' })
check('找不到卡报错', r.data?.ok === false && String(r.data?.error ?? '').includes('没有这张卡'), JSON.stringify(r.data))

r = await hit({ cardId: 'r1', verdict: 'maybe' })
check('乱传 verdict 报错', r.data?.ok === false && String(r.data?.error ?? '').includes('verdict'), JSON.stringify(r.data))

r = await hit({ verdict: 'approve' })
check('缺 cardId 报错', r.data?.ok === false && String(r.data?.error ?? '').includes('cardId'), JSON.stringify(r.data))

rmSync(tmpRoot, { recursive: true, force: true })

// —— 5. 收尾：真实 board.json 一个字节没动 ——
checkRealBoardUnchanged(REAL_BOARD, check)

console.log(failures.length ? `\n${failures.length} 项失败` : '\n全绿')
process.exit(failures.length ? 1 : 0)
