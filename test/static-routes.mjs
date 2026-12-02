// 独立小窗收敛（t17）之后新加的三条静态路由 + token 注入 + fence 窄路。
//
// 这三件事没有任何一套旧测试覆盖，而它们一旦坏了，症状是「独立窗口白屏」
// 或者「窗口能看不能改」——都是要人肉点开浏览器才发现的那种坏法。
//
// 这里直接加载 src/dsh-butler/index.js 的 apply()，用假 ctx 收路由：
//   ① /butler/client.js、/butler/vendor/react.js、/butler/vendor/react-dom.js 都能取到内容
//   ② /butler/panel 返回的 HTML 里 token 占位符被替换成真值
//   ③ /butler/api/* 的 fence：宿主拒绝 + 非回环 → 403；宿主拒绝 + 回环 + 对 token → 放行
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { Readable } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createReporter } from './_lib/assert.mjs'
import { isLocalHostHeader } from '../src/dsh-butler/index.js'

const reporter = createReporter({ title: 'static-routes' })
const check = reporter.check

const tmpRoot = mkdtempSync(join(tmpdir(), 'butler-static-'))
const boardPath = join(tmpRoot, 'board.json')
const TOKEN = 'abc123def4567890abc123def4567890abc123de'
writeFileSync(boardPath, JSON.stringify({ project: 'p', mainline: 'm', cards: [], proposals: [] }, null, 2), 'utf8')
writeFileSync(join(tmpRoot, '.butler-token'), TOKEN + '\n', 'utf8')

// 宿主判定一律「拒绝」，模拟独立窗口那种没有 DSH connection 上下文的请求。
const routes = []
const hostCtx = {
  connection: { requestRejection: () => ({ code: 'fenced' }) },
  effect: (fn) => fn(),
  webServer: { register: (route) => { routes.push(route); return { dispose() {} } } },
}

const { apply } = await import(new URL('../src/dsh-butler/index.js', import.meta.url).href)
apply(hostCtx, { boardPath, workspaceCwd: tmpRoot })

const findRoute = (path, kind) => routes.find((route) => route.path === path && route.kind === kind)

function call(route, { method = 'GET', headers = {}, remote = '127.0.0.1', body = null } = {}) {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(key, value) { this.headers[key] = value },
      end(chunk) { resolve({ code: this.statusCode, headers: this.headers, body: chunk ?? '' }) },
    }
    // readBody() 用 req.on('data')/on('end') 收 body。用真的 Readable：
    // handler 是 async，先 await 闸门才挂监听，所以不能同步 emit——得让流自己到 end。
    const req = Readable.from(body === null ? [] : [JSON.stringify(body)])
    req.method = method
    req.headers = headers
    req.url = route.path
    req.socket = { remoteAddress: remote }
    Promise.resolve(route.handler(req, res)).catch((error) => resolve({ code: 500, body: String(error) }))
  })
}

// ── 一、三条静态路由 ──
const statics = [
  { path: '/butler/client.js', min: 50000 },
  { path: '/butler/vendor/react.js', min: 10000 },
  { path: '/butler/vendor/react-dom.js', min: 100000 },
]
for (const item of statics) {
  const route = findRoute(item.path, 'exact')
  check('注册了路由 ' + item.path, Boolean(route))
  if (!route) continue
  const out = await call(route)
  check(item.path + ' 返回 200', out.code === 200, 'code=' + out.code)
  check(item.path + ' 有内容', String(out.body).length >= item.min, 'len=' + String(out.body).length)
  check(item.path + ' 是 javascript', String(out.headers['content-type'] ?? '').includes('javascript'))
  check(item.path + ' 关了缓存', out.headers['cache-control'] === 'no-store')
}

// ── 二、/butler/panel 的 token 注入 ──
const panelRoute = findRoute('/butler/panel', 'exact')
check('注册了 /butler/panel', Boolean(panelRoute))
if (panelRoute) {
  const out = await call(panelRoute, { headers: { host: '127.0.0.1:52648' } })
  const html = String(out.body)
  check('/butler/panel 返回 200', out.code === 200)
  check('/butler/panel 关了缓存', out.headers['cache-control'] === 'no-store')
  check('token 注入进页面了', html.includes(TOKEN))
  check('token 占位符被替换掉了', !html.includes('<!--butler-token-->'))
  check('壳里引了 client.js', html.includes('client.js'))
  check('壳里引了 vendor/react.js', html.includes('vendor/react.js'))
  check('壳里引了 vendor/react-dom.js', html.includes('vendor/react-dom.js'))
  check('壳设了 standalone 标记', html.includes('__BUTLER_STANDALONE__'))
  check('壳里没有第二套写操作实现', !/api\/(say|abort|review|board|archive|open)/.test(html))

  // 四种本机写法都给 token。
  for (const host of ['127.0.0.1:52648', 'localhost:52648', '[::1]:52648', '::1']) {
    const each = await call(panelRoute, { headers: { host } })
    check('Host ' + host + ' → panel 注入 token', String(each.body).includes(TOKEN))
  }

  // 伪造 Host 时页面照常渲染（不是白屏），但 token 注入空串。
  for (const host of ['evil.com', 'evil.com:52648', 'attacker.example:52648', '']) {
    const forged = await call(panelRoute, { headers: host ? { host } : {} })
    const body = String(forged.body)
    check('伪造 Host ' + JSON.stringify(host) + ' → panel 仍 200', forged.code === 200, 'code=' + forged.code)
    check('伪造 Host ' + JSON.stringify(host) + ' → 不吐 token', !body.includes(TOKEN))
    check('伪造 Host ' + JSON.stringify(host) + ' → 注入的是空串', body.includes('window.__BUTLER_TOKEN__=""'))
  }
}

// ── 三、Host 白名单纯函数（反 DNS rebinding 的唯一判据） ──
// 单独测一遍：路由那一层已经把「带端口 / 不带端口 / 大小写 / 缺头」都走过了，
// 但纯函数是这条防线本身，出错时症状是「面板静默只读」，不该只靠间接断言兜。
const hostCases = [
  ['127.0.0.1', true],
  ['127.0.0.1:52648', true],
  ['localhost', true],
  ['localhost:52648', true],
  ['LOCALHOST:52648', true],
  ['[::1]', true],
  ['[::1]:52648', true],
  ['::1', true],
  ['evil.com', false],
  ['evil.com:52648', false],
  ['attacker.example:52648', false],
  ['127.0.0.1.evil.com', false],
  ['localhost.evil.com', false],
  ['127.0.0.1:', false],
  ['[::1', false],
  ['[::1]x', false],
  ['', false],
  [undefined, false],
  [null, false],
]
for (const [host, want] of hostCases) {
  check('isLocalHostHeader(' + JSON.stringify(host) + ') === ' + want, isLocalHostHeader(host) === want)
}

// ── 四、fence 窄路 ──
// Host 头现在是反 DNS rebinding 的一道闸：本机这几种写法才放行，其余一律 403
// （浏览器发来的请求 remoteAddress 恒为 127.0.0.1，只看 socket 挡不住 evil.com）。
const LOCAL_HOSTS = ['127.0.0.1:52648', 'localhost:52648', '[::1]:52648', '::1']

const apiRoute = findRoute('/butler/api', 'prefix')
check('注册了 /butler/api', Boolean(apiRoute))
if (apiRoute) {
  const denied = await call(apiRoute, { method: 'GET', headers: { host: '127.0.0.1:52648' } })
  check('没有 token 被挡 403', denied.code === 403, 'code=' + denied.code)

  const wrong = await call(apiRoute, {
    method: 'GET',
    headers: { host: '127.0.0.1:52648', 'x-butler-token': 'x'.repeat(40) },
  })
  check('token 不对被挡 403', wrong.code === 403, 'code=' + wrong.code)

  const remoteAddr = await call(apiRoute, {
    method: 'GET',
    headers: { host: '127.0.0.1:52648', 'x-butler-token': TOKEN },
    remote: '10.0.0.7',
  })
  check('token 对但来源不是本机被挡 403', remoteAddr.code === 403, 'code=' + remoteAddr.code)

  for (const host of LOCAL_HOSTS) {
    const ok = await call(apiRoute, { method: 'GET', headers: { host, 'x-butler-token': TOKEN } })
    check('本机 + token 对 + Host ' + host + ' → 过 fence', ok.code !== 403, 'code=' + ok.code)
  }

  // DNS rebinding 的三种伪造 Host：token 全对也必须 403。
  for (const host of ['evil.com', 'evil.com:52648', 'attacker.example:52648', '']) {
    const forged = await call(apiRoute, {
      method: 'GET',
      headers: { host, 'x-butler-token': TOKEN },
    })
    check('伪造 Host ' + JSON.stringify(host) + ' 被挡 403', forged.code === 403, 'code=' + forged.code)
  }

  // 缺 Host 头（不是空串而是根本没有）也得拒。
  const noHost = await call(apiRoute, { method: 'GET', headers: { 'x-butler-token': TOKEN } })
  check('没有 Host 头被挡 403', noHost.code === 403, 'code=' + noHost.code)

  // 宿主没拒绝的主路（DSH 登录态）不受 Host 白名单影响，别把浏览器里的面板弄挂。
  const allowed = await call(apiRoute, { method: 'GET', headers: { host: '127.0.0.1:52648', 'x-butler-token': TOKEN } })
  check('本机 + token 对 → 过 fence', allowed.code !== 403, 'code=' + allowed.code)
}

// ── panel-data 的 Host 白名单（只读 ≠ 免校验） ──
// 这份 JSON 带 boardPath 绝对路径、每张卡的 prompt 原文和会话 ID。c88 只封了写侧，
// 读侧一直敞着：任意网页借 DNS rebinding 打进来就能整份拿走。判定跟 fenced() 窄路同一道。
const panelDataRoute = findRoute('/butler/panel-data', 'prefix')
check('注册了 /butler/panel-data', Boolean(panelDataRoute))
if (panelDataRoute) {
  for (const host of LOCAL_HOSTS) {
    const ok = await call(panelDataRoute, { headers: { host } })
    check('panel-data Host ' + host + ' → 200', ok.code === 200, 'code=' + ok.code)
    let parsed = null
    try { parsed = JSON.parse(String(ok.body)) } catch { /* 非 JSON 就是坏了 */ }
    check('panel-data Host ' + host + ' → 带 board', Array.isArray(parsed?.board?.cards), 'body=' + String(ok.body).slice(0, 80))
  }

  for (const host of ['evil.com', 'evil.com:52648', 'attacker.example:52648', '']) {
    const forged = await call(panelDataRoute, { headers: { host } })
    check('panel-data 伪造 Host ' + JSON.stringify(host) + ' 被挡 403', forged.code === 403, 'code=' + forged.code)
    check('panel-data 伪造 Host ' + JSON.stringify(host) + ' 不吐板', !String(forged.body).includes('boardPath'))
  }

  // 根本没有 Host 头也得拒（不是空串那种）。
  const noHost = await call(panelDataRoute, { headers: {} })
  check('panel-data 没有 Host 头被挡 403', noHost.code === 403, 'code=' + noHost.code)
  check('panel-data 403 体是 forbidden', String(noHost.body).includes('"error":"forbidden"'), String(noHost.body))
}

// ── 四、没有 connection 的宿主（纯 CLI 场景）照旧全放行，别把老行为弄坏 ──
const bareRoutes = []
apply(
  { effect: (fn) => fn(), webServer: { register: (route) => { bareRoutes.push(route); return { dispose() {} } } } },
  { boardPath, workspaceCwd: tmpRoot },
)
const bareApi = bareRoutes.find((route) => route.path === '/butler/api' && route.kind === 'prefix')
check('没有 connection 时也注册了 /butler/api', Boolean(bareApi))
if (bareApi) {
  const out = await call(bareApi, { method: 'GET', headers: {} })
  check('没有 connection 时不过 fence', out.code !== 403, 'code=' + out.code)
}

// ── 五、localGate（CLI 三条写路由的闸）没被这次重构弄坏 ──
// dispatch/say/abort 三个 CLI 命令全靠它，闸坏了表现为「叫停失败：token 不对」。
const localDispatch = findRoute('/butler/local/dispatch', 'prefix')
check('注册了 /butler/local/dispatch', Boolean(localDispatch))
if (localDispatch) {
  const noToken = await call(localDispatch, { method: 'POST', headers: {}, body: { cardId: 'c1' } })
  check('CLI 不带 token 被挡 403', noToken.code === 403, 'code=' + noToken.code)

  const wrongToken = await call(localDispatch, {
    method: 'POST',
    headers: { 'x-butler-token': 'x'.repeat(40) },
    body: { cardId: 'c1' },
  })
  check('CLI token 不对被挡 403', wrongToken.code === 403, 'code=' + wrongToken.code)

  const getNotPost = await call(localDispatch, { method: 'GET', headers: { 'x-butler-token': TOKEN } })
  check('CLI 路由不收 GET', getNotPost.code === 403 || getNotPost.code === 405, 'code=' + getNotPost.code)

  const okToken = await call(localDispatch, {
    method: 'POST',
    headers: { 'x-butler-token': TOKEN },
    body: { cardId: 'c1' },
  })
  check('CLI 本机 + token 对 → 过闸（不是 403）', okToken.code !== 403, 'code=' + okToken.code)

  const offBox = await call(localDispatch, {
    method: 'POST',
    headers: { 'x-butler-token': TOKEN },
    body: { cardId: 'c1' },
    remote: '10.0.0.7',
  })
  check('CLI 来源不是本机被挡 403', offBox.code === 403, 'code=' + offBox.code)
}

rmSync(tmpRoot, { recursive: true, force: true })
reporter.finish()
