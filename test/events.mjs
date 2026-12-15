// c136：/butler/api/events（SSE）端点 + 写板成功后的广播。
//
// 验的是三条：
//   ① GET /butler/api/events 返回 text/event-stream，连上先收到一句注释（: connected），
//      连接保持打开（不 end）。
//   ② 板写成功（走 mergeBoard → writeJsonAtomic）后，订阅者收到 `event: board`。
//   ③ 写失败（比如目标路径不可写）时不广播；写 titles/compaction 这类非板文件也不广播。
//
// 用假 ctx 收路由、用真 Readable 造 req（同 static-routes.mjs 的做法），
// 不启真服务器，不依赖真 board.json。
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createReporter } from './_lib/assert.mjs'

const reporter = createReporter({ title: 'events' })
const check = reporter.check

const tmpRoot = mkdtempSync(join(tmpdir(), 'butler-events-'))
const boardPath = join(tmpRoot, 'board.json')
writeFileSync(boardPath, JSON.stringify({ project: '事件测试', mainline: 'SSE', cards: [], proposals: [] }, null, 2) + '\n', 'utf8')

// 假宿主：宿主 connection 默认放行；只有 c136 的 query token 用例会临时翻成拒绝
// （独立窗没有 connection 上下文，EventSource 又带不了 header）。
const routes = []
let hostRejects = false
const ctx = {
  connection: {
    requestRejection: () => (hostRejects ? { code: 'fenced' } : undefined),
  },
  effect: (fn) => fn(),
  webServer: {
    register: (route) => {
      routes.push(route)
      return { dispose() {} }
    },
  },
}

const { apply } = await import(new URL('../src/dsh-butler/index.js', import.meta.url).href)
apply(ctx, { boardPath, workspaceCwd: tmpRoot })

const apiRoute = routes.find((route) => route.path === '/butler/api' && route.kind === 'prefix')
check('注册了 /butler/api', Boolean(apiRoute))

/** 开一条 SSE 连接，返回 { res, ended }。res.write 的内容累积进 chunks。 */
function openEvents(path = '/butler/api/events') {
  const chunks = []
  let ended = false
  const res = {
    statusCode: 200,
    headers: {},
    setHeader(key, value) { this.headers[key] = value },
    flushHeaders() {},
    write(chunk) { chunks.push(String(chunk)); return true },
    end() { ended = true },
    on() {},
  }
  const req = Readable.from([])
  req.method = 'GET'
  req.headers = { host: '127.0.0.1:52648' }
  req.url = path
  req.socket = { remoteAddress: '127.0.0.1' }
  const handler = apiRoute.handler(req, res)
  return { res, chunks, handler, isEnded: () => ended }
}

/** 等一小会儿，让异步广播落地。 */
const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

// ── 一、SSE 端点本身 ──
{
  const conn = openEvents()
  await Promise.resolve(conn.handler)
  await settle()
  check('events 返回 text/event-stream', String(conn.res.headers['content-type'] ?? '').includes('text/event-stream'),
    String(conn.res.headers['content-type']))
  check('events 关了缓存', conn.res.headers['cache-control'] === 'no-store', String(conn.res.headers['cache-control']))
  check('events 连上先发一句注释', conn.chunks.join('').includes(': connected'), conn.chunks.join(''))
  check('events 没被 json() 提前 end', conn.isEnded() === false)
  conn.res.end()
}

// ── 二、写板成功 → 广播 event: board ──
{
  const conn = openEvents()
  await Promise.resolve(conn.handler)
  await settle()
  const before = conn.chunks.length
  // 走真实的写板路：mergeBoard 内部 writeJsonAtomic 成功后触发广播。
  // 通过 handler 调 POST /butler/api/board 比直接调 mergeBoard 更贴近真实调用链。
  const body = { cards: [{ id: 'c1', title: '广播测试', status: 'todo' }] }
  const postReq = Readable.from([JSON.stringify(body)])
  postReq.method = 'POST'
  postReq.headers = { host: '127.0.0.1:52648' }
  postReq.url = '/butler/api/board'
  postReq.socket = { remoteAddress: '127.0.0.1' }
  const postRes = {
    statusCode: 200,
    headers: {},
    setHeader(key, value) { this.headers[key] = value },
    end() {},
  }
  await apiRoute.handler(postReq, postRes)
  await settle()
  const got = conn.chunks.slice(before).join('')
  check('写板成功后订阅者收到 event: board', got.includes('event: board'), got)
  check('广播的 data 是空对象（内容由订阅者自己去取）', got.includes('data: {}'), got)
  check('写板落盘成功（POST 后板里多了卡）',
    JSON.parse(readFileSync(boardPath, 'utf8')).cards.some((card) => card.title === '广播测试'))
  conn.res.end()
}

// ── 三、非板文件写入不广播（titles/compaction 这类缓存）──
{
  const conn = openEvents()
  await Promise.resolve(conn.handler)
  await settle()
  const before = conn.chunks.join('')
  const { writeJsonAtomic } = await import(new URL('../src/dsh-butler/index.js', import.meta.url).href)
  await writeJsonAtomic(join(tmpRoot, 'titles.json'), { a: 1 })
  await settle()
  const got = conn.chunks.join('')
  check('写 titles.json 不广播 board 事件', got === before, got.slice(before.length))
  conn.res.end()
}

// ── 四、写失败不广播 ──
{
  const conn = openEvents()
  await Promise.resolve(conn.handler)
  await settle()
  const before = conn.chunks.join('')
  const { writeJsonAtomic } = await import(new URL('../src/dsh-butler/index.js', import.meta.url).href)
  // 往一个目录路径写 JSON：rename 无法把文件覆盖成目录，必然失败。
  let threw = false
  try {
    await writeJsonAtomic(tmpRoot, { x: 1 })
  } catch {
    threw = true
  }
  await settle()
  const got = conn.chunks.join('')
  check('写失败确实抛了', threw === true)
  check('写失败不广播 board 事件', got === before, got.slice(before.length))
  conn.res.end()
}

// ── 五、按板路径过滤：另一块板的订阅者收不到这条写 ──
{
  const otherDir = mkdtempSync(join(tmpdir(), 'butler-events-other-'))
  const otherBoard = join(otherDir, 'board.json')
  writeFileSync(otherBoard, JSON.stringify({ project: '另一块', mainline: 'x', cards: [], proposals: [] }, null, 2) + '\n', 'utf8')
  const conn = openEvents('/butler/api/events?ws=' + encodeURIComponent(otherDir))
  await Promise.resolve(conn.handler)
  await settle()
  const before = conn.chunks.join('')
  // 往本块板写：订阅了 otherDir 的连接不该收到。
  const body = { cards: [{ id: 'c2', title: '本板新卡', status: 'todo' }] }
  const postReq = Readable.from([JSON.stringify(body)])
  postReq.method = 'POST'
  postReq.headers = { host: '127.0.0.1:52648' }
  postReq.url = '/butler/api/board'
  postReq.socket = { remoteAddress: '127.0.0.1' }
  const postRes = { statusCode: 200, headers: {}, setHeader() {}, end() {} }
  await apiRoute.handler(postReq, postRes)
  await settle()
  const got = conn.chunks.join('')
  check('订阅另一块板的连接收不到本板的写', got === before, got.slice(before.length))
  conn.res.end()
  rmSync(otherDir, { recursive: true, force: true })
}

// ── 六、c136 query token：独立窗的 EventSource 带不了 header，只认 ?token= ──
{
  const TOKEN = 'sse123sse123sse123sse123sse123sse123'
  writeFileSync(join(tmpRoot, '.butler-token'), TOKEN + '\n', 'utf8')
  hostRejects = true
  try {
    // 1) 宿主拒绝 + 完全没有 token → 403
    const noTok = openEvents('/butler/api/events')
    await Promise.resolve(noTok.handler)
    await settle()
    check('query token：宿主拒绝且没带 token → 403', noTok.res.statusCode === 403, 'code=' + noTok.res.statusCode)

    // 2) 宿主拒绝 + 错 token → 403
    const badTok = openEvents('/butler/api/events?token=' + encodeURIComponent('wrong-token'))
    await Promise.resolve(badTok.handler)
    await settle()
    check('query token：错 token → 403', badTok.res.statusCode === 403, 'code=' + badTok.res.statusCode)

    // 3) 宿主拒绝 + 对 token + 本机 Host → 200，连上先收到注释
    const good = openEvents('/butler/api/events?ws=' + encodeURIComponent(tmpRoot) + '&token=' + encodeURIComponent(TOKEN))
    await Promise.resolve(good.handler)
    await settle()
    check('query token：独立窗走 ?token= 能连上 SSE',
      good.res.statusCode === 200
      && String(good.res.headers['content-type'] ?? '').includes('text/event-stream')
      && good.chunks.join('').includes(': connected'),
      'code=' + good.res.statusCode + ' body=' + good.chunks.join('').slice(0, 80))
    good.res.end()

    // 4) 宿主拒绝 + 对 token + Header 换头 → 403（反 DNS rebinding）
    let forgedEnded = false
    const forgedChunks = []
    const forgedRes = {
      statusCode: 200,
      headers: {},
      setHeader(key, value) { this.headers[key] = value },
      flushHeaders() {},
      write(chunk) { forgedChunks.push(String(chunk)); return true },
      end() { forgedEnded = true },
      on() {},
    }
    const forgedReq = Readable.from([])
    forgedReq.method = 'GET'
    forgedReq.headers = { host: 'evil.com:52648' }
    forgedReq.url = '/butler/api/events?token=' + encodeURIComponent(TOKEN)
    forgedReq.socket = { remoteAddress: '127.0.0.1' }
    await apiRoute.handler(forgedReq, forgedRes)
    await settle()
    check('query token：伪造 Host 时即使 token 对也 403',
      forgedRes.statusCode === 403 && !forgedChunks.join('').includes(': connected'),
      'code=' + forgedRes.statusCode)
    void forgedEnded

    // 5) header token 仍照旧（query 那条路不取代 header）
    const headerChunks = []
    const headerRes = {
      statusCode: 200,
      headers: {},
      setHeader(key, value) { this.headers[key] = value },
      flushHeaders() {},
      write(chunk) { headerChunks.push(String(chunk)); return true },
      end() {},
      on() {},
    }
    const headerReq = Readable.from([])
    headerReq.method = 'GET'
    headerReq.headers = { host: '127.0.0.1:52648', 'x-butler-token': TOKEN }
    headerReq.url = '/butler/api/events'
    headerReq.socket = { remoteAddress: '127.0.0.1' }
    await apiRoute.handler(headerReq, headerRes)
    await settle()
    check('query token：header token 照旧可用（没被 query 路挤掉）',
      headerRes.statusCode === 200 && headerChunks.join('').includes(': connected'),
      'code=' + headerRes.statusCode)
  } finally {
    hostRejects = false
  }
}

rmSync(tmpRoot, { recursive: true, force: true })
reporter.finish()
