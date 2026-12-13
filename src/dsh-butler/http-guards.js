// 本机请求判定（c118 从 index.js 的 apply 里整块搬出来，逐字未改）。
// isLocalHostHeader 是模块级那份，这里只负责再往下的一层：socket 地址 + Host 头。

import { isLocalHostHeader } from './index.js'

// 只允许本机：remoteAddress 可能是裸 v4、裸 v6 或 v4-mapped v6。
export const isLoopback = (req) => {
  const remote = req.socket?.remoteAddress ?? ''
  return remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1'
}

// Host 头也必须是本机写法。浏览器发来的请求 remoteAddress 恒为 127.0.0.1，
// 光看 socket 挡不住 DNS rebinding（evil.com → 127.0.0.1），见 isLocalHostHeader。
export const localHostOk = (req) => isLocalHostHeader(req.headers?.host)

// 顺手把可用的 token 交给独立小窗，让它自己带 x-butler-token 头。
// 网页跨源拿不到这个值，本机进程本来就能直接读板目录那个文件，所以不降低防护。
// 上面两条都用 `?.` 兜住残缺的 req，这条也一样：没有 headers 时给空串。
// 在闸门里抛异常会变成 500，看着像「服务端坏了」，实际只是没带 token。
export const requestToken = (req) => String(req.headers?.['x-butler-token'] ?? '').trim()
