// 验 http-guards.js 的三条判定：isLoopback / localHostOk / requestToken。
//
// 为什么单开一套：c118 把这几个函数从 index.js 的 apply() 里搬出来时，
// 反向验证发现把 isLoopback 的 `|| remote === '::1'` 删掉之后**全量仍是绿的**
// ——也就是说 IPv6 本机地址这条路一条断言都没有，删了谁也不知道。
// 这里直接对着函数本身断言，不再靠路由侧间接覆盖：路由那边一次只跑一种地址，
// 漏掉哪一条都不会报错。
//
// 断言点：
//   1. 三种「本机」写法都放行：127.0.0.1 / ::1 / ::ffff:127.0.0.1
//   2. 非本机一律拒：局域网 v4、v6 非回环、v4-mapped 局域网、空串、socket 缺失
//   3. localHostOk 只认 Host 白名单那几种本机写法（DNS rebinding 那道闸）
//   4. requestToken 取头、去空白、缺失时给空串
//
// 全是纯函数，不碰真目录、不写盘。

import { createReporter } from './_lib/assert.mjs'
import { isLoopback, localHostOk, requestToken } from '../src/dsh-butler/http-guards.js'

const { check, finish } = createReporter({ title: 'http-guards' })

// ── 一、isLoopback：socket.remoteAddress 的三种本机写法 ──
const loopbacks = [
  ['127.0.0.1', '裸 IPv4 回环'],
  ['::1', '裸 IPv6 回环（删掉这一条分支全量不会红，所以必须单独守着）'],
  ['::ffff:127.0.0.1', 'v4-mapped v6 回环（双栈监听时 node 给的就是这个）'],
]
for (const [remote, why] of loopbacks) {
  check('isLoopback 放行 ' + remote + '（' + why + '）', isLoopback({ socket: { remoteAddress: remote } }) === true)
}

// ── 二、非本机：四种都得拒 ──
const notLoopbacks = [
  ['10.0.0.7', '局域网 IPv4'],
  ['192.168.1.5', '局域网 IPv4（另一段）'],
  ['::2', 'IPv6 非回环 —— 只判 ::1 的写法在这里必须挡住'],
  ['::ffff:10.0.0.7', 'v4-mapped 局域网'],
  ['fe80::1', 'IPv6 链路本地'],
  ['', '空串（socket 在但地址没给）'],
]
for (const [remote, why] of notLoopbacks) {
  check('isLoopback 挡住 ' + JSON.stringify(remote) + '（' + why + '）', isLoopback({ socket: { remoteAddress: remote } }) === false)
}

// socket 整个缺失 / remoteAddress 是 undefined：不许崩，按「不是本机」处理。
check('isLoopback 没有 socket 时返回 false 且不抛', isLoopback({}) === false)
check('isLoopback socket.remoteAddress 是 undefined 时返回 false', isLoopback({ socket: {} }) === false)

// ── 三、localHostOk：Host 白名单（反 DNS rebinding） ──
const goodHosts = ['127.0.0.1:52648', 'localhost:52648', '[::1]:52648', '::1', '127.0.0.1']
for (const host of goodHosts) {
  check('localHostOk 放行 Host ' + host, localHostOk({ headers: { host } }) === true)
}
const badHosts = ['evil.com', 'evil.com:52648', 'attacker.example:52648', '', '127.0.0.1:']
for (const host of badHosts) {
  check('localHostOk 挡住 Host ' + JSON.stringify(host), localHostOk({ headers: { host } }) === false)
}
check('localHostOk 没有 Host 头时挡住', localHostOk({ headers: {} }) === false)
check('localHostOk 没有 headers 时挡住且不抛', localHostOk({}) === false)

// ── 四、requestToken ──
check('requestToken 取 x-butler-token', requestToken({ headers: { 'x-butler-token': 'abc' } }) === 'abc')
check('requestToken 去掉首尾空白', requestToken({ headers: { 'x-butler-token': '  abc  ' } }) === 'abc')
check('requestToken 缺失时给空串', requestToken({ headers: {} }) === '')
// 这一条必须自己接住异常：没有 headers 时如果直接读 req.headers[...]，
// 抛出去的是 TypeError，整套会死在半路、连收尾行都打不出来（测过）。
// 闸门里抛异常是 500，看着像「服务端坏了」，实际只是没带 token —— 必须给空串。
let bareToken = null
let bareThrew = ''
try {
  bareToken = requestToken({})
} catch (error) {
  bareThrew = String(error?.message ?? error)
}
check('requestToken 没有 headers 时给空串且不抛', bareToken === '' && !bareThrew, bareThrew || JSON.stringify(bareToken))

finish()
