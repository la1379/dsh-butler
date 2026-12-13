// 独立小窗要取的三份静态文件（c118 从 index.js 的 apply 里整块搬出来，逐字未改）。
// 只描述「哪个 URL 对应哪个文件、什么 content-type」，注册路由留在 apply 里。

import { join } from 'node:path'

// 独立小窗：给宿主外面的浏览器窗口用，所以不做 fence（只读，只有本机能开）。
//
// 它跟 DSH 窗口里那个内嵌小窗跑的是同一份 client.js（2026-11-28 收敛，t17）：
// panel.html 只是一个启动壳，把 vendor 的 React + client.js 拉起来。
// 页面上写操作要过 /butler/api/* 的 fence，靠的是这里内联注入的 token——
// 没有它，整个窗口只能读（panel-data 免 fence）不能写，就是 t11 那个 403。
export const staticFiles = [
  { path: '/butler/client.js', file: 'client.js', type: 'text/javascript; charset=utf-8' },
  { path: '/butler/vendor/react.js', file: join('vendor', 'react.production.min.js'), type: 'text/javascript; charset=utf-8' },
  { path: '/butler/vendor/react-dom.js', file: join('vendor', 'react-dom.production.min.js'), type: 'text/javascript; charset=utf-8' },
]
