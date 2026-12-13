// CLI `review` 子命令（c90）：给 /butler/local/review 那条本地路由做离线验收。
//
// 为什么单开一套：验收这条路以前只能手搓 HTTP（自己带 x-butler-token 和 Host 头），
// 手搓时打错一个字段名（比如把 reason 写成 note）不会报错，只会把打回原因静默丢掉。
// 这里把所有闸门和两种 verdict 都真跑一遍，板只在临时目录里造。
//
// 桩法跟 test/static-routes.mjs 一样：进程内 apply() 收路由 + 假 req/res。
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createReporter } from './_lib/assert.mjs'

const reporter = createReporter({ title: 'cli-review' })
const check = reporter.check

const tmpRoot = mkdtempSync(join(tmpdir(), 'butler-cli-review-'))
const boardPath = join(tmpRoot, 'board.json')
const TOKEN = 'review0123456789abcdef0123456789abcdef01'

const makeBoard = () => ({
  project: 'CLI 验收测试',
  mainline: '',
  cards: [
    { id: 'r1', title: '待验收的卡', status: 'review', sessionId: 'session-aaaa', note: '老备注' },
    { id: 'r2', title: '还在做', status: 'doing' },
  ],
  proposals: [],
})
writeFileSync(boardPath, JSON.stringify(makeBoard(), null, 2) + '\n', 'utf8')
// token 认「板所在目录」这一处（expectedButlerToken 的 tokenDirsFor 里就有 boardDir）。
writeFileSync(join(tmpRoot, '.butler-token'), TOKEN + '\n', 'utf8')

const routes = []
const hostCtx = {
  connection: { requestRejection: () => ({ code: 'fenced' }) },
  effect: (fn) => fn(),
  webServer: { register: (route) => { routes.push(route); return { dispose() {} } } },
}
const { apply } = await import(new URL('../src/dsh-butler/index.js', import.meta.url).href)
apply(hostCtx, { boardPath, workspaceCwd: tmpRoot })

const route = routes.find((item) => item.path === '/butler/local/review' && item.kind === 'prefix')
check('注册了 /butler/local/review', Boolean(route))

// 桩法同 static-routes：用真 Readable 让 readBody 自己收到 end（handler 先 await 闸门再挂监听）。
function call({ method = 'POST', headers = {}, remote = '127.0.0.1', body = null } = {}) {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(key, value) { this.headers[key] = value },
      end(chunk) { resolve({ code: this.statusCode, headers: this.headers, body: chunk ?? '' }) },
    }
    const req = Readable.from(body === null ? [] : [JSON.stringify(body)])
    req.method = method
    req.headers = headers
    req.url = '/butler/local/review'
    req.socket = { remoteAddress: remote }
    Promise.resolve(route.handler(req, res)).catch((error) => resolve({ code: 500, body: String(error) }))
  })
}

const auth = { 'x-butler-token': TOKEN }
const parse = (out) => {
  try { return JSON.parse(String(out.body)) } catch { return null }
}
const readTmp = () => JSON.parse(readFileSync(boardPath, 'utf8'))
const cardOf = (id) => readTmp().cards.find((card) => card.id === id)

if (!route) {
  reporter.finish()
} else {
  // —— 1. 本机 + 正确 token + approve → 200，卡落 done ——
  let out = await call({ headers: auth, body: { cardId: 'r1', verdict: 'approve' } })
  let data = parse(out)
  check('approve 返回 200', out.code === 200, 'code=' + out.code)
  check('approve 返回 ok', data?.ok === true, JSON.stringify(data))
  check('approve 卡落 done', cardOf('r1')?.status === 'done', cardOf('r1')?.status)
  check('approve 写了 approvedAt', typeof cardOf('r1')?.approvedAt === 'string' && !Number.isNaN(Date.parse(cardOf('r1').approvedAt)), cardOf('r1')?.approvedAt)

  // —— 2. 本机 + 正确 token + reject + 原因 → 200，卡退回且 note 里带原因 ——
  writeFileSync(boardPath, JSON.stringify(makeBoard(), null, 2) + '\n', 'utf8')
  out = await call({ headers: auth, body: { cardId: 'r1', verdict: 'reject', reason: '跑偏了，重做' } })
  data = parse(out)
  check('reject 返回 200', out.code === 200, 'code=' + out.code)
  check('reject 返回 ok', data?.ok === true, JSON.stringify(data))
  check('reject 卡退回 todo', cardOf('r1')?.status === 'todo', cardOf('r1')?.status)
  check('reject 原因进 note', String(cardOf('r1')?.note ?? '').includes('跑偏了，重做'), cardOf('r1')?.note)
  check('reject 保留老备注', String(cardOf('r1')?.note ?? '').includes('老备注'), cardOf('r1')?.note)
  check('reject 写了 rejectedAt', typeof cardOf('r1')?.rejectedAt === 'string', cardOf('r1')?.rejectedAt)

  // —— 3. 本机 + 正确 token + 乱传 verdict → 400，error 说只能两个值 ——
  writeFileSync(boardPath, JSON.stringify(makeBoard(), null, 2) + '\n', 'utf8')
  out = await call({ headers: auth, body: { cardId: 'r1', verdict: 'done' } })
  data = parse(out)
  check('verdict=done 返回 400', out.code === 400, 'code=' + out.code)
  check('verdict=done 报「只能是 approve 或 reject」',
    data?.error === 'verdict 只能是 approve 或 reject', data?.error)
  check('verdict 乱传时没动板', cardOf('r1')?.status === 'review', cardOf('r1')?.status)

  // reject 但原因空：宿主也要拒（CLI 会先拦，这里验宿主那道闸还在）。
  out = await call({ headers: auth, body: { cardId: 'r1', verdict: 'reject', reason: '   ' } })
  data = parse(out)
  check('reject 没原因返回 400', out.code === 400, 'code=' + out.code)
  check('reject 没原因报「打回要写一句原因」', data?.error === '打回要写一句原因', data?.error)

  // —— 4. 无 token → 403 ——
  out = await call({ headers: {}, body: { cardId: 'r1', verdict: 'approve' } })
  check('没有 token 被挡 403', out.code === 403, 'code=' + out.code)
  check('没有 token 时板没被写', cardOf('r1')?.status === 'review', cardOf('r1')?.status)

  // —— 5. token 错 → 403 ——
  out = await call({ headers: { 'x-butler-token': 'x'.repeat(40) }, body: { cardId: 'r1', verdict: 'approve' } })
  check('token 不对被挡 403', out.code === 403, 'code=' + out.code)
  check('token 不对时板没被写', cardOf('r1')?.status === 'review', cardOf('r1')?.status)

  // —— 6. GET → 405 ——
  out = await call({ method: 'GET', headers: auth })
  check('GET 返回 405', out.code === 405, 'code=' + out.code)
  check('GET 的报错是「只接受 POST」', parse(out)?.error === '只接受 POST', parse(out)?.error)

  // 来源不是本机：token 对也不放行（localGate 的第二道闸）。
  out = await call({ headers: auth, remote: '10.0.0.7', body: { cardId: 'r1', verdict: 'approve' } })
  check('来源不是本机被挡 403', out.code === 403, 'code=' + out.code)
  check('来源不是本机时板没被写', cardOf('r1')?.status === 'review', cardOf('r1')?.status)

  // IPv6 本机地址也是本机：双栈监听时 node 给的 remoteAddress 可能是 '::1'。
  // 少了这段，把 isLoopback 里 `|| remote === '::1'` 删掉整套仍然是绿的
  // ——闸门静默变严一点都不报错，症状只是「某些机器上 CLI 全 403」。
  out = await call({ headers: auth, remote: '::1', body: { cardId: 'r1', verdict: 'approve' } })
  check('来源是 IPv6 回环 ::1 时放行', out.code !== 403, 'code=' + out.code)
  check('::1 放行后真把卡批了（不是只过闸不干活）', cardOf('r1')?.status === 'done', cardOf('r1')?.status)

  // v4-mapped 写法同理：同一台机器在双栈上的另一种 remoteAddress 形态。
  writeFileSync(boardPath, JSON.stringify(makeBoard(), null, 2) + '\n', 'utf8')
  out = await call({ headers: auth, remote: '::ffff:127.0.0.1', body: { cardId: 'r1', verdict: 'approve' } })
  check('来源是 v4-mapped ::ffff:127.0.0.1 时放行', out.code !== 403, 'code=' + out.code)
  check('v4-mapped 放行后真把卡批了', cardOf('r1')?.status === 'done', cardOf('r1')?.status)

  // 反向：IPv6 里非回环的地址仍然挡（别为了放行 ::1 把整段 v6 都放开）。
  writeFileSync(boardPath, JSON.stringify(makeBoard(), null, 2) + '\n', 'utf8')
  out = await call({ headers: auth, remote: 'fe80::1', body: { cardId: 'r1', verdict: 'approve' } })
  check('来源是 IPv6 非回环 fe80::1 被挡 403', out.code === 403, 'code=' + out.code)
  check('IPv6 非回环时板没被写', cardOf('r1')?.status === 'review', cardOf('r1')?.status)

  // 卡不在待验收：闸放行了，但 reviewCard 自己拒绝（400）。
  out = await call({ headers: auth, body: { cardId: 'r2', verdict: 'approve' } })
  data = parse(out)
  check('非 review 卡返回 400', out.code === 400, 'code=' + out.code)
  check('非 review 卡文案是「这张卡不在待验收」', data?.error === '这张卡不在待验收', data?.error)
}

rmSync(tmpRoot, { recursive: true, force: true })
reporter.finish()
