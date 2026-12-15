// c136 客户端半：client.js 的 SSE 订阅 + 10s 轮询兜底 + 标题上报去重。
//
// 验的是四条：
//   ① 源码有 typeof EventSource 守卫、new EventSource(eventsUrl())、按 'board' 事件名挂监听，
//      并且 eventsUrl 带 ws 和 token 两个 query 参数（EventSource 带不了 header）。
//   ② EventSource 存在时挂载会连 /butler/api/events，收到 event: board 会额外拉一次 state。
//   ③ EventSource 不可用时守卫不炸，10s 轮询照旧挂上（兜底）。
//   ④ 标题上报同内容不重复 POST，标题变了才再发；8s 间隔没变。
//
// 用假 react/document/fetch/EventSource 真渲染 client.js 的 Panel；不碰真实 board.json。
import { readFileSync } from 'node:fs'
import { createReporter } from './_lib/assert.mjs'

const reporter = createReporter({ title: 'events-client' })
const check = reporter.check

const clientSource = readFileSync(new URL('../src/dsh-butler/client.js', import.meta.url), 'utf8')
const codeOnly = clientSource.split('\n').map((line) => line.replace(/\/\/.*$/, '')).join('\n')

// ── 一、源码级断言 ──
check('client.js 用 typeof EventSource 守卫（无 EventSource 环境不炸）',
  /typeof EventSource !== 'function'/.test(codeOnly))
check('client.js 建 EventSource（new EventSource(eventsUrl())）',
  /new EventSource\(eventsUrl\(\)\)/.test(codeOnly))
// 服务端发的是命名事件（event: board），onmessage 收不到；必须按事件名挂。
check('client.js 按 board 事件名挂监听（addEventListener）',
  /\.addEventListener\?\.\('board',/.test(codeOnly))
check('client.js 收到 board 事件后立刻拉 state（tick）',
  /addEventListener\?\.\('board',\s*\(\)\s*=>\s*\{\s*if \(alive\) tick\(\)/.test(codeOnly))
check('client.js 的 eventsUrl 拼 ws 参数',
  /apiUrl\(API \+ 'events'\) \+ \(ws \? '\?ws=' \+ encodeURIComponent\(ws\)/.test(codeOnly))
check('client.js 的 eventsUrl 有 token 就拼 query token（EventSource 带不了 header）',
  /const token = authToken\(\)\s*\n\s*if \(token\) url \+=\s*\(ws \? '&' : '\?'\) \+ 'token=' \+ encodeURIComponent\(token\)/.test(codeOnly))
check('client.js 的 10s state 轮询照旧保留当兜底',
  /setInterval\(tick, 10000\)/.test(codeOnly))
check('c136：标题上报仍是 8s 定时', /setInterval\(report, 8000\)/.test(codeOnly))
check('c136：标题上报有相等跳过门（key === titlesRef.current）',
  /if \(key === titlesRef\.current\) return/.test(codeOnly)
  && /if \(res\?\.ok\) titlesRef\.current = key/.test(codeOnly))

// ── 二、假 react / DOM / 定时器 / fetch / EventSource ──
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

const intervals = []
globalThis.setInterval = (fn, ms) => {
  const id = { fn, ms, cleared: false }
  intervals.push(id)
  return id
}
globalThis.clearInterval = (id) => {
  if (id && typeof id === 'object') id.cleared = true
}

const listeners = []
const noopEl = {
  addEventListener(type, fn, capture) { listeners.push({ target: 'host', type, fn, capture }) },
  removeEventListener() {},
  appendChild() {},
  getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }),
}
globalThis.document = {
  baseURI: 'http://dsh.internal/',
  hidden: false,
  addEventListener(type, fn, capture) { listeners.push({ target: 'document', type, fn, capture }) },
  removeEventListener() {},
  getElementById: () => null,
  createElement: () => noopEl,
  body: noopEl,
  documentElement: {
    style: {
      setProperty() {},
      getPropertyValue: () => '',
      removeProperty: () => '',
    },
  },
}
const storage = new Map()
globalThis.localStorage = {
  getItem: (key) => (storage.has(key) ? storage.get(key) : null),
  setItem: (key, value) => { storage.set(key, String(value)) },
  removeItem: (key) => { storage.delete(key) },
}
globalThis.location = { origin: 'http://127.0.0.1:60578', search: '' }
globalThis.window = globalThis
globalThis.window.__BUTLER_STANDALONE__ = true
globalThis.prompt = () => { throw new Error('prompt() is not supported.') }

const requests = []
globalThis.fetch = async (url, init) => {
  const target = String(url)
  const method = init?.method ?? 'GET'
  const body = init?.body ? JSON.parse(init.body) : null
  requests.push({ url: target, method, body })
  if (method === 'POST' && target.includes('butler/api/titles')) {
    return { status: 200, ok: true, json: async () => ({ ok: true }) }
  }
  return {
    status: 200,
    ok: true,
    json: async () => ({ ok: true, board: { project: 'SSE', mainline: '', cards: [], proposals: [] }, sessions: [] }),
  }
}

// 会话标题快照：默认一条，测试里换 titlesSnapshot 再推时间。
let titlesSnapshot = { byId: { s1: { displayTitle: '干活中' } } }

// 假 EventSource：记下每个实例的 URL 和按名挂的监听。
const sources = []
class FakeEventSource {
  constructor(url) {
    this.url = url
    this.handlers = new Map()
    this.closed = false
    sources.push(this)
  }
  addEventListener(type, fn) {
    if (!this.handlers.has(type)) this.handlers.set(type, [])
    this.handlers.get(type).push(fn)
  }
  close() { this.closed = true }
  emit(type) {
    for (const fn of this.handlers.get(type) ?? []) fn({})
  }
}
globalThis.EventSource = FakeEventSource

// 加载 client.js，抓 Panel。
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
const fakeCtx = { get: (name) => (name === 'sessions' ? { list: { getSnapshot: () => titlesSnapshot } } : undefined) }
mod.apply(fakeCtx)
const Panel = panelEl?.type
check('client.js 能加载并拿到 Panel', typeof Panel === 'function')

const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))
async function paint() {
  for (let i = 0; i < 40; i += 1) {
    hookIdx = 0
    dirty = false
    Panel({ ctx: fakeCtx })
    if (!dirty) break
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  await settle(40)
  hookIdx = 0
  Panel({ ctx: fakeCtx })
}

const stateFetches = () => requests.filter((r) => r.method === 'GET' && r.url.includes('butler/api/state')).length
const titlePosts = () => requests.filter((r) => r.method === 'POST' && r.url.includes('butler/api/titles'))

// ── 三、挂载后：连 SSE、后台轮询照旧 ──
await paint()
check('EventSource 存在时挂载就连 /butler/api/events', sources.length >= 1,
  'sources=' + sources.length)
check('SSE 地址指向 /butler/api/events（带 origin）',
  String(sources[0]?.url ?? '').startsWith('http://127.0.0.1:60578/butler/api/events'),
  String(sources[0]?.url ?? ''))
check('挂载后先拉了一次 state', stateFetches() >= 1, 'fetches=' + stateFetches())
check('10s 轮询照旧挂上（SSE 在线也不删兜底）',
  intervals.some((it) => it.ms === 10000 && !it.cleared),
  JSON.stringify(intervals.map((it) => it.ms)))

// 收到 board 事件 → 多拉一次 state。
const beforeBoard = stateFetches()
sources[0].emit('board')
await settle(60)
check('收到 board 事件后多拉一次 state', stateFetches() === beforeBoard + 1,
  beforeBoard + ' -> ' + stateFetches())
check('board 监听确实挂在 board 事件名上（不是 onmessage）',
  sources[0].handlers.has('board') && !sources[0].handlers.has('message'))

// ── 四、无 EventSource 环境：守卫不炸，轮询仍兜底 ──
delete globalThis.EventSource
const intervalsBefore = intervals.length
const fetchesBefore = stateFetches()
let noEsError = null
try {
  states.length = 0
  effectsRun.clear()
  await paint()
} catch (err) {
  noEsError = err
}
check('EventSource 不可用时挂载不抛错（typeof 守卫）', noEsError === null, String(noEsError))
check('EventSource 不可用时仍拉 state', stateFetches() > fetchesBefore,
  fetchesBefore + ' -> ' + stateFetches())
check('EventSource 不可用时 10s 轮询照旧挂上（兜底）',
  intervals.slice(intervalsBefore).some((it) => it.ms === 10000 && !it.cleared),
  JSON.stringify(intervals.slice(intervalsBefore).map((it) => it.ms)))

// 重新装回 EventSource，后面的标题上报断言不受影响（标题上报与 EventSource 无关）。
globalThis.EventSource = FakeEventSource

// ── 五、标题上报去重（8s 定时跑两次，同内容只发一次）──
const reportTimers = () => intervals.filter((it) => it.ms === 8000 && !it.cleared)
check('标题上报 8s 定时已挂上', reportTimers().length >= 1, 'timers=' + reportTimers().length)
// 前面为了测无 EventSource 环境又挂载了一次 Panel（hook 状态被清空、titlesRef 归零），
// 所以这里从「这次挂载已经发过一条」起算，只验去重，不绑死总次数。
const firstPosts = titlePosts().length
check('挂载后标题先报了一次 POST /titles', firstPosts >= 1, 'posts=' + firstPosts)
const firstBody = titlePosts()[0]?.body
check('标题上报体带 displayTitle',
  firstBody?.titles?.s1 === '干活中', JSON.stringify(firstBody))

// 再跑两次 8s 定时回调：标题没变，不重复发。
const reportTimer = reportTimers()[0]
reportTimer.fn()
await settle(60)
reportTimer.fn()
await settle(60)
check('标题没变时 8s 定时不重复 POST', titlePosts().length === firstPosts,
  'posts=' + titlePosts().length)

// 标题变了才再发一次。
titlesSnapshot = { byId: { s1: { displayTitle: '换了个活' } } }
reportTimer.fn()
await settle(60)
check('标题变了时才再 POST 一次', titlePosts().length === firstPosts + 1,
  'posts=' + titlePosts().length)
check('新标题上报体是变后的标题',
  titlePosts().at(-1)?.body?.titles?.s1 === '换了个活',
  JSON.stringify(titlePosts().at(-1)?.body))

// ── 六、独立窗 token 拼 query（EventSource 带不了 header）──
globalThis.window.__BUTLER_TOKEN__ = 'sse-token-123'
globalThis.location.search = '?ws=' + encodeURIComponent('D:\\work')
states.length = 0
effectsRun.clear()
sources.length = 0
await paint()
check('独立窗 eventsUrl 同时带 ws 与 token query',
  sources.length >= 1
  && sources[0].url.includes('ws=' + encodeURIComponent('D:\\work'))
  && sources[0].url.includes('token=sse-token-123'),
  String(sources[0]?.url ?? ''))

// 清理全局，避免影响同进程里别的套（all.mjs 是每套一个子进程，这里仍自清）。
delete globalThis.EventSource
delete globalThis.window.__BUTLER_TOKEN__
globalThis.location.search = ''

reporter.finish()
