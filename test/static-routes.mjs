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
  const out = await call(panelRoute)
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
}

// ── 三、fence 窄路 ──
const apiRoute = findRoute('/butler/api', 'prefix')
check('注册了 /butler/api', Boolean(apiRoute))
if (apiRoute) {
  const denied = await call(apiRoute, { method: 'GET', headers: {} })
  check('没有 token 被挡 403', denied.code === 403, 'code=' + denied.code)

  const wrong = await call(apiRoute, { method: 'GET', headers: { 'x-butler-token': 'x'.repeat(40) } })
  check('token 不对被挡 403', wrong.code === 403, 'code=' + wrong.code)

  const remoteAddr = await call(apiRoute, {
    method: 'GET',
    headers: { 'x-butler-token': TOKEN },
    remote: '10.0.0.7',
  })
  check('token 对但来源不是本机被挡 403', remoteAddr.code === 403, 'code=' + remoteAddr.code)

  const allowed = await call(apiRoute, { method: 'GET', headers: { 'x-butler-token': TOKEN } })
  check('本机 + token 对 → 过 fence', allowed.code !== 403, 'code=' + allowed.code)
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
