// 离线验「说人话」：后端路由 + 缓存落盘 + 各种失败不写盘，全程假 llm，不真调模型。
//
// 假 llm 服务照 @deepseek-ai/dsh-llm 的 StreamChunk 协议吐分片：
//   { type: 'block-start', index, blockType }
//   { type: 'text-delta', index, text }   ← 正文，字段名 text
//   { type: 'finish', reason: { kind: 'stop' | 'error' | 'aborted', failure? } }
// 断言点：
//   1. state 返回里带 plain（有就带）
//   2. POST /butler/api/plain → 假 llm 给文本 → 落盘进卡的 plain 字段
//   3. llm 不可用 → 明确错误，不 500，不写 plain
//   4. llm 回失败 finish → 错误，不写 plain
//   5. 已有 plain 再调（不带 force）→ 不覆盖，且不再调模型
//   6. 带 force → 覆盖
//   7. 翻译结果空字符串 → 不写
// 结尾比一次真实 board.json 的 sha256，证明没碰用户的板。
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../src/dsh-butler/index.js'

globalThis.setInterval = () => 0
globalThis.clearInterval = () => {}

const REAL_BOARD = new URL('../board.json', import.meta.url)
const realHash = createHash('sha256').update(readFileSync(REAL_BOARD)).digest('hex')

const failures = []
let checks = 0
const check = (label, ok, extra = '') => {
  checks += 1
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + (extra ? '  ' + extra : ''))
  if (!ok) failures.push(label)
}

// ————————————————————————————————————————————————
// 假 llm：mode 决定这次吐什么
//   'text'  正常吐一句话
//   'empty' 只吐空串
//   'error' finish 带 failure.code = RATE_LIMIT
//   'abort' finish 带 aborted
//   'throw' 迭代时直接抛
// ————————————————————————————————————————————————
let llmMode = 'text'
let llmReply = '派出去的活能在面板里看见了'
let llmCalls = 0
let lastOptions = null

function fakeStream(options) {
  llmCalls += 1
  lastOptions = options
  return (async function* () {
    if (llmMode === 'throw') throw new Error('网络断了')
    yield { type: 'block-start', index: 0, blockType: 'text' }
    if (llmMode === 'empty') {
      yield { type: 'text-delta', index: 0, text: '   ' }
    } else if (llmMode !== 'error' && llmMode !== 'abort') {
      // 故意分两片吐，验累积
      const half = Math.ceil(llmReply.length / 2)
      yield { type: 'text-delta', index: 0, text: llmReply.slice(0, half) }
      yield { type: 'text-delta', index: 0, text: llmReply.slice(half) }
    }
    yield { type: 'usage', usage: { input: 10, output: 5 } }
    if (llmMode === 'error') {
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT' } } }
    } else if (llmMode === 'abort') {
      yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED' } } }
    } else {
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  })()
}

// ————————————————————————————————————————————————
// 临时板
// ————————————————————————————————————————————————
const tmpRoot = mkdtempSync(join(tmpdir(), 'butler-plain-'))
const tmpBoardPath = join(tmpRoot, 'board.json')
const makeBoard = () => ({
  project: '说人话测试',
  mainline: '',
  cards: [
    { id: 'c1', title: '修 dispatch 不传 workspaceId 导致会话不进索引', status: 'doing' },
    { id: 'c2', title: '已经翻过的卡', status: 'todo', plain: '早就翻好了', plainAt: '2026-11-01T00:00:00.000Z' },
    { id: 'c3', title: '第三张卡', status: 'todo' },
  ],
  proposals: [],
})
const reset = () => writeFileSync(tmpBoardPath, JSON.stringify(makeBoard(), null, 2) + '\n', 'utf8')
const readTmp = () => JSON.parse(readFileSync(tmpBoardPath, 'utf8'))
const cardOf = (id) => readTmp().cards.find((c) => c.id === id)
reset()

// ————————————————————————————————————————————————
// 起插件：llm 走软注入（ctx.inject 回调里给 c.llm）
// ————————————————————————————————————————————————
function boot({ withLlm = true } = {}) {
  const routes = []
  const hostCtx = {
    connection: { requestRejection: () => undefined },
    effect: (fn) => fn(),
    webServer: { register: (route) => { routes.push(route); return { dispose() {} } } },
    inject: (deps, cb) => {
      // 只实现本测试关心的那一个服务；别的依赖一律当没有。
      if (Array.isArray(deps) && deps.includes('llm') && withLlm) {
        const dispose = cb({ llm: { stream: fakeStream } })
        return typeof dispose === 'function' ? dispose : () => {}
      }
      return () => {}
    },
  }
  apply(hostCtx, { boardPath: tmpBoardPath, workspaceCwd: tmpRoot })
  return routes
}

async function hit(routes, action, body, method = 'POST') {
  const route = routes.find((item) => item.path === '/butler/api')
  let raw = ''
  let status = 0
  const res = { statusCode: 0, setHeader() {}, end(t) { raw = String(t); status = this.statusCode } }
  const req = {
    method,
    url: '/butler/api/' + action,
    on(event, fn) {
      if (body && event === 'data') fn(Buffer.from(JSON.stringify(body)))
      if (event === 'end') fn()
    },
  }
  await route.handler(req, res)
  return { status, data: JSON.parse(raw) }
}

// —— 1. state 里有 plain 就带出来 ——
let routes = boot()
let r = await hit(routes, 'state', null, 'GET')
check('state 正常返回', r.data?.ok === true, JSON.stringify(r.data).slice(0, 120))
const c2State = (r.data?.board?.cards ?? []).find((c) => c.id === 'c2')
check('有 plain 的卡：state 里带 plain', c2State?.plain === '早就翻好了', String(c2State?.plain))
const c1State = (r.data?.board?.cards ?? []).find((c) => c.id === 'c1')
check('没 plain 的卡：state 里没有这个字段', c1State?.plain === undefined, String(c1State?.plain))
check('state 里没把 plain 弄成空串', !('plain' in (c1State ?? {})), JSON.stringify(Object.keys(c1State ?? {})))

// —— 2. 正常翻：假 llm 吐文本 → 落盘进 plain ——
llmMode = 'text'
llmReply = '派出去的活能在面板里看见了'
llmCalls = 0
r = await hit(routes, 'plain', { cardId: 'c1' })
check('翻译：返回 ok', r.data?.ok === true, JSON.stringify(r.data).slice(0, 160))
check('翻译：返回的 plain 是累积后的整句', r.data?.plain === '派出去的活能在面板里看见了', String(r.data?.plain))
check('翻译：cached=false（这次真调了模型）', r.data?.cached === false, String(r.data?.cached))
check('翻译：调了一次模型', llmCalls === 1, 'calls=' + llmCalls)
check('翻译：落盘进 c1 的 plain', cardOf('c1')?.plain === '派出去的活能在面板里看见了', String(cardOf('c1')?.plain))
check('翻译：顺手记了 plainAt', typeof cardOf('c1')?.plainAt === 'string' && !Number.isNaN(Date.parse(cardOf('c1').plainAt)), String(cardOf('c1')?.plainAt))
check('翻译：原文标题没被改', cardOf('c1')?.title === '修 dispatch 不传 workspaceId 导致会话不进索引', String(cardOf('c1')?.title))
check('翻译：别的卡没被动', cardOf('c3')?.plain === undefined, String(cardOf('c3')?.plain))

// 请求形状：provider/model 来自 config 兜底，messages 是 user + text 内容块
check('调模型：带了 provider', typeof lastOptions?.provider === 'string' && lastOptions.provider.length > 0, String(lastOptions?.provider))
check('调模型：带了 model', typeof lastOptions?.model === 'string' && lastOptions.model.length > 0, String(lastOptions?.model))
check('调模型：messages 是 user + text 块', lastOptions?.messages?.[0]?.role === 'user' && lastOptions?.messages?.[0]?.content?.[0]?.type === 'text', JSON.stringify(lastOptions?.messages?.[0] ?? null).slice(0, 160))
check('调模型：提示词里带上了卡标题', String(lastOptions?.messages?.[0]?.content?.[0]?.text ?? '').includes('修 dispatch 不传 workspaceId'), '')
check('调模型：提示词要求说大白话', String(lastOptions?.messages?.[0]?.content?.[0]?.text ?? '').includes('大白话'), '')
check('调模型：带了 signal（超时能中断）', lastOptions?.signal !== undefined, typeof lastOptions?.signal)

// —— 3. 已有 plain 再调（不带 force）→ 不覆盖、不再调模型 ——
llmMode = 'text'
llmReply = '不该出现的新说法'
llmCalls = 0
r = await hit(routes, 'plain', { cardId: 'c1' })
check('有缓存：返回 ok', r.data?.ok === true, JSON.stringify(r.data).slice(0, 160))
check('有缓存：cached=true', r.data?.cached === true, String(r.data?.cached))
check('有缓存：返回的是老 plain', r.data?.plain === '派出去的活能在面板里看见了', String(r.data?.plain))
check('有缓存：一次模型都没调', llmCalls === 0, 'calls=' + llmCalls)
check('有缓存：盘里没被覆盖', cardOf('c1')?.plain === '派出去的活能在面板里看见了', String(cardOf('c1')?.plain))

// —— 4. 带 force → 覆盖 ——
llmReply = '换个说法也能看懂'
llmCalls = 0
r = await hit(routes, 'plain', { cardId: 'c1', force: true })
check('force：返回 ok', r.data?.ok === true, JSON.stringify(r.data).slice(0, 160))
check('force：真的调了模型', llmCalls === 1, 'calls=' + llmCalls)
check('force：cached=false', r.data?.cached === false, String(r.data?.cached))
check('force：盘里被覆盖成新说法', cardOf('c1')?.plain === '换个说法也能看懂', String(cardOf('c1')?.plain))

// —— 5. 翻译结果为空 → 不写 ——
reset()
llmMode = 'empty'
llmCalls = 0
r = await hit(routes, 'plain', { cardId: 'c3' })
check('空结果：返回 ok=false', r.data?.ok === false, JSON.stringify(r.data).slice(0, 160))
check('空结果：给了明确错误', typeof r.data?.error === 'string' && r.data.error.length > 0, String(r.data?.error))
check('空结果：没写 plain', cardOf('c3')?.plain === undefined, String(cardOf('c3')?.plain))
check('空结果：也没写 plainAt', cardOf('c3')?.plainAt === undefined, String(cardOf('c3')?.plainAt))

// —— 6. llm 回失败 finish（error）→ 不写 ——
reset()
llmMode = 'error'
r = await hit(routes, 'plain', { cardId: 'c3' })
check('失败 finish：返回 ok=false', r.data?.ok === false, JSON.stringify(r.data).slice(0, 160))
check('失败 finish：错误里带稳定 code', String(r.data?.error ?? '').includes('RATE_LIMIT'), String(r.data?.error))
check('失败 finish：没写 plain', cardOf('c3')?.plain === undefined, String(cardOf('c3')?.plain))
check('失败 finish：不是 500（面板能拿到原因）', r.status === 200, 'status=' + r.status)

// —— 7. llm 回 aborted（比如超时中断）→ 不写 ——
reset()
llmMode = 'abort'
r = await hit(routes, 'plain', { cardId: 'c3' })
check('aborted：返回 ok=false', r.data?.ok === false, JSON.stringify(r.data).slice(0, 160))
check('aborted：没写 plain', cardOf('c3')?.plain === undefined, String(cardOf('c3')?.plain))

// —— 8. 流里直接抛异常 → 不写 ——
reset()
llmMode = 'throw'
r = await hit(routes, 'plain', { cardId: 'c3' })
check('抛异常：返回 ok=false', r.data?.ok === false, JSON.stringify(r.data).slice(0, 160))
check('抛异常：没写 plain', cardOf('c3')?.plain === undefined, String(cardOf('c3')?.plain))
check('抛异常：不是 500', r.status === 200, 'status=' + r.status)

// —— 9. llm 服务不可用 → 明确错误，不 500，不写 ——
reset()
llmMode = 'text'
const routesNoLlm = boot({ withLlm: false })
r = await hit(routesNoLlm, 'plain', { cardId: 'c3' })
check('无 llm：返回 ok=false', r.data?.ok === false, JSON.stringify(r.data).slice(0, 160))
check('无 llm：错误说清是 llm 不可用', /llm/i.test(String(r.data?.error ?? '')), String(r.data?.error))
check('无 llm：不是 500', r.status === 200, 'status=' + r.status)
check('无 llm：没写 plain', cardOf('c3')?.plain === undefined, String(cardOf('c3')?.plain))
// 无 llm 时面板其余功能照常
const stillOk = await hit(routesNoLlm, 'state', null, 'GET')
check('无 llm：state 照常能用', stillOk.data?.ok === true, JSON.stringify(stillOk.data).slice(0, 80))

// —— 10. 参数校验 ——
reset()
r = await hit(routes, 'plain', {})
check('什么都不给：ok=false', r.data?.ok === false, JSON.stringify(r.data).slice(0, 120))
check('什么都不给：错误提示缺参数', /缺/.test(String(r.data?.error ?? '')), String(r.data?.error))

r = await hit(routes, 'plain', { cardId: 'c999' })
check('没有这张卡：ok=false', r.data?.ok === false, JSON.stringify(r.data).slice(0, 120))
check('没有这张卡：错误写明卡号', String(r.data?.error ?? '').includes('c999'), String(r.data?.error))

// —— 11. 只给 text：翻一段话但不落盘 ——
llmMode = 'text'
llmReply = '把没写完的活收个尾'
llmCalls = 0
const beforeAll = JSON.stringify(readTmp())
r = await hit(routes, 'plain', { text: '补 handoff 文档里缺的验收段' })
check('只给 text：返回 ok', r.data?.ok === true, JSON.stringify(r.data).slice(0, 160))
check('只给 text：拿到翻译结果', r.data?.plain === '把没写完的活收个尾', String(r.data?.plain))
check('只给 text：调了一次模型', llmCalls === 1, 'calls=' + llmCalls)
check('只给 text：板一个字节没动', JSON.stringify(readTmp()) === beforeAll, '')

// —— 12. 模型裹了引号/追加解释，收成一句 ——
reset()
llmMode = 'text'
llmReply = '「派出去的活能看见了」这是这句话的大白话版本'
r = await hit(routes, 'plain', { cardId: 'c3' })
check('去装饰：去掉了外层引号', !String(r.data?.plain ?? '').startsWith('「'), String(r.data?.plain))
check('去装饰：只留第一句', String(r.data?.plain ?? '') === '派出去的活能看见了', String(r.data?.plain))

// —— 13. 无板工作区：明确说没卡可翻，不建文件 ——
const emptyRoot = mkdtempSync(join(tmpdir(), 'butler-plain-empty-'))
const emptyRoutes = []
apply({
  connection: { requestRejection: () => undefined },
  effect: (fn) => fn(),
  webServer: { register: (route) => { emptyRoutes.push(route); return { dispose() {} } } },
  inject: (deps, cb) => {
    if (Array.isArray(deps) && deps.includes('llm')) {
      cb({ llm: { stream: fakeStream } })
    }
    return () => {}
  },
}, { boardPath: join(emptyRoot, 'board.json'), workspaceCwd: emptyRoot })
r = await hit(emptyRoutes, 'plain', { cardId: 'c1' })
check('无板：ok=false', r.data?.ok === false, JSON.stringify(r.data).slice(0, 120))
check('无板：说清没有板', /板/.test(String(r.data?.error ?? '')), String(r.data?.error))
rmSync(emptyRoot, { recursive: true, force: true })

rmSync(tmpRoot, { recursive: true, force: true })

// —— 14. 收尾：真实 board.json 一个字节没动 ——
const realAfter = createHash('sha256').update(readFileSync(REAL_BOARD)).digest('hex')
check('真实 board.json 没被改', realAfter === realHash)

console.log(failures.length ? `\n${failures.length} 项失败（共 ${checks} 条断言）` : `\n全绿（共 ${checks} 条断言）`)
process.exit(failures.length ? 1 : 0)
