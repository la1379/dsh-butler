// test/panel-e2e.mjs —— 真浏览器的主链路测试：加卡 → 打回 → 通过。
//
// 防的是已经踩过一次的坑：3082 条断言全绿，但按钮是死的。假 react / 假 window
// 那套测的是「onClick 调下去会发生什么」，测不到「这颗按钮人点不点得动」。
// 这条测试真的开一个 Edge、真的渲染 React、真的按 CSS 像素坐标发鼠标事件，
// 走不通就红。
//
// 四段，每段单独报，哪段挂了一眼看得出：
//   一、把 ctx.webServer.register 的路由声明变成真能监听端口的 http 服务
//   二、起 Edge（headless=new），拿到 page target 的 CDP session
//   三、主链路断言（打回 / 通过 / 加卡 / 派卡按钮 / 遮罩反向验证）
//   四、收尾：关 ws、杀 Edge、关服务、删临时目录
//
// 零依赖：不 npm i playwright / puppeteer。用 Node 自带的 WebSocket 直连 Edge 的
// CDP（Node 24 全局有 WebSocket），浏览器用本机装的 Edge。
// Edge 不在 → skip（不算失败），别的机器 clone 下来照样能跑。
//
// 绝不碰仓库根的真 board.json：板在 mkdtemp 出来的临时目录里。
// 绝不 process.exit()：只设 process.exitCode（Windows 上 exit 撞 libuv 会崩）。

import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../src/dsh-butler/index.js'
import { createReporter } from './_lib/assert.mjs'

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
const MOUNT_ID = 'dsh-butler-fab'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const { check, skip, finish } = createReporter()

// —— 一、路由声明 → 真的 http 服务 ——
// apply() 只把路由对象塞进 routes 数组，不监听端口。这里自己分发：
//   先找 kind === 'exact' 且 path 全等的；
//   再找 kind === 'prefix' 且路径以 path 开头的——多个命中取**最长**的，
//   不让短前缀抢走长前缀的请求。
// node 原生 res 有 statusCode / setHeader / end，直接交给 handler，不用包。
function startServer(routes) {
  const requests = [] // 服务端请求流水：{ method, pathname, body }
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    const record = { method: String(req.method ?? 'GET'), pathname, body: null, status: 0, response: '', handlerError: undefined }
    // 把 handler 写回的响应也记进流水：断言要能说出服务端到底回了什么
    const originalEnd = res.end.bind(res)
    res.end = (chunk, ...rest) => {
      record.status = res.statusCode
      record.response += chunk == null ? '' : (Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk))
      return originalEnd(chunk, ...rest)
    }
    // 边收边抄一份 body。handler 自己也会挂 req 的 data/end（readBody），而流的 data
    // 是边到达边广播给**当时已挂好**的监听器的：这里先挂的监听器不能把流拉进
    // flowing 模式，否则 handler 后挂的 readBody 会漏掉它挂之前已经发过的数据。
    // 所以先把流按住（pause），等 handler 挂好监听器后下一轮再放开（resume）。
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.pause()
    setImmediate(() => req.resume())
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      let body = null
      try { body = raw ? JSON.parse(raw) : null } catch { body = raw }
      record.body = body
    })
    requests.push(record)
    const exact = routes.find((route) => route.kind === 'exact' && route.path === pathname)
    const prefix = routes
      .filter((route) => route.kind === 'prefix' && pathname.startsWith(route.path))
      .sort((a, b) => b.path.length - a.path.length)[0]
    const route = exact ?? prefix
    if (!route) {
      res.statusCode = 404
      res.end('no route: ' + pathname)
      return
    }
    Promise.resolve(route.handler(req, res)).catch((error) => {
      record.handlerError = String(error?.message ?? error)
      res.statusCode = 500
      res.end('handler threw: ' + String(error?.message ?? error))
    })
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, requests }))
  })
}

// —— 二、起 Edge，拿 page target ——
async function launchEdge(profileDir) {
  const child = spawn(EDGE, [
    '--headless=new',
    '--disable-extensions',
    '--remote-debugging-port=0',
    '--user-data-dir=' + profileDir,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--window-size=1200,900',
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] })

  let wsUrl = ''
  let spawnError = null
  child.on('error', (error) => { spawnError = error })
  child.stderr.on('data', (buf) => {
    const match = /DevTools listening on (ws:\/\/\S+)/.exec(String(buf))
    if (match && !wsUrl) wsUrl = match[1]
  })

  const deadline = Date.now() + 20000
  while (!wsUrl && !spawnError && Date.now() < deadline) await sleep(100)
  if (!wsUrl) {
    child.kill()
    throw spawnError ?? new Error('20 秒内没等到 DevTools listening')
  }
  return { child, wsUrl }
}

async function connectCdp(wsUrl) {
  const ws = new WebSocket(wsUrl)
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', () => reject(new Error('CDP 的 ws 连不上：' + wsUrl)), { once: true })
  })
  let seq = 0
  const pending = new Map()
  const send = (method, params = {}, sessionId) => {
    const id = ++seq
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
    return new Promise((resolve, reject) => pending.set(id, { resolve, reject }))
  }
  ws.addEventListener('message', (event) => {
    const text = typeof event.data === 'string' ? event.data : String(event.data)
    const message = JSON.parse(text)
    if (message.id && pending.has(message.id)) {
      const job = pending.get(message.id)
      pending.delete(message.id)
      if (message.error) job.reject(new Error(String(message.method) + ' ' + JSON.stringify(message.error)))
      else job.resolve(message.result)
    }
  })
  return { ws, send }
}

// —— 三、主链路 ——
async function main() {
  if (!existsSync(EDGE)) {
    skip('真浏览器主链路（加卡 → 打回 → 通过）', '本机没有 Edge（' + EDGE + '），这条跑不了')
    finish()
    return
  }

  // 板放临时目录，绝不碰仓库根的真 board.json
  const tmpRoot = mkdtempSync(join(tmpdir(), 'butler-panel-e2e-'))
  const tmpBoardPath = join(tmpRoot, 'board.json')
  const newTitle = '端到端丁'
  const rejectReason = '端到端测试：第二条验收没跑'
  writeFileSync(tmpBoardPath, JSON.stringify({
    project: '端到端测试',
    mainline: '把主链路走通',
    cards: [
      // e1 带正文：派卡预览要求卡上有 prompt，空正文的卡在面板那头就被拦下，走不到 dispatch
      { id: 'e1', title: '端到端甲', status: 'todo', prompt: '把主链路测试跑一遍', note: '未开、没会话的卡' },
      { id: 'e2', title: '端到端乙', status: 'review', sessionId: 'session-e2e0001', note: '待验收的卡' },
    ],
    proposals: [],
  }, null, 2) + '\n', 'utf8')

  // 数据目录也指进临时目录：默认会落到 ~/.dsh/butler/workspaces/ 下，那是真数据
  const routes = []
  const hostCtx = {
    connection: { requestRejection: () => undefined },
    effect: (fn) => fn(),
    webServer: { register: (route) => { routes.push(route); return { dispose() {} } } },
  }
  apply(hostCtx, {
    boardPath: tmpBoardPath,
    workspaceCwd: tmpRoot,
    dataDir: join(tmpRoot, 'data'),
  })

  const { server, port, requests } = await startServer(routes)
  const base = 'http://127.0.0.1:' + port
  const readBoard = () => JSON.parse(readFileSync(tmpBoardPath, 'utf8'))
  const countRequests = (method, pathname) =>
    requests.filter((item) => item.method === method && item.pathname === pathname).length
  const lastRequest = (method, pathname) => {
    const hits = requests.filter((item) => item.method === method && item.pathname === pathname)
    return hits[hits.length - 1]
  }
  // 在 node 这头等某条请求数涨上去（响应回来才有记录）
  const waitForRequests = async (method, pathname, atLeast, timeoutMs = 8000) => {
    const deadline = Date.now() + timeoutMs
    while (countRequests(method, pathname) < atLeast) {
      if (Date.now() > deadline) throw new Error('等不到 ' + method + ' ' + pathname + ' 到 ' + atLeast + ' 条')
      await sleep(50)
    }
  }

  let child = null
  let ws = null
  let cleanupIssue = ''
  try {
    const launched = await launchEdge(join(tmpRoot, 'profile'))
    child = launched.child
    const cdp = await connectCdp(launched.wsUrl)
    ws = cdp.ws
    const send = cdp.send

    const { targetInfos } = await send('Target.getTargets')
    const pageTarget = targetInfos.find((target) => target.type === 'page')
    if (!pageTarget) throw new Error('Edge 起来了但找不到 page target')
    const { sessionId } = await send('Target.attachToTarget', { targetId: pageTarget.targetId, flatten: true })

    await send('Page.enable', {}, sessionId)
    await send('Runtime.enable', {}, sessionId)
    // 视口定死：坐标不随窗口大小飘
    await send('Emulation.setDeviceMetricsOverride', {
      width: 1200, height: 900, deviceScaleFactor: 1, mobile: false,
    }, sessionId)

    const evaluate = async (expression) => {
      const result = await send('Runtime.evaluate', {
        expression, returnByValue: true, awaitPromise: true,
      }, sessionId)
      if (result.exceptionDetails) {
        throw new Error('页面里抛了：' + String(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text))
      }
      return result.result?.value
    }

    const waitFor = async (expression, label, timeoutMs = 10000) => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (await evaluate(expression)) return true
        await sleep(50)
      }
      throw new Error('等不到：' + label)
    }

    // 真鼠标点击：按 CSS 像素坐标连发 mousePressed + mouseReleased
    const mouseClick = async (x, y) => {
      for (const type of ['mousePressed', 'mouseReleased']) {
        await send('Input.dispatchMouseEvent', {
          type, x, y, button: 'left', clickCount: 1,
          buttons: type === 'mousePressed' ? 1 : 0,
        }, sessionId)
      }
    }

    const mountExpr = 'document.getElementById(' + JSON.stringify(MOUNT_ID) + ')'
    // 卡壳 = 左边框 3px solid 的那层（跟 test/panel-review.mjs 同一个判据）
    const cardShell = (cardTitle) => `Array.from(${mountExpr}.querySelectorAll('div')).find((el) =>
      String(el.style.borderLeft || '').startsWith('3px solid ') && el.innerText.includes(${JSON.stringify(cardTitle)}))`
    // 某张卡里、文字正好是 label 的那颗按钮的中心坐标
    const centerOfButton = async (label, cardTitle) => {
      const point = await evaluate(`(() => {
        const card = ${cardShell(cardTitle)}
        if (!card) return null
        const button = Array.from(card.querySelectorAll('button')).find((el) => el.innerText === ${JSON.stringify(label)})
        if (!button) return null
        const rect = button.getBoundingClientRect()
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
      })()`)
      if (!point) throw new Error('页面上找不到「' + cardTitle + '」这张卡的「' + label + '」按钮')
      return point
    }
    // 整页范围内文字正好是 label 的第 n 颗按钮（加卡那一行不在任何卡壳里）
    const centerOfGlobalButton = async (label) => {
      const point = await evaluate(`(() => {
        const button = Array.from(${mountExpr}.querySelectorAll('button')).find((el) => el.innerText === ${JSON.stringify(label)})
        if (!button) return null
        const rect = button.getBoundingClientRect()
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
      })()`)
      if (!point) throw new Error('页面上找不到「' + label + '」按钮')
      return point
    }
    const centerOfSelector = async (selector) => {
      const point = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)})
        if (!el) return null
        const rect = el.getBoundingClientRect()
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
      })()`)
      if (!point) throw new Error('页面上找不到 ' + selector)
      return point
    }
    const hasGlobalButton = (label) => evaluate(
      `Array.from(${mountExpr}.querySelectorAll('button')).some((el) => el.innerText === ${JSON.stringify(label)})`,
    )
    const toastText = () => evaluate(`(() => {
      const toast = Array.from(${mountExpr}.querySelectorAll('div')).find(
        (el) => el.style.padding === '6px 13px' && el.innerText.trim())
      return toast ? toast.innerText.trim() : ''
    })()`)

    // —— 1. 页面真的起来了（这条挂了后面全没意义，先断言它） ——
    await send('Page.navigate', { url: base + '/butler/panel' }, sessionId)
    await waitFor(mountExpr + ' && ' + mountExpr + '.childElementCount > 0', '面板挂载点里出现内容')
    await waitFor(
      'document.body.innerText.includes("端到端甲") && document.body.innerText.includes("端到端乙")',
      '页面上出现两张卡的标题',
    )
    check('页面起来了：挂载点里有内容，两张卡的标题都在页面上', true)

    // —— 2. 卡片数对 ——
    const cardCount = await evaluate(`Array.from(${mountExpr}.querySelectorAll('div'))
      .filter((el) => String(el.style.borderLeft || '').startsWith('3px solid ')).length`)
    check('页面上渲染出 2 张卡', cardCount === 2, 'count=' + cardCount)

    // c121 起主线与短期目标各有一个常驻多行框，`document.querySelectorAll('textarea')`
    // 在页面一加载就不再是 0，也不能用 `querySelector('textarea')` 取「第一个」——
    // 它取到的是短期目标那条常驻框，字会输进便签里，打回请求永远不发。
    // 按打回输入条自己的 placeholder 认（唯一一处带「跑偏了」的框）。
    const REJECT_AREA = 'textarea[placeholder*="跑偏了"]'
    const rejectAreaCount = `document.querySelectorAll(${JSON.stringify(REJECT_AREA)}).length`
    // —— 3. 打回（c105 修的那条路的真机验证） ——
    const reviewPostsBefore = countRequests('POST', '/butler/api/review')
    const rejectPoint = await centerOfButton('打回', '端到端乙')
    await mouseClick(rejectPoint.x, rejectPoint.y)
    await waitFor(rejectAreaCount + ' > 0', '打回输入条摊开')
    check('点「打回」后输入条摊开（出现 textarea）', true)
    await sleep(250)
    check(
      '点「打回」这一步不发 POST /butler/api/review（只摊输入条）',
      countRequests('POST', '/butler/api/review') === reviewPostsBefore,
      'count=' + countRequests('POST', '/butler/api/review'),
    )
    check('输入条里有「确认打回」按钮', await hasGlobalButton('确认打回'))

    // 输入原因：真鼠标点进 textarea 聚焦，再用 CDP 的 insertText 输入。
    // 不走「改 .value + 派 input 事件」：React 受控组件认原生 setter，那样写状态不更新。
    const textareaPoint = await centerOfSelector(REJECT_AREA)
    await mouseClick(textareaPoint.x, textareaPoint.y)
    await send('Input.insertText', { text: rejectReason }, sessionId)
    await sleep(150)
    const typedValue = await evaluate('document.querySelector(' + JSON.stringify(REJECT_AREA) + ').value')
    check('原因输入进了输入条', typedValue === rejectReason, 'value=' + JSON.stringify(typedValue))

    const confirmPoint = await centerOfButton('确认打回', '端到端乙')
    await mouseClick(confirmPoint.x, confirmPoint.y)
    await waitForRequests('POST', '/butler/api/review', reviewPostsBefore + 1)
    await sleep(400)
    const rejectPost = lastRequest('POST', '/butler/api/review')
    check('点「确认打回」后 POST /butler/api/review 共 ' + (reviewPostsBefore + 1) + ' 条', countRequests('POST', '/butler/api/review') === reviewPostsBefore + 1,
      'count=' + countRequests('POST', '/butler/api/review'))
    check('打回请求 body 的 verdict 是 reject', rejectPost?.body?.verdict === 'reject', JSON.stringify(rejectPost?.body))
    check('打回请求 body 带输入的那句原因', rejectPost?.body?.reason === rejectReason, JSON.stringify(rejectPost?.body))
    check('打回请求 body 的 cardId 是 e2', rejectPost?.body?.cardId === 'e2', JSON.stringify(rejectPost?.body))
    const e2 = readBoard().cards.find((card) => card.id === 'e2')
    check('磁盘上 e2 退回 todo', e2?.status === 'todo', 'status=' + e2?.status + ' http=' + rejectPost?.status + ' 响应=' + JSON.stringify(rejectPost?.response) + ' err=' + JSON.stringify(rejectPost?.handlerError))
    check('磁盘上 e2 的 note 含那句原因', String(e2?.note ?? '').includes(rejectReason), 'note=' + JSON.stringify(e2?.note))

    // —— 4. 通过 ——
    // 服务端直接改板补一张 review 卡，再 reload（面板轮询是 10 秒一次，不赌它）
    const boardNow = readBoard()
    boardNow.cards.push({ id: 'e3', title: '端到端丙', status: 'review', sessionId: 'session-e2e0003', note: '第二张待验收' })
    writeFileSync(tmpBoardPath, JSON.stringify(boardNow, null, 2) + '\n', 'utf8')
    const reviewPostsBeforeApprove = countRequests('POST', '/butler/api/review')
    await send('Page.reload', {}, sessionId)
    await waitFor('document.body.innerText.includes("端到端丙")', 'reload 后出现「端到端丙」')
    const approvePoint = await centerOfButton('通过', '端到端丙')
    await mouseClick(approvePoint.x, approvePoint.y)
    await waitForRequests('POST', '/butler/api/review', reviewPostsBeforeApprove + 1)
    await sleep(400)
    const approvePost = lastRequest('POST', '/butler/api/review')
    check('点「通过」发了 POST /butler/api/review，verdict 是 approve', approvePost?.body?.verdict === 'approve', JSON.stringify(approvePost?.body))
    check('通过请求 body 的 cardId 是 e3', approvePost?.body?.cardId === 'e3', JSON.stringify(approvePost?.body))
    const e3 = readBoard().cards.find((card) => card.id === 'e3')
    check('磁盘上 e3 落 done', e3?.status === 'done', 'status=' + e3?.status)

    // —— 5. 加卡 ——
    const boardPostsBefore = countRequests('POST', '/butler/api/board')
    const cardsBefore = readBoard().cards.length
    const addPoint = await centerOfGlobalButton('+ 加卡')
    await mouseClick(addPoint.x, addPoint.y)
    await waitFor('document.querySelector(\'input[placeholder="新卡标题"]\') !== null', '加卡输入框出现')
    check('点「加卡」后出现输入框（placeholder「新卡标题」）', true)
    const inputPoint = await centerOfSelector('input[placeholder="新卡标题"]')
    await mouseClick(inputPoint.x, inputPoint.y)
    await send('Input.insertText', { text: newTitle }, sessionId)
    await sleep(150)
    const inputValue = await evaluate('document.querySelector(\'input[placeholder="新卡标题"]\').value')
    check('标题输入进了加卡输入框', inputValue === newTitle, 'value=' + JSON.stringify(inputValue))

    const addConfirmPoint = await centerOfGlobalButton('加')
    await mouseClick(addConfirmPoint.x, addConfirmPoint.y)
    await waitForRequests('POST', '/butler/api/board', boardPostsBefore + 1)
    await sleep(500)
    const boardPost = lastRequest('POST', '/butler/api/board')
    check('点「加」发了 1 条 POST /butler/api/board', countRequests('POST', '/butler/api/board') === boardPostsBefore + 1,
      'count=' + countRequests('POST', '/butler/api/board'))
    check(
      '加卡请求的 body.cards 里带新卡标题（状态 todo，不带 id，号由后端发）',
      Array.isArray(boardPost?.body?.cards)
        && boardPost.body.cards.some((card) => card.title === newTitle && card.status === 'todo' && card.id === undefined),
      'tail=' + JSON.stringify(boardPost?.body?.cards?.slice(-1)),
    )
    const boardAfterAdd = readBoard()
    const added = boardAfterAdd.cards.find((card) => card.title === newTitle)
    check('磁盘上多了一张卡，标题是「' + newTitle + '」', added !== undefined && boardAfterAdd.cards.length === cardsBefore + 1,
      'cards=' + boardAfterAdd.cards.map((card) => card.id + ':' + card.title).join(','))
    check('后端给新卡发了号（id 非空）', typeof added?.id === 'string' && added.id !== '', 'id=' + JSON.stringify(added?.id))
    check('页面上能读到新卡的标题', (await evaluate('document.body.innerText')).includes(newTitle), '')

    // —— 6. 派卡按钮活着（只验到请求发出为止） ——
    // 派卡要 ctx.sessions 真能建会话，假 ctx 里没有这个服务。不为它写假宿主：
    // 只验「按钮在、点得动、请求发对了、服务端拒绝时会说话」。
    // 派卡的真会话链路这台机器上跑不了。
    const previewPostsBefore = countRequests('POST', '/butler/api/preview')
    const dispatchPostsBefore = countRequests('POST', '/butler/api/dispatch')
    const dispatchPoint = await centerOfButton('派出去', '端到端甲')
    await mouseClick(dispatchPoint.x, dispatchPoint.y)
    await waitForRequests('POST', '/butler/api/preview', previewPostsBefore + 1)
    check(
      '点「派出去」先发 POST /butler/api/preview（先审阅，不直接建会话）',
      countRequests('POST', '/butler/api/preview') === previewPostsBefore + 1,
      'count=' + countRequests('POST', '/butler/api/preview'),
    )
    check('审阅请求 body 的 cardId 是 e1', lastRequest('POST', '/butler/api/preview')?.body?.cardId === 'e1',
      JSON.stringify(lastRequest('POST', '/butler/api/preview')?.body))
    await waitFor('Array.from(document.querySelectorAll(\'button\')).some((el) => el.innerText === "通过并派出去")', '审阅区摊开')
    const goPoint = await centerOfButton('通过并派出去', '端到端甲')
    await mouseClick(goPoint.x, goPoint.y)
    await waitForRequests('POST', '/butler/api/dispatch', dispatchPostsBefore + 1)
    await sleep(500)
    check(
      '点「通过并派出去」发了 1 条 POST /butler/api/dispatch',
      countRequests('POST', '/butler/api/dispatch') === dispatchPostsBefore + 1,
      'count=' + countRequests('POST', '/butler/api/dispatch'),
    )
    check('派卡请求 body 的 cardId 是 e1', lastRequest('POST', '/butler/api/dispatch')?.body?.cardId === 'e1',
      JSON.stringify(lastRequest('POST', '/butler/api/dispatch')?.body))
    const dispatchToast = await toastText()
    check(
      '没有会话服务时派卡被拒，页面上有一句人话（sessionController 不可用）',
      dispatchToast.includes('sessionController 不可用'),
      'toast=' + JSON.stringify(dispatchToast),
    )

    // —— 7. 反向验证：按钮被盖住时点不到，一个 POST 都不该发 ——
    // 证明这条测试真的在测「点得动」，不是不管点没点都能绿。
    const rejectStillThere = await evaluate(`(() => {
      const card = ${cardShell('端到端乙')}
      return Boolean(card && Array.from(card.querySelectorAll('button')).some((el) => el.innerText === '打回'))
    })()`)
    if (!rejectStillThere) {
      // e2 打回后已退回 todo，不再有「打回」按钮；重开一张 review 卡来点
      const boardForCover = readBoard()
      boardForCover.cards.push({ id: 'e4', title: '端到端戊', status: 'review', sessionId: 'session-e2e0004', note: '遮罩验证用' })
      writeFileSync(tmpBoardPath, JSON.stringify(boardForCover, null, 2) + '\n', 'utf8')
      await send('Page.reload', {}, sessionId)
      await waitFor('document.body.innerText.includes("端到端戊")', 'reload 后出现「端到端戊」')
    }
    const coverCard = rejectStillThere ? '端到端乙' : '端到端戊'
    const coveredPoint = await centerOfButton('打回', coverCard)
    const postsBeforeCover = countRequests('POST', '/butler/api/review')
    const textareasBeforeCover = await evaluate('document.querySelectorAll(\'textarea\').length')
    await evaluate(`(() => {
      const overlay = document.createElement('div')
      overlay.id = '__e2e_cover'
      overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.01);z-index:9999'
      document.body.appendChild(overlay)
      return true
    })()`)
    const topAtPoint = await evaluate(`(() => {
      const el = document.elementFromPoint(${coveredPoint.x}, ${coveredPoint.y})
      return el ? el.id || el.tagName : 'null'
    })()`)
    check('遮罩盖上后，按钮坐标上最上层是遮罩（不是按钮）', topAtPoint === '__e2e_cover', 'top=' + topAtPoint)
    await mouseClick(coveredPoint.x, coveredPoint.y)
    await sleep(400)
    check(
      '按钮被遮罩盖住时点它，不发任何 POST /butler/api/review',
      countRequests('POST', '/butler/api/review') === postsBeforeCover,
      'count=' + countRequests('POST', '/butler/api/review'),
    )
    check(
      '按钮被遮罩盖住时点它，输入条不摊开',
      (await evaluate('document.querySelectorAll(\'textarea\').length')) === textareasBeforeCover,
      'textareas=' + (await evaluate('document.querySelectorAll(\'textarea\').length')),
    )
    await evaluate('(() => { const el = document.getElementById("__e2e_cover"); if (el) el.remove(); return true })()')
    check('遮罩已删掉', (await evaluate('document.getElementById("__e2e_cover") === null')) === true, '')
  } catch (error) {
    // 收尾自己的错不许盖掉主链路的原始报错
    cleanupIssue = await cleanup(server, child, ws, tmpRoot)
    check('主链路跑完没抛异常', false, String(error?.stack ?? error))
    finish()
    return
  }
  cleanupIssue = await cleanup(server, child, ws, tmpRoot)
  if (cleanupIssue) check('收尾干净（Edge 退掉、临时目录删掉）', false, cleanupIssue)

  finish()
}

// —— 四、收尾：断言挂了也要把 Edge 杀掉，不然跑几次攒一堆 msedge.exe ——
// 先等进程真的退出再删目录：Edge 还握着 profile 里的文件时 rmSync 会报 EPERM。
async function cleanup(server, child, ws, tmpRoot) {
  try { if (ws) ws.close() } catch { /* ignore */ }
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise((resolve) => child.once('exit', resolve))
    try { child.kill() } catch { /* ignore */ }
    await Promise.race([exited, sleep(3000)])
  }
  await new Promise((resolve) => server.close(() => resolve()))
  let lastError = ''
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      rmSync(tmpRoot, { recursive: true, force: true })
      return ''
    } catch (error) {
      lastError = String(error?.message ?? error)
      await sleep(300)
    }
  }
  return '临时目录删不掉：' + lastError
}

main().catch((error) => {
  check('主链路跑完没抛异常', false, String(error?.stack ?? error))
  finish()
})
