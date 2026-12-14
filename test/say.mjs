// t42：给已经派出去的会话发消息（say）+ 叫停（abort）。
//
// 背景：dispatch 建出来的是**真实会话**，不是子代理。`send_message` 到不了它
// （实测报 `subagent "xxx" is unavailable`），改卡的 note 又要等它下次读卡才看得见。
// 所以补了两条路：POST /butler/api/say 直接把话递进那个会话的输入队列，
// POST /butler/api/abort 叫停它（走 sessionController.cancel）。
//
// 四半：
//   一、后端 say 路由：假 sessionController 捕获 prompt 调用参数，验寻址 / 请求形状 / 各种错法
//   二、后端 abort 路由：验走的是 cancel 而不是 abort，且不改卡的状态
//   三、CLI：say / abort 子进程跑通（临时目录造板 + 起一个假 HTTP 宿主接请求）
//   四、前端：client.js 和 panel.html 里「在做 + 有 sessionId」的卡才有入口，别的没有
//
// 全程不碰真实 board.json（结尾比一次 sha256）。
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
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
// 一、后端：POST /butler/api/say
// ————————————————————————————————————————————————
const tmpRoot = mkdtempSync(join(tmpdir(), 'butler-say-'))
const tmpBoardPath = join(tmpRoot, 'board.json')
const makeBoard = () => ({
  project: '发消息测试',
  mainline: '让管家能催正在跑的会话',
  butler: { sessionId: '', claimedAt: '' },
  cards: [
    // 在做 + 有会话：唯一该给「发消息 / 叫停」入口的那类卡
    { id: 'c1', title: '在做的活', status: 'doing', sessionId: 'session-doing1' },
    // 在做但还没派会话：不能发
    { id: 'c2', title: '在做但没派会话', status: 'doing' },
    // 没在做：跑完了，再塞话没意义
    { id: 'c3', title: '待验收的活', status: 'review', sessionId: 'session-review1' },
    { id: 'c4', title: '干完的活', status: 'done', sessionId: 'session-done1' },
    { id: 'c5', title: '台账卡', status: 'todo' },
  ],
  proposals: [],
})
writeFileSync(tmpBoardPath, JSON.stringify(makeBoard(), null, 2) + '\n', 'utf8')

/** 假 sessionController：把每次 prompt/cancel 的入参原样记下来给断言用。 */
const calls = { prompt: [], cancel: [] }
const fakeController = {
  create: async () => ({ sessionId: 'session-created' }),
  prompt: async (request, signal) => { calls.prompt.push({ request, signal }) },
  cancel: async (request) => { calls.cancel.push(request); return { accepted: true } },
  rename: async () => ({ title: '' }),
}

const routes = []
const hostCtx = {
  connection: { requestRejection: () => undefined },
  effect: (fn) => fn(),
  webServer: { register: (route) => { routes.push(route); return { dispose() {} } } },
  sessionController: fakeController,
}
apply(hostCtx, { boardPath: tmpBoardPath, workspaceCwd: tmpRoot, settleIntervalMs: 0 })

const routeFor = (pathname) => routes
  .filter((route) => (route.kind === 'exact' ? pathname === route.path : pathname.startsWith(route.path)))
  .sort((a, b) => b.path.length - a.path.length)[0]

async function hit(pathname, init = {}) {
  const route = routeFor(pathname)
  if (!route) return { status: 404, data: null }
  let raw = ''
  let status = 0
  const res = {
    statusCode: 0,
    setHeader() {},
    end(text) { raw = String(text); status = this.statusCode },
  }
  const req = {
    method: init.method ?? 'GET',
    url: pathname,
    socket: { remoteAddress: '127.0.0.1' },
    headers: init.headers ?? {},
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

const resetCalls = () => { calls.prompt.length = 0; calls.cancel.length = 0 }
const readTmp = () => JSON.parse(readFileSync(tmpBoardPath, 'utf8'))
const cardOf = (id) => readTmp().cards.find((c) => c.id === id)

// —— 1. 带 cardId：能反查出 sessionId，并按形状调 prompt ——
resetCalls()
let r = await hit('/butler/api/say', { method: 'POST', body: { cardId: 'c1', text: '别改登录页了，先修 dispatch' } })
check('say 带 cardId 返回 ok', r.data?.ok === true, JSON.stringify(r.data))
check('say 把卡上的 sessionId 解析出来了', r.data?.sessionId === 'session-doing1', String(r.data?.sessionId))
check('say 回带 cardId（调用方好核对）', r.data?.cardId === 'c1', String(r.data?.cardId))
check('say 真的调了一次 prompt', calls.prompt.length === 1, 'got=' + calls.prompt.length)

const req1 = calls.prompt[0]?.request
check('prompt 第一个参数是 request 对象（不是字符串）',
  req1 !== null && typeof req1 === 'object', typeof req1)
check('请求形状：requestId 是 uuid 样子的字符串',
  typeof req1?.requestId === 'string' && /^[0-9a-f-]{36}$/.test(req1.requestId), String(req1?.requestId))
check('请求形状：sessionId 是卡上的那个', req1?.sessionId === 'session-doing1', String(req1?.sessionId))
check('请求形状：mode 是 steer（默认插话，不是排队）', req1?.mode === 'steer', String(req1?.mode))
check('请求形状：content 是 [{type:"text", text}]',
  Array.isArray(req1?.content)
    && req1.content.length === 1
    && req1.content[0]?.type === 'text'
    && req1.content[0]?.text === '别改登录页了，先修 dispatch',
  JSON.stringify(req1?.content))
check('请求形状：正好这四个键（没多塞东西）',
  JSON.stringify(Object.keys(req1 ?? {}).sort()) === JSON.stringify(['content', 'mode', 'requestId', 'sessionId']),
  JSON.stringify(Object.keys(req1 ?? {}).sort()))
check('第二个参数是 AbortSignal（不是 undefined/字符串）',
  calls.prompt[0]?.signal instanceof AbortSignal, String(calls.prompt[0]?.signal?.constructor?.name))
check('第二个参数没被中止（能正常发）', calls.prompt[0]?.signal?.aborted === false, String(calls.prompt[0]?.signal?.aborted))

// 每次调用的 requestId 都该是新的：同一个 id 会被宿主当成重放（hasPromptRequest 直接返回 accepted）
resetCalls()
await hit('/butler/api/say', { method: 'POST', body: { cardId: 'c1', text: '第二句' } })
await hit('/butler/api/say', { method: 'POST', body: { cardId: 'c1', text: '第三句' } })
check('每次调用都 mint 新的 requestId',
  calls.prompt.length === 2 && calls.prompt[0].request.requestId !== calls.prompt[1].request.requestId,
  calls.prompt.map((c) => c.request.requestId).join(' vs '))

// —— 2. 带 sessionId：不经卡，直接指定会话 ——
resetCalls()
r = await hit('/butler/api/say', { method: 'POST', body: { sessionId: 'session-direct', text: '直接跟你会话说话' } })
check('say 带 sessionId 返回 ok', r.data?.ok === true, JSON.stringify(r.data))
check('say 带 sessionId 时原样用它', r.data?.sessionId === 'session-direct', String(r.data?.sessionId))
check('say 带 sessionId 时不回 cardId', r.data?.cardId === null, String(r.data?.cardId))
check('say 带 sessionId 也调了 prompt', calls.prompt.length === 1, 'got=' + calls.prompt.length)
check('say 带 sessionId 的请求 sessionId 对得上',
  calls.prompt[0]?.request?.sessionId === 'session-direct', String(calls.prompt[0]?.request?.sessionId))

// 两个都给：sessionId 优先（它就是更精确的寻址，别被卡上的旧值盖住）
resetCalls()
r = await hit('/butler/api/say', { method: 'POST', body: { sessionId: 'session-direct', cardId: 'c1', text: 'x' } })
check('两个都给时 sessionId 优先', r.data?.sessionId === 'session-direct', String(r.data?.sessionId))

// —— 3. mode：默认 steer，显式传 queue 才排队 ——
resetCalls()
await hit('/butler/api/say', { method: 'POST', body: { cardId: 'c1', text: '排队', mode: 'queue' } })
check('显式 mode=queue 能生效', calls.prompt[0]?.request?.mode === 'queue', String(calls.prompt[0]?.request?.mode))
resetCalls()
await hit('/butler/api/say', { method: 'POST', body: { cardId: 'c1', text: '瞎传', mode: 'interrupt' } })
check('mode 传了认不出的值：退回 steer（不悄悄退化成排队）',
  calls.prompt[0]?.request?.mode === 'steer', String(calls.prompt[0]?.request?.mode))

// —— 4. 空 text / 只有空白：明确错误，一个 prompt 都不调 ——
for (const [label, body] of [
  ['没给 text', { cardId: 'c1' }],
  ['text 是空串', { cardId: 'c1', text: '' }],
  ['text 只有空白', { cardId: 'c1', text: '   \n\t ' }],
]) {
  resetCalls()
  r = await hit('/butler/api/say', { method: 'POST', body })
  check('空 text（' + label + '）：ok:false', r.data?.ok === false, JSON.stringify(r.data))
  check('空 text（' + label + '）：报错点名 text', String(r.data?.error ?? '').includes('text'), String(r.data?.error))
  check('空 text（' + label + '）：没调 prompt', calls.prompt.length === 0, 'got=' + calls.prompt.length)
}

// —— 5. 卡不存在 / 两个寻址都没给 ——
resetCalls()
r = await hit('/butler/api/say', { method: 'POST', body: { cardId: 'c999', text: 'x' } })
check('卡不存在：ok:false', r.data?.ok === false, JSON.stringify(r.data))
check('卡不存在的报错点名卡号', String(r.data?.error ?? '').includes('c999'), String(r.data?.error))
check('卡不存在：没调 prompt', calls.prompt.length === 0, 'got=' + calls.prompt.length)

resetCalls()
r = await hit('/butler/api/say', { method: 'POST', body: { text: 'x' } })
check('两个寻址都没给：ok:false', r.data?.ok === false, JSON.stringify(r.data))
check('两个寻址都没给的报错说清缺什么',
  String(r.data?.error ?? '').includes('cardId') && String(r.data?.error ?? '').includes('sessionId'),
  String(r.data?.error))
check('两个寻址都没给：没调 prompt', calls.prompt.length === 0, 'got=' + calls.prompt.length)

// —— 6. 卡没有 sessionId：明确说「没派会话」，不能发 ——
resetCalls()
r = await hit('/butler/api/say', { method: 'POST', body: { cardId: 'c2', text: 'x' } })
check('卡没 sessionId：ok:false', r.data?.ok === false, JSON.stringify(r.data))
check('卡没 sessionId 的报错点明「还没派会话」',
  String(r.data?.error ?? '').includes('还没派会话'), String(r.data?.error))
check('卡没 sessionId：没调 prompt', calls.prompt.length === 0, 'got=' + calls.prompt.length)

// —— 7. 说一句话不该改 board.json ——
const beforeSay = readFileSync(tmpBoardPath, 'utf8')
resetCalls()
await hit('/butler/api/say', { method: 'POST', body: { cardId: 'c1', text: '只说不动板' } })
check('say 没改 board.json（一个字都没动）', readFileSync(tmpBoardPath, 'utf8') === beforeSay)
check('say 没把卡的状态挪走', cardOf('c1')?.status === 'doing', String(cardOf('c1')?.status))

// —— 8. prompt 抛错（会话已经没了）：明确错误 + 回带 sessionId 好排查 ——
const savedPrompt = fakeController.prompt
fakeController.prompt = async () => { throw new Error('session "session-doing1" not found (not attached)') }
resetCalls()
r = await hit('/butler/api/say', { method: 'POST', body: { cardId: 'c1', text: 'x' } })
check('prompt 抛错：ok:false', r.data?.ok === false, JSON.stringify(r.data))
check('prompt 抛错的报错带原始原因', String(r.data?.error ?? '').includes('not found'), String(r.data?.error))
check('prompt 抛错时回带 sessionId（好定位是哪个会话）',
  r.data?.sessionId === 'session-doing1', String(r.data?.sessionId))
fakeController.prompt = savedPrompt

// —— 9. 不是 500：这些都是「这句话没递进去」，不是服务器故障 ——
check('缺参数回 200（不是 500）', (await hit('/butler/api/say', { method: 'POST', body: {} })).status === 200)
check('卡不存在回 200（不是 500）',
  (await hit('/butler/api/say', { method: 'POST', body: { cardId: 'c999', text: 'x' } })).status === 200)

// —— 10. GET 用错方法：走 404，不该当成发消息 ——
r = await hit('/butler/api/say', { method: 'GET' })
check('GET /butler/api/say 走 404（只认 POST）', r.status === 404, 'status=' + r.status)

// ————————————————————————————————————————————————
// 二、后端：POST /butler/api/abort
// ————————————————————————————————————————————————
// 方法名是 cancel 不是 abort：sessionController 对外暴露的是 cancel({sessionId})。
// 插件里原来那处 controller.abort() 是超时用的 AbortController，不是一回事。
resetCalls()
r = await hit('/butler/api/abort', { method: 'POST', body: { cardId: 'c1' } })
check('abort 带 cardId 返回 ok', r.data?.ok === true, JSON.stringify(r.data))
check('abort 解析出了 sessionId', r.data?.sessionId === 'session-doing1', String(r.data?.sessionId))
check('abort 调的是 sessionController.cancel（不是 prompt）',
  calls.cancel.length === 1 && calls.prompt.length === 0,
  'cancel=' + calls.cancel.length + ' prompt=' + calls.prompt.length)
check('abort 传的形状是 { sessionId }',
  JSON.stringify(Object.keys(calls.cancel[0] ?? {})) === JSON.stringify(['sessionId'])
    && calls.cancel[0]?.sessionId === 'session-doing1',
  JSON.stringify(calls.cancel[0]))

// abort 不改卡的状态：状态归结算一条路管，两处都写迟早对不上
check('abort 没改卡的状态（还是 doing，等结算退回未开）',
  cardOf('c1')?.status === 'doing', String(cardOf('c1')?.status))

resetCalls()
r = await hit('/butler/api/abort', { method: 'POST', body: { sessionId: 'session-direct' } })
check('abort 带 sessionId 直接叫停', r.data?.ok === true && calls.cancel[0]?.sessionId === 'session-direct',
  JSON.stringify([r.data, calls.cancel[0]]))

resetCalls()
r = await hit('/butler/api/abort', { method: 'POST', body: { cardId: 'c2' } })
check('abort 卡没 sessionId：ok:false', r.data?.ok === false, JSON.stringify(r.data))
check('abort 卡没 sessionId：没调 cancel', calls.cancel.length === 0, 'got=' + calls.cancel.length)

resetCalls()
r = await hit('/butler/api/abort', { method: 'POST', body: {} })
check('abort 没给寻址：ok:false', r.data?.ok === false, JSON.stringify(r.data))

// cancel 抛错：明确错误
const savedCancel = fakeController.cancel
fakeController.cancel = async () => { throw new Error('session not found (not attached)') }
resetCalls()
r = await hit('/butler/api/abort', { method: 'POST', body: { cardId: 'c1' } })
check('cancel 抛错：ok:false', r.data?.ok === false, JSON.stringify(r.data))
check('cancel 抛错的报错带原始原因', String(r.data?.error ?? '').includes('not found'), String(r.data?.error))
fakeController.cancel = savedCancel

// 老宿主没有 cancel 方法：给一句人话，不是 TypeError 崩掉
delete fakeController.cancel
r = await hit('/butler/api/abort', { method: 'POST', body: { cardId: 'c1' } })
check('宿主没有 cancel：ok:false 而不是崩', r.data?.ok === false, JSON.stringify(r.data))
check('宿主没有 cancel 的报错说清「叫停不了」',
  String(r.data?.error ?? '').includes('叫停不了'), String(r.data?.error))
fakeController.cancel = savedCancel

// ————————————————————————————————————————————————
// 三、CLI：say / abort 子进程跑通
// ————————————————————————————————————————————————
// 手法照 test/archive-cli.mjs：把 scripts/butler.mjs 拷进临时根目录再跑子进程。
// 宿主那头起一个真的 HTTP 服务接 /butler/local/say 和 /butler/local/abort，
// 把收到的请求记下来——这样验的是「CLI 真的按那条路由、那个 body 发了」。
const cliRoot = mkdtempSync(join(tmpdir(), 'butler-say-cli-'))
mkdirSync(join(cliRoot, 'scripts'), { recursive: true })
const scriptPath = join(cliRoot, 'scripts', 'butler.mjs')
writeFileSync(scriptPath, readFileSync(new URL('../scripts/butler.mjs', import.meta.url)), 'utf8')
// token 文件跟 board.json 同目录（TOKEN_PATH = ROOT/.butler-token）
const TOKEN = 'test-token-say'
writeFileSync(join(cliRoot, '.butler-token'), TOKEN, 'utf8')
writeFileSync(join(cliRoot, 'board.json'), JSON.stringify({
  project: 'CLI say 测试',
  mainline: '让 CLI 能催会话',
  cards: [{ id: 'c1', title: '在做的活', status: 'doing', sessionId: 'session-cli1' }],
  proposals: [],
}, null, 2) + '\n', 'utf8')

// 假宿主：记下每次请求的 path/headers/body，回一句 ok。
// 注意必须用**异步** spawn 跑 CLI：spawnSync 会把整个事件循环钉死，
// 而这个假宿主就活在这个事件循环里——用同步的话 CLI 那边永远等不到响应，必然超时。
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
    res.end(JSON.stringify({ ok: true, sessionId: 'session-cli1', mode: body?.mode ?? 'steer' }))
  })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const cliPort = server.address().port

let runSeq = 0
/**
 * 跑一次 CLI，等它退干净。
 *
 * 子进程的 stdout/stderr 走临时文件而不是管道：Windows 沙箱禁管道 stdio（EPERM），
 * 而且管道一挂上，子进程里未关的 keep-alive 句柄会让这里一直等（实测卡死）。
 * 文件句柄这条路通，exit code 也照样能拿到（同 test/archive-cli.mjs）。
 */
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

try {
  // —— CLI say：位置参数 → body {cardId, text} ——
  served.length = 0
  const sayRun = await runCli('say', 'c1', '别修那个了先修这个')
  check('CLI say：退出码 0', sayRun.status === 0, 'code=' + sayRun.status + ' err=' + sayRun.stderr.trim())
  check('CLI say：打到 /butler/local/say', served[0]?.url?.startsWith('/butler/local/say') === true,
    String(served[0]?.url))
  check('CLI say：带 x-butler-token', served[0]?.headers?.['x-butler-token'] === TOKEN,
    String(served[0]?.headers?.['x-butler-token']))
  check('CLI say：body 带 cardId', served[0]?.body?.cardId === 'c1', JSON.stringify(served[0]?.body))
  check('CLI say：body 带 text（中文没被 GBK 吃掉）',
    served[0]?.body?.text === '别修那个了先修这个', JSON.stringify(served[0]?.body?.text))
  check('CLI say：默认不带 mode（后端按 steer 处理）',
    served[0]?.body?.mode === undefined, String(served[0]?.body?.mode))
  check('CLI say：stdout 说清发给了谁', /已发给会话/.test(sayRun.stdout), sayRun.stdout.trim())

  // —— CLI say --queue：显式排队 ——
  served.length = 0
  const queueRun = await runCli('say', 'c1', '接着干这个', '--queue')
  check('CLI say --queue：退出码 0', queueRun.status === 0, 'code=' + queueRun.status + ' err=' + queueRun.stderr.trim())
  check('CLI say --queue：body 带 mode=queue', served[0]?.body?.mode === 'queue', String(served[0]?.body?.mode))
  check('CLI say --queue：stdout 说明是排队', /排队/.test(queueRun.stdout), queueRun.stdout.trim())

  // —— CLI say --session：不经卡，直接指定会话 ——
  served.length = 0
  const sessRun = await runCli('say', '--session', 'session-direct', '直接说')
  check('CLI say --session：退出码 0', sessRun.status === 0, 'code=' + sessRun.status + ' err=' + sessRun.stderr.trim())
  check('CLI say --session：body 带 sessionId 不带 cardId',
    served[0]?.body?.sessionId === 'session-direct' && served[0]?.body?.cardId === undefined,
    JSON.stringify(served[0]?.body))
  check('CLI say --session：text 是 --session 后面那段',
    served[0]?.body?.text === '直接说', JSON.stringify(served[0]?.body?.text))

  // —— CLI say --file：长中文走文件（Windows 命令行 GBK 坑的正解）——
  const textFile = join(cliRoot, '长文本.txt')
  const longText = '这一段是写进文件的，因为 Windows 命令行传长中文会被 GBK 掐断。'.repeat(4)
  writeFileSync(textFile, longText, 'utf8')
  served.length = 0
  const fileRun = await runCli('say', 'c1', '--file', textFile)
  check('CLI say --file：退出码 0', fileRun.status === 0, 'code=' + fileRun.status + ' err=' + fileRun.stderr.trim())
  check('CLI say --file：正文来自文件（一字不差）',
    served[0]?.body?.text === longText, JSON.stringify(String(served[0]?.body?.text).slice(0, 40)))

  // —— CLI say：空文本 → 退出码 2，一个请求都不发 ——
  served.length = 0
  const emptyRun = await runCli('say', 'c1', '   ')
  check('CLI say 空文本：退出码 2', emptyRun.status === 2, 'code=' + emptyRun.status)
  check('CLI say 空文本：报错说清文本不能空', /文本不能空/.test(emptyRun.stderr), emptyRun.stderr.trim())
  check('CLI say 空文本：一个请求都没发', served.length === 0, 'got=' + served.length)

  // —— CLI say：缺参数 → 退出码 2 ——
  served.length = 0
  const noArgRun = await runCli('say')
  check('CLI say 缺参数：退出码 2', noArgRun.status === 2, 'code=' + noArgRun.status)
  check('CLI say 缺参数：用法里带 --file 提示', /--file/.test(noArgRun.stderr), noArgRun.stderr.trim())
  check('CLI say 缺参数：一个请求都没发', served.length === 0, 'got=' + served.length)

  // —— CLI abort ——
  served.length = 0
  const abortRun = await runCli('abort', 'c1')
  check('CLI abort：退出码 0', abortRun.status === 0, 'code=' + abortRun.status + ' err=' + abortRun.stderr.trim())
  check('CLI abort：打到 /butler/local/abort', served[0]?.url?.startsWith('/butler/local/abort') === true,
    String(served[0]?.url))
  check('CLI abort：body 带 cardId', served[0]?.body?.cardId === 'c1', JSON.stringify(served[0]?.body))
  check('CLI abort：stdout 说清卡等结算退回未开', /退回「未开」/.test(abortRun.stdout), abortRun.stdout.trim())

  served.length = 0
  const abortSessRun = await runCli('abort', '--session', 'session-direct')
  check('CLI abort --session：退出码 0', abortSessRun.status === 0,
    'code=' + abortSessRun.status + ' err=' + abortSessRun.stderr.trim())
  check('CLI abort --session：body 带 sessionId', served[0]?.body?.sessionId === 'session-direct',
    JSON.stringify(served[0]?.body))

  // —— CLI 用法里补了 say / abort 两条 ——
  const helpRun = await runCli('--help')
  check('CLI --help 里列了 say', /butler\.mjs say/.test(helpRun.stdout), '')
  check('CLI --help 里列了 abort', /butler\.mjs abort/.test(helpRun.stdout), '')
  check('CLI --help 里说明「真实会话不是子代理」', /不是子代理/.test(helpRun.stdout), '')
} finally {
  await new Promise((resolve) => server.close(resolve))
}

// ————————————————————————————————————————————————
// 四、前端：只在「在做 + 有 sessionId」的卡上给入口
// ————————————————————————————————————————————————
// 两半都用源码结构断言 + 真渲染。先做源码结构断言（防手滑删掉），
// 再用假 react / 假 DOM 真渲染一遍，验按钮到底挂在哪些卡上。
const clientSource = readFileSync(new URL('../src/dsh-butler/client.js', import.meta.url), 'utf8')
const panelHtml = readFileSync(new URL('../src/dsh-butler/panel.html', import.meta.url), 'utf8')
const panelSource = /<script>([\s\S]*?)<\/script>/.exec(panelHtml)?.[1] ?? ''

check('client.js 里有 canSay 判断', /const canSay = /.test(clientSource), '')
check('client.js 里 canSay 只认 doing', /const canSay = \(card\) => String\(card\?\.status \?\? ''\) === 'doing'/.test(clientSource), '')
check('client.js 里 canSay 要求有 sessionId', /const canSay = [\s\S]{0,400}sessionId/.test(clientSource), '')
check('client.js 里发消息走 api/say', /call\('say'/.test(clientSource), '')
check('client.js 里叫停走 api/abort', /call\('abort'/.test(clientSource), '')
check('client.js 里发消息的 toast 带会话代号', /已发给会话 ' \+ sessionId\.slice\(0, 8\)/.test(clientSource), '')

// panel.html 收敛成壳之后（t17），「发消息/叫停」这两颗按钮只在 client.js 里画一次。
// 原来这里还断言 panel.html 自己那份实现（api/say、.editbar button.say 等），
// 那些类名和 CSS 变量随第二套实现一起没了。现在该断言的是：
// 壳能把这唯一一套 UI 拉起来——否则按钮写得再对，也到不了用户眼前。
check('panel.html 是壳：加载 client.js', /<script src="client\.js"><\/script>/.test(panelHtml), '')
check('panel.html 是壳：加载 vendor react', /<script src="vendor\/react\.js"><\/script>/.test(panelHtml), '')
check('panel.html 是壳：加载 vendor react-dom', /<script src="vendor\/react-dom\.js"><\/script>/.test(panelHtml), '')
check('panel.html 是壳：挂载时点名调 apply()', /__butlerPanelApi\.apply\(/.test(panelHtml), '')
check('panel.html 是壳：标记独立窗口', /__BUTLER_STANDALONE__\s*=\s*true/.test(panelHtml), '')
// 壳里不该再有业务动作：出现 api/say 之类就说明第二套实现又长回来了。
check('panel.html 里不再有第二套写操作实现', !/api\/(say|abort|review|board|archive)/.test(panelHtml), '')

// —— 真渲染 client.js：假 react + 假 fetch，把按钮按卡拉出来 ——
{
  const fakeBoard = {
    project: '前端 say 测试',
    mainline: '只在能说话的卡上给入口',
    cards: [
      // 该有入口的：在做 + 有会话
      { id: 'c1', title: '在做有会话', status: 'doing', sessionId: 'session-front1' },
      // 不该有入口的三种
      { id: 'c2', title: '在做没会话', status: 'doing' },
      { id: 'c3', title: '待验收有会话', status: 'review', sessionId: 'session-front2' },
      { id: 'c4', title: '干完有会话', status: 'done', sessionId: 'session-front3' },
      // 归档的在做卡：连主列都不进，更不该给入口
      { id: 'c5', title: '归档的在做卡', status: 'doing', sessionId: 'session-front4', archivedAt: '2026-10-28T00:00:00.000Z' },
    ],
    proposals: [],
  }

  const states = []
  const refs = []
  const effectsRun = new Set()
  let hookIdx = 0
  let dirty = false
  const fakeReact = {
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
  const prevDocument = globalThis.document
  const prevWindow = globalThis.window
  const prevLocalStorage = globalThis.localStorage
  const prevLocation = globalThis.location
  const prevFetch = globalThis.fetch
  const prevConfirm = globalThis.confirm
  const prevPrompt = globalThis.prompt
  const storageMap = new Map()
  globalThis.document = {
    baseURI: 'http://dsh.internal/',
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
    getElementById: () => null,
    createElement: () => noopEl,
    body: noopEl,
  }
  globalThis.localStorage = {
    getItem: (key) => (storageMap.has(key) ? storageMap.get(key) : null),
    setItem: (key, value) => { storageMap.set(key, String(value)) },
    removeItem: (key) => { storageMap.delete(key) },
  }
  globalThis.location = { origin: 'http://127.0.0.1:60578' }
  globalThis.window = globalThis
  // 照真宿主：Electron 里 prompt() 直接抛，不是返回 null。
  // 谁再把它请回来，运行时立刻炸——不只靠文本断言。
  globalThis.prompt = () => { throw new Error('prompt() is not supported.') }

  const frontRequests = []
  globalThis.fetch = async (url, init) => {
    frontRequests.push({
      url: String(url),
      method: init?.method ?? 'GET',
      body: init?.body ? JSON.parse(init.body) : null,
    })
    return { json: async () => ({ ok: true, board: fakeBoard, sessions: [] }) }
  }
  // confirmThrows：让桩照「被换成抛异常的宿主」那样炸，专门跑 client.js 里叫停那处 catch。
  let confirmThrows = false
  globalThis.confirm = () => {
    if (confirmThrows) throw new Error('confirm() is not supported.')
    return true
  }

  let capturedMod = null
  let panelEl = null
  globalThis.window.__ModuleLoader__ = { load: (mod) => { capturedMod = mod } }
  // eslint-disable-next-line no-new-func
  new Function('window', clientSource)(globalThis.window)
  const mod = capturedMod.factory((name) => {
    if (name === 'react') return fakeReact
    if (name === 'react-dom/client') return { createRoot: () => ({ render: (el) => { panelEl = el } }) }
    throw new Error('未知模块：' + name)
  })
  mod.apply({ get: () => undefined })
  const Panel = panelEl.type

  let tree = null
  const renderPanel = async () => {
    for (let i = 0; i < 40; i += 1) {
      hookIdx = 0
      dirty = false
      tree = Panel({ ctx: { get: () => undefined } })
      if (!dirty) break
      await new Promise((res) => setTimeout(res, 5))
    }
    await new Promise((res) => setTimeout(res, 40))
    hookIdx = 0
    tree = Panel({ ctx: { get: () => undefined } })
  }
  const walk = (node, out = []) => {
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
  const text = (node) => {
    if (node === null || node === undefined || node === false) return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(text).join('')
    const kids = node.props?.children ?? []
    return (Array.isArray(kids) ? kids : [kids]).map(text).join('')
  }
  const nodes = () => walk(tree)
  const pencils = () => nodes().filter((n) => n.type === 'button' && text(n) === '✎')
  const buttonOf = (label) => nodes().find((n) => n.type === 'button' && text(n) === label)

  await renderPanel()
  // 排序是 doing → review → todo → done，归档不进主列：
  // 铅笔顺序 = c1(doing) / c2(doing) / c3(review) / c4(done)
  check('前端：板上 4 张卡 4 个铅笔（归档卡不进主列）', pencils().length === 4, 'got=' + pencils().length)

  // c1（在做 + 有会话）：编辑条里该有「发消息」「叫停」
  pencils()[0].props.onClick()
  await renderPanel()
  check('前端：在做 + 有会话的卡编辑条里有「发消息」', buttonOf('发消息') !== undefined, '')
  check('前端：在做 + 有会话的卡编辑条里有「叫停」', buttonOf('叫停') !== undefined, '')

  // c2（在做但没会话）：不给入口
  pencils()[1].props.onClick()
  await renderPanel()
  check('前端：在做但没会话的卡没有「发消息」', buttonOf('发消息') === undefined, '')
  check('前端：在做但没会话的卡没有「叫停」', buttonOf('叫停') === undefined, '')

  // c3（待验收）：跑完了，不给
  pencils()[2].props.onClick()
  await renderPanel()
  check('前端：待验收的卡没有「发消息」', buttonOf('发消息') === undefined, '')
  check('前端：待验收的卡没有「叫停」', buttonOf('叫停') === undefined, '')

  // c4（已收）：不给
  pencils()[3].props.onClick()
  await renderPanel()
  check('前端：已收的卡没有「发消息」', buttonOf('发消息') === undefined, '')
  check('前端：已收的卡没有「叫停」', buttonOf('叫停') === undefined, '')

  // 点 c1 的「发消息」→ t47 起先摊输入条，不发请求；填好点「发出去」才 POST api/say { cardId, text }
  // 病根：宿主 Electron 的 prompt 是抛异常的桩，原来「取 prompt 返回值当正文」那一行一进就抛，
  // onClick 断在半路——请求不发、toast 不弹，用户只看到「点了没反应」。
  pencils()[0].props.onClick()
  await renderPanel()
  frontRequests.length = 0
  buttonOf('发消息').props.onClick()
  await new Promise((res) => setTimeout(res, 60))
  await renderPanel()
  // c121 起主线与短期目标各有一个常驻多行框，数 textarea 不能当「输入条摊开了」。
  const PERSISTENT_AREAS = ['下一条短期目标', '一句话说清这条线要往哪走']
  const textareasOf = () => nodes().filter(
    (n) => n.type === 'textarea' && !PERSISTENT_AREAS.includes(n.props?.placeholder))
  check('前端：点「发消息」不发 POST（先摊输入条）',
    frontRequests.filter((req) => req.method === 'POST').length === 0,
    JSON.stringify(frontRequests.map((req) => req.method + ' ' + req.url)))
  check('前端：点「发消息」后摊出 1 个输入框', textareasOf().length === 1, 'got=' + textareasOf().length)
  check('前端：输入条里就有「发出去」「取消」两颗按钮',
    buttonOf('发出去') !== undefined && buttonOf('取消') !== undefined)

  // 空正文点「发出去」：一个请求都不发，但要说一句
  frontRequests.length = 0
  buttonOf('发出去').props.onClick()
  await new Promise((res) => setTimeout(res, 60))
  await renderPanel()
  check('前端：空正文点「发出去」一个请求都不发',
    frontRequests.filter((req) => req.method === 'POST').length === 0,
    JSON.stringify(frontRequests.map((req) => req.method + ' ' + req.url)))
  check('前端：空正文点「发出去」toast 有字',
    nodes().some((n) => text(n) === '说点什么呢？空消息没发出去'),
    JSON.stringify(nodes().map(text).filter((t) => t.includes('空消息')).slice(0, 3)))

  // 填一句再发
  textareasOf()[0].props.onChange({ target: { value: '把登录页那条路砍掉' } })
  await renderPanel()
  frontRequests.length = 0
  buttonOf('发出去').props.onClick()
  await new Promise((res) => setTimeout(res, 60))
  await renderPanel()
  const sayPost = frontRequests.find((req) => req.method === 'POST' && req.url.includes('butler/api/say'))
  check('前端：填完点「发出去」发了 POST api/say', sayPost !== undefined,
    JSON.stringify(frontRequests.map((req) => req.url)))
  check('前端：发消息 body 带 cardId=c1', sayPost?.body?.cardId === 'c1', String(sayPost?.body?.cardId))
  check('前端：发消息 body 带输入条里填的文字',
    sayPost?.body?.text === '把登录页那条路砍掉', JSON.stringify(sayPost?.body?.text))
  check('前端：发消息 body 不带 sessionId（后端按卡反查）',
    sayPost?.body?.sessionId === undefined, String(sayPost?.body?.sessionId))
  check('前端：发消息 toast 带会话代号（前 8 位）',
    nodes().some((n) => text(n).includes('已发给会话 session-')), JSON.stringify(
      nodes().filter((n) => text(n).includes('已发给')).map(text).slice(0, 3)))
  check('前端：发出去之后输入条收起', textareasOf().length === 0, 'got=' + textareasOf().length)

  // 摊开再点「取消」：收起，一个请求都不发
  buttonOf('发消息').props.onClick()
  await renderPanel()
  check('前端：再点「发消息」又能摊开', textareasOf().length === 1, 'got=' + textareasOf().length)
  frontRequests.length = 0
  buttonOf('取消').props.onClick()
  await new Promise((res) => setTimeout(res, 60))
  await renderPanel()
  check('前端：点「取消」一个请求都不发',
    frontRequests.filter((req) => req.method === 'POST').length === 0,
    JSON.stringify(frontRequests.map((req) => req.method + ' ' + req.url)))
  check('前端：点「取消」输入条收起', textareasOf().length === 0, 'got=' + textareasOf().length)
  check('前端：取消后「发消息」还在', buttonOf('发消息') !== undefined)

  // 点 c1 的「叫停」→ POST api/abort { cardId }
  frontRequests.length = 0
  buttonOf('叫停').props.onClick()
  await new Promise((res) => setTimeout(res, 60))
  await renderPanel()
  const abortPost = frontRequests.find((req) => req.method === 'POST' && req.url.includes('butler/api/abort'))
  check('前端：点「叫停」发了 POST api/abort', abortPost !== undefined,
    JSON.stringify(frontRequests.map((req) => req.url)))
  check('前端：叫停 body 带 cardId=c1', abortPost?.body?.cardId === 'c1', String(abortPost?.body?.cardId))

  // confirm 抛异常（宿主哪天把它也换成抛错的桩）：catch 那条路得走通——
  // onClick 正常返回、一个 POST 都不发、明说「没叫停成」。
  confirmThrows = true
  frontRequests.length = 0
  // onClick 是 async：它内部炸了不会同步抛，而是返回一个被拒的 promise。同步抛和被拒两头都接住。
  let abortThrown = null
  try {
    const clicked = buttonOf('叫停').props.onClick()
    if (clicked && typeof clicked.catch === 'function') clicked.catch((err) => { abortThrown = err })
    await new Promise((res) => setTimeout(res, 60))
    await renderPanel()
  } catch (err) {
    abortThrown = err
  }
  check('前端：叫停 confirm 抛异常：onClick 没把异常漏出来', abortThrown === null,
    String(abortThrown?.stack ?? abortThrown))
  check('前端：叫停 confirm 抛异常：一个 POST 都不发',
    frontRequests.filter((req) => req.method === 'POST').length === 0,
    JSON.stringify(frontRequests.map((req) => req.method + ' ' + req.url)))
  check('前端：叫停 confirm 抛异常：toast 说「这儿弹不出确认框，没叫停成」',
    nodes().some((n) => text(n) === '这儿弹不出确认框，没叫停成'),
    JSON.stringify(nodes().filter((n) => text(n).includes('确认框')).map(text)))
  confirmThrows = false

  // 恢复全局环境，别污染后面的断言
  globalThis.document = prevDocument
  globalThis.window = prevWindow
  globalThis.localStorage = prevLocalStorage
  globalThis.location = prevLocation
  globalThis.fetch = prevFetch
  globalThis.confirm = prevConfirm
  globalThis.prompt = prevPrompt
}

// ————————————————————————————————————————————————
// 五、收尾：真实 board.json 一个字节没动
// ————————————————————————————————————————————————
checkRealBoardUnchanged(REAL_BOARD, check)

rmSync(tmpRoot, { recursive: true, force: true })
rmSync(cliRoot, { recursive: true, force: true })

console.log(failures.length ? `\n${failures.length} 项失败（共 ${checks} 条断言）` : `\n全绿（共 ${checks} 条断言）`)
process.exit(failures.length ? 1 : 0)
