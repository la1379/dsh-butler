window.__ModuleLoader__.load({
  // 必须是**包名**（@la1379/dsh-butler），不是 loader 里的 insert.id。
  // 宿主按包名给客户端模块建行（/plugins/??@la1379/dsh-butler/client.js），
  // 注册的 id 对不上就判「loaded without registering」，整个插件在浏览器端静默不挂载
  // ——宿主半边照常（接口、CLI 都好），只有侧边栏图标和面板消失。
  // 2026-12-06 修过一次（当时包名是 dsh-butler-board，改包名没跟着改这里就白屏）；
  // 2026-12-07 包名统一回 dsh-butler；
  // 2026-12-16 改到 scope 形式 @la1379/dsh-butler，这里同步跟上。
  id: '@la1379/dsh-butler',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const react = require('react')
    const { createRoot } = require('react-dom/client')

    const h = react.createElement
    const API = 'butler/api/'
    const MOUNT_ID = 'dsh-butler-fab'
    const THEME_KEY = 'dsh-butler:theme'
    const POS_KEY = 'dsh-butler:pos'
    // 原位（右下角）离边的距离。整个 client.js 里只有这一处写这个数：
    // 展开态的外壳、收起态的胶囊、拖走后留下的虚线框，三处都从它取。
    // 写死两份「16」的那版改一处漏一处，两边还不报错。
    const HOME_INSET = 16
    const homeCorner = () => ({ right: HOME_INSET, bottom: HOME_INSET })
    // 「说人话」开关：开着的整板显示卡的大白话版（卡的 plain 字段），关着显示原标题。
    const PLAIN_KEY = 'dsh-butler:plain'
    // 状态筛选（t39）：存的是 chip 的档位（all / doing / review / blocked / todo / done / archived）。
    // 跟主题、说人话一个路子存 localStorage，重开面板还是上次筛的那一档。
    // 归档不再单独开一个「显示归档」开关：归档就是一种状态，跟别的状态并列成一颗 chip，
    // 两个入口管同一件事只会互相打架（开关开着但筛选是「在做」时到底显示什么？说不清）。
    // 所以 dsh-butler:archived 那个旧键整个删了，一个键管所有档位。
    const STATUS_KEY = 'dsh-butler:status'
    // 展开看全文：note / prompt / scope 平时都被截成两行摘要（prompt 连摘要都只取前 100 字），
    // 想看一张卡到底要工人干什么只能去终端跑 butler.mjs。这里记「哪些卡是摊开的」，
    // 存的是卡 id 的 JSON 数组（跟 dsh-butler:pos 一个路子），刷新后还在。
    const EXPANDED_KEY = 'dsh-butler:expanded'
    // 外观（c76）：大小 / 透明度 / 配色。三条各自存一个键，跟着人走。
    // 大小存 {"embedded":{"w":330},"standalone":{"w":420}}，透明度存百分比整数。
    const SIZE_KEY = 'dsh-butler:size'
    const OPACITY_KEY = 'dsh-butler:opacity'
    // 保底：宽 280、高 420。再窄按钮挤成一排、正文截成三行，等于把面板弄坏；
    // 透明度再低字就糊在底上了。所以下限写死在这里，读写两头都夹一遍。
    const MIN_W = 280
    const MIN_H = 420
    const MIN_OPACITY = 60
    const DEFAULT_SIZE = { embedded: { w: 330 }, standalone: { w: 420 } }
    const EMBEDDED_SIZES = [280, 330, 400]
    const STANDALONE_SIZES = [360, 420, 520]
    // 卡片排序：在动的排最前（一眼看到现在在干嘛），收了的沉底（历史记录，不常看）。
    // 只比状态、不比时间，组内顺序靠 sort 的稳定性保住 board.json 里的原顺序。
    const STATUS_ORDER = ['doing', 'review', 'blocked', 'todo', 'done']
    // 筛出 0 张时的空态文案。按档位说人话，别让人以为板丢了。
    const EMPTY_BY_STATUS = {
      doing: '没有在做中的卡',
      review: '没有待验收的卡',
      blocked: '没有卡住的卡',
      todo: '没有未开的卡',
      done: '没有已收的卡',
      archived: '还没有归档的卡',
    }

    // 五套配色：onyx（曜石，深）+ jade / ink / pine / night（深）+ mist（浅）。
    // 四套深色的色相来自 B 站视频 BV1x61XzREGp「7组 VibeCoding 配色设计」的第 2 / 4 / 5 / 6 组，
    // 浅色那套来自第 7 组。旧 indigo / ember / rtm 三套已删（用户判词：蓝色和监控差不多、别的很一般）。
    //
    // 视频那套「60% 主色定情绪 / 30% 辅助色搭层次 / 10% 强调色单点破局」是落地页的做法，面板不能照搬：
    // 这里 420px 宽、120 张卡、五个状态色挤一屏，大面积主色只会糊。翻译规则——
    //   ① 视频主色只负责定色相，灌进 bg / surface / alt / border 三层底板，亮度只小幅浮动；
    //   ② 视频辅助色不单独用（面板自己已经有图层级，再叠一层就是重复）；
    //   ③ 视频 10% 强调色当 accent，只动明度把「accent 压 surface」抬到 4.5:1，色相一个都没换。
    // accent 为什么要动明度：视频原样那几个饱和橙 / 紫 / 黄压在中深底板上只有 1.6~2.4:1，读不了。
    // 为什么不整块按主色重算底板：WCAG 对比度只看相对亮度、跟色相无关，亮度压得越低能留住的
    // 饱和度越少（深翡翠 #0F524C 相对亮度 0.008，要在那个亮度保住色相，饱和度只能做到 0、底板变灰）。
    // 所以色相自由、亮度只在小范围里浮动，并且只验面板里真实出现过的六组组合：
    //   text/surface、muted/surface、muted/alt、五个状态胶囊字/surface、accent/surface、text/accent 底。
    // 面板里不存在、也不要自己发明的组合：accent/alt、text/alt、状态色/bg。
    //
    // 三层亮度：深色 bg < surface < alt，浅色（mist）反过来 bg > surface > alt。
    // 相邻两层的差（0.2126R+0.7152G+0.0722B，0-255 刻度）每套都不小于 29，谁也别再压回去——
    // 差只剩 18 / 13 那种间距，肉眼就是「整屏糊成一片黑」。
    // 一条硬规矩不变：**一套配色里只准有一个颜色是饱和的**，accent 独占饱和权管交互，
    // 五个状态色全部压到「能读但不抢眼」；review 走青蓝跟 doing 的琥珀拉开，done 走灰绿。
    const THEMES = [
      // 曜石：原样保留，一个字符都没改（默认主题，靠 THEMES[0]）。
      // 三层亮度 bg（页面）< surface（卡片面）< alt（顶栏/输入框），别再一片黑。
      {
        id: 'onyx', name: '曜石',
        bg: '#1a1f23', surface: '#333d46', alt: '#4d5c6a', border: '#51657a',
        text: '#f6f9fd', muted: '#cddcea', accent: '#7abb09', btn: '#101509',
        done: '#a5e5ba', doing: '#c4a671', todo: '#97adbc', blocked: '#d59c95',
        review: '#7db1ca',
      },
      // 翠玉：视频第 2 组（深翡翠 #0F524C + 熔岩橘）。强调色原样 #FF5A1F 压 surface 只有 3.4:1，
      // 只提明度到 #ff9670，色相没动。
      {
        id: 'jade', name: '翠玉',
        bg: '#112220', surface: '#214440', alt: '#306661', border: '#2d736d',
        text: '#d8e3e2', muted: '#cfe3e1', accent: '#ff9670', btn: '#0c1917',
        done: '#91c99c', doing: '#cab893', todo: '#a6bed3', blocked: '#d7b2ae',
        review: '#98c2cc',
      },
      // 墨蓝：视频第 4 组（墨水蓝 #15294A + 瑞士红 #FF2414 → 提亮到 #ff8880）。
      {
        id: 'ink', name: '墨蓝',
        bg: '#141a25', surface: '#2b3951', alt: '#41597f', border: '#42639a',
        text: '#d5d9de', muted: '#d1d7e0', accent: '#ff8880', btn: '#0e131a',
        done: '#82c18f', doing: '#c5b189', todo: '#9cb7ce', blocked: '#d2a9a4',
        review: '#8dbbc7',
      },
      // 松绿：视频第 5 组（深松绿 #0E3B32 + 电光紫 #7B3FF2 → 提亮到 #bd9ff8）。
      {
        id: 'pine', name: '松绿',
        bg: '#0f201c', surface: '#1f413b', alt: '#2d6459', border: '#2a7364',
        text: '#d4dfdd', muted: '#cbdfdb', accent: '#bd9ff8', btn: '#0b1714',
        done: '#89c595', doing: '#c7b48e', todo: '#a0bad0', blocked: '#d4ada8',
        review: '#91bec9',
      },
      // 靛夜：视频第 6 组（深靛蓝 #122347 + 冰川青 #00D4FF，强调色压 surface 够亮，原样用）。
      {
        id: 'night', name: '靛夜',
        bg: '#172034', surface: '#2d3f65', alt: '#415d99', border: '#4268bb',
        text: '#e0e3e8', muted: '#dde1e9', accent: '#00D4FF', btn: '#121827',
        done: '#93ca9e', doing: '#ccbb98', todo: '#a8c0d4', blocked: '#d8b4b0',
        review: '#9dc5cf',
      },
      // 雾蓝：唯一一套浅色，视频第 7 组（晨雾蓝 #C9E2F6 + 琥珀黄 #F5A623）。
      // 浅色底板方向反过来了：bg > surface > alt，相邻差同样是 30 一档。
      // 琥珀黄 #F5A623 压在浅底上只有 1.9:1，压到 #674205 才够 4.5（色相仍是琥珀）。
      {
        id: 'mist', name: '雾蓝',
        bg: '#d7e2ea', surface: '#b1c5d5', alt: '#89a9c2', border: '#75a0c4',
        text: '#223646', muted: '#20384c', accent: '#674205', btn: '#eaecee',
        done: '#264d2e', doing: '#514328', todo: '#2e485e', blocked: '#663732',
        review: '#294a53',
      },
    ]

    // 主题色走 CSS 变量层（c134）：THEMES 仍是唯一色表（原 hex 一个不动），
    // 渲染时把当前这套写到 document.documentElement 的 --butler-<字段> 上，
    // 样式对象里引用 var(--butler-xxx)。带透明度的旧写法 color+'66' 对应
    // --butler-<字段>-<后缀>（值为 #rrggbbaa，跟原来的 8 位 hex 同义）。
    const THEME_COLOR_KEYS = [
      'bg', 'surface', 'alt', 'border', 'text', 'muted', 'accent', 'btn',
      'done', 'doing', 'todo', 'blocked', 'review',
    ]
    const ALPHA_SUFFIXES = ['12', '14', '1a', '22', '2e', '33', '40', '66', '77', '88', '99']

    function themeVar(key, suffix) {
      return 'var(--butler-' + key + (suffix ? '-' + suffix : '') + ')'
    }

    function themeVars(theme) {
      const vars = {}
      for (const key of THEME_COLOR_KEYS) {
        const hex = String(theme?.[key] ?? '')
        if (!hex) continue
        vars['--butler-' + key] = hex
        for (const suffix of ALPHA_SUFFIXES) vars['--butler-' + key + '-' + suffix] = hex + suffix
      }
      return vars
    }

    // 派生 theme：颜色字段全部是 var(--butler-xxx)，id/name 原样保留。
    // 动态取色（theme[status] / theme[chip.key]）照样工作。
    function themeFor(theme) {
      return {
        id: theme?.id,
        name: theme?.name,
        bg: 'var(--butler-bg)',
        surface: 'var(--butler-surface)',
        alt: 'var(--butler-alt)',
        border: 'var(--butler-border)',
        text: 'var(--butler-text)',
        muted: 'var(--butler-muted)',
        accent: 'var(--butler-accent)',
        btn: 'var(--butler-btn)',
        done: 'var(--butler-done)',
        doing: 'var(--butler-doing)',
        todo: 'var(--butler-todo)',
        blocked: 'var(--butler-blocked)',
        review: 'var(--butler-review)',
      }
    }

    // 给 var token 补透明度后缀：var(--butler-accent) + '22' → var(--butler-accent-22)。
    function alphaVar(color, suffix) {
      const token = String(color ?? '')
      const hit = token.match(/^var\(--butler-([a-z0-9]+)\)$/)
      if (hit) return themeVar(hit[1], suffix)
      return token + suffix
    }

    let appliedThemeVarKeys = []
    function applyThemeVars(theme) {
      try {
        const el = typeof document !== 'undefined' ? document.documentElement : null
        const style = el && el.style
        if (!style || typeof style.setProperty !== 'function') return
        if (typeof style.removeProperty === 'function') {
          for (const key of appliedThemeVarKeys) style.removeProperty(key)
        }
        const vars = themeVars(theme)
        appliedThemeVarKeys = Object.keys(vars)
        for (const key of appliedThemeVarKeys) style.setProperty(key, vars[key])
      } catch { /* ignore */ }
    }

    const MONO = 'ui-monospace, "Cascadia Code", Consolas, monospace'
    // 拉丁字母走 Segoe，中文落到雅黑：比 system-ui 单排在 Windows 上稳。
    const SANS = 'system-ui, -apple-system, "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei", sans-serif'
    const STATUS_LABEL = { done: '已收', doing: '在做', todo: '未开', blocked: '卡住', review: '待验收' }

// 自动结算标记（t32）：会话跑完后插件自己把卡从「在做」推走，settleReason 记着为什么。
// 只在这张卡确实被结算过（有 settledAt）时才显示——手工 move 的卡不该挂着这个戳。
const SETTLE_LABEL = {
  completed: '会话跑完',
  error: '会话报错',
  aborted: '会话中止',
  interrupted: '会话中断',
  blocked: '会话卡住',
}
const settleText = (card) => {
  if (!card?.settledAt) return ''
  const label = SETTLE_LABEL[card.settleReason] ?? ('会话 ' + String(card.settleReason ?? ''))
  return label + ' · 自动结算'
}
    // 阈值来源：参考/上下文阈值.md，实测 18 个压缩会话
    const COMPACTION_WARN = 8
    const BYTES_WARN = 4.5 * 1024 * 1024
    // 会话列表默认露几条。会话多的工区（实测有一个 61 个）全摆出来会把面板撑满，
    // 卡片区被挤到看不见；按 mtime 倒序取前 N 条，「刚开的新会话」一定在里面。
    const SESSION_LIMIT = 12

    // 当前工作区根。每次取数时动态算（用户可能随时切会话）。
    // 注意：client 侧的 session 视图不暴露 cwd，不能拿 cwd 匹配 workspace.path；
    // 只能按「当前前台会话 id 落在哪个 workspace 的 sessionIds 里」反查，取它的 path。
    // 拿不到（无 workspaces 服务 / 找不到匹配 / 异常）就空串，回落现行为。
    let BTX = null

    function currentWorkspacePath() {
      // 独立窗口（panel.html）里没有 workspaces/sessions 服务，工作区只能靠 URL 带。
      // 只在独立窗口里认这个参数：内嵌小窗所在的页面是 DSH 自己的地址，
      // 它上面的 ?ws= 跟管家没关系，别被它带歪。
      if (isStandalone()) {
        try {
          const fromUrl = new URLSearchParams(location.search).get('ws')
          if (fromUrl) return fromUrl
        } catch { /* 没有 search，走下面的反查 */ }
      }
      try {
        const s = BTX?.get?.('sessions')
        const w = BTX?.get?.('workspaces')
        const byId = s?.list?.getSnapshot?.()?.byId
        if (!byId) return ''
        const curId = Object.values(byId).find((c) => (c?.retainedBy?.mainView ?? 0) > 0)?.id
        if (!curId) return ''
        const items = w?.list?.getSnapshot?.()?.items ?? []
        const hit = items.find((it) => Array.isArray(it?.sessionIds) && it.sessionIds.includes(curId))
        return hit?.path ?? ''
      } catch {
        return ''
      }
    }

    function apiUrl(path) {
      const origin = (typeof location !== 'undefined' && location.origin) || 'http://dsh.internal'
      // 用 origin 而不是 baseURI：内嵌小窗所在页面 baseURI 是站点根，拼出来正好对；
      // 独立窗口是 /butler/panel，baseURI 拼相对路径会变成 /butler/butler/api/…（404）。
      return new URL(path, origin + '/').href
    }

    // 独立窗口（panel.html 那个壳）里没有 DSH 的 connection 上下文，fence 一律 403。
    // 壳会把板目录的 .butler-token 内联进页面；有它就带上，走 fence 留的那条
    // 「loopback + token」窄路。内嵌小窗里没有这个全局变量，行为不变。
    function authToken() {
      try {
        return String(window.__BUTLER_TOKEN__ ?? '')
      } catch { return '' }
    }

    // c136：/butler/api/events 的 SSE 地址。EventSource 不能带 header（独立窗的
    // token 走不了 x-butler-token），所以独立窗把 token 拼进 query；内嵌窗没有
    // token，走宿主 connection 的 fence。ws 跟 call() 一样拼，订阅的是当前这块板。
    function eventsUrl() {
      const ws = currentWorkspacePath()
      let url = apiUrl(API + 'events') + (ws ? '?ws=' + encodeURIComponent(ws) : '')
      const token = authToken()
      if (token) url += (ws ? '&' : '?') + 'token=' + encodeURIComponent(token)
      return url
    }

    // 独立窗口里整页都是它：不该再是右下角那个 330px 浮窗，也不该有「弹出」按钮。
    function isStandalone() {
      try {
        return window.__BUTLER_STANDALONE__ === true
      } catch { return false }
    }

    async function call(action, init, base = API) {
      const ws = currentWorkspacePath()
      const url = apiUrl(base + action) + (ws ? '?ws=' + encodeURIComponent(ws) : '')
      const opts = { ...(init ?? {}) }
      const token = authToken()
      if (token) {
        opts.headers = { ...(opts.headers ?? {}), 'x-butler-token': token }
      }
      const res = await fetch(url, opts)
      const body = await res.json()
      // 把 HTTP 状态码挂在返回体上：fence 拦下来的 403 也是 JSON
      // （{ok:false, error:'forbidden'}），光看 error 分不出「没权限」还是别的。
      // 只在是对象时挂，别把数组/字符串搞变形。
      if (body && typeof body === 'object' && !Array.isArray(body)) body.status = res.status
      return body
    }

    function fmtBytes(bytes) {
      if (!bytes) return '0'
      if (bytes < 1024) return bytes + 'B'
      if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(0) + 'K'
      return (bytes / 1024 / 1024).toFixed(1) + 'M'
    }

    function ago(mtime) {
      if (!mtime) return ''
      const diff = Date.now() - mtime
      if (diff < 60_000) return '刚刚'
      if (diff < 3_600_000) return Math.floor(diff / 60_000) + ' 分钟前'
      if (diff < 86_400_000) return Math.floor(diff / 3_600_000) + ' 小时前'
      return Math.floor(diff / 86_400_000) + ' 天前'
    }

    // c104：提醒间隔 / 下次时间的人话显示。只在 factory 作用域里做纯转换，
    // 不碰 react hook——helper 里调用 hook 会把 Panel 的 hook 顺序带歪。
    function reminderEveryText(seconds) {
      const n = Number(seconds)
      if (!Number.isFinite(n) || n <= 0) return '间隔未知'
      if (n >= 3600 && n % 3600 === 0) return (n / 3600) + ' 小时'
      if (n >= 60 && n % 60 === 0) return (n / 60) + ' 分钟'
      return n + ' 秒'
    }

    function reminderMinutesText(seconds) {
      const n = Number(seconds)
      if (!Number.isFinite(n) || n <= 0) return ''
      return String(n / 60)
    }

    function reminderTimeText(nextAt) {
      const raw = String(nextAt ?? '').trim()
      if (!raw) return ''
      const date = new Date(raw)
      if (Number.isNaN(date.getTime())) return raw
      const pad = (value) => String(value).padStart(2, '0')
      return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
        + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes())
    }

    // —— 复制开机词的失败文案（t43）——
    // 后端 ok:false 时原来直接把 error 甩出来，403 就只有一个 forbidden，
    // 用户看不出是「没开机词」还是「环境不让调接口」。分档成一句人话。
    // status 来自 call() 挂上去的那个字段（兼容 statusCode 的写法）。
    function bootwordErrorText(body) {
      const status = Number(body?.status ?? body?.statusCode ?? 0)
      const raw = String(body?.error ?? '').trim()
      if (status === 403 || /forbidden/i.test(raw)) {
        return '这个环境不让页面直接调接口（403），复制不了开机词。改用独立小窗试，或者手动打开 管家开机词.md 复制。'
      }
      return raw || '拿不到开机词'
    }

    // —— 一键复制开机词（t41）——
    // navigator.clipboard 只在安全上下文（https / localhost / 127.0.0.1）里可用，
    // DSH 的 Web 壳虽然一般是 loopback，但独立小窗、被反代、或者权限被拒的时候
    // 它会直接 undefined 或抛 NotAllowedError。所以下面这套是「先试新的，再退旧的，
    // 都失败就把全文摆出来让人自己选」——三档兜底，绝不出现「点了没反应」。
    //
    // 返回值：'clipboard' 用新 API 成了 / 'exec' 用旧 execCommand 成了 /
    //         'manual' 只能手动选（调用方负责把全文显示出来）
    async function copyText(text) {
      const value = String(text ?? '')
      if (!value) return 'manual'
      try {
        if (navigator?.clipboard?.writeText) {
          await navigator.clipboard.writeText(value)
          return 'clipboard'
        }
      } catch { /* 权限被拒 / 非安全上下文：往下试 */ }
      // 旧路子：塞一个不可见 textarea 进去选中再 execCommand('copy')。
      // 这个方法在新浏览器里已废弃，但非 HTTPS 下它往往是唯一能用的。
      try {
        const area = document.createElement('textarea')
        area.value = value
        area.setAttribute('readonly', '')
        area.style.position = 'fixed'
        area.style.top = '-1000px'
        area.style.opacity = '0'
        document.body.appendChild(area)
        area.select()
        const ok = document.execCommand && document.execCommand('copy')
        document.body.removeChild(area)
        if (ok) return 'exec'
      } catch { /* 也不成，落到手动档 */ }
      return 'manual'
    }

    // —— 复制开机词的失败文案（t43）——
    // 后端 ok:false 时原来直接把 error 甩出来，403 就只有一个 forbidden，
    // 用户看不出是「没开机词」还是「环境不让调接口」。分档成一句人话。
    function bootwordErrorText(status, body) {
      const raw = String(body?.error ?? '').trim()
      if (status === 403 || /forbidden/i.test(raw)) {
        return '这个环境不让页面直接调接口（403），复制不了开机词。改用独立小窗试，或者手动打开 管家开机词.md 复制。'
      }
      return raw || '拿不到开机词'
    }

    function readPos() {
      try {
        const raw = localStorage.getItem(POS_KEY)
        if (!raw) return null
        const pos = JSON.parse(raw)
        if (typeof pos?.x === 'number' && typeof pos?.y === 'number') return pos
      } catch { /* ignore */ }
      return null
    }

    // 宽度一律过这道闸：网上下下来的旧值、手改过的 localStorage、将来别处传进来的数
    // 都可能低于保底，渲染端不相信任何来源，只信夹过的结果。
    function clampWidth(value, fallback) {
      const num = Number(value)
      const base = Number.isFinite(num) && num > 0 ? num : fallback
      return Math.max(MIN_W, Math.min(Math.round(base), 960))
    }

    function clampOpacity(value) {
      const num = Number(value)
      const base = Number.isFinite(num) ? num : 100
      return Math.max(MIN_OPACITY, Math.min(Math.round(base), 100))
    }

    function readSize() {
      try {
        const raw = localStorage.getItem(SIZE_KEY)
        if (!raw) return DEFAULT_SIZE
        const saved = JSON.parse(raw)
        if (saved && typeof saved === 'object') {
          return {
            embedded: { w: clampWidth(saved?.embedded?.w, DEFAULT_SIZE.embedded.w) },
            standalone: { w: clampWidth(saved?.standalone?.w, DEFAULT_SIZE.standalone.w) },
          }
        }
      } catch { /* ignore */ }
      return DEFAULT_SIZE
    }

    function readOpacity() {
      try {
        const raw = localStorage.getItem(OPACITY_KEY)
        if (!raw) return 100
        return clampOpacity(JSON.parse(raw))
      } catch { /* ignore */ }
      return 100
    }

    // 卡片编辑条用的几个样式。小、圆角、选中反色。
    const STATUS_KEYS = ['todo', 'doing', 'review', 'done', 'blocked']

    // 验收闸（前端这半）：带 sessionId 的卡是「派出去干的活」，不能自己结账。
    // 正常路径是推到 review，等人在面板点「通过」（走 reviewCard 路由）；
    // 所以编辑条里只给 review（和已经 done）的卡留「已收」按钮，别让人顺手点一下就绕过。
    // 台账卡（没 sessionId）不受这条限制，跟 scripts/butler.mjs 和宿主 mergeBoard 一个口径。
    const canMarkDone = (card) => {
      const status = String(card?.status ?? 'todo')
      return !card?.sessionId || status === 'review' || status === 'done'
    }
    const statusKeysFor = (card) => (canMarkDone(card) ? STATUS_KEYS : STATUS_KEYS.filter((key) => key !== 'done'))

    // 能归档的状态白名单，跟后端 ARCHIVABLE_STATUSES 同一套口径：只有干完的卡。
    // blocked 故意不放行——它是「卡住了要人来看」的报警，归档它等于把报警关掉。
    // review 也不行：还没结账的活不能自己藏起来。要清掉一张没救的卡那是「删除」的活。
    const canArchive = (card) => String(card?.status ?? 'todo') === 'done'
    // 卡面上直接删（t46）：只给「未开 + 没 sessionId」的账本卡。
    // 有 sessionId 的未开卡是「派过又被退回未开」，它还链着一个真实会话，卡面上
    // 直接删会让人丢掉会话线索——那种卡还是走编辑条（同一个 removeCard，但至少
    // 点进去看过再删）。跟 canMarkDone / canArchive 一样，判断只写在函数里一处。
    const canDelete = (card) => !card?.sessionId && String(card?.status ?? 'todo') === 'todo'
    // 归档标记：卡上带 archivedAt 就是归档了（缺失=在板上），跟 dispatchedAt 一个风格。
    const isArchived = (card) => Boolean(card?.archivedAt)

    // 「几个工人在跑」（2026-12-07 改第一次，2026-12-12 改第二次，用户两次给了现场）。
    // 收起胶囊上那个数字和展开后卡片区标题旁边那个数字都走这一处。
    //
    // 2026-12-07 那一版口径 = 在板上 + status=doing + 真有会话，回答的是「派出去了还没交活」。
    // 2026-12-12 用户报现场：面板写「在跑 2」、实际 3 个会话活着。根因是**工人自己会推卡**
    // （工人守则教它 `move <卡> review`），推完 review 它还要跑几分钟收尾——
    // c109 就是这么跑的：19:55:40 推 review，19:58:36 才 turn/end。那三分钟里
    // 卡是 review、会话还活着，按 doing 数就少算一个。
    //
    // 所以现在这个数**不数卡，数会话**：后端 state() 回 `runningSessions`
    // （解会话日志尾巴判出来的、此刻真在跑的会话 id 数组，见 index.js 的 collectRunningSessions）。
    // 它已经自己做了两件事：只把 doing/review 的卡当候选（别的状态不可能有人在跑）、
    // 只读日志还热的那些（省掉 9.9MB 尾巴解压）。前端只管数长度。
    //
    // 兜底照旧：老宿主/接口还没这个字段时（undefined），退回 2026-12-07 那版口径
    // （doing + 有会话）。宁可少算一个，也不能因为字段缺失把数字变成 0——
    // 0 会被读成「插件坏了」，少一个只是不准。
    //
    // 2026-12-12 补：后端把 runningSessions 回了但**全空**时不能再退回去按卡数。
    // 空数组是「判过了，确实没有人在跑」这个结论，按 doing 数会把刚推 review 收尾的
    // 会话又算回来，正好是这次要修的那个错。所以只看字段在不在，不看它空不空。
    const runningWorkerCount = (list, runningSessions) => {
      if (Array.isArray(runningSessions)) return runningSessions.length
      return (list ?? [])
        .filter((card) => !isArchived(card))
        .filter((card) => String(card?.status ?? 'todo') === 'doing')
        .filter((card) => String(card?.sessionId ?? '').trim()).length
    }

    // 工人实际用的模型（2026-12-12）。后端 state() 的 dispatchModels 是「卡号 → 上次落盘的
    // 模型」，读不到就不放这个键——所以这里只认拿到的，拿不到就当不知道，绝不猜成宿主默认。
    //
    // 时间差要说清：派卡那一瞬间拿不到实际值（会话要等第一轮请求才有 request/header），
    // 这是**上一次落盘**的 lastUsed。工人还没开过口的新会话，这里就是空的。
    const modelLabelOf = (entry) => {
      if (!entry || typeof entry !== 'object') return ''
      const model = String(entry.model ?? '').trim()
      if (!model) return ''
      return model
    }

    // 某张卡上记着的模型「provider/model」原文（给 title 用，看得见是哪个 provider）。
    const modelFullOf = (entry) => {
      if (!entry || typeof entry !== 'object') return ''
      const provider = String(entry.provider ?? '').trim()
      const model = String(entry.model ?? '').trim()
      if (!model) return ''
      return provider ? provider + '/' + model : model
    }

    // 能不能「给这个会话发消息 / 叫停」（t42）。
    // 只认「在做 + 真有会话」：没 sessionId 的台账卡没人在听；review/done 已经跑完了，
    // 再往里塞话只会让它无端开一轮新活（steer 的 wakeup 会唤醒空闲会话）。
    // 归档卡一律不给——它连看板都不在主列里。
    const canSay = (card) => String(card?.status ?? '') === 'doing'
      && Boolean(String(card?.sessionId ?? '').trim())
      && !isArchived(card)

    // —— 状态排序（t39） ——
    // 排序键：doing(0) → review(1) → blocked(2) → todo(3) → done(4) → 归档(5)。
    // 归档卡不管自己什么状态一律排最后：它是「留着看记录」的，不该插在还在推进的活中间。
    // 认不出的状态（脏数据）跟 todo 同档，别让一张怪卡跑到最前面。
    function statusRank(card) {
      if (isArchived(card)) return STATUS_ORDER.length + 1
      const status = String(card?.status ?? 'todo')
      const idx = STATUS_ORDER.indexOf(status)
      return idx >= 0 ? idx : STATUS_ORDER.indexOf('todo')
    }

    // 稳定排序：只比状态档位，同档的保持 board.json 里的原顺序（Array.prototype.sort
    // 在 V8 里是稳定的，不用自己加序号）。不改原数组，返回新数组。
    function sortCards(list) {
      return [...(list ?? [])].sort((a, b) => statusRank(a) - statusRank(b))
    }

    // —— 状态筛选（t39） ——
    // 一排 chip：全部 / 在做 / 待验收 / 卡住 / 未开 / 已收 / 已归档。
    // 每颗带自己的张数；点一颗只看那类，再点同一颗回全部。
    // 「已归档」不是 status 的一种，而是 archivedAt 的标记，单独一个档位名 archived。
    // 「全部」只算板上的卡（不含归档），跟 chips 的张数能对上：全部 = 五档之和。
    function statusChips(cards) {
      const list = cards ?? []
      const live = list.filter((card) => !isArchived(card))
      const archivedCount = list.length - live.length
      const chips = [{ key: 'all', label: '全部', count: live.length }]
      for (const key of STATUS_ORDER) {
        chips.push({
          key,
          label: STATUS_LABEL[key] ?? key,
          count: live.filter((card) => String(card?.status ?? 'todo') === key).length,
        })
      }
      // 归档 chip 永远在（t38）：一颗 0 也留着。
      // 原来是「有归档卡才出现」，结果成了死循环——想试归档得先看到 chip，
      // chip 又要有人先归档过才出现。用户两次报「没看到筛选已归档」，病根就在这。
      // 0 的时候点进去有现成空态「还没有归档的卡」，不会读成板丢了。
      chips.push({ key: 'archived', label: '已归档', count: archivedCount })
      return chips
    }

    // 按档位筛。all 和空值都当「不筛」，但归档卡默认不进列（跟 t33 的默认行为一致）——
    // 想看归档就点「已归档」那颗 chip。其余档位只在板上的卡里挑。
    function filterCards(cards, filter) {
      const list = cards ?? []
      if (filter === 'archived') return list.filter((card) => isArchived(card))
      const live = list.filter((card) => !isArchived(card))
      if (!filter || filter === 'all') return live
      return live.filter((card) => String(card?.status ?? 'todo') === filter)
    }

    // 读上次筛到哪一档。认不出的档位（旧值 / 手改坏了）一律回全部，别把板筛成空白。
    // 只认 dsh-butler:status 一个键：归档并进 chip 之后，不再有第二个开关要记。
    function readStatusFilter() {
      try {
        const saved = localStorage.getItem(STATUS_KEY)
        if (saved && (saved === 'all' || saved === 'archived' || STATUS_ORDER.includes(saved))) return saved
      } catch { /* ignore */ }
      return 'all'
    }

    // 空态文案。三种情况分开说，别让人以为板丢了：
    //   一块空板 → 还没建卡；全归档了 → 指路「已归档」chip；其余按档位说「没有 XX 的卡」。
    function emptyText(cards, filter) {
      const list = cards ?? []
      if (list.length === 0) return '还没建卡'
      if ((!filter || filter === 'all') && list.every((card) => isArchived(card))) {
        return '板上的卡都归档了，点「已归档」看'
      }
      return EMPTY_BY_STATUS[filter] ?? '这一档没有卡'
    }

    // 读上次摊开了哪几张卡。认得的值只有字符串卡号；手改坏了 / 旧格式一律当「都没展开」，
    // 别让一个脏值把整块渲染带崩。返回空数组而不是 null：调用处只做 includes。
    function readExpanded() {
      try {
        const raw = localStorage.getItem(EXPANDED_KEY)
        if (!raw) return []
        const list = JSON.parse(raw)
        if (!Array.isArray(list)) return []
        return list.map((item) => String(item ?? '')).filter(Boolean)
      } catch { /* ignore */ }
      return []
    }

    // —— 字号层级（c116，治 a1）——
    // 病根：全文件 fontSize: 12 出现 69 次，字段标签（「模型」「预设」）和说明文字一个大小、
    // 颜色也接近，只能靠读内容分谁是标签。用户原话：「说明性文字，怎么能跟【模型】这样的
    // 文字一个大小呢」。
    //
    // 现在按「这个字承不承载任务」分四档，只在本卡动过的区域用（审阅区、卡壳、章节标题）：
    //   FS_LABEL 字段标签 12px + 600 + 字距 0.4 + theme.text —— 短词，靠字重站出来
    //   FS_BODY  正文     13px —— 输入框里真正要读的字
    //   FS_HINT  说明     11px + 400 + theme.muted —— 标签下面那一句
    //   FS_META  元信息   11px + MONO —— 字数、权限档、模型名这类数字和标识
    // 标签 12 / 说明 11 差一档是有意的：卡上那句铁律是「标签和说明文字不许同字号」，
    // 而 a1 的病根恰恰是两者都是 12px，只剩颜色在分。11px 已经是这个窗宽（420）的底线，
    // 所以往上提标签（保持 12 的下限）而不是往下压说明。
    const FS_LABEL = 12
    const FS_BODY = 13
    const FS_HINT = 11
    const FS_META = 11

    // 间距走 8 的倍数（c116，治 a6）：块与块之间 8，紧挨着的图标+字、并排小按钮 4。
    // 原先 gap 是 5 和 6 混着（同一个列表里两种都有），排到第十张卡才看出歪。
    const GAP_BLOCK = 8
    const GAP_TIGHT = 4

    function editInputStyle(theme) {
      return {
        width: '100%', padding: '3px 6px', borderRadius: 4, fontSize: 12,
        fontFamily: SANS, background: theme.alt, color: theme.text,
        border: '1px solid ' + alphaVar(theme.accent, '66'), outline: 'none',
        WebkitAppRegion: 'no-drag',
      }
    }

    // 写长句的地方（主线、下一条短期目标、短期目标改字）用多行框：
    // 单行框字一多就只剩一条缝，右边「保存」两个字还被挤成竖排。
    // 跟 editInputStyle 并列而不是改它——单行的地方（标题、加卡标题）本来就该单行。
    function editTextareaStyle(theme) {
      return {
        width: '100%', padding: '4px 6px', borderRadius: 4, fontSize: 12,
        fontFamily: SANS, lineHeight: 1.5, resize: 'vertical', minHeight: 0,
        background: theme.alt, color: theme.text,
        border: '1px solid ' + alphaVar(theme.accent, '66'), outline: 'none',
        WebkitAppRegion: 'no-drag',
      }
    }

    // 多行框该给几行：按草稿字符数估，中文 28 字一行。
    // 不量 scrollHeight——一次渲染里读 DOM 会让受控组件抖动。
    // 下限 3 行（空草稿也够看），上限 8 行（再长就滚动，别把半块面板吃掉）。
    function textareaRows(text) {
      return Math.min(8, Math.max(3, Math.ceil(String(text ?? '').length / 28)))
    }

    // 12px 下限现在只管正文和卡面：用户坐远了看，10 / 10.5 在 420 宽的窗里就是看不清。
    // 11px 只给标签 / 说明 / 元信息这类短词（见上面 FS_*），靠字重和颜色分层。
    // 提亮以后 muted 已经够 4.5:1，不再靠 opacity 压淡——压淡等于把刚提上来的对比度又还回去，
    // 所以 hint 用满不透明的 muted，不做「muted + opacity 0.85」那种第二道压淡。
    // accent 底上写什么颜色的字：不再写死 theme.bg。
    // 深色套 accent 是亮色、bg 是暗色，压上去就是「浅底深字」，bg 刚好；
    // 但浅色套（雾蓝）底板和 accent 都偏亮，bg 当字色会糊。所以这里按「谁跟 accent 对比度高用谁」算，
    // 加新配色时不用回来改这两个按钮。
    function onAccent(theme, rawTheme) {
      const source = rawTheme || theme
      const relLum = (hex) => {
        const v = String(hex).replace('#', '')
        const [r, g, b] = [0, 2, 4].map((i) => parseInt(v.slice(i, i + 2), 16) / 255)
        const f = (c) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4))
        return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)
      }
      const ratio = (a, b) => {
        const [hi, lo] = [relLum(a), relLum(b)].sort((x, y) => y - x)
        return (hi + 0.05) / (lo + 0.05)
      }
      return ratio(source.bg, source.accent) >= ratio(source.text, source.accent) ? theme.bg : theme.text
    }

    function editBtnStyle(theme, color, active) {
      return {
        padding: '1px 7px', borderRadius: 4, fontSize: 12, cursor: 'pointer',
        fontFamily: SANS, WebkitAppRegion: 'no-drag',
        color: active ? theme.bg : color,
        background: active ? color : 'transparent',
        border: '1px solid ' + (active ? color : theme.border),
        fontWeight: active ? 700 : 400,
      }
    }

    function plainBtnStyle(theme, color) {
      return {
        padding: '1px 8px', borderRadius: 4, fontSize: 12, cursor: 'pointer',
        fontFamily: SANS, WebkitAppRegion: 'no-drag',
        color, background: 'transparent', border: '1px solid ' + theme.border,
      }
    }

    // 平时只露一个淡铅笔，不抢卡片标题的视线。
    function pencilStyle(theme) {
      return {
        flex: '0 0 auto', padding: '0 4px', borderRadius: 3, cursor: 'pointer',
        fontSize: 12, lineHeight: '17px', fontFamily: SANS, WebkitAppRegion: 'no-drag',
        color: theme.muted, background: 'transparent',
        border: '1px solid transparent',
      }
    }

    // 卡面上的「快捷入口」（t38）：归档 / 恢复 / 派出去。小、淡、无框。
    // 归档不是危险操作，用警告色会让人以为点下去会丢东西。
    // 去掉了虚线框：卡面上三层已经够了，再加框就又变回「满屏小方块」。
    function cardActStyle(theme) {
      return {
        flex: '0 0 auto', padding: '0 5px', borderRadius: 3, cursor: 'pointer',
        fontSize: 12, lineHeight: '17px', fontFamily: SANS, WebkitAppRegion: 'no-drag',
        color: theme.muted, background: 'transparent',
        border: '1px solid transparent',
        letterSpacing: 0.2,
      }
    }

    // 卡面上的「删除」（t46）：跟编辑条里那颗一个口径——警告色文字 + 半透明描边 + 透明底，
    // 只是站在卡面第 1 层，所以纵向 padding 收到 0、行高跟邻居对齐（都是 17px + 1px 描边），
    // 免得一颗按钮把那行撑高。
    function cardDeleteStyle(theme) {
      return {
        flex: '0 0 auto', padding: '0 7px', borderRadius: 5, cursor: 'pointer',
        fontSize: 12, lineHeight: '17px', fontFamily: SANS, WebkitAppRegion: 'no-drag',
        color: theme.blocked, background: 'transparent',
        border: '1px solid ' + alphaVar(theme.blocked, '66'),
      }
    }

    // —— 卡片 4 层结构 ——
    // 第 1 层的小胶囊：状态 / 「有人话」/ 已归档。
    // 描边只留一丝（color + 33），底色几乎透明——胶囊是标签，不是按钮，不该比标题显眼。
    function badgeStyle(color) {
      return {
        flex: '0 0 auto', padding: '0 5px', borderRadius: 3, fontSize: 12,
        lineHeight: '17px', fontFamily: SANS, whiteSpace: 'nowrap',
        letterSpacing: 0.3,
        color, background: alphaVar(color, '12'), border: '1px solid ' + alphaVar(color, '33'),
        WebkitAppRegion: 'no-drag',
      }
    }

    // 第 4 层里需要提醒的那几项（压缩超标 / 体量超标 / 建议交接）：警告色小胶囊。
    function warnTagStyle(theme) {
      return {
        flex: '0 0 auto', padding: '0 5px', borderRadius: 999, fontSize: 12,
        lineHeight: '17px', color: theme.doing,
        border: '1px solid ' + alphaVar(theme.doing, '88'), background: 'transparent',
      }
    }

    // 整卡外壳：按状态给左边一条色杠（3px），其余三边只留一丝描边。
    // 一条色杠比一圈边框安静得多：101 张卡排在一起时，右边不会砌成一片蜂窝。
    // hover 恢复 1 靠 Panel 里的 hoverCard state 模拟——内联 style 写不了 :hover。
    // 归档卡再压一档（0.45）+ 虚线：比 done 更弱，一眼看出「这活已经收进档案了」。
    function cardShellStyle(theme, status, hovered, archived) {
      const tinted = status === 'review' || status === 'doing' || status === 'blocked'
      const edge = status === 'review' ? theme.review
        : status === 'doing' ? theme.doing
        : status === 'blocked' ? theme.blocked
        : theme.border
      // 归档卡是「留着看记录」的东西，不该跟板上还在推进的活抢视线：
      // 用中性描边（不按状态上色）+ 虚线 + 低透明度，hover 也不恢复成 1。
      if (archived) {
        return {
          marginBottom: GAP_BLOCK, padding: '8px 8px', borderRadius: 4,
          border: '1px dashed ' + theme.border,
          borderLeft: '3px dashed ' + theme.muted,
          background: theme.surface,
          transition: 'border-color .12s ease',
        }
      }
      return {
        marginBottom: GAP_BLOCK, padding: '8px 8px', borderRadius: 4,
        border: '1px solid ' + (tinted ? alphaVar(edge, '2e') : theme.border),
        borderLeft: '3px solid ' + edge,
        // 卡片比页面亮一层（surface），已收卡更亮一点（alt）表示「翻过去了」；
        // 悬停再加一丝 accent 描边，不用放大、不用投影。
        background: status === 'done' ? theme.alt : theme.surface,
        transition: 'border-color .12s ease, background .12s ease',
      }
    }

    // 第 2 层标题：13px/600，最多两行。长标题不再被 nowrap 直接截掉半截。
    // letterSpacing 不再收紧：负字距会让汉字挤在一起（measure-cjk 的 T07 就是量这个）。
    function cardTitleStyle(theme) {
      return {
        marginTop: 2, fontSize: 13, fontWeight: 600, lineHeight: 1.4,
        color: theme.text, cursor: 'text', wordBreak: 'break-word',
        overflow: 'hidden', display: '-webkit-box',
        WebkitLineClamp: 2, WebkitBoxOrient: 'vertical',
      }
    }

    // 「正文未填」这枚小标签：11px、blocked 淡色，安安静静提醒一句，不抢状态色。
    function nopromptTagStyle(theme) {
      return {
        display: 'inline-block', marginTop: 3,
        fontSize: FS_HINT, lineHeight: '15px', fontFamily: SANS,
        letterSpacing: 0.2, color: theme.blocked,
        background: alphaVar(theme.blocked, '1a'), border: '1px solid ' + alphaVar(theme.blocked, '40'),
        borderRadius: 3, padding: '0 5px', whiteSpace: 'nowrap',
        cursor: 'help',
      }
    }

    // 第 3 层摘要：12px 次要色，同样两行。
    function cardNoteStyle(theme) {
      return {
        marginTop: 3, fontSize: 12, lineHeight: 1.5, color: theme.muted,
        wordBreak: 'break-word',
        overflow: 'hidden', display: '-webkit-box',
        WebkitLineClamp: 2, WebkitBoxOrient: 'vertical',
      }
    }

    // 第 4 层：每项独立一个 span，靠 gap 分组，不再用「 · 」拼成一行。
    // 代号 / 体量 / 时间这类数字走等宽——数字对齐了整套界面才像工具，不像手账。
    function cardMetaStyle(theme) {
      return {
        display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center',
        marginTop: 5, fontSize: 12, fontFamily: MONO,
        letterSpacing: 0.2, color: theme.muted,
      }
    }

    // —— 派卡前审阅区（t45）——
    // 位置跟编辑条同一层级：卡片下方、卡壳之内。用一道虚线把它跟卡面分开，
    // 让它读起来像「这张卡临时摊开的一层」，不是卡上又多了一行。
    // 颜色只用 theme.*，一个十六进制都不写死——四套主题都得跟着走。
    //
    // position: relative 是给右上角那对按钮当锚点的（c116，治 a2）：
    // 按钮以前挂在首行的 marginLeft: 'auto' 上，落在「这一行的行尾」而不是
    // 「这张卡的右上角」，换行之后位置还会漂。现在绝对定位钉死在右上角。
    // 同时留出右上角那 8px 内边距，按钮不会贴着虚线边框。
    function previewWrapStyle(theme) {
      return {
        marginTop: 8, paddingTop: 8, borderTop: '1px dashed ' + theme.border,
        display: 'flex', flexDirection: 'column', gap: GAP_BLOCK,
        position: 'relative',
      }
    }

    // 审阅区右上角那对按钮（通过并派出去 / 取消）。
    // 绝对定位而不是 flex 靠 auto 推：推出来的位置取决于这一行还塞了多少字，
    // 字多的卡和字少的卡按钮会差好几个像素，看着就是「随手放的」。
    // 竖排是为了让「派不出去」那句理由正好贴在按钮下面（c116，治 a2）。
    function previewActionsStyle() {
      return {
        position: 'absolute', top: 8, right: 8,
        display: 'flex', flexDirection: 'column', alignItems: 'flex-end',
        gap: GAP_TIGHT,
        zIndex: 1,
      }
    }

    // 输入框行高跟内容走（c116，治 a4）：原先 rows 写死成 9/5/3/3，
    // 实测四个框高 179/105/68/68px，而 value 全是空串、placeholder 只有一两行——
    // 用户原话「这些框空白部分太多」。
    // 空框给 emptyRows（正文 4 行，是唯一一定要写的框；其余 3 行），
    // 有内容就按行数长，但封顶 14 行——再多就该滚动，否则一张卡把面板顶穿。
    function previewRows(text, emptyRows) {
      const value = String(text ?? '')
      if (!value.trim()) return emptyRows
      const lines = value.split('\n').length
      return Math.min(Math.max(lines + 1, 3), 14)
    }

    // 字段标签（正文 / 可改 / 只读参考 / 点名的 skill）：12px + 600 + 字距。
    // 四个框共用这一个函数，字号、颜色、marginBottom 不许各写一遍——
    // 一旦各写一遍，下次改层级就会漏掉其中一个（c116 的 a3 就是这么来的）。
    // 行内的「预设 / 模型」用的也这几个值，只是不要那块下边距（见 previewInlineLabelStyle）。
    function previewInlineLabelStyle(theme) {
      return {
        fontSize: FS_LABEL, fontWeight: 600, letterSpacing: 0.4,
        lineHeight: 1.4, color: theme.text, fontFamily: SANS,
        WebkitAppRegion: 'no-drag', flex: '0 0 auto',
      }
    }

    function previewLabelStyle(theme) {
      return { ...previewInlineLabelStyle(theme), display: 'block' }
    }

    // 审阅区里的输入框：正文、范围都用它。底色比卡再暗一档（alt 在暗色主题下更深），
    // 让人一眼看出这是「能改的地方」而不是又一截展示文字。
    function previewInputStyle(theme) {
      return {
        width: '100%', boxSizing: 'border-box', resize: 'vertical',
        padding: '5px 7px', borderRadius: 4, fontSize: FS_BODY, lineHeight: 1.55,
        fontFamily: SANS, color: theme.text, background: theme.alt,
        border: '1px solid ' + theme.border, outline: 'none',
        WebkitAppRegion: 'no-drag', wordBreak: 'break-word',
      }
    }

    // 守则那一段是只读的：改它会影响所有卡，所以面板上只给看、给滚，不给编辑。
    function previewReadonlyStyle(theme) {
      return {
        ...previewInputStyle(theme),
        maxHeight: 120, overflowY: 'auto', resize: 'none',
        color: theme.muted, whiteSpace: 'pre-wrap',
      }
    }

    // 审阅区的说明文字：比正文再淡一档，字号也小一档。
    // 不再叠 opacity——muted 已经够淡，再压一道对比度就掉到读不清（见上面 onAccent 那段）。
    function previewHintStyle(theme) {
      return {
        fontSize: FS_HINT, lineHeight: 1.5, color: theme.muted, fontFamily: SANS,
      }
    }

    // 兜底正文那一段（c116，第 3 页总评的真问题）。
    // 以前这句兜底塞在 placeholder 里：58 个灰字看着像「卡已经写好了」，
    // 实际 value 是空串，点派出去会被闸门拦。现在框里只留一句短提示，
    // 兜底原文单独一行放在框下面，并说清「派出去时用的就是这段」。
    // 字号跟着 hint 走但用 blocked 色：它不是说明，是一条警告（这段会被真的发出去）。
    function previewFallbackStyle(theme) {
      return {
        fontSize: FS_HINT, lineHeight: 1.55, color: theme.blocked,
        fontFamily: SANS, whiteSpace: 'pre-wrap', wordBreak: 'break-word',
        marginTop: GAP_TIGHT,
      }
    }

    // 卡内联输入条（t47）：打回原因 / 发给会话的一句话就在这儿写。
    // 跟审阅区一个做法——一道虚线跟卡面分开，读起来像「这张卡临时摊开的一层」。
    function inlineWrapStyle(theme) {
      return {
        marginTop: 8, paddingTop: 8, borderTop: '1px dashed ' + theme.border,
        display: 'flex', flexDirection: 'column', gap: GAP_BLOCK,
      }
    }

    // —— 展开看全文 ——
    // 卡面平时只有两行摘要：note 被 clamp 掉，prompt 连摘要都只取前 100 字。
    // 想知道「这张卡到底要工人干什么」，以前只能去终端跑 butler.mjs。
    // 现在点一颗小的「展开全文」，在**同一张卡内部**铺开三样东西：
    // 备注（保留换行）、工人实收正文（等宽 + 限高可滚）、范围（一行一条）。
    // 只把卡撑开，不新建容器、不换位置——卡壳、左边框、排序一个都不动。
    function expandToggleStyle(theme, on) {
      return {
        flex: '0 0 auto', padding: '0 5px', borderRadius: 3, cursor: 'pointer',
        fontSize: 12, lineHeight: '17px', fontFamily: SANS, WebkitAppRegion: 'no-drag',
        color: on ? theme.accent : theme.muted, background: 'transparent',
        border: '1px solid transparent',
        letterSpacing: 0.2,
      }
    }

    // 摊开的那一层：跟派卡审阅区一个做法——一道虚线跟卡面分开，读起来像
    // 「这张卡临时摊开的一层」，而不是卡上又多了一行。
    // userSelect 必须显式写 text：内嵌小窗拖拽时整块是 none，这里的全文要能选中复制。
    function expandWrapStyle(theme) {
      return {
        marginTop: 8, paddingTop: 8, borderTop: '1px dashed ' + theme.border,
        display: 'flex', flexDirection: 'column', gap: GAP_BLOCK, userSelect: 'text',
      }
    }

    // 三块的小标题：12px + 字距，跟面板别处的小标题同一套手感。
    function expandLabelStyle(theme) {
      return {
        fontSize: 12, letterSpacing: 1, color: theme.muted,
        fontFamily: SANS, userSelect: 'text',
      }
    }

    // 备注：保留换行。备注通常不长，不额外限高——限了反而截住真正想看的那几句。
    function expandNoteStyle(theme) {
      return {
        fontSize: 12, lineHeight: 1.55, color: theme.text,
        whiteSpace: 'pre-wrap', wordBreak: 'break-word', userSelect: 'text',
      }
    }

    // 工人实收正文：动辄几千字，限高 + 可滚，别让一张卡把下面几十张顶出屏幕。
    // 底色压到 alt（比卡面再深/亮一档）：一眼看出这是「摊出来的原文」，不是卡自己的正文。
    function expandPromptStyle(theme) {
      return {
        maxHeight: 168, overflowY: 'auto', padding: '5px 7px', borderRadius: 4,
        background: theme.alt, border: '1px solid ' + theme.border,
        fontSize: 12, lineHeight: 1.5, fontFamily: MONO,
        color: theme.text,
        whiteSpace: 'pre-wrap', wordBreak: 'break-word', userSelect: 'text',
      }
    }

    // 范围：一行一条路径，等宽。不拼成一句——路径里有冒号有反斜杠，拼一起读不出来。
    function expandScopeStyle(theme) {
      return {
        display: 'flex', flexDirection: 'column', gap: 2,
        fontSize: 12, lineHeight: 1.5, fontFamily: MONO, color: theme.text,
        whiteSpace: 'pre-wrap', wordBreak: 'break-word', userSelect: 'text',
      }
    }

    // 三样都空时的一句话：摊开一层空白比不摊开更让人困惑。
    function expandHintStyle(theme) {
      return { fontSize: 12, lineHeight: 1.5, color: theme.muted, userSelect: 'text' }
    }

      // 一张卡的渲染体。主列表和归档区共用：归档卡走 cardShellStyle 的 archived 分支
      // （更低透明度 + 虚线边框），编辑条里把「归档」换成「恢复」，其余一模一样——
      // 归档卡上的 note / 派活提示词 / 会话代号都还在，本来就该原样显示。
    // 提取自 Panel（c125）：env 是 Panel 每帧现造的一份快照，字段跟原来的闭包变量一一对应。
    // 当普通函数直接调（panelView 里 map 的还是它本身），不当 React 组件用。
    function cardNodeView(env, card) {
      const {
        abortCard, archiveOne, busy, cancelEdit, cancelPreview,
        closeInline, confirmDispatch, confirmReject, dispatchModels, dispatchOptsOpen,
        editTitle, editing, expanded, hoverCard, inlineFor,
        modelCatalog, modelCatalogError, openInline, openPreview, plainMode,
        post, presetList, presetsError, preview, previewLoading,
        removeCard, saveTitle, sayToCard, setDispatchOptsOpen, setEditTitle,
        setHoverCard, setInlineInput, setPreview, setStatus, startEdit,
        theme, themeRaw, toggleExpanded, translateCard, translating, unarchiveOne,
      } = env
        const status = card.status ?? 'todo'
        const archived = isArchived(card)
        const color = theme[status] ?? theme.todo
        // 盯卡角标：跟 CLI 的 watchBadge 一个口径——只给 doing 的卡、只读卡上现成的 watch，
        // 面板自己不做任何判定。watch 是「这一次跑」的读数，卡结算之后它就过期了，
        // 挂到 review/done 上会变成假警报，所以别的状态一律不渲染；ok 也不渲染（不报平安）。
        const watchTag = (() => {
          if (status !== 'doing') return null
          const watch = card.watch
          if (!watch || typeof watch !== 'object' || Array.isArray(watch)) return null
          const level = String(watch.level ?? '')
          if (level === 'out-of-scope') {
            const files = Array.isArray(watch.outOfScope)
              ? watch.outOfScope.filter((item) => typeof item === 'string' && item.trim()).slice(0, 8)
              : []
            return {
              label: '越界',
              color: theme.blocked,
              title: files.length ? '碰了 scope 外的文件：' + files.join(' ') : '碰了 scope 外的文件',
            }
          }
          if (level === 'dead') {
            const minutes = watch.idleMin === null || watch.idleMin === undefined
              ? NaN
              : Number(watch.idleMin)
            const mins = Number.isFinite(minutes) && minutes >= 0 ? Math.round(minutes) : null
            return {
              label: '可能已死',
              color: theme.blocked,
              title: mins === null
                ? '日志已经很久没写过，派出也过了这么久，会话可能已经退出'
                : '日志已经 ' + mins + ' 分钟没写过，派出也过了这么久，会话可能已经退出',
            }
          }
          if (level === 'stalled') {
            const minutes = Number(watch.idleMin)
            const mins = Number.isFinite(minutes) && minutes >= 0 ? Math.round(minutes) : null
            return {
              label: '空转',
              color: theme.doing,
              title: mins === null ? '最后一次写文件已超过 15 分钟' : '最后一次写文件是 ' + mins + ' 分钟前',
            }
          }
          return null
        })()
        const session = card.session
        const compactions = session?.compactions || 0
        const compactWarn = compactions >= COMPACTION_WARN
        // 压缩超标或体量超标只作提示，不整卡变红、不作强提醒。
        const heavy = (session?.bytes || 0) >= BYTES_WARN
        const isEditing = editing === card.id
        // 说人话开着 = 有 plain 就显示 plain，没有就还是原标题（下面再给个翻的按钮）。
        const hasPlain = String(card.plain ?? '').trim()
        const showPlain = plainMode && hasPlain
        // 第 3 层摘要：note 优先，其次 prompt 前 100 字；两样都没有就整层不渲染。
        const summary = String(card.note ?? '').trim()
          || String(card.prompt ?? '').trim().slice(0, 100)
        // tooltip 还给标题本身：完整标题 + note 摘要。「双击改标题」不再占着它。
        const tip = [card.title, String(card.note ?? '').trim()].filter(Boolean).join('\n')
        // 卡面快捷入口给不给（t38）：只有「没展开编辑条」+「干完了」或「已归档」。
        // 展开编辑条时不给——那里面本来就有一份，两处同时出现会让人以为能点两次。
        // 这个标记还决定第 1 层谁挂 marginLeft:auto（谁在右边谁推），保证铅笔始终贴最右。
        const cardAct = !isEditing && (archived || canArchive(card))
        // 展开看全文：这张卡摊开了没有。scope 是数组，拼成「一行一条」的原文。
        const isExpanded = expanded.includes(String(card.id ?? ''))
        const fullNote = String(card.note ?? '')
        const fullPrompt = String(card.prompt ?? '')
        const scopeList = Array.isArray(card.scope)
          ? card.scope.map((item) => String(item ?? '')).filter((item) => item.trim())
          : []
        // 卡上存着的 agent 预设（空 = 没指定，派卡时用宿主默认预设）。
        // 跟 scope 一样是「这张卡的规格」，所以摊在展开区里给人看见——
        // 面板上能看见卡的正文和范围，看不见预设的话，「这张卡上次为什么换了个预设」
        // 就只能去翻 board.json。
        const cardPreset = String(card.agentPreset ?? '')
        // 有东西可摊才给入口：三样都空的卡拉一颗「展开全文」出来，点开也只有一句「没有」。
        const expandable = Boolean(fullNote.trim() || fullPrompt.trim() || scopeList.length || cardPreset.trim())
        return h('div', {
          key: card.id,
          style: cardShellStyle(theme, status, hoverCard === card.id, archived),
          onMouseEnter: () => setHoverCard(card.id),
          onMouseLeave: () => setHoverCard((prev) => (prev === card.id ? null : prev)),
        },
          // 第 1 层：状态 / 已归档 / 有人话，都是小胶囊；铅笔挂最右。
          h('div', {
            key: 'top',
            style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' },
          },
            h('span', { key: 'status', style: badgeStyle(color) }, STATUS_LABEL[status] ?? '未开'),
            // 盯卡角标（跟状态胶囊同层）：越界 / 可能已死 用警告色，空转用做中色。
            watchTag && h('span', {
              key: 'watchtag', title: watchTag.title, style: badgeStyle(watchTag.color),
            }, watchTag.label),
            // 归档标记：虚线中性胶囊，跟「人话」一个路子。归档卡的视觉本来就压到 0.45，
            // 有个字面标记就不用只靠淡来认。
            archived && h('span', {
              key: 'archivedmark',
              title: '这张卡已归档（' + String(card.archivedAt ?? '') + '），不在主看板上；点铅笔能恢复',
              style: {
                ...badgeStyle(theme.muted),
                background: 'transparent', borderStyle: 'dashed',
              },
            }, '已归档'),
            hasPlain && h('span', {
              key: 'plainmark',
              title: '这张卡有白话版本（顶栏「说人话」开关能切）',
              style: {
                ...badgeStyle(theme.muted),
                background: 'transparent', borderStyle: 'dashed',
              },
            }, '人话'),
            // 说人话开着但这张卡还没翻过：给一个小按钮就地翻，转圈时禁用。
            // 关掉开关就不显示，免得平时也占地方。
            plainMode && !isEditing && !hasPlain && h('button', {
              key: 'translate',
              'aria-label': '把这张卡翻成人话',
              title: '让模型把这张卡翻成一句大白话（翻完存进卡里，下次不再调模型）',
              disabled: translating === card.id,
              onClick: () => translateCard(card),
              style: {
                padding: '0 6px', borderRadius: 4, fontSize: 12, cursor: 'pointer',
                fontFamily: SANS, WebkitAppRegion: 'no-drag',
                color: theme.muted, background: 'transparent',
                border: '1px dashed ' + theme.border,
              },
            }, translating === card.id ? '翻着…' : '翻成人话'),
            // 卡级执行入口（t31）：未开的卡直接在卡面上派出去，不用再走 CLI。
            // 只给「未开」——在做 / 待验收 / 已收 / 卡住都已经有会话或已经了结，
            // 再点一次等于重开一摊活，不该摆在卡面上。
            // t45 起它不再直接派：先开审阅区（下面那块），让人看清楚工人会收到什么。
            // 审阅区开着时卡面上不再留这颗（跟编辑条一个道理：两处同时出现会让人
            // 以为能点两次），要派就点审阅区里那颗「通过并派出去」。
            !archived && status === 'todo' && !(preview && preview.cardId === card.id) && h('button', {
              key: 'dispatch',
              'aria-label': '派这张卡：先看工人会收到什么',
              title: '先看工人会收到什么，改完再派（不会立刻建会话）',
              disabled: previewLoading === card.id,
              onClick: () => openPreview(card),
              style: cardActStyle(theme),
            }, previewLoading === card.id ? '拉着…' : '派出去'),
            // 卡面直接删（t46）：未开的账本卡想在卡面上就删掉，不必先点铅笔。
            // 走的还是 removeCard 那条路（同一句 confirm + replaceCards: true），没另开通道。
            // 只给 canDelete 认的卡（未开 + 没 sessionId）：有会话的卡链着一份真实记录，
            // 卡面上一点就删会让人丢掉线索，那种还是回编辑条删。
            // 编辑条展开时不给——那里面本来就有一颗，两处同时出现会让人以为能点两次。
            !archived && !isEditing && canDelete(card) && h('button', {
              key: 'delete',
              'aria-label': '删除这张卡',
              title: '删掉这张卡（会问一次，删了就没了——只想清走请用「归档」）',
              onClick: () => removeCard(card),
              style: cardDeleteStyle(theme),
            }, '删除'),
            // 卡面快捷入口（t38）：干完的卡直接给「归档」，归档卡给「恢复」。
            // 不用展开编辑条——清板子时会连着归档一堆，藏进编辑条等于每次都点三下。
            // 编辑条展开时不重复渲染：那里面已经有一份，两处同时出现会让人以为能点两次。
            cardAct && (archived
              ? h('button', {
                  key: 'unarchive',
                  'aria-label': '恢复这张卡到板上',
                  title: '把这张卡放回板上（记录一直没丢）',
                  onClick: () => unarchiveOne(card),
                  style: { ...cardActStyle(theme), marginLeft: 'auto' },
                }, '恢复')
              : h('button', {
                  key: 'archive',
                  'aria-label': '归档这张卡',
                  title: '干完了，收进档案（卡还在板上，记录都留着，随时能恢复）',
                  onClick: () => archiveOne(card),
                  style: { ...cardActStyle(theme), marginLeft: 'auto' },
                }, '归档')),
            // 展开看全文：卡面平时只有两行摘要，要看这张卡到底要工人干什么得去终端的日子结束了。
            // 编辑条开着时不渲染：那时候卡上已经有一份标题输入框和编辑条，再多一层就啰嗦了。
            !isEditing && expandable && h('button', {
              key: 'expand',
              'aria-label': isExpanded ? '收起这张卡全文' : '展开这张卡全文',
              'aria-expanded': isExpanded ? 'true' : 'false',
              title: isExpanded
                ? '收起来，只看摘要'
                : '摊开这张卡：备注全文 / 工人实收正文 / 范围（能选中复制）',
              onClick: () => toggleExpanded(card.id),
              style: expandToggleStyle(theme, isExpanded),
            }, isExpanded ? '收起全文' : '展开全文'),
            // 铅笔：点开编辑条（改状态 / 删卡）。双击标题也能进来。
            // 卡面上有归档/恢复时它不挂 auto：那个由快捷入口推到最右，铅笔跟在后面。
            h('button', {
              key: 'edit',
              'aria-label': isEditing ? '收起编辑条' : '编辑这张卡',
              title: isEditing ? '收起编辑条' : '改这张卡',
              onClick: () => (isEditing ? cancelEdit() : startEdit(card)),
              style: cardAct ? pencilStyle(theme) : { ...pencilStyle(theme), marginLeft: 'auto' },
            }, '✎'),
          ),
          // 第 2 层：标题，13px/600，最多两行。
          // 编辑态：标题变输入框，回车存、Esc 撤，失焦不自动存（免得点「删」时先存一遍）。
          isEditing
            ? h('input', {
                'aria-label': '卡片标题',
                value: editTitle,
                autoFocus: true,
                style: editInputStyle(theme),
                onChange: (event) => setEditTitle(event.target.value),
                onKeyDown: (event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    saveTitle(card)
                  } else if (event.key === 'Escape') {
                    event.preventDefault()
                    cancelEdit()
                  }
                },
              })
            : h('div', {
                key: 'title',
                style: cardTitleStyle(theme),
                title: tip,
                role: 'button',
                tabIndex: 0,
                'aria-label': '编辑标题：' + String(card.title ?? ''),
                onDoubleClick: () => startEdit(card),
                onKeyDown: (event) => {
                  if (event?.key === 'Enter' || event?.key === ' ') {
                    event.preventDefault?.()
                    startEdit(card)
                  }
                },
              }, showPlain ? card.plain : card.title),
          // 第 2.5 层：正文没填的明说（t117 / a6）。
          // 卡面第 3 层显示的是 `note`，审阅区填的是 `prompt`；板上有一批老卡 prompt
          // 是空的、note 里写着「board.json 被删过，正文没能恢复」——于是人看到「卡上
          // 有字」但「框是空的」，以为面板没把内容带进来。空着就得看着像空着，
          // 不能只靠 placeholder 暗示。有 prompt 时这一枚不渲染。
          !isEditing && !String(card.prompt ?? '').trim() && h('div', {
            key: 'noprompt',
            title: '这张卡没有正文（prompt 是空的）。卡面这段字是备注 note，不是派出正文；'
              + '派出去时工人只会收到兜底文案。点开审阅区就能把正文补上。',
            style: nopromptTagStyle(theme),
          }, '正文未填'),
          // 第 3 层：摘要（note 优先，其次 prompt 前 100 字），没有就整层不渲染。
          !isEditing && summary && h('div', {
            key: 'summary',
            style: cardNoteStyle(theme),
            title: summary,
          }, summary),
          // 第 4 层：每项独立一个 span，靠 gap 分组，不再用「 · 」拼成一行。
          // 一个都没有（没派会话也没代号）就整层不渲染，别留一条空行。
          (() => {
            const items = []
            // 卡号放最前面：这是卡在板上的唯一身份，人报错、写备注、派活都靠它。
            // 以前面板只显示会话代号（sessionId 前 8 位），卡号一个都不露——
            // 于是「会话里有编号、板上的卡看不见」两套编号对着不上，看着就乱。
            // 后端换过号的卡带 idWas，原号用一个上标虚线胶囊标出来，不用翻备注也能看出「这张原来是 c5」。
            const cardId = String(card.id ?? '')
            if (cardId) {
              items.push(h('span', {
                key: 'cardid',
                title: card.idWas
                  ? '卡号 ' + cardId + '（原来写的 ' + card.idWas + ' 号被别人占了，自动换成了现在这个）'
                  : '卡号（板上的唯一身份，报错、写备注、派活都用它）',
                style: { fontFamily: MONO, letterSpacing: 0.2 },
              }, cardId))
              if (card.idWas) {
                items.push(h('span', {
                  key: 'idwas',
                  title: '这张卡原来写的号：' + card.idWas,
                  style: {
                    ...badgeStyle(theme.muted),
                    background: 'transparent', borderStyle: 'dashed',
                  },
                }, '原 ' + card.idWas))
              }
            }
            if (card.sessionId) {
              items.push(h('span', {
                key: 'sid',
                title: '会话代号（认人用，不是链接）',
                style: { fontFamily: MONO },
              }, card.sessionId.slice(0, 8)))
              // 这个工人上一次落盘用的模型（c115）。读不到就不出这一格——
              // 显示「模型 未知」比不显示更吵，而读不到在新会话上是正常的。
              const modelEntry = dispatchModels[String(card.id ?? '')]
              const modelLabel = modelLabelOf(modelEntry)
              if (modelLabel) {
                items.push(h('span', {
                  key: 'model',
                  title: '这个工人上一次落盘用的模型：' + modelFullOf(modelEntry)
                    + '（读的是会话的 lastUsed，不是此刻正在跑的那一轮）',
                  style: { fontFamily: MONO, color: theme.muted },
                }, modelLabel))
              }
            }
            // 自动结算标记：会话跑完后插件自己把卡推走，这里说清楚是「为什么推的」，
            // 免得用户以为是自己或别人动了这张卡。虚线中性胶囊，跟「已归档」一个路子。
            if (settleText(card)) {
              items.push(h('span', {
                key: 'settled',
                title: '这张卡由执行结算自动改的状态（' + String(card.settledAt) + '），原因：' + String(card.settleReason ?? ''),
                style: {
                  ...badgeStyle(theme.muted),
                  background: 'transparent', borderStyle: 'dashed',
                },
              }, settleText(card)))
            }
            if (session) {
              items.push(h('span', { key: 'bytes', title: '这个会话的日志体量' }, fmtBytes(session.bytes)))
              if (compactions > 0) {
                items.push(compactWarn
                  ? h('span', { key: 'cmp', style: warnTagStyle(theme) }, '已压 ' + compactions + ' 次')
                  : h('span', { key: 'cmp' }, '已压 ' + compactions + ' 次'))
              }
              if (heavy) items.push(h('span', { key: 'heavy', style: { color: theme.doing } }, '较重'))
              if (compactWarn) items.push(h('span', { key: 'handoff', style: { color: theme.doing } }, '建议交接'))
              items.push(h('span', { key: 'ago', style: { marginLeft: 'auto' } }, ago(session.mtime)))
            } else if (status === 'doing' || status === 'blocked') {
              items.push(h('span', { key: 'nosession' }, '还没派会话'))
            }
            return items.length > 0 && h('div', { key: 'meta', style: cardMetaStyle(theme) }, items)
          })(),
          isExpanded && cardExpandedView(env, { fullNote, fullPrompt, scopeList, cardPreset }),
          // 编辑条：状态按钮 + 删卡（二次确认）。平时不显示，省地方。
          // 带会话的卡少一个「已收」：那一步只能由人在验收条上点「通过」。
          isEditing && h('div', {
            style: { marginTop: 5, display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center' },
          },
            statusKeysFor(card).map((key) => h('button', {
              key,
              'aria-label': '改成「' + STATUS_LABEL[key] + '」',
              title: '改成「' + STATUS_LABEL[key] + '」',
              onClick: () => setStatus(card, key),
              style: editBtnStyle(theme, theme[key] ?? theme.todo, status === key),
            }, STATUS_LABEL[key])),
            // 归档 / 恢复：归档是常规操作（点一下就完，可恢复，风险低），所以不二次确认。
            // 只有干完的卡（done）才给「归档」；归档卡换成「恢复」。
            // 用中性色（theme.muted）——归档不是危险操作，别用警告色吓人。
            archived
              ? h('button', {
                  key: 'unarchive',
                  'aria-label': '恢复这张卡到板上',
                  title: '把这张卡放回板上（记录一直没丢）',
                  onClick: () => unarchiveOne(card),
                  style: plainBtnStyle(theme, theme.muted),
                }, '恢复')
              : canArchive(card) && h('button', {
                  key: 'archive',
                  'aria-label': '归档这张卡',
                  title: '干完了，收进档案（卡还在板上，记录都留着，随时能恢复）',
                  onClick: () => archiveOne(card),
                  style: plainBtnStyle(theme, theme.muted),
                }, '归档'),
            // 给派出去的会话发消息 / 叫停（t42）：只在「在做」且真有会话的卡上出现。
            // 别的时候没意义：还没派（没 sessionId）、跑完了（review/done）都没人听。
            canSay(card) && h('button', {
              key: 'say',
              'aria-label': '给这个会话发消息',
              title: '给这个会话补一句话（点了先展开输入条，填完点「发出去」才真发）',
              onClick: () => openInline(card, 'say'),
              style: plainBtnStyle(theme, theme.doing),
            }, '发消息'),
            canSay(card) && h('button', {
              key: 'abort',
              'aria-label': '叫停这个会话',
              title: '叫停这个会话（会问一次；卡等下一轮结算退回「未开」可重派）',
              onClick: () => abortCard(card),
              style: plainBtnStyle(theme, theme.blocked),
            }, '叫停'),
            h('button', {
              'aria-label': '删除这张卡',
              title: '删掉这张卡（会问一次，删了就没了——只想清走请用「归档」）',
              onClick: () => removeCard(card),
              style: {
                marginLeft: 'auto', padding: '1px 8px', borderRadius: 5, fontSize: 12,
                cursor: 'pointer', fontFamily: SANS, WebkitAppRegion: 'no-drag',
                color: theme.blocked, background: 'transparent',
                border: '1px solid ' + alphaVar(theme.blocked, '66'),
              },
            }, '删除'),
            h('button', {
              title: '不改了',
              'aria-label': '收起编辑条',
              onClick: cancelEdit,
              style: plainBtnStyle(theme, theme.muted),
            }, '收起'),
          ),
          // 验收闸：只有 review 的卡才给人点。派出去的活推到 review 就停，
          // 人在面板点「通过」才落 done；点「打回」退回去并留一句原因。
          status === 'review' && h('div', {
            style: { marginTop: 5, display: 'flex', gap: 6 },
          },
            h('button', {
              'aria-label': '验收通过',
              style: {
                padding: '2px 9px', borderRadius: 3, cursor: 'pointer', fontSize: 12,
                background: theme.accent, color: onAccent(theme, themeRaw), fontWeight: 700,
                border: '1px solid ' + theme.accent, fontFamily: SANS,
              },
              title: '验收通过，卡落 done',
              onClick: () => post('review', { cardId: card.id, verdict: 'approve' }),
            }, '通过'),
            h('button', {
              'aria-label': '打回这张卡',
              style: {
                padding: '2px 9px', borderRadius: 3, cursor: 'pointer', fontSize: 12,
                background: 'transparent', color: theme.muted,
                border: '1px solid ' + theme.border, fontFamily: SANS,
              },
              title: '退回 todo，要写一句原因（点了先展开输入条，不发请求）',
              onClick: () => openInline(card, 'reject'),
            }, '打回'),
          ),
          inlineFor(card) && cardInlineInputView(env, card),
          preview && preview.cardId === card.id && cardPreviewView(env, card),
        )
    }

    // 展开区：在同一张卡内部摊开。位置紧贴 meta、编辑条之前——
    // 先看全文再决定改不改状态，顺序跟读卡一样。
    // 三块各带一个小标题；哪块是空的就整块不渲染，不留空标题。
    function cardExpandedView(env, view) {
      const { theme } = env
      const { cardPreset, fullNote, fullPrompt, scopeList } = view
return h('div', { key: 'expanded', style: expandWrapStyle(theme) },
        fullNote.trim()
          ? h('div', { key: 'notebox', style: { display: 'flex', flexDirection: 'column', gap: 2 } },
              h('div', { style: expandLabelStyle(theme) }, '备注全文'),
              h('div', { key: 'notetext', style: expandNoteStyle(theme) }, fullNote))
          : null,
        fullPrompt.trim()
          ? h('div', { key: 'promptbox', style: { display: 'flex', flexDirection: 'column', gap: 2 } },
              h('div', { style: expandLabelStyle(theme) },
                '工人实收正文 ' + fullPrompt.length + ' 字'),
              h('div', { key: 'prompttext', style: expandPromptStyle(theme) }, fullPrompt))
          : null,
        scopeList.length > 0
          ? h('div', { key: 'scopebox', style: { display: 'flex', flexDirection: 'column', gap: 2 } },
              h('div', { style: expandLabelStyle(theme) }, '范围 ' + scopeList.length + ' 条'),
              h('div', { key: 'scopelist', style: expandScopeStyle(theme) },
                scopeList.map((item, index) => h('div', { key: 'scope' + index }, item))))
          : null,
        // 派卡预设：卡上写了才有这一块。没写就整块不渲染——「没指定」
        // 跟「指定了什么」是两回事，写一句「没指定」反而占地方。
        cardPreset.trim()
          ? h('div', { key: 'presetbox', style: { display: 'flex', flexDirection: 'column', gap: 2 } },
              h('div', { style: expandLabelStyle(theme) }, '派卡预设'),
              h('div', { key: 'presettext', style: expandNoteStyle(theme) }, cardPreset))
          : null,
        // 全都空（理论上进不来：没东西就没有入口），留一句话说明为什么是空的。
        !fullNote.trim() && !fullPrompt.trim() && scopeList.length === 0 && !cardPreset.trim()
          ? h('div', { key: 'empty', style: expandHintStyle(theme) }, '这张卡没有备注、正文、范围和预设')
          : null,
      )
    }

    // 卡内联输入条（t47）：跟编辑条、审阅区同一层级——卡片下方、卡壳之内。
    // 打回要一句原因、发消息要一段话，都在这儿就地写，不弹窗：
    // 点按钮只摊开这一行（不发请求），填完点右边那颗才真发。
    // 放在验收闸**外面**：验收闸那个容器是「通过 / 打回」两颗按钮的位置，
    // 输入条挤进去会把「容器里就那两颗」这条版式判据搞乱。
    function cardInlineInputView(env, card) {
      const {
        busy, closeInline, confirmReject, inlineFor, sayToCard, setInlineInput,
        theme, themeRaw,
      } = env
      const current = inlineFor(card)
      const rejecting = current.action === 'reject'
      const sending = current.action === 'say'
      const hint = rejecting
        ? '写一句为什么打回（会记进卡的备注，工人下次能看见）'
        : '要对这个会话说什么（默认插话：它当前这一步跑完就看得到）'
      const goLabel = rejecting ? '确认打回' : (busy === 'say' ? '发着…' : '发出去')
      return h('div', { key: 'inlineInput', style: inlineWrapStyle(theme) },
        h('div', { style: previewHintStyle(theme) }, hint),
        h('textarea', {
          rows: 2,
          'aria-label': hint,
          value: current.text,
          placeholder: rejecting ? '比如：跑偏了，第三条验收没跑' : '比如：登录那条路别动，只改导出',
          autoFocus: true,
          style: previewInputStyle(theme),
          onChange: (event) => setInlineInput({
            ...current, text: String(event.target.value ?? ''),
          }),
        }),
        h('div', {
          style: { display: 'flex', gap: 6, alignItems: 'center' },
        },
          h('button', {
            key: 'inlineGo',
            'aria-label': rejecting ? '确认打回' : '发出去',
            title: rejecting ? '把这张卡退回「未开」，并把这句原因记进备注' : '把这句话插进那个会话（它的下一步就看得到）',
            onClick: () => (rejecting ? confirmReject(card) : sayToCard(card, current.text)),
            style: {
              padding: '2px 9px', borderRadius: 3, cursor: 'pointer', fontSize: 12,
              fontFamily: SANS, fontWeight: 700,
              background: rejecting ? theme.blocked : theme.doing,
              color: onAccent(theme, themeRaw),
              border: '1px solid ' + (rejecting ? theme.blocked : theme.doing),
            },
          }, goLabel),
          h('button', {
            key: 'inlineCancel',
            'aria-label': '取消',
            title: '收起这一段，什么都不发',
            onClick: closeInline,
            style: plainBtnStyle(theme, theme.muted),
          }, '取消'),
        ),
      )
    }

    // 派卡前审阅区（t45）：跟编辑条同一层级——卡片下方、卡壳之内。
    // 摊开的是工人**实际会收到的那段话**（卡正文 + 范围 + 守则，后端拼好的原文），
    // 不是面板自己再拼一遍：两处各拼一次，迟早拼出不一样的东西。
    function cardPreviewView(env, card) {
      const {
        cancelPreview, confirmDispatch, dispatchOptsOpen, modelCatalog, modelCatalogError,
        presetList, presetsError, preview, previewLoading, setDispatchOptsOpen, setPreview,
        theme, themeRaw,
      } = env
      const edited = preview.body !== preview.origBody
        || preview.scopeText !== preview.origScope
        || preview.readScopeText !== preview.origReadScope
        || preview.skillsText !== preview.origSkills
      const rulesText = String(preview.segments?.rules ?? '')
      const fallbackText = String(preview.segments?.card ?? '')
      // 能不能派：后端说了算（跟 dispatch 闸门同源）。false 时按钮禁掉 + 一行红字。
      //
      // 但正文框里现写的东西也算数：点「通过并派出去」会**先把改过的正文存回卡里**
      // 再派，所以只要草稿里有正文，存完那一趟就过得去闸门。只看后端的
      // canDispatch 会让「空卡→当场补正文→按钮还是灰的」变成死路（人只能先取消、
      // 去别的入口改卡、再回来）。两处都看，语义是「存完这一下能不能派」。
      // 能不能派：只看**正文框里现写的东西**（c116，治 a2 的「灰按钮没理由」）。
      // 以前是 `preview.canDispatch === true || 草稿有字`：canDispatch 来自后端那份快照
      // （建审阅区那一刻卡上有没有 prompt），跟草稿不是一个东西。于是「卡本来有正文、
      // 人把它清空」时按钮还是亮的，点下去弹一句 toast 就没了——按钮在说谎。
      // 真正的闸门在后端 dispatch（trim 之后要有东西），这里只要跟它同口径：
      // 草稿 trim 之后有字就能派（点下去会先把草稿存回卡里），没字就灰着。
      const draftBody = String(preview.body ?? '')
      const canGo = draftBody.trim().length > 0
      const blocked = !canGo || previewLoading === card.id
      // 预设与模型收起后，那行开关必须自己带出「现在选的是什么」——
      // 否则人摊都不摊就点派卡，派完才发现用的是别的预设。
      // 空串 = 跟宿主默认走，不啰嗦。
      const presetNow = String(preview.agentPreset ?? '')
      const modelNow = String(preview.model ?? '')
      const dispatchOptsSummary = [
        presetNow ? '预设 ' + presetNow : '',
        modelNow ? '模型 ' + modelNow : '',
      ].filter(Boolean).join(' · ')
      // 三条警告不跟着收起：它们说的都是「这一趟会失败或会静默降级」，
      // 藏进折叠块里等于没说。收起状态下人只看得见这行。
      // 后两条摊开之后块里本来就有同一句，别再重复一遍。
      const presetMissing = Boolean(presetNow) && !presetsError
        && !presetList.some((item) => item.id === presetNow)
      const dispatchOptsWarning = presetMissing
        ? '卡上写的预设 ' + presetNow + ' 不在宿主的清单里，派出去会报错'
        : (dispatchOptsOpen
          ? ''
          : (presetsError
            ? '宿主没给预设清单（' + presetsError + '），这次按宿主默认预设建会话'
            : (modelCatalogError
              ? '宿主没给模型清单（' + modelCatalogError + '），这次按宿主默认模型跑'
              : '')))
      return h('div', { key: 'preview', style: previewWrapStyle(theme) },
        // 右上角：两颗按钮钉在这张卡的角上（c116，治 a2）。
        // 以前它们在首行的行尾，靠 marginLeft: 'auto' 推过去——那是「这一行」的
        // 行尾，不是「这张卡」的右上角；首行字一多按钮就被挤到中间去。
        h('div', { key: 'actions', style: previewActionsStyle() },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: GAP_TIGHT } },
            h('button', {
              key: 'previewCancel',
              'aria-label': '取消派卡',
              title: '不派了，卡上一个字节都不动',
              onClick: cancelPreview,
              style: plainBtnStyle(theme, theme.muted),
            }, '取消'),
            h('button', {
              key: 'previewGo',
              'aria-label': '通过并派出去',
              title: canGo
                ? '先把正文和范围存回卡里，再建会话派出去'
                : '这张卡没写正文，派不出去——先把要做的事写进正文框',
              disabled: blocked,
              onClick: () => confirmDispatch(),
              style: {
                padding: '2px 9px', borderRadius: 4,
                cursor: blocked ? 'not-allowed' : 'pointer',
                fontSize: FS_LABEL, fontFamily: SANS, fontWeight: 700,
                letterSpacing: 0.2,
                background: canGo ? theme.accent : theme.alt,
                color: canGo ? onAccent(theme, themeRaw) : theme.muted,
                border: '1px solid ' + (canGo ? theme.accent : theme.border),
                // 禁用态必须自己降透明度：浏览器默认的 disabled 在深色底上几乎看不出来，
                // 点下去没反应又不像坏掉，就成了 a2 的「按了无反馈」。
                opacity: blocked ? 0.45 : 1,
                transition: 'opacity .12s ease, background .12s ease',
                WebkitAppRegion: 'no-drag',
              },
            }, previewLoading === card.id ? '派着…' : '通过并派出去'),
          ),
          // 派不出去的理由紧贴按钮：挪到离按钮 400px 的正文框下面，没人会往下翻去找。
          // 只在这一处说，正文框下面那句重复的红字已经删了。
          !canGo && h('div', {
            style: {
              fontSize: FS_HINT, lineHeight: 1.4, color: theme.blocked,
              fontFamily: SANS, whiteSpace: 'nowrap',
            },
          }, '正文空着，派不出去'),
        ),
        // 首行只留元信息（字数 + 权限档），右侧给按钮组留出宽度，不许压字。
        h('div', {
          key: 'meta',
          style: {
            display: 'flex', flexWrap: 'wrap', gap: GAP_TIGHT, alignItems: 'center',
            paddingRight: 168, minHeight: 20,
          },
        },
          h('span', {
            style: {
              fontSize: FS_META, fontFamily: MONO,
              // 正文是兜底的时候这个数字不是「这张卡写了多少」，别让它看着像
              // 「卡已经写好了 6512 字」。整串换成 blocked 色，跟旁边那句
              // 「正文空着，派不出去」同一个语气。
              color: preview.fromCardPrompt ? theme.text : theme.blocked,
              letterSpacing: 0.2, fontVariantNumeric: 'tabular-nums',
            },
            title: preview.fromCardPrompt
              ? '工人收到的总字数（卡正文 + 范围 + 守则）'
              : '卡上没写正文，这个字数里包含兜底文案，不是这张卡的内容',
          }, '工人会收到 ' + preview.bytes + ' 字'
            + (edited ? '（改过，字数按原样算）' : '')
            + (preview.fromCardPrompt ? '' : '（其中正文是兜底文案，卡上没写）')),
          h('span', {
            style: {
              fontSize: FS_META, fontFamily: MONO, color: theme.accent,
              fontVariantNumeric: 'tabular-nums',
            },
            title: '这张卡派出去会用这个权限档',
          }, preview.permission ? '权限 ' + preview.permission : '权限 不设'),
        ),
        // 预设 / 模型收进一行开关（c123，用户 2026-12-14 点名「这段一般用不到，
        // 默认折叠」。原话还有一句「小字内容没必要写吧」——那两句说明
        // （「改完会存进卡里」「只对这一次生效…」）一并删了，不再设 hint）。
        //
        // 为什么敢收：绝大多数派卡都跟宿主的默认预设和模型走，两块下拉摊在首屏
        // 会切走一屏里最贵的那段高度（实测 75px），把正文和范围（真正每次都要看
        // 的那两个）往下挤。
        // 收起时那行必须自己带出「现在选的是什么」，否则摊都不摊就派卡，
        // 派完才发现用的是别的预设。三条警告也不跟着收起——藏进折叠块等于没说。
        h('div', {
          key: 'dispatchOpts',
          style: { display: 'flex', flexDirection: 'column', gap: GAP_TIGHT },
        },
          h('div', {
            style: { display: 'flex', alignItems: 'center', gap: GAP_TIGHT, flexWrap: 'wrap' },
          },
            h('button', {
              key: 'dispatchOptsToggle',
              'aria-label': dispatchOptsOpen ? '收起预设和模型' : '展开预设和模型',
              'aria-expanded': dispatchOptsOpen ? 'true' : 'false',
              title: dispatchOptsOpen
                ? '收起预设和模型，这几行省下来给正文'
                : '这次派卡想指定预设或模型？摊开来选（不摊就是宿主默认）',
              onClick: () => setDispatchOptsOpen((prev) => !prev),
              style: {
                padding: '1px 7px', borderRadius: 3, cursor: 'pointer',
                background: dispatchOptsOpen ? alphaVar(theme.accent, '22') : 'transparent',
                color: dispatchOptsOpen ? theme.accent : theme.muted,
                fontSize: FS_HINT, fontFamily: SANS,
                border: '1px solid ' + (dispatchOptsOpen ? alphaVar(theme.accent, '88') : theme.border),
                WebkitAppRegion: 'no-drag',
              },
            }, (dispatchOptsOpen ? '收起预设和模型' : '预设和模型') + (dispatchOptsOpen ? '' : ' · 跟宿主默认')),
            // 只有「选过东西」或者「有警告」的时候才补一句——没选就是跟着宿主默认走，
            // 再写一行「预设 默认 · 模型 默认」纯属噪声。
            dispatchOptsSummary
              ? h('span', {
                  key: 'dispatchOptsSummary',
                  style: { fontSize: FS_HINT, fontFamily: MONO, color: theme.accent },
                  title: '收起后这两项照样生效',
                }, dispatchOptsSummary)
              : null,
            dispatchOptsWarning
              ? h('span', {
                  key: 'dispatchOptsWarning',
                  style: { fontSize: FS_HINT, fontFamily: SANS, color: theme.blocked },
                }, dispatchOptsWarning)
              : null,
          ),
          dispatchOptsOpen ? h('div', {
            key: 'dispatchOptsBody',
            style: { display: 'flex', flexDirection: 'column', gap: GAP_BLOCK },
          },
            // 预设：这次用哪个 agent 预设建会话。改它会随正文一起存回卡里
            // （跟正文/范围同级：是这张卡的规格）。
            // 宿主没有 agentPresets 服务时整块换成一句说明，下拉不出现——
            // 给一个空的、点了没反应的下拉比明说「这个宿主认不了预设」更糟。
            h('div', {
              key: 'presetBox',
              style: { display: 'flex', flexDirection: 'column', gap: GAP_TIGHT },
            },
              h('span', { style: previewLabelStyle(theme) }, '预设'),
              h('div', {
                style: { display: 'flex', alignItems: 'center', gap: GAP_TIGHT, flexWrap: 'wrap' },
              },
                presetsError
                  ? h('span', { style: previewHintStyle(theme) },
                      '宿主没给预设清单（' + presetsError + '），这次按宿主默认预设建会话')
                  : h('select', {
                      'aria-label': '派卡预设',
                      value: String(preview.agentPreset ?? ''),
                      title: '这张卡派出去用哪个 agent 预设；不选就是宿主默认预设',
                      style: {
                        padding: '2px 6px', borderRadius: 4, fontSize: FS_BODY,
                        fontFamily: MONO, background: theme.alt, color: theme.text,
                        border: '1px solid ' + theme.border, WebkitAppRegion: 'no-drag',
                        maxWidth: '100%',
                      },
                      onChange: (event) => setPreview({ ...preview, agentPreset: String(event.target.value ?? '') }),
                    },
                      h('option', { value: '', key: 'auto' }, '（不指定，用宿主默认）'),
                      presetList.map((item) => h('option', {
                        key: 'preset-' + item.id,
                        value: item.id,
                        // broken 的项不给选：选了建会话会被宿主拒，那不是「一个选项」。
                        disabled: item.broken === true,
                        title: item.broken === true
                          ? '这个预设现在是坏的，选了也建不出会话'
                          : (item.description || item.name || item.id),
                      }, item.broken === true
                        ? item.id + '（坏了）'
                        : (item.name ? item.id + ' · ' + item.name : item.id))),
                    ),
              ),
            ),
            // 模型（c115）：跟预设**不一样**——它只对这一次派卡生效，不写回卡。
            // 理由：模型是环境属性（宿主的模型清单会变、用户随时在切），卡是任务属性，
            // 把两者焊死，切默认模型时这张卡就会被插件否认成「说好的模型没了」。
            // 所以默认项叫「跟宿主默认」，选了才带 model 出去。
            h('div', {
              key: 'modelBox',
              style: { display: 'flex', flexDirection: 'column', gap: GAP_TIGHT },
            },
              h('span', { style: previewLabelStyle(theme) }, '模型'),
              h('div', {
                style: { display: 'flex', alignItems: 'center', gap: GAP_TIGHT, flexWrap: 'wrap' },
              },
                modelCatalogError || modelCatalog.length === 0
                  ? h('span', { style: previewHintStyle(theme) },
                      '宿主没给模型清单'
                      + (modelCatalogError ? '（' + modelCatalogError + '）' : '')
                      + '，这次按宿主默认模型跑')
                  : h('select', {
                      'aria-label': '这次派卡用哪个模型',
                      value: String(preview.model ?? ''),
                      title: '这一次派卡用哪个模型；不选就是跟宿主的默认模型走',
                      style: {
                        padding: '2px 6px', borderRadius: 4, fontSize: FS_BODY,
                        fontFamily: MONO, background: theme.alt, color: theme.text,
                        border: '1px solid ' + theme.border, WebkitAppRegion: 'no-drag',
                        maxWidth: '100%',
                      },
                      onChange: (event) => setPreview({ ...preview, model: String(event.target.value ?? '') }),
                    },
                      h('option', { value: '', key: 'auto' }, '（跟宿主默认）'),
                      // 按 provider 分组：provider/model 才是宿主要的那串，光 model 名会撞。
                      modelCatalog.map((provider) => h('optgroup', {
                        key: 'prov-' + provider.id,
                        label: provider.name || provider.id,
                      }, (Array.isArray(provider.models) ? provider.models : []).map((item) => h('option', {
                        key: 'model-' + provider.id + '-' + item.id,
                        value: provider.id + '/' + item.id,
                        title: provider.id + '/' + item.id,
                      }, item.name && item.name !== item.id
                        ? item.id + ' · ' + item.name
                        : item.id)))),
                    ),
              ),
            ),
          ) : null,
        ),
        // 卡正文：能改。标签 → 框 → hint 三段，四个框一律这个顺序（c116，治 a3）。
        // 空正文时框里只放一句短提示，兜底原文单独一行放框下面——
        // 塞进 placeholder 看着像「已经写好了」，实际 value 是空串（第 3 页总评）。
        h('div', {
          key: 'bodyBox',
          style: { display: 'flex', flexDirection: 'column', gap: GAP_TIGHT },
        },
          h('span', { style: previewLabelStyle(theme) }, '正文'),
          h('textarea', {
            'aria-label': '卡正文',
            rows: previewRows(preview.body, 4),
            value: preview.body,
            placeholder: '这张卡还没写正文。写清楚要做什么，工人才能干。',
            style: previewInputStyle(theme),
            onChange: (event) => setPreview({ ...preview, body: String(event.target.value ?? '') }),
          }),
          h('div', { style: previewHintStyle(theme) },
            '工人实际收到的内容；改了会存回卡里'),
          !preview.fromCardPrompt && h('div', {
            key: 'fallback',
            style: previewFallbackStyle(theme),
          }, '派出去时正文还是空的，工人会收到这段兜底：' + fallbackText),
        ),
        // 范围：一行一个路径，改完会随正文一起存回卡里。
        h('div', {
          key: 'scopeBox',
          style: { display: 'flex', flexDirection: 'column', gap: GAP_TIGHT },
        },
          h('span', { style: previewLabelStyle(theme) }, '可改（scope）'),
          h('textarea', {
            'aria-label': '可改范围',
            rows: previewRows(preview.scopeText, 3),
            value: preview.scopeText,
            placeholder: '一行一个路径，不写就是不限',
            style: previewInputStyle(theme),
            onChange: (event) => setPreview({ ...preview, scopeText: String(event.target.value ?? '') }),
          }),
          h('div', { style: previewHintStyle(theme) },
            '一行一个路径：这张卡只许改这些'),
        ),
        // 只读参考（readScope）：可以读、一个字节都不许改。跟 scope 分开两个框——
        // 混在一个框里存回去就变成「这些也能改」了，那正是这张卡要修的东西。
        h('div', {
          key: 'readScopeBox',
          style: { display: 'flex', flexDirection: 'column', gap: GAP_TIGHT },
        },
          h('span', { style: previewLabelStyle(theme) }, '只读参考（readScope）'),
          h('textarea', {
            'aria-label': '只读参考范围',
            rows: previewRows(preview.readScopeText, 3),
            value: preview.readScopeText,
            placeholder: '一行一个路径：可以读，但不许改',
            style: previewInputStyle(theme),
            onChange: (event) => setPreview({ ...preview, readScopeText: String(event.target.value ?? '') }),
          }),
          h('div', { style: previewHintStyle(theme) },
            '一行一个路径：可以读，一个字节都不许改'),
        ),
        // 卡上点名的 skill：一行一个。工人会话里有 skill 清单也有 skill 工具，但没人点名
        // 它不会主动去读——写在这里，派出去的正文里就会多一段叫它先读。
        h('div', {
          key: 'skillsBox',
          style: { display: 'flex', flexDirection: 'column', gap: GAP_TIGHT },
        },
          h('span', { style: previewLabelStyle(theme) }, '点名的 skill'),
          h('textarea', {
            'aria-label': '点名的 skill',
            rows: previewRows(preview.skillsText, 3),
            value: preview.skillsText,
            placeholder: 'coding-skill',
            style: previewInputStyle(theme),
            onChange: (event) => setPreview({ ...preview, skillsText: String(event.target.value ?? '') }),
          }),
          h('div', { style: previewHintStyle(theme) },
            '一行一个名字：工人动手前会先读一遍'),
        ),
        // 守则：只读。改它会影响所有卡，所以面板上只给看、给滚。
        h('div', {
          key: 'rulesBox',
          style: { display: 'flex', flexDirection: 'column', gap: GAP_TIGHT },
        },
          h('span', { style: previewLabelStyle(theme) }, '工人守则'),
          rulesText
            ? h('div', { style: previewReadonlyStyle(theme) }, rulesText)
            : h('div', { style: previewHintStyle(theme) }, '没有守则文件，这次只发正文和范围'),
          h('div', { style: previewHintStyle(theme) },
            '工人守则.md（通用，改它会影响所有卡）'),
        ),
      )
    }

    // 提取自 Panel（c125）：Panel 的 return 大段，env 同理。
    function panelView(env) {
      const {
        STANDALONE_MAX_W, addCard, addNote, adding, appearanceOpen,
        applyTheme, board, bootword, boxRef, busy,
        butlerClaimedAt, butlerId, cardNode, cards, chips,
        copyBootword, cycleTheme, data, dragging, editNote,
        embeddedW, headerRef, hiddenSessions, liveCards, mainlineCardStyle,
        mainlineDraft, mainlineEdit, newTitle, noteDraft, noteEdit,
        notesOf, opacity, openWorkspace, opening, ownedBytes,
        ownedIds, pickOpacity, pickSize, pickStatus, placement,
        plainMode, popOut, post, proposals, removeNote,
        runningModelText, runningTotal, saveMainline, section, sessions,
        setAdding, setAppearanceOpen, setEditing, setMainlineDraft, setMainlineEdit,
        setNewTitle, setNoteDraft, setNoteEdit, setShowAllSessions, shell,
        shellOpacity, showAllSessions, shownArchived, shownLive, shownSessions,
        standalone, statusFilter, theme, themeIndex, themeRaw, toast,
        toggle, toggleNote, togglePlain, visibleCards,
      } = env
    return h('div', {
        ref: boxRef,
        style: {
          ...shell, ...placement,
          ...(standalone ? {} : { width: embeddedW, maxHeight: '62vh' }),
          // 保底高：再窄的档位也不许把面板压成一条缝（三条都显示不全就没法用）。
          minHeight: MIN_H,
          display: 'flex',
          flexDirection: 'column',
          ...(standalone ? { overflow: 'hidden' } : { borderRadius: 6, overflow: 'hidden' }),
          background: theme.bg, color: theme.text, fontSize: 12,
          userSelect: dragging ? 'none' : 'auto',
          // 透明度放最后，别被上面的 spread 覆盖掉。
          opacity: shellOpacity,
        },
      },
        h('div', {
          ref: headerRef,
          style: {
            display: 'flex', alignItems: 'center', gap: 7, padding: '10px 13px',
            background: theme.alt,
            borderBottom: '1px solid ' + theme.border,
            cursor: standalone ? 'default' : (dragging ? 'grabbing' : 'grab'),
            userSelect: 'none', touchAction: 'none', WebkitAppRegion: 'no-drag',
          },
          title: standalone ? '管家' : '按住这里拖',
        },
          h('span', {
            'aria-hidden': true,
            style: {
              color: theme.muted, fontSize: 12, letterSpacing: 1, lineHeight: 1,
              marginRight: -2,
            },
          }, '⠿'),
          // 品牌点：整块面板只有这里和「选中态」用饱和 accent，别的地方一律不抢。
          h('span', {
            'aria-hidden': true,
            style: {
              width: 6, height: 6, borderRadius: 1, flex: '0 0 auto',
              background: theme.accent, boxShadow: '0 0 8px ' + alphaVar(theme.accent, '99'),
            },
          }),
          h('span', {
            style: { fontWeight: 600, letterSpacing: 0.2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
          }, board?.project || '管家'),
          h('span', {
            style: { color: theme.muted, fontSize: 11, fontFamily: MONO, letterSpacing: 0.5 },
            title: '客户端版本',
          }, '0.1.0'),
          // 「弹出」和「收起」只对内嵌小窗有意义：独立窗口自己就是一个窗口，
          // 没有可弹出去的地方，也不该能把自己收成一个胶囊（收起来就再也点不到了）。
          standalone ? null : h('button', {
            'aria-label': '弹成独立窗口',
            style: {
              marginLeft: 'auto', padding: '1px 7px', borderRadius: 3, cursor: 'pointer',
              background: 'transparent', color: theme.muted, fontSize: 12,
              border: '1px solid ' + theme.border, fontFamily: SANS,
            },
            title: '弹成独立窗口，能拖到 DSH 外面',
            onPointerDown: (ev) => ev.stopPropagation(),
            onClick: popOut,
          }, '弹出'),
          h('button', {
            'aria-label': '切换配色，当前 ' + theme.name,
            style: {
              ...(standalone ? { marginLeft: 'auto' } : {}),
              padding: '1px 7px', borderRadius: 3, cursor: 'pointer',
              background: 'transparent', color: theme.muted, fontSize: 12,
              border: '1px solid ' + theme.border, fontFamily: SANS,
            },
            title: '换配色',
            onPointerDown: (ev) => ev.stopPropagation(),
            onClick: cycleTheme,
          }, theme.name),
          // 外观（c76）：大小 / 透明度 / 配色全收进这颗按钮。顶栏只留一个入口，
          // 不再往顶栏上一路加开关——那排已经够挤了。
          h('button', {
            'aria-label': '外观设置',
            'aria-expanded': appearanceOpen ? 'true' : 'false',
            style: {
              padding: '1px 7px', borderRadius: 3, cursor: 'pointer',
              background: appearanceOpen ? alphaVar(theme.accent, '22') : 'transparent',
              color: appearanceOpen ? theme.accent : theme.muted, fontSize: 12,
              border: '1px solid ' + (appearanceOpen ? alphaVar(theme.accent, '88') : theme.border), fontFamily: SANS,
            },
            title: '外观：大小 / 透明度 / 配色',
            onPointerDown: (ev) => ev.stopPropagation(),
            onClick: () => setAppearanceOpen((prev) => !prev),
          }, '外观'),
          // 说人话：整板在「原文 / 大白话」之间切。开关状态记在 localStorage。
          h('button', {
            'aria-label': plainMode ? '切回原文' : '翻成大白话',
            'aria-pressed': plainMode ? 'true' : 'false',
            style: {
              padding: '1px 7px', borderRadius: 3, cursor: 'pointer',
              background: plainMode ? alphaVar(theme.accent, '22') : 'transparent',
              color: plainMode ? theme.accent : theme.muted, fontSize: 12,
              border: '1px solid ' + (plainMode ? alphaVar(theme.accent, '88') : theme.border), fontFamily: SANS,
            },
            title: plainMode ? '现在显示的是大白话，点一下看原文' : '标题太技术了？点一下翻成大白话',
            onPointerDown: (ev) => ev.stopPropagation(),
            onClick: togglePlain,
          }, plainMode ? '人话' : '说人话'),
          standalone ? null : h('button', {
            'aria-label': '收起面板',
            style: {
              padding: '1px 7px', borderRadius: 3, cursor: 'pointer',
              background: 'transparent', color: theme.muted, fontSize: 12,
              border: '1px solid ' + theme.border, fontFamily: SANS,
            },
            onPointerDown: (ev) => ev.stopPropagation(),
            onClick: toggle,
          }, '收起'),
        ),

        // 外观浮层（c76）：外面铺一层透明挡板，点它 = 关。铺满整个面板而不是只盖内容区，
        // 这样「点哪都算外面」，不用逐个地方挂关闭。
        // Esc 也关：挡板同时带 onKeyDown，焦点在浮层里（拖滑杆时）按 Esc 也能收掉。
        appearanceOpen ? h('div', {
          key: '__appearanceBackdrop',
          'aria-hidden': true,
          onClick: () => setAppearanceOpen(false),
          onKeyDown: (ev) => {
            if (ev?.key === 'Escape') {
              ev.stopPropagation?.()
              setAppearanceOpen(false)
            }
          },
          style: { position: 'absolute', inset: 0, zIndex: 1, cursor: 'default' },
        }) : null,

        appearanceOpen ? h('div', {
          key: '__appearancePop',
          role: 'dialog',
          'aria-modal': true,
          'aria-label': '外观设置',
          // 浮层自己吃掉点击，别让它冒到挡板上又把自己关了。
          onClick: (ev) => ev.stopPropagation(),
          style: {
            position: 'absolute', left: 8, right: 8, top: 42, zIndex: 2,
            background: theme.alt, border: '1px solid ' + theme.border,
            borderRadius: 6, padding: '9px 10px', boxShadow: '0 10px 26px rgba(0,0,0,0.45)',
            display: 'flex', flexDirection: 'column', gap: 9,
          },
        },
          // —— 大小 ——
          h('div', null,
            h('div', {
              style: { color: theme.muted, fontSize: 12, letterSpacing: 0.6, marginBottom: 5, fontWeight: 600 },
            }, '大小'),
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 5, marginBottom: 4 } },
              h('span', { style: { color: theme.muted, fontSize: 12, width: 34 } }, '内嵌'),
              EMBEDDED_SIZES.map((width) => {
                const on = embeddedW === clampWidth(width, DEFAULT_SIZE.embedded.w)
                return h('button', {
                  key: 'emb' + width,
                  'aria-label': '内嵌宽度 ' + width,
                  title: '内嵌宽度 ' + width,
                  onClick: () => pickSize('embedded', width),
                  style: {
                    padding: '1px 7px', borderRadius: 3, fontSize: 12, cursor: 'pointer',
                    fontFamily: MONO, WebkitAppRegion: 'no-drag',
                    color: on ? theme.bg : theme.muted,
                    background: on ? theme.accent : 'transparent',
                    border: '1px solid ' + (on ? theme.accent : theme.border),
                  },
                }, String(width))
              }),
            ),
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 5 } },
              h('span', { style: { color: theme.muted, fontSize: 12, width: 34 } }, '独立'),
              STANDALONE_SIZES.map((width) => {
                const on = STANDALONE_MAX_W === clampWidth(width, DEFAULT_SIZE.standalone.w)
                return h('button', {
                  key: 'solo' + width,
                  'aria-label': '独立窗口宽度 ' + width,
                  title: '独立窗口宽度 ' + width,
                  onClick: () => pickSize('standalone', width),
                  style: {
                    padding: '1px 7px', borderRadius: 3, fontSize: 12, cursor: 'pointer',
                    fontFamily: MONO, WebkitAppRegion: 'no-drag',
                    color: on ? theme.bg : theme.muted,
                    background: on ? theme.accent : 'transparent',
                    border: '1px solid ' + (on ? theme.accent : theme.border),
                  },
                }, String(width))
              }),
            ),
            h('div', { style: { color: theme.muted, fontSize: 12, marginTop: 4 } },
              '最小 ' + MIN_W + ' × ' + MIN_H),
          ),

          // —— 透明度 ——
          h('div', null,
            h('div', {
              style: { color: theme.muted, fontSize: 12, letterSpacing: 0.6, marginBottom: 5, fontWeight: 600 },
            }, '透明度'),
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 7 } },
              h('input', {
                type: 'range', min: MIN_OPACITY, max: 100, step: 1,
                'aria-label': '面板透明度',
                value: clampOpacity(opacity),
                title: '拖动调透明度，最低 ' + MIN_OPACITY + '%',
                onChange: (ev) => pickOpacity(ev.target.value),
                style: { flex: '1 1 auto', WebkitAppRegion: 'no-drag', accentColor: theme.accent },
              }),
              h('span', { style: { color: theme.text, fontSize: 12, fontFamily: MONO, width: 38, textAlign: 'right' } },
                clampOpacity(opacity) + '%'),
            ),
            h('div', { style: { color: theme.muted, fontSize: 12, marginTop: 3 } },
              '最低 ' + MIN_OPACITY + '%，再低字就看不清了'),
          ),

          // —— 配色 ——
          h('div', null,
            h('div', {
              style: { color: theme.muted, fontSize: 12, letterSpacing: 0.6, marginBottom: 5, fontWeight: 600 },
            }, '配色'),
            h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 5 } },
              THEMES.map((item, index) => {
                const on = index === themeIndex
                return h('button', {
                  key: 'theme' + item.id,
                  'aria-label': '配色：' + item.name,
                  title: '配色：' + item.name,
                  onClick: () => applyTheme(index),
                  style: {
                    display: 'flex', alignItems: 'center', gap: 4,
                    padding: '2px 7px 2px 3px', borderRadius: 3, fontSize: 12, cursor: 'pointer',
                    fontFamily: SANS, WebkitAppRegion: 'no-drag',
                    color: on ? theme.bg : theme.muted,
                    background: on ? theme.accent : 'transparent',
                    border: '1px solid ' + (on ? theme.accent : theme.border),
                  },
                },
                  // 色块预览：三层底色叠一条，比只写名字好认。
                  h('span', {
                    'aria-hidden': true,
                    style: {
                      width: 10, height: 10, borderRadius: 2, flex: '0 0 auto',
                      background: item.surface, border: '1px solid ' + item.alt,
                      boxShadow: 'inset 0 0 0 3px ' + item.bg,
                    },
                  }),
                  item.name,
                )
              }),
            ),
          ),
        ) : null,

        h('div', { style: { overflow: 'auto', flex: '1 1 auto' } },
          panelMainlineView(env),

          panelNotesView(env),

          panelCardsView(env),

          panelProposalsView(env),

          panelSessionsView(env),

          panelRemindersView(env),

          toast && h('div', { style: { padding: '6px 13px', color: theme.doing } }, toast),
        ),
      )
    }

    // 主线是一张「板级信息卡」，不是一个没有边界的文字段落（t117 / a7）。
    // 以前它跟下面那串卡片只隔一条 1px 边框线，背景和字号都跟卡片摘要一模一样，
    // 视觉上连成一片，用户原话是「视觉上不好看，这个横着的没有什么设计感」。
    function panelMainlineView(env) {
      const { board, data, mainlineCardStyle, mainlineDraft, mainlineEdit, saveMainline, section, setMainlineDraft, setMainlineEdit, theme } = env
      return section('主线', h('div', {
        key: 'mainlinecard',
        style: mainlineCardStyle(theme),
      }, (() => {
        // 三档分开说：真读不到板（data.error 有值）/ 板读到了但主线是空 / 有主线。
        // 老写法是 `board?.mainline || (data?.error ?? '读不到 board.json')`——空主线会掉进
        // 兜底那句，可 state 正常返回时根本没有 error 字段，于是新板一打开就报「读不到
        // board.json」。文件好好的，板也是空的，那是假报警。
        const errText = String(data?.error ?? '')
        if (errText) {
          return h('div', { style: { lineHeight: 1.55, color: theme.blocked } }, errText)
        }
        const mainlineText = String(board?.mainline ?? '')
        // 编辑态必须排在只读态**前面**（c119）。原来这里是「有主线就只读 return」，
        // 而 setMainlineEdit(true) 只在「主线为空」那颗「填主线」上，结果主线一写上
        // 就再也点不进去——用户原话「板子上的长期目标改不了，信息滞后」。
        // 现在 READ_ONLY 只在 !mainlineEdit 时走到，右侧那颗「改」负责进编辑态。
        if (mainlineEdit) {
          // 多行框（c1xx）：单行框字一多就只剩一条缝，右边「保存」两个字还被挤成竖排。
          // 按钮贴着框底边（flex-end），不再居中浮着。
          return h('div', { style: { display: 'flex', gap: 5, alignItems: 'flex-end' } },
            h('textarea', {
              'aria-label': '主线内容',
              value: mainlineDraft,
              rows: textareaRows(mainlineDraft),
              autoFocus: true,
              placeholder: '一句话说清这条线要往哪走',
              style: editTextareaStyle(theme),
              onChange: (event) => setMainlineDraft(event.target.value),
              onKeyDown: (event) => {
                // textarea 里回车是换行——只认 Ctrl+Enter（Mac 上 Cmd+Enter）。
                if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                  event.preventDefault()
                  saveMainline()
                } else if (event.key === 'Escape') {
                  // Esc 就回到只读态，一个字节都不发——跟加卡那行一个口径。
                  event.preventDefault()
                  setMainlineEdit(false)
                  setMainlineDraft('')
                }
              },
            }),
            h('button', {
              title: '存下这句主线（Ctrl+Enter）',
              'aria-label': '保存主线',
              onClick: saveMainline,
              style: { ...editBtnStyle(theme, theme.accent, false), flex: '0 0 auto', whiteSpace: 'nowrap' },
            }, '保存'),
          )
        }
        // 有主线：正文原样摊开，右侧给一颗「改」（c119）。
        // 这颗按钮只干一件事——摊开编辑态并把当前主线预填进草稿；存盘仍然只有
        // saveMainline() 一个出口，不在这里另写一套。空主线不走这一档，走下面那个
        // 「填主线」，两个入口不会同时出现。
        if (mainlineText) {
          return h('div', { style: { display: 'flex', gap: 6, alignItems: 'flex-start' } },
            h('div', { style: { flex: '1 1 auto', lineHeight: 1.55 } }, mainlineText),
            h('button', {
              title: '改这句主线',
              'aria-label': '修改主线',
              onClick: () => { setMainlineDraft(mainlineText); setMainlineEdit(true) },
              style: plainBtnStyle(theme, theme.muted),
            }, '改'),
          )
        }
        // 空主线：说清「是空，不是坏了」，右边给一颗入口，别让人猜去哪写。
        return h('div', { style: { display: 'flex', gap: 6, alignItems: 'flex-start' } },
          h('div', {
            style: { flex: '1 1 auto', lineHeight: 1.55, color: theme.muted, fontSize: 12 },
          }, '还没写主线。点下面的“改主线”或者用 butler mainline <一句话> 填一句'),
          h('button', {
            title: '在这填一句主线',
            'aria-label': '填写主线',
            onClick: () => { setMainlineDraft(''); setMainlineEdit(true) },
            style: plainBtnStyle(theme, theme.accent),
          }, '填主线'),
        )
      })()))
    }

    // 短期目标便签（c119）：夹在主线条和卡片列表中间——上面是「这条线往哪走」，
    // 这里是「这两天先干哪几件」，下面才是具体卡片。三层的粒度是从粗到细。
    // 外壳跟主线条同一张卡（mainlineCardStyle），不再造一套新样式。
    function panelNotesView(env) {
      const { addNote, board, editNote, mainlineCardStyle, noteDraft, noteEdit, notesOf, removeNote, section, setNoteDraft, setNoteEdit, theme, toggleNote } = env
      return section('短期目标', h('div', {
        key: 'notecard',
        style: mainlineCardStyle(theme),
      }, (() => {
        const notes = notesOf(board?.notes)
        return [
          notes.length === 0
            ? h('div', {
                key: '__empty',
                style: { lineHeight: 1.55, color: theme.muted, fontSize: FS_HINT },
              }, '还没写短期目标。想到什么就记一条，做完勾掉。')
            : h('div', {
                key: '__list',
                style: { display: 'flex', flexDirection: 'column', gap: GAP_TIGHT, fontSize: FS_BODY },
              }, notes.map((note, index) => {
                // 编辑态（c1xx）：双击文字摊开多行框。失焦**不**自动存——点旁边那颗 ✕ 时
                // 不该先存一遍，跟卡片标题双击编辑一个口径。✕ 语义不变（还是删掉这条）。
                const editing = noteEdit && noteEdit.index === index
                const boxStyle = {
                  flex: '1 1 auto', lineHeight: 1.55, wordBreak: 'break-word',
                  textDecoration: note.done === true ? 'line-through' : 'none',
                  color: note.done === true ? theme.muted : theme.text,
                }
                return h('div', {
                  key: '__note' + index,
                  style: { display: 'flex', gap: 6, alignItems: editing ? 'flex-end' : 'flex-start' },
                },
                  h('input', {
                    type: 'checkbox',
                    checked: note.done === true,
                    'aria-label': (note.done === true ? '恢复这条短期目标：' : '完成这条短期目标：') + String(note.text ?? ''),
                    title: note.done === true ? '点一下恢复成没做完' : '做完就勾上',
                    onChange: () => toggleNote(index),
                    style: { marginTop: 2, cursor: 'pointer', WebkitAppRegion: 'no-drag' },
                  }),
                  editing
                    ? h('textarea', {
                        'aria-label': '修改短期目标',
                        value: noteEdit.text,
                        rows: textareaRows(noteEdit.text),
                        autoFocus: true,
                        placeholder: '改这条短期目标',
                        style: editTextareaStyle(theme),
                        onChange: (event) => setNoteEdit({ index, text: event.target.value }),
                        onKeyDown: (event) => {
                          // 回车是换行；只有 Ctrl+Enter（Mac 上 Cmd+Enter）才存。
                          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                            event.preventDefault()
                            editNote(index, noteEdit.text)
                          } else if (event.key === 'Escape') {
                            event.preventDefault()
                            setNoteEdit(null)
                          }
                        },
                      })
                    // 做完的划掉、降到次要色，但**留着**——短期目标是「做完一条划一条」，
                    // 划掉的那条本身就是进度，自动消失等于把做过的活擦掉了。
                    // 双击进编辑态（打错一个字不用删掉重打）。
                    : h('span', {
                        title: '双击改这条',
                        role: 'button',
                        tabIndex: 0,
                        'aria-label': '编辑这条短期目标：' + String(note.text ?? ''),
                        onDoubleClick: () => setNoteEdit({ index, text: note.text }),
                        onKeyDown: (event) => {
                          if (event?.key === 'Enter' || event?.key === ' ') {
                            event.preventDefault?.()
                            setNoteEdit({ index, text: note.text })
                          }
                        },
                        style: { ...boxStyle, cursor: 'text' },
                      }, note.text),
                  editing
                    ? h('button', {
                        title: '存下这条（Ctrl+Enter）',
                        'aria-label': '保存这条短期目标',
                        onClick: () => editNote(index, noteEdit.text),
                        style: { ...editBtnStyle(theme, theme.accent, false), flex: '0 0 auto', whiteSpace: 'nowrap' },
                      }, '保存')
                    : null,
                  h('button', {
                    title: '删掉这条',
                    'aria-label': '删掉这条短期目标',
                    onClick: () => removeNote(index),
                    style: { ...plainBtnStyle(theme, theme.muted), flex: '0 0 auto' },
                  }, '✕'),
                )
              })),
          // 底部加一条：多行框 + 「加一条」。回车换行、Ctrl+Enter 提交、Esc 清空
          // （跟主线编辑那一行同一口径）。
          h('div', {
            key: '__addnote',
            style: { display: 'flex', gap: 5, alignItems: 'flex-end', marginTop: GAP_BLOCK },
          },
            h('textarea', {
              'aria-label': '新的短期目标',
              value: noteDraft,
              rows: textareaRows(noteDraft),
              placeholder: '下一条短期目标',
              style: editTextareaStyle(theme),
              onChange: (event) => setNoteDraft(event.target.value),
              onKeyDown: (event) => {
                if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                  event.preventDefault()
                  addNote()
                } else if (event.key === 'Escape') {
                  event.preventDefault()
                  setNoteDraft('')
                }
              },
            }),
            h('button', {
              title: '记下这条',
              'aria-label': '记下这条短期目标',
              onClick: addNote,
              // 不叫「加」：卡片列表底下那颗加卡的按钮就是「加」，两颗同名的话
              // 测试里 buttonOf('加') 会先撞到这一颗，把加卡那条老断言带歪。
              style: { ...plainBtnStyle(theme, theme.accent), flex: '0 0 auto', whiteSpace: 'nowrap' },
            }, '加一条'),
          ),
        ]
      })()))
    }

    // c122：标题拆成两行——第一行只放卡数 · 在跑数，模型串下沉成第二行。
    // 以前三样挤一条 flex 行，模型串被 overflow/ellipsis 掐成「c120…」。
    function panelCardsView(env) {
      const { addCard, adding, cardNode, cards, chips, liveCards, newTitle, pickStatus, runningModelText, runningTotal, section, setAdding, setEditing, setNewTitle, shownArchived, shownLive, statusFilter, theme, visibleCards } = env
      return section([
        [
          h('span', { key: '__livecount' }, '卡片 ' + liveCards.length + ' 张'),
          // 收起时胶囊上那个「在跑 N」，展开后在这里也能看见（2026-12-07 改）：
          // 同一个口径、同一个数，用户能当场核对，不用猜胶囊上的数是怎么来的。
          h('span', { key: '__sep', style: { color: theme.muted, fontWeight: 400, opacity: 0.5 } }, '·'),
          h('span', {
            key: '__runningcount',
            title: '此刻真在跑的会话数（解会话日志判出来的，不是按卡的状态数的）',
            style: {
              color: runningTotal > 0 ? theme.accent : theme.muted,
              fontWeight: 400, letterSpacing: 0.2,
            },
          }, runningTotal > 0 ? '在跑 ' + runningTotal + ' 个' : '空闲'),
        ],
        // 在跑的都是什么模型（c115）：新会话还没开过口时读不到，就整条不出现——
        // 这里显示的是**上一次落盘**的模型，不是此刻正在跑的那一轮（注释见 modelLabelOf）。
        // c122：整行不渲染（不是渲染一个空的行）；只有一个工人时照旧显示，不特判。
        ...(runningModelText
          ? [[
            h('span', {
              key: '__runningmodels',
              title: '这些工人上一次落盘用的模型（各自会话的 lastUsed）。'
                + '刚派出去还没开过口的会话没有这条记录，等它跑第一轮就会出来。',
              style: {
                color: theme.muted, fontWeight: 400, fontFamily: MONO, fontSize: 11,
                letterSpacing: 0, whiteSpace: 'normal', wordBreak: 'break-word',
                lineHeight: 1.5,
              },
            }, runningModelText),
          ]]
          : []),
      ], [
        // 状态筛选（t39）：一排 chip，每颗带张数。点一颗只看那类，再点同一颗回全部。
        // 归档不再单独开一个「显示归档」开关：归档就是一种状态，跟别的状态并列。
        h('div', {
          key: '__chips',
          style: { display: 'flex', flexWrap: 'wrap', gap: 3, marginBottom: 8 },
        }, chips.map((chip) => {
          const on = statusFilter === chip.key
          const color = chip.key === 'all' ? theme.accent : (theme[chip.key] ?? theme.muted)
          return h('button', {
            key: chip.key,
            'aria-label': '筛选：' + chip.label + '（' + chip.count + ' 张）',
            'aria-pressed': on ? 'true' : 'false',
            title: on ? '再点一下取消筛选，回全部' : '只看「' + chip.label + '」的卡',
            onClick: () => pickStatus(chip.key),
            style: {
              padding: '1px 7px', borderRadius: 3, fontSize: 12, cursor: 'pointer',
              fontFamily: SANS, WebkitAppRegion: 'no-drag', letterSpacing: 0.2,
              // 选中态：用该类自己的颜色点亮，没选中就只有一丝描边。
              // 数字跟标签一样大——那一排主要是「点哪一档」，不是看统计。
              color: on ? theme.bg : color,
              background: on ? color : 'transparent',
              border: '1px solid ' + (on ? color : theme.border),
              fontWeight: on ? 700 : 400,
            },
          }, chip.label + ' (' + chip.count + ')')
        })),
        // 空态：筛出 0 张时按档位说人话，别让人以为板丢了。
        visibleCards.length === 0
          ? h('div', { key: '__empty', style: { color: theme.muted } }, emptyText(cards, statusFilter))
          : shownLive.map(cardNode),
        // 归档区：只有「已归档」档位才摆出来。样式靠 cardNode 里的 archived 分支区分。
        shownArchived.length > 0 && h('div', {
          key: '__archhead',
          style: { color: theme.muted, fontSize: 12, margin: '6px 0 5px', letterSpacing: 0.4 },
        }, '已归档 ' + shownArchived.length + ' 张'),
        shownArchived.map(cardNode),
        // 加卡：底部一行。默认 todo，不归任何阶段（阶段这个概念已经去掉）。
        adding
          ? h('div', { key: '__adding', style: { display: 'flex', gap: 5, marginTop: 2 } },
              h('input', {
                'aria-label': '新卡标题',
                value: newTitle,
                autoFocus: true,
                placeholder: '新卡标题',
                style: editInputStyle(theme),
                onChange: (event) => setNewTitle(event.target.value),
                onKeyDown: (event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    addCard()
                  } else if (event.key === 'Escape') {
                    event.preventDefault()
                    setAdding(false)
                    setNewTitle('')
                  }
                },
              }),
              h('button', {
                title: '存下这张卡',
                'aria-label': '保存新卡',
                onClick: addCard,
                style: editBtnStyle(theme, theme.accent, false),
              }, '加'),
              h('button', {
                title: '不加了',
                'aria-label': '取消加卡',
                onClick: () => { setAdding(false); setNewTitle('') },
                style: plainBtnStyle(theme, theme.muted),
              }, '算了'),
            )
          : h('button', {
              key: '__add',
              'aria-label': '加一张卡',
              title: '加一张卡（默认未开）',
              onClick: () => {
                setEditing(null)
                setNewTitle('')
                setAdding(true)
              },
              style: {
                marginTop: 4, padding: '2px 9px', borderRadius: 6, fontSize: 12,
                cursor: 'pointer', fontFamily: SANS, WebkitAppRegion: 'no-drag',
                color: theme.muted, background: 'transparent',
                border: '1px dashed ' + theme.border,
              },
            }, '+ 加卡'),
      ])
    }

    function panelProposalsView(env) {
      const { board, post, proposals, section, theme } = env
      return proposals.length > 0 && section('提议 ' + proposals.length + ' 张 · 要你点头',
        proposals.map((proposal) => h('div', { key: proposal.id, style: { marginBottom: 9 } },
          h('div', { style: { lineHeight: 1.45 } }, proposal.title),
          proposal.why && h('div', {
            style: { color: theme.muted, fontSize: 12, marginTop: 2, lineHeight: 1.4 },
          }, proposal.why),
          h('div', { style: { marginTop: 5, display: 'flex', gap: 6 } },
            h('button', {
              'aria-label': '派出提议：' + String(proposal.title ?? ''),
              style: {
                padding: '2px 9px', borderRadius: 6, cursor: 'pointer', fontSize: 12,
                background: theme.btn, color: theme.text,
                border: '1px solid ' + alphaVar(theme.accent, '77'), fontFamily: SANS,
              },
              onClick: () => post('dispatch', { cardId: proposal.id }),
            }, '派卡'),
            h('button', {
              'aria-label': '划掉提议：' + String(proposal.title ?? ''),
              style: {
                padding: '2px 9px', borderRadius: 6, cursor: 'pointer', fontSize: 12,
                background: 'transparent', color: theme.muted,
                border: '1px solid ' + theme.border, fontFamily: SANS,
              },
              onClick: () => post('board', {
                proposals: (board.proposals ?? []).map((item) =>
                  item.id === proposal.id ? { ...item, status: 'dropped' } : item),
              }),
            }, '划掉'),
          ),
        )),
      )
    }

    // c104：巡卡提醒区。默认收起，点「巡卡提醒」才 GET 清单（挂载不自动发请求）。
    // 列表状态 / 间隔草稿 / 上次保存的提示都放在 Panel 的 state 里，通过 env 传进来；
    // 这里只做渲染，不调 react hook，以免打乱 Panel 的 hook 顺序。
    function panelRemindersView(env) {
      const {
        reminderDrafts, remindersData, remindersLoading, remindersOpen,
        reminderToggle, refreshReminders, removeReminder, saveReminder,
        section, theme,
      } = env
      const list = Array.isArray(remindersData?.reminders) ? remindersData.reminders : []
      const rows = list.length === 0
        ? h('div', { key: 'empty', style: { color: theme.muted } }, '还没有巡卡提醒')
        : list.map((item) => {
          const id = String(item?.id ?? '')
          const draft = reminderDrafts?.[id] ?? reminderMinutesText(item?.everySeconds)
          const title = String(item?.title ?? '未命名提醒')
          const every = reminderEveryText(item?.everySeconds)
          const next = reminderTimeText(item?.nextAt)
          const card = item?.patrol
            ? String(item.cardTitle ?? item.cardId ?? '未知卡')
            : ''
          return h('div', {
            key: 'rem-' + id,
            style: {
              padding: '5px 0', borderTop: '1px solid ' + theme.border,
              display: 'flex', flexDirection: 'column', gap: 4,
            },
          },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 } },
              h('span', { style: { fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, title),
              h('span', { style: { color: theme.muted, fontSize: 12 } }, '每隔 ' + every),
              next && h('span', { style: { color: theme.muted, fontSize: 12 } }, '下次 ' + next),
            ),
            item?.patrol && h('div', { style: { color: theme.muted, fontSize: 12 } },
              '巡卡 · ' + card + (item.cardId ? '（' + String(item.cardId) + '）' : '')),
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' } },
              h('input', {
                'aria-label': '提醒间隔（分钟）：' + title,
                type: 'number',
                min: 1,
                step: 1,
                value: draft,
                onChange: (event) => env.setReminderDraft?.(id, event.target.value),
                style: { ...editInputStyle(theme), width: 76, flex: '0 0 auto' },
              }),
              h('span', { style: { color: theme.muted, fontSize: 12 } }, '分钟'),
              h('button', {
                'aria-label': '保存提醒间隔：' + title,
                onClick: () => saveReminder(item),
                style: { ...plainBtnStyle(theme, theme.accent), flex: '0 0 auto' },
              }, '保存间隔'),
              h('button', {
                'aria-label': '删除提醒：' + title,
                onClick: () => removeReminder(item),
                style: { ...plainBtnStyle(theme, theme.blocked), flex: '0 0 auto' },
              }, '删提醒'),
            ),
          )
        })
      return section([
        h('span', { key: 'label' }, '提醒'),
        h('button', {
          key: 'toggle',
          'aria-label': remindersOpen ? '收起巡卡提醒' : '展开巡卡提醒',
          'aria-expanded': remindersOpen ? 'true' : 'false',
          onClick: reminderToggle,
          style: {
            marginLeft: 'auto', padding: '1px 7px', borderRadius: 6, fontSize: 12,
            cursor: 'pointer', fontFamily: SANS, WebkitAppRegion: 'no-drag',
            background: 'transparent', color: theme.accent,
            border: '1px dashed ' + alphaVar(theme.accent, '88'),
          },
        }, remindersOpen ? '收起提醒' : '巡卡提醒'),
      ], [
        remindersOpen && h('div', { key: 'body' },
          remindersLoading
            ? h('div', { style: { color: theme.muted } }, '取提醒中…')
            : (() => {
              const res = env.remindersData
              const state = res && res.available === false
                ? h('div', { style: { color: theme.muted } }, '这台宿主没有提醒服务')
                : (res && res.error
                  ? h('div', { style: { color: theme.blocked } }, String(res.error))
                  : (res && res.why
                    ? h('div', { style: { color: theme.muted } }, String(res.why))
                    : null))
              return h('div', null,
                state,
                state ? null : rows,
                h('button', {
                  key: 'refresh',
                  'aria-label': '刷新提醒列表',
                  onClick: refreshReminders,
                  style: { ...plainBtnStyle(theme, theme.muted), marginTop: 5 },
                }, '刷新提醒'),
              )
            })(),
        ),
      ])
    }

    function panelSessionsView(env) {
      const { bootword, busy, butlerClaimedAt, butlerId, copyBootword, hiddenSessions, openWorkspace, opening, ownedBytes, ownedIds, section, sessions, setShowAllSessions, showAllSessions, shownSessions, theme } = env
      return section([
        h('span', { key: 'label' }, '会话 ' + sessions.length + ' 个 · 共 ' + fmtBytes(ownedBytes)),
        // 一键复制开机词（t41）：开张会自动把开机词推进会话，
        // 这个按钮留给「想把开机词给别人 / 想自己改两句再发」的场合。
        h('button', {
          key: 'bootword',
          'aria-label': '复制开机词到剪贴板',
          title: '把 管家开机词.md 的全文复制到剪贴板（开张时会自动推进会话，这个按钮是手动备份用）',
          disabled: busy === 'bootword',
          onClick: copyBootword,
          style: {
            marginLeft: 'auto', padding: '1px 7px', borderRadius: 6, fontSize: 12,
            cursor: 'pointer', fontFamily: SANS, WebkitAppRegion: 'no-drag',
            background: 'transparent', color: theme.accent,
            border: '1px dashed ' + alphaVar(theme.accent, '88'),
          },
        }, busy === 'bootword' ? '取着…' : '复制开机词'),
      ], [
        sessions.length === 0
          ? h('div', { key: 'empty', style: { color: theme.muted } },
              '这个工作区没扫到会话（新开的会话要等它落盘才有）')
          : shownSessions.map((session) => {
            const compactions = session.compactions || 0
            const compactWarn = compactions >= COMPACTION_WARN
            const isButler = Boolean(butlerId) && session.id === butlerId
            const claimedByCard = ownedIds.has(session.id)
            return h('div', {
              key: session.id,
              // 当前管家那一行整行高亮：左边一条 accent 竖线 + 淡底，一眼认出来。
              // 其余行保持原样，别把「管家」这件事变成满屏颜色。
              style: {
                marginBottom: 5, minWidth: 0, padding: '2px 5px', borderRadius: 5,
                borderLeft: '2px solid ' + (isButler ? theme.accent : 'transparent'),
                background: isButler ? alphaVar(theme.accent, '14') : 'transparent',
              },
            },
              h('div', {
                style: {
                  display: 'flex', gap: 6, alignItems: 'center', minWidth: 0,
                },
              },
                h('span', {
                  style: {
                    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                    color: session.title ? theme.text : theme.muted,
                    fontWeight: isButler ? 600 : 400,
                  },
                  title: session.title || session.id,
                }, session.title || ('会话 ' + session.id.slice(0, 8))),
                // 「管家」胶囊：当前管家的字面标记，不只靠高亮认。
                isButler && h('span', {
                  key: 'butlermark',
                  title: '这个会话现在是管家（认领于 ' + String(butlerClaimedAt || '未知') + '）',
                  style: {
                    flex: '0 0 auto', padding: '0 6px', borderRadius: 999, fontSize: 12,
                    lineHeight: '15px', color: theme.accent,
                    border: '1px solid ' + theme.accent,
                    background: alphaVar(theme.accent, '1a'),
                  },
                }, '管家'),
                // 有卡认领的会话（派过活的）给个中性小标，跟「管家」区分开：
                // 一个是身份，一个是「这个会话手上有活」。
                claimedByCard && h('span', {
                  key: 'claimed',
                  title: '有卡片认领着这个会话（派过活）',
                  style: { flex: '0 0 auto', color: theme.muted, fontSize: 12 },
                }, '派过活'),
                // 开张按钮（key 沿用 appoint，类名找得到它）：已经是管家的那颗
                // 变成禁用态「已开张」，点了不会有反应（不设成「取消任命」——
                // 误点一下把管家清掉，代价比多看一眼大）。
                h('button', {
                  key: 'appoint',
                  'aria-label': isButler ? '这个会话已经是管家' : '让这个会话开张当管家',
                  title: isButler
                    ? '这个会话已经是管家了'
                    : '开张：让这个会话当管家（写进 board.json），并把开机词直接推进去',
                  disabled: isButler || opening === session.id,
                  onClick: () => openWorkspace(session.id),
                  style: {
                    marginLeft: 'auto', flex: '0 0 auto', padding: '0 6px', borderRadius: 5,
                    fontSize: 12, lineHeight: '17px', fontFamily: SANS,
                    WebkitAppRegion: 'no-drag',
                    cursor: isButler ? 'default' : 'pointer',
                    color: isButler ? theme.accent : theme.muted,
                    background: isButler ? alphaVar(theme.accent, '1a') : 'transparent',
                    border: '1px ' + (isButler ? 'solid ' + theme.accent : 'dashed ' + theme.border),
                  },
                }, opening === session.id ? '开张中…' : (isButler ? '已开张' : '开张')),
              ),
              h('div', {
                style: {
                  display: 'flex', gap: 8, color: theme.muted, fontSize: 12,
                  fontFamily: MONO,
                },
              },
                h('span', null, session.id.slice(0, 8)),
                // 原来这里有两个手动打标按钮（【续】/【已交接】），已删。
                // 理由：作用只是给会话标题加前缀，看完就忘，不改变任何实际状态；
                // panel.html 当初写独立窗口时就没加这两个按钮；
                // 宿主已有自动打标——交接档写 board.relayPending，新会话认领时
                // processRelayAuto 会自动给源会话标【已交接】、接手会话标【续】。
                // markRelay 函数和 title 路由保留，自动打标链路还要用 buildRelayLabel。
                h('span', {
                  style: {
                    marginLeft: 'auto',
                    color: theme.muted,
                  },
                }, fmtBytes(session.bytes)),
                compactions > 0 && h('span', {
                  style: { color: compactWarn ? theme.doing : theme.muted },
                }, '已压 ' + compactions + ' 次' + (compactWarn ? ' · 建议交接' : '')),
                h('span', { style: { width: 56, textAlign: 'right' } }, ago(session.mtime)),
              ),
            )}),
        // 折叠提示：还有几个会话没摆出来。点一下展开（按 mtime 倒序，新的在前）。
        (hiddenSessions > 0 || showAllSessions && sessions.length > SESSION_LIMIT) && h('button', {
          key: 'more',
          'aria-label': showAllSessions ? '收起会话列表' : '展开全部会话',
          onClick: () => setShowAllSessions((prev) => !prev),
          style: {
            marginTop: 2, padding: '1px 7px', borderRadius: 5, fontSize: 12,
            cursor: 'pointer', fontFamily: SANS, WebkitAppRegion: 'no-drag',
            color: theme.muted, background: 'transparent',
            border: '1px dashed ' + theme.border,
          },
        }, showAllSessions
          ? '收起（只看最新的 ' + SESSION_LIMIT + ' 个）'
          : '展开全部 ' + sessions.length + ' 个（还有 ' + hiddenSessions + ' 个没列）'),
        // 剪贴板写不进去时（非 HTTPS / 权限被拒）把全文摊在这里让人自己选，
        // 比只回一句「复制失败」有用得多。只在 manual 档出现，平时不占地方。
        bootword && h('div', {
          key: 'bootwordtext',
          style: { marginTop: 6 },
        },
          h('div', {
            style: { color: theme.muted, fontSize: 12, marginBottom: 3 },
          }, '开机词全文（全选复制）：'),
          h('textarea', {
            readOnly: true,
            'aria-label': '开机词全文',
            value: bootword,
            rows: 8,
            onFocus: (event) => event.target.select(),
            style: {
              width: '100%', padding: '4px 6px', borderRadius: 5, fontSize: 12,
              fontFamily: MONO, lineHeight: 1.5, resize: 'vertical',
              background: theme.alt, color: theme.text,
              border: '1px solid ' + theme.border, outline: 'none',
              WebkitAppRegion: 'no-drag',
            },
          }),
        ),
      ])
    }

    function Panel({ ctx }) {
      const [open, setOpen] = react.useState(() => {
        try { return localStorage.getItem('dsh-butler:open') !== '0' } catch { return true }
      })
      const [themeIndex, setThemeIndex] = react.useState(() => {
        try {
          const idx = THEMES.findIndex((item) => item.id === localStorage.getItem(THEME_KEY))
          return idx >= 0 ? idx : 0
        } catch { return 0 }
      })
      const [pos, setPos] = react.useState(readPos)
      const [dragging, setDragging] = react.useState(false)
      const [data, setData] = react.useState(null)
      const [busy, setBusy] = react.useState('')
      const [toast, setToast] = react.useState('')
      // 卡片编辑：editing = 正在编辑的卡 id（null 表示没有）；editTitle 是输入框草稿。
      const [editing, setEditing] = react.useState(null)
      const [editTitle, setEditTitle] = react.useState('')
      // 加卡：adding 为真时卡片区底部冒出一行输入框。
      const [adding, setAdding] = react.useState(false)
      const [newTitle, setNewTitle] = react.useState('')
      // 说人话：plainMode 为真时整板显示卡的大白话版；translating 是正在翻的卡 id。
      const [plainMode, setPlainMode] = react.useState(() => {
        try { return localStorage.getItem(PLAIN_KEY) === '1' } catch { return false }
      })
      const [translating, setTranslating] = react.useState('')
      // 鼠标停在哪个卡上：done 的卡平时压暗，hover 时恢复——内联 style 写不了 :hover。
      const [hoverCard, setHoverCard] = react.useState(null)
      // 状态筛选（t39）：'all' = 全看，其余是 chip 的档位。存 localStorage，
      // 重开面板还是上次筛的那一档（上次筛「在做」，下次打开还在「在做」，符合预期）。
      const [statusFilter, setStatusFilter] = react.useState(readStatusFilter)
      // 展开看全文：存的是摊开的卡号数组（不是单张）——清板子时常常要连着摊开好几张。
      // 只进 localStorage，不进卡片本身：这是「我此刻在看什么」，不是卡的数据。
      const [expanded, setExpanded] = react.useState(readExpanded)
      // 开张：opening 是正在开张的会话 id（按钮转圈用）；
      // bootword 拿到开机词全文后存在这里——「手动复制」那档要把全文摆出来让人选。
      const [opening, setOpening] = react.useState('')
      const [bootword, setBootword] = react.useState(null)
      // 会话列表默认只露最新的 SESSION_LIMIT 条，剩下的点「展开」才摆出来。
      const [showAllSessions, setShowAllSessions] = react.useState(false)
      // 派卡前预览（t45）：点「派出去」先摊开工人**实际会收到的那段话**，改完点
      // 「通过并派出去」才真派。preview 为 null = 没有展开的审阅区。
      // 形如 { cardId, text, segments, permission, fromCardPrompt, bytes, body, scopeText }，
      // 后两个是正文/范围的草稿：改了不立刻写盘，点通过才存进卡里。
      const [preview, setPreview] = react.useState(null)
      const [previewLoading, setPreviewLoading] = react.useState('')
      // 审阅区里「预设 / 模型」那两块摊不摊开（c123，用户 2026-12-14 点名）。
      // 默认收起：绝大多数派卡都跟宿主的默认预设和模型走，两块下拉摊在首屏
      // 会切走一屏里最贵的那段高度（实测 1200×900 下 75px），把正文和范围
      // （真正每次都要看的那两个）往下挤。
      // 只存内存：这是「这次摊不摊」，不是设置，每开一次审阅区都从收起开始。
      const [dispatchOptsOpen, setDispatchOptsOpen] = react.useState(false)

      // 卡内联输入条（t47）：宿主 Electron 里的 prompt 是个直接抛
      // 「prompt() is not supported.」的桩，于是「打回」「发消息」两处
      // 取返回值的写法一进去就抛，整个 onClick 断在那儿——一个请求都不发、
      // 一句 toast 都不弹，用户只看到「点了没反应」。
      // 改成在卡下面就地摊一行输入条：形状 `{ cardId, action, text }`，
      // action 只有 'say' / 'reject' 两种；null = 没摊开。
      // 同一时间只摊一张卡的一条：换卡/换动作都是整块替换，不并存。
      const [inlineInput, setInlineInput] = react.useState(null)

      // 空板填主线：edit 是那一行有没有摊成输入框，draft 是输入框里的草稿。
      // 只在「板读到了、主线是空」时用得上，草稿不落 localStorage——它是动作，不是设置。
      const [mainlineEdit, setMainlineEdit] = react.useState(false)
      const [mainlineDraft, setMainlineDraft] = react.useState('')

      // 短期目标便签（c119）：只存草稿，真数据在 board.notes 里。
      // 草稿不落 localStorage——它是动作，不是设置（跟 mainlineDraft 一个口径）。
      const [noteDraft, setNoteDraft] = react.useState('')

      // 短期目标改字（c1xx）：双击文字摊开多行框，形状 { index, text }；null = 没在改。
      // 跟卡片标题双击编辑一个口径：失焦**不**自动存——点旁边那颗 ✕ 时不该先存一遍。
      const [noteEdit, setNoteEdit] = react.useState(null)

      // 外观（c76）：浮层开关、宽度、透明度。三者都只进 localStorage，
      // 不进 board.json——这是「我这块屏上怎么摆」，不是板子的数据。
      const [appearanceOpen, setAppearanceOpen] = react.useState(false)
      const [size, setSize] = react.useState(readSize)
      const [opacity, setOpacity] = react.useState(readOpacity)

      // c104：巡卡提醒。默认收起、数据为空——挂载时不自动 GET（避免打断
      // 各处「不打请求」的断言）。点开入口时才 load；改完 / 删完再 GET 一次。
      const [remindersOpen, setRemindersOpen] = react.useState(false)
      const [remindersData, setRemindersData] = react.useState(null)
      const [remindersLoading, setRemindersLoading] = react.useState(false)
      const [reminderDrafts, setReminderDrafts] = react.useState({})

      const boxRef = react.useRef(null)
      const headerRef = react.useRef(null)
      const posRef = react.useRef(pos)
      posRef.current = pos
      // 拖过没拖过：胶囊上按下又拖走时，松手那一下会紧跟着触发一次 click，
      // 不拦住就把「拖走」当成「点开面板」。只记**这一次**拖动有没有超过 4px，
      // 用完立刻清掉——不许做成「拖过一次之后永久不响应点击」。
      const movedRef = react.useRef(false)
      // 原位那个虚线框：ref 用来判「松手是不是落在框上」，anchorHot 用来高亮。
      const anchorRef = react.useRef(null)
      const [anchorHot, setAnchorHot] = react.useState(false)
      // 虚线框尺寸跟胶囊对齐：胶囊宽高跟着文字走（「在跑 3」比「空闲」宽），
      // 量不到（首帧、DOM 桩没有 getBoundingClientRect）就退回这个保底尺寸。
      const [anchorSize, setAnchorSize] = react.useState({ w: 96, h: 30 })
      const themeRaw = THEMES[themeIndex]
      const theme = themeFor(themeRaw)
      // 主题色变量：每次渲染同步写到 document.documentElement（initial + 每次切主题都落到根节点）。
      applyThemeVars(themeRaw)

      // c136：state 轮询 + SSE。写板成功时服务端往 /butler/api/events 推一条
      // event: board，收到就立刻拉一次 state；10s 轮询原样保留当兜底（SSE 断了
      // 或不支持 EventSource 时照旧），页面不可见时两条都停。
      react.useEffect(() => {
        let alive = true
        let timer = null
        let source = null
        const tick = async () => {
          try {
            const next = await call('state')
            if (alive) setData(next)
          } catch (error) {
            if (alive) setData({ ok: false, error: String(error) })
          }
        }
        const closeEvents = () => {
          if (!source) return
          try { source.close() } catch { /* 已断 */ }
          source = null
        }
        const openEvents = () => {
          if (typeof EventSource !== 'function') return
          try {
            source = new EventSource(eventsUrl())
          } catch {
            source = null
            return
          }
          // 服务端发的是命名事件（event: board），onmessage 收不到，必须按名字挂。
          source.addEventListener?.('board', () => {
            if (alive) tick()
          })
        }
        const start = () => {
          if (timer) return
          tick()
          timer = setInterval(tick, 10000)
          openEvents()
        }
        const stop = () => {
          closeEvents()
          if (!timer) return
          clearInterval(timer)
          timer = null
        }
        const onVisibility = () => {
          if (document.hidden) stop()
          else start()
        }
        start()
        document.addEventListener('visibilitychange', onVisibility)
        return () => {
          alive = false
          stop()
          document.removeEventListener('visibilitychange', onVisibility)
        }
      }, [])

      // 标题栏的按下用原生监听，绕开 React 合成事件在某些壳里被吞掉的情况。
      react.useEffect(() => {
        const el = headerRef.current
        if (!el) return undefined
        const onDown = (event) => {
          if (event.target?.closest?.('button')) return
          startDrag(event)
        }
        el.addEventListener('pointerdown', onDown)
        return () => el.removeEventListener('pointerdown', onDown)
      }, [open])

      // 虚线框要跟胶囊一样大：胶囊宽高跟着文字走（「在跑 3」比「空闲」宽），
      // 所以量一次真尺寸存起来，窗口 resize / 数字变了就重量。
      // 量不到（DOM 桩没有 getBoundingClientRect、胶囊这帧还没挂上）就留着保底尺寸。
      react.useEffect(() => {
        const measure = () => {
          const rect = boxRef.current?.getBoundingClientRect?.()
          if (!rect || !(rect.width > 0) || !(rect.height > 0)) return
          setAnchorSize((prev) => (
            prev.w === Math.round(rect.width) && prev.h === Math.round(rect.height)
              ? prev
              : { w: Math.round(rect.width), h: Math.round(rect.height) }
          ))
        }
        measure()
        window.addEventListener?.('resize', measure)
        return () => window.removeEventListener?.('resize', measure)
      }, [open, pos, data])

      // 会话标题只有客户端拿得到（宿主那边只看得到 id 和文件大小）。
      // 定期报给宿主存进 titles.json，独立小窗才能显示「这个会话在干什么」。
      const titlesRef = react.useRef('')
      react.useEffect(() => {
        const report = async () => {
          try {
            const svc = ctx?.get?.('sessions') ?? ctx?.sessions
            const snap = svc?.list?.getSnapshot?.()
            const byId = snap?.byId ?? {}
            const titles = {}
            for (const [id, row] of Object.entries(byId)) {
              if (row?.displayTitle) titles[id] = row.displayTitle
            }
            if (!Object.keys(titles).length) return
            const key = JSON.stringify(titles)
            if (key === titlesRef.current) return
            const res = await call('titles', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ titles }),
            })
            if (res?.ok) titlesRef.current = key
          } catch { /* 拿不到 sessions 服务就算了，小窗退回显示 id */ }
        }
        report()
        // 标题上报同理：页面不可见就不必跑。
        let timer = null
        const start = () => {
          if (timer) return
          report()
          timer = setInterval(report, 8000)
        }
        const stop = () => {
          if (!timer) return
          clearInterval(timer)
          timer = null
        }
        const onVisibility = () => {
          if (document.hidden) stop()
          else start()
        }
        start()
        document.addEventListener('visibilitychange', onVisibility)
        return () => {
          stop()
          document.removeEventListener('visibilitychange', onVisibility)
        }
      }, [])

      // Esc 收外观浮层（c76）。挡板自己那份 onKeyDown 只在焦点落进挡板时才接得到，
      // 真浏览器里打开浮层后焦点还在「外观」按钮上，所以再在 document 上挂一层，
      // 只在浮层开着的时候挂，关掉就摘掉。
      react.useEffect(() => {
        if (!appearanceOpen) return undefined
        const onKey = (event) => {
          if (event?.key === 'Escape') setAppearanceOpen(false)
        }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [appearanceOpen])

      const toggle = () => {
        setOpen((prev) => {
          const next = !prev
          try { localStorage.setItem('dsh-butler:open', next ? '1' : '0') } catch { /* ignore */ }
          return next
        })
      }

      // 换配色只有这一条路：顶栏那颗按钮和外观浮层里的色块都走它。
      // 两条路各写一份 setThemeIndex，早晚会出现「浮层选了靛蓝、顶栏还显示朱砂」。
      const applyTheme = (index) => {
        if (!Number.isInteger(index) || index < 0 || index >= THEMES.length) return
        applyThemeVars(THEMES[index])
        setThemeIndex(index)
        try { localStorage.setItem(THEME_KEY, THEMES[index].id) } catch { /* ignore */ }
      }

      const cycleTheme = () => {
        applyTheme((themeIndex + 1) % THEMES.length)
      }

      // 选宽度：内嵌和独立窗口各记各的档位，互不覆盖（独立窗口拉宽不该把内嵌也拉宽）。
      const pickSize = (mode, width) => {
        const next = {
          embedded: size?.embedded ?? DEFAULT_SIZE.embedded,
          standalone: size?.standalone ?? DEFAULT_SIZE.standalone,
        }
        next[mode] = { w: clampWidth(width, DEFAULT_SIZE[mode]?.w ?? DEFAULT_SIZE.embedded.w) }
        setSize(next)
        try { localStorage.setItem(SIZE_KEY, JSON.stringify(next)) } catch { /* ignore */ }
      }

      const pickOpacity = (value) => {
        const next = clampOpacity(value)
        setOpacity(next)
        try { localStorage.setItem(OPACITY_KEY, String(next)) } catch { /* ignore */ }
      }

      // 点一颗 chip：切到那一档；再点同一颗 = 取消筛选，回全部。
      const pickStatus = (key) => {
        setStatusFilter((prev) => {
          const next = prev === key && key !== 'all' ? 'all' : key
          try { localStorage.setItem(STATUS_KEY, next) } catch { /* ignore */ }
          return next
        })
      }

      // 点「展开全文」：摊开 / 收起这一张卡。只改这个数组，**不动 data / 不动排序**——
      // 展开是「看同一张卡的更多字」，不该让它在板上换个位置。
      const toggleExpanded = (cardId) => {
        const id = String(cardId ?? '')
        if (!id) return
        setExpanded((prev) => {
          const next = prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
          try { localStorage.setItem(EXPANDED_KEY, JSON.stringify(next)) } catch { /* ignore */ }
          return next
        })
      }

      // 说人话开关：整板切换，状态存 localStorage（跟主题一个路子，重开面板还是上次的档）。
      const togglePlain = () => {
        setPlainMode((prev) => {
          const next = !prev
          try { localStorage.setItem(PLAIN_KEY, next ? '1' : '0') } catch { /* ignore */ }
          return next
        })
      }

      // 翻一张卡：后端调模型并写进卡的 plain 字段，回来后重拉 state 就地换掉标题。
      // 后端已经把「有缓存不重翻」「失败不写盘」都做了，这里只管发请求和转圈。
      const translateCard = async (card) => {
        if (translating) return
        setTranslating(card.id)
        setToast('')
        try {
          const res = await call('plain', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ cardId: card.id }),
          })
          if (res?.ok && res.plain) {
            setToast('翻好了')
            setData(await call('state'))
          } else {
            setToast(res?.error || '没翻成')
          }
        } catch (error) {
          setToast(String(error))
        } finally {
          setTranslating('')
        }
      }

      // DOM 元素永远离不开自己那个窗口，想放到 DSH 窗口外面只能另开一个窗口。
      //
      // 不用 window.open：宿主主进程会把它拦下来交给系统浏览器，开出来是带标签栏的
      // 普通网页。改成问后端要——服务端拿 Edge `--app` 起一个无边框小窗，尺寸和
      // 独立 profile 都在那边定。前端只报「哪个工作区」和「屏幕有多高」。
      const popOut = async () => {
        const ws = currentWorkspacePath()
        if (!ws) {
          setToast('当前工作区不明，弹不出来')
          return
        }
        const availH = Number(window?.screen?.availHeight) || 0
        // 先擦掉上一次那句话：成功弹出时这里没有新话要说，留着上一轮的「已经开着」
        // 会让人以为这次也没弹出来。
        setToast('')
        // 走的还是 call() 这一个请求出口（它自动带 ?ws= 和 token 头），只是把前缀
        // 从 butler/api/ 换成 butler/local/——不然会打到 /butler/api/popout（404）。
        try {
          const payload = await call(
            'popout',
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ ws, availH }),
            },
            'butler/local/',
          )
          if (!payload?.ok) {
            setToast(payload?.error || '没弹出来')
          } else if (payload?.alreadyOpen) {
            // Edge 单实例：同 profile 再起一个进程会自己退出、也不会把老窗口提前，
            // 后端凭 pid 认出「已经有一只开着了」。这里必须说话，不能静默 ok——
            // 静默的话人看到的就是「点了没反应」。
            setToast('面板窗口已经开着了，可能被别的窗口挡住')
          }
        } catch (error) {
          setToast(error?.message || '没弹出来')
        }
      }

      // 归位只有一个出口：点虚线框、松手落在虚线框上，两条路都走它。
      // 少了 removeItem 的话 pos 变 null 了但下次刷新又从 localStorage 读回老位置，
      // 「放回去」只是看起来回去了。
      const resetToHome = () => {
        try { localStorage.removeItem(POS_KEY) } catch { /* ignore */ }
        posRef.current = null
        setPos(null)
      }

      // 拖标题栏搬家。用 pointer 事件 + setPointerCapture：
      // 即使指针滑出窗口也照样收得到 move，比 mousedown 稳。
      // 独立窗口里整页铺满，没有「搬到哪」这回事，直接不响应。
      const startDrag = (event) => {
        if (isStandalone()) return
        if (event.button !== 0 && event.pointerType === 'mouse') return
        const el = boxRef.current
        if (!el) return
        const rect = el.getBoundingClientRect()
        const offset = { x: event.clientX - rect.left, y: event.clientY - rect.top }
        const target = event.currentTarget
        // 按下时先清门闩：上一次拖动留下的 true 不能带到这一次（否则纯点击被吞）。
        const startX = event.clientX
        const startY = event.clientY
        movedRef.current = false

        setDragging(true)
        event.preventDefault()
        event.stopPropagation()
        try { target.setPointerCapture?.(event.pointerId) } catch { /* ignore */ }

        const move = (ev) => {
          // 超过 4px 才算「拖过」。手抖一下不算，胶囊上的纯点击仍然是开/合面板。
          if (!movedRef.current
            && Math.abs(ev.clientX - startX) <= 4 && Math.abs(ev.clientY - startY) <= 4) return
          movedRef.current = true
          const maxX = Math.max(4, window.innerWidth - rect.width - 4)
          const maxY = Math.max(4, window.innerHeight - 48)
          const x = Math.min(maxX, Math.max(4, ev.clientX - offset.x))
          const y = Math.min(maxY, Math.max(4, ev.clientY - offset.y))
          posRef.current = { x, y }
          setPos({ x, y })
          // 拖着经过原位那个框时高亮。指针被胶囊 setPointerCapture 抓走了，
          // 框自己收不到 pointerenter/leave，只能在这里按矩形判一次。
          const anchorRect = anchorRef.current?.getBoundingClientRect?.()
          setAnchorHot(Boolean(anchorRect
            && ev.clientX >= anchorRect.left && ev.clientX <= anchorRect.right
            && ev.clientY >= anchorRect.top && ev.clientY <= anchorRect.bottom))
        }
        const up = (ev) => {
          document.removeEventListener('pointermove', move, true)
          document.removeEventListener('pointerup', up, true)
          document.removeEventListener('pointercancel', up, true)
          setDragging(false)
          setAnchorHot(false)
          // 松手落在原位那个虚线框上 = 放回去，不落盘坐标。
          const anchorRect = anchorRef.current?.getBoundingClientRect?.()
          if (anchorRect
            && ev?.clientX >= anchorRect.left && ev?.clientX <= anchorRect.right
            && ev?.clientY >= anchorRect.top && ev?.clientY <= anchorRect.bottom) {
            resetToHome()
            return
          }
          try {
            if (posRef.current) localStorage.setItem(POS_KEY, JSON.stringify(posRef.current))
          } catch { /* ignore */ }
        }
        document.addEventListener('pointermove', move, true)
        document.addEventListener('pointerup', up, true)
        document.addEventListener('pointercancel', up, true)
      }

      // c104：巡卡提醒。入口默认收起；点开才 GET，改/删成功后重新 GET。
      const loadReminders = async () => {
        setRemindersLoading(true)
        try {
          const res = await call('reminders')
          if (res?.ok === false) {
            // 失败只报错，不清空上一次拿到的清单：用户还在看的那几行别突然消失。
            setToast(res?.error || '提醒列表读不到')
            return
          }
          setRemindersData(res ?? null)
        } catch (error) {
          setToast(String(error))
        } finally {
          setRemindersLoading(false)
        }
      }
      const reminderToggle = () => {
        const next = !remindersOpen
        setRemindersOpen(next)
        if (next) loadReminders()
      }
      const refreshReminders = () => loadReminders()
      const setReminderDraft = (id, value) => {
        setReminderDrafts((prev) => ({ ...(prev ?? {}), [id]: value }))
      }
      const saveReminder = async (item) => {
        const id = String(item?.id ?? '')
        const raw = reminderDrafts?.[id] ?? reminderMinutesText(item?.everySeconds)
        const minutes = Number(raw)
        if (!Number.isFinite(minutes) || minutes <= 0 || !Number.isInteger(minutes) || minutes * 60 < 60) {
          setToast('间隔必须是不小于 1 的整数分钟（60 秒）')
          return false
        }
        const everySeconds = minutes * 60
        setToast('')
        try {
          const res = await call('reminders', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'update', id, everySeconds }),
          })
          if (!res?.ok) {
            setToast(res?.error || '改间隔失败')
            return false
          }
          setToast('间隔已更新')
          setReminderDrafts((prev) => {
            const copy = { ...(prev ?? {}) }
            delete copy[id]
            return copy
          })
          await loadReminders()
          return true
        } catch (error) {
          setToast(String(error))
          return false
        }
      }
      const removeReminder = async (item) => {
        const id = String(item?.id ?? '')
        let yes = false
        try {
          yes = window.confirm('删掉这条提醒？\n' + String(item?.title ?? id))
        } catch {
          setToast('这儿弹不出确认框，没删成')
          return false
        }
        if (!yes) return false
        setToast('')
        try {
          const res = await call('reminders', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'delete', id }),
          })
          if (!res?.ok) {
            setToast(res?.error || '删提醒失败')
            return false
          }
          setToast('提醒删了')
          await loadReminders()
          return true
        } catch (error) {
          setToast(String(error))
          return false
        }
      }

      const post = async (action, body) => {
        setBusy(action + JSON.stringify(body))
        setToast('')
        try {
          const res = await call(action, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          })
          setToast(res?.ok ? '好了' : (res?.error || '失败了'))
          if (res?.ok) setData(await call('state'))
          // 返回值给「卡内联输入条」用：点「确认打回」后只有真成功了才收起那一行，
          // 失败（卡已不在待验收之类）就留着，写过的原因别跟着丢。
          return res?.ok === true
        } catch (error) {
          setToast(String(error))
          return false
        } finally {
          setBusy('')
        }
      }

      // —— 开张 + 一键复制开机词 ——
      // 「开张」= 任命管家 + 建板 + 把开机词直接推进那个会话，一步到位。
      // 原来这里是「任命为管家」+「复制开机词」两步人手接上的流程（t41），
      // 现在合成一步：用户点一下，那个新会话自己就知道该干什么了。
      // 「复制开机词」按钮留着——想把开机词给别人、想自己改两句再发时还用得上。
      //
      // 不自动改会话标题：用户可能还要用那个会话干别的，悄悄改名比不改更烦人。
      const openWorkspace = async (sessionId) => {
        if (!sessionId || opening) return
        setOpening(sessionId)
        setToast('')
        try {
          const res = await call('open', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId }),
          })
          if (!res?.ok) {
            // 失败分档：后端回 step 就说明「开了一半」（板子和管家已经好，
            // 只是开机词没推进去），别让用户以为一点没动、再点一次。
            setToast(res?.error || '没开成')
            if (res?.step) setData(await call('state'))
            return
          }
          const who = String(sessionId).slice(0, 8)
          const how = res?.bootwordBundled
            ? '（用的是插件自带的通用默认，想单独定制就在这个工作区放一份 管家开机词.md）'
            : ''
          // project.md 只在这次真新建了才提一句。已经有的话说了等于废话。
          const proj = res?.projectFile?.created ? '，顺手建了 project.md 骨架' : ''
          setToast(res?.already
            ? '它本来就是管家，开机词已经补进去了：' + who + proj
            : '开张好了：' + who + ' 当管家，开机词已经推进那个会话' + proj + how)
          setData(await call('state'))
        } catch (error) {
          setToast(String(error))
        } finally {
          setOpening('')
        }
      }

      // 复制开机词：先问后端要全文，再往剪贴板塞。剪贴板三条路都不通时把全文摆出来
      // （面板里出现一块可选中文本），让人自己 Ctrl+C——比一句「复制失败」有用。
      //
      // t43：后端现在会先找工作区那份，没有再退到插件自带的通用默认（body.bundled），
      // 所以「在别的工区点了没反应」这个老问题从根上没了。失败时的文案也分档：
      // 403 说人话，别的原样透传后端那句中文。
      const copyBootword = async () => {
        setBusy('bootword')
        setToast('')
        try {
          const res = await call('bootword')
          if (!res?.ok) {
            setToast(bootwordErrorText(res))
            return
          }
          const how = await copyText(res.text)
          if (how === 'manual') {
            setBootword(res.text)
            setToast('这个环境不让写剪贴板，开机词已经摊在下面了，自己选一下复制')
            return
          }
          setBootword(null)
          setToast(res?.bundled
            ? '开机词复制好了（用的是插件自带的通用默认，想单独定制就在这个工作区放一份 管家开机词.md）'
            : '开机词复制好了，粘到管家会话里就行')
        } catch (error) {
          setToast(String(error))
        } finally {
          setBusy('')
        }
      }

      // —— 卡片编辑 ——
      // 后端 mergeBoard 对 cards 默认是「按 id 合并」：没在请求里提到的卡原样留着。
      // 想删卡必须显式带 replaceCards: true 走整表替换，见下面的 removeCard。
      // 但 state() 返回的卡多带一个派生的 session 字段（会话体量/压缩次数，不是板里的数据），
      // 原样发回去会把 board.json 写脏，必须先剥掉。剩下字段（sessionId/claimedAt/prompt/
      // note…）一个不落地发回，才不会冲掉后端的东西。
      const bareCards = (list) => (list ?? []).map(({ session, ...rest }) => rest)

      // 改之前重新拉一次 state 再改：面板 10 秒轮询，别人（CLI/另一个窗口）可能刚改过板，
      // 拿旧快照整表覆盖会把那次改动吞掉。
      // replaceCards 只给删卡用：删卡是「这张卡不该在了」，必须整表替换才表达得出来；
      // 改标题/改状态/加卡都是局部改动，不带这个标记，后端会把没提到的卡原样留着。
      const patchCards = async (mutate, doneText, options = {}) => {
        setBusy('cards')
        setToast('')
        try {
          const fresh = await call('state')
          const latest = fresh?.board?.cards
          // 拉不到板就别发：拿空数组过去，整表替换会把卡全删了。
          if (!Array.isArray(latest)) {
            setToast(fresh?.error || '读不到板，没敢改')
            return false
          }
          const cards = mutate(bareCards(latest))
          if (!Array.isArray(cards)) {
            setToast('没改成')
            return false
          }
          const body = { cards }
          if (options.replaceCards === true) body.replaceCards = true
          const res = await call('board', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          })
          if (!res?.ok) {
            setToast(res?.error || '没改成')
            // 撞验收闸时宿主仍然把别的卡的改动落了盘（回 409 + 已写的 board），
            // 不刷一次面板就会一直显示旧状态，让人以为整批都没生效。
            if (Array.isArray(res?.rejected) && res.rejected.length > 0) {
              try { setData(await call('state')) } catch { /* 刷不动就维持原样 */ }
            }
            return false
          }
          setToast(doneText || '好了')
          setData(await call('state'))
          // 成功时把响应原样返回（不是 true）：加卡要读后端发的号，
          // 其余调用方只判真假，`if (ok)` 照样成立。
          return res
        } catch (error) {
          setToast(String(error))
          return false
        } finally {
          setBusy('')
        }
      }

      // 统一改一处：找到这张卡，打上补丁，其余原样。
      const patchCard = (cards, id, fields) =>
        cards.map((item) => (item.id === id ? { ...item, ...fields } : item))

      // —— 派卡前预览（t45）——
      // 以前点「派出去」后端立刻建会话、把「卡正文 + 范围 + 守则」拼起来发过去，
      // 人在派之前一个字都看不到。问题全在派出去之后才暴露（前提写错、scope 漏了
      // 临时目录、兜底正文太干），只能 abort 重来。现在先摊开给人看、能改，
      // 点「通过并派出去」才真派——跟 Plannotator「先审计划再放行」一个路子。
      //
      // 只读：这一步行只打 preview 路由，它不写盘、不建会话。改的草稿留在
      // preview.body / preview.scopeText 里，点通过时才随 board 存回卡上。
      const openPreview = async (card) => {
        if (previewLoading) return
        setPreviewLoading(card.id)
        setToast('')
        try {
          const res = await call('preview', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ cardId: card.id }),
          })
          if (!res?.ok) {
            setToast(res?.error || '预览拉不到，没敢派')
            return
          }
          const draftBody = String(card.prompt ?? '')
          const draftScope = Array.isArray(card.scope) ? card.scope.join('\n') : ''
          // 只读参考（readScope）：跟 scope 同构的路径清单，一行一个。
          // 单独一份草稿，不跟 scope 混：混在一起存回去就变成了「这些也能改」。
          const draftReadScope = Array.isArray(card.readScope) ? card.readScope.join('\n') : ''
          // 卡上点名的 skill：一行一个名字，存回卡里是 skills 字段。
          const draftSkills = Array.isArray(card.skills) ? card.skills.join('\n') : ''
          setPreview({
            cardId: card.id,
            text: String(res.text ?? ''),
            segments: res.segments ?? {},
            permission: String(res.permission ?? ''),
            // 预设：初值取卡上写的（后端 preview 回的就是 card.agentPreset，空串 = 没指定）。
            // 下拉改成别的会随正文一起存回卡里——跟 prompt/scope 一样是「这张卡的规格」，
            // 不是只对这一次生效的东西（一次性覆盖那条路留给 CLI 的 --preset）。
            agentPreset: String(res.agentPreset ?? ''),
            origAgentPreset: String(res.agentPreset ?? ''),
            // 模型（c115）：**只对这一次派卡生效，不写回卡**，所以没有 origModel——
            // 跟预设那条路不同，这里不参与「存回卡里」的那次 patchCards。
            // 初值永远是空串 = 跟宿主默认，卡上没有「模型」这个规格。
            model: '',
            fromCardPrompt: res.fromCardPrompt === true,
            // 能不能派：后端给的（跟 dispatch 的硬闸门同源）。false 时那颗按钮禁掉，
            // 面板不自己再判一遍 prompt 空不空——两处各判一遍迟早飘。
            canDispatch: res.canDispatch === true,
            bytes: Number(res.bytes ?? 0),
            // 草稿初值取卡上现在写的：卡上没有就空着，顺手把那句兜底正文标出来，
            // 让人知道「空着不等于工人什么都不收到」。
            body: draftBody,
            scopeText: draftScope,
            readScopeText: draftReadScope,
            // 初值留一份，用来判断「改没改」——只影响那行提示，不影响发什么。
            origBody: draftBody,
            origScope: draftScope,
            origReadScope: draftReadScope,
            skillsText: draftSkills,
            origSkills: draftSkills,
          })
        } catch (error) {
          setToast(String(error))
        } finally {
          setPreviewLoading('')
        }
      }

      // 取消：一个字节都不动。草稿只在 preview 里，卡上的 prompt/scope 没碰过。
      const cancelPreview = () => {
        setPreview(null)
        setPreviewLoading('')
      }

      // 通过：先把改过的正文/范围存回卡里（沿用整板合并那条老路，不新造保存通道），
      // 存住了才派。顺序是有意的——存失败就不派，免得派出去的那段话跟卡上写的不一致。
      const confirmDispatch = async () => {
        if (!preview || previewLoading) return
        const cardId = preview.cardId
        const promptText = String(preview.body ?? '')
        // 正文空着不许派（跟后端 dispatch 的硬闸门同一把尺子：trim 之后得有东西）。
        // 面板这一步只是挡在前面说实话，真正拦得住的是后端那三行；两处都拦，
        // 是因为「按钮点了没反应」和「点了报错」给人的感受差很多。
        if (!promptText.trim()) {
          setToast('这张卡没写正文，工人收到的只有一行标题。先把要做的事写进正文框再派。')
          return
        }
        const scopeList = String(preview.scopeText ?? '')
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean)
        // 只读参考：跟 scope 一样一行一个路径，但存进卡里的是 readScope 字段。
        const readScopeList = String(preview.readScopeText ?? '')
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean)
        // 卡上点名的 skill：一行一个名字，存回卡里是 skills 字段。
        const skillsList = String(preview.skillsText ?? '')
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean)
        // 预设改动也一起存回卡里：它是这张卡的规格（跟 prompt/scope 同级），不是一次性覆盖。
        // 没改就不带这个字段——带上空的会让「卡上没有预设」跟「显式清成空」混成一样。
        const presetText = String(preview.agentPreset ?? '').trim()
        const presetPatch = presetText === String(preview.origAgentPreset ?? '').trim()
          ? {}
          : { agentPreset: presetText }
        setPreviewLoading(cardId)
        try {
          const saved = await patchCards(
            (cards) => patchCard(cards, cardId, {
              prompt: promptText,
              scope: scopeList,
              readScope: readScopeList,
              skills: skillsList,
              ...presetPatch,
            }),
            '正文、范围、只读参考和点名的 skill 存好了',
          )
          if (!saved) return
          // 模型只带这一次：选了具体模型才带 model 字段，没选就一个字段都不带——
          // 不带等于「跟宿主默认」，跟以前逐字节一样（老宿主也认不出多出来的键）。
          const modelPick = String(preview.model ?? '').trim()
          await post('dispatch', modelPick ? { cardId, model: modelPick } : { cardId })
          setPreview(null)
        } finally {
          setPreviewLoading('')
        }
      }

      const startEdit = (card) => {
        setEditing(card.id)
        setEditTitle(String(card.title ?? ''))
        setAdding(false)
      }

      const cancelEdit = () => {
        setEditing(null)
        setEditTitle('')
      }

      // 改标题：整表发回，但后端按 id 合并，所以只有这一张真换标题。标题不许空。
      const saveTitle = async (card) => {
        const title = String(editTitle ?? '').trim()
        if (!title) {
          setToast('标题不能空')
          return
        }
        if (title === String(card.title ?? '')) {
          cancelEdit()
          return
        }
        const ok = await patchCards(
          (cards) => patchCard(cards, card.id, { title, updatedAt: new Date().toISOString() }),
          '标题改了',
        )
        if (ok) cancelEdit()
      }

      // 改状态：todo / doing / review / done / blocked 之间直接切。
      // 带会话的卡不给直接落 done（验收闸）：编辑条本来就不显示这个按钮，
      // 这里再挡一道，防止别的入口把状态硬塞进来。
      const setStatus = async (card, status) => {
        if (String(card.status ?? 'todo') === status) return
        if (status === 'done' && !canMarkDone(card)) {
          setToast('派出去的活不能自己结账，先推「待验收」等人点通过')
          return
        }
        await patchCards(
          (cards) => patchCard(cards, card.id, { status, updatedAt: new Date().toISOString() }),
          '状态改成「' + (STATUS_LABEL[status] ?? status) + '」',
        )
      }

      // 删卡：必须二次确认。sessionId 跟着卡一起没了，但会话本身不动。
      // 后端默认是「按 id 合并」，少发一张不等于删掉一张——这里必须显式带
      // replaceCards: true 走整表替换，删卡才真的落盘。
      // confirm 在宿主里是正常的，保持原生弹窗；但万一哪天它也被换成抛异常的桩，
      // 不能让异常把按钮整个吞掉——包一层，炸了就明说，什么都不做。
      const removeCard = async (card) => {
        let yes = false
        try {
          yes = window.confirm('删掉这张卡？\n' + (card.title ?? card.id) + '\n\n会话不会被删，只是不再挂在管家板上。')
        } catch {
          setToast('这儿弹不出确认框，没删成')
          return false
        }
        if (!yes) return false
        const ok = await patchCards(
          (cards) => cards.filter((item) => item.id !== card.id),
          '卡删了',
          { replaceCards: true },
        )
        if (ok) cancelEdit()
      }

      // 归档：把卡收进档案。跟删除的分工——
      //   归档 = 干完了想留记录，卡还在 board.json（只多一个 archivedAt），随时能恢复；
      //   删除 = 写错了/重复了/纯噪音，真删，走 replaceCards 整表替换，删了就没了。
      // 所以归档不二次确认（可恢复、风险低），删除保留确认。
      // 走 api/archive 而不是 POST board：只认 cardId、只改一个字段，
      // 不用把整张卡的快照发回去，也就碰不到别的卡。
      const archiveOne = async (card) => {
        setBusy('archive')
        setToast('')
        try {
          const res = await call('archive', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ cardId: card.id }),
          })
          if (!res?.ok) {
            setToast(res?.error || '没归档成')
            return false
          }
          setToast(res?.already ? '这张卡早就归档了' : '归档了（记录还在，随时能恢复）')
          setData(await call('state'))
          return true
        } catch (error) {
          setToast(String(error))
          return false
        } finally {
          setBusy('')
        }
      }

      // 恢复：把 archivedAt 删掉，卡回到板上。同样不二次确认。
      const unarchiveOne = async (card) => {
        setBusy('unarchive')
        setToast('')
        try {
          const res = await call('unarchive', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ cardId: card.id }),
          })
          if (!res?.ok) {
            setToast(res?.error || '没恢复成')
            return false
          }
          setToast('恢复到板上了')
          setData(await call('state'))
          return true
        } catch (error) {
          setToast(String(error))
          return false
        } finally {
          setBusy('')
        }
      }

      // —— 卡内联输入条（t47）——
      // 「打回」「发消息」两处原来靠宿主弹框拿文字。宿主把那个弹框换成了抛异常的桩，
      // 一点就断，所以改成就地摊一行：点按钮只摊输入条（不发请求），
      // 填完点「确认打回」/「发出去」才走 post / call。同一时间只摊一张卡的一条。
      // 摊开/收起/改草稿都只动这一个 state，不发任何请求。
      const openInline = (card, action) => {
        setInlineInput({ cardId: String(card?.id ?? ''), action, text: '' })
      }
      const closeInline = () => setInlineInput(null)
      const inlineFor = (card) => (inlineInput && inlineInput.cardId === String(card?.id ?? '')
        ? inlineInput
        : null)

      // 「确认打回」：原因空着不静默 —— 说一句，输入条留着，写过的字别跟着丢。
      const confirmReject = async (card) => {
        const current = inlineFor(card)
        const reason = String(current?.text ?? '').trim()
        if (!reason) {
          setToast('打回得写一句原因')
          return false
        }
        const ok = await post('review', { cardId: card.id, verdict: 'reject', reason })
        // 只有真成功了才收起：失败（卡已不在待验收之类）时原因留着，改改能再试。
        if (ok) closeInline()
        return ok
      }

      // —— 给派出去的会话发一句话 / 叫停（t42）——
      // dispatch 建出来的是**真实会话**，不是子代理：`send_message` 到不了它
      // （实测报 `subagent "xxx" is unavailable`），改卡的 note 又要等它下次读卡。
      // 走 POST api/say 直接把话递进那个会话的输入队列，默认 mode=steer
      // （插到下一步边界，当前这一步跑完就带上——这才是「中途纠方向」）。
      const sayToCard = async (card, text) => {
        const sessionId = String(card?.sessionId ?? '')
        if (!sessionId) {
          setToast('这张卡还没有会话，先派卡')
          return false
        }
        const body = String(text ?? '').trim()
        if (!body) {
          setToast('说点什么呢？空消息没发出去')
          return false
        }
        setBusy('say')
        setToast('')
        try {
          const res = await call('say', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ cardId: card.id, text: body }),
          })
          if (!res?.ok) {
            setToast(res?.error || '没发出去')
            return false
          }
          setToast('已发给会话 ' + sessionId.slice(0, 8))
          closeInline()
          return true
        } catch (error) {
          setToast(String(error))
          return false
        } finally {
          setBusy('')
        }
      }

      // 叫停：会话停了会写 turn/end(reason.kind=aborted)，下一轮结算把卡退回「未开」。
      // 这里**不顺手改卡的状态**——状态归结算一条路管，两处都写迟早对不上。
      const abortCard = async (card) => {
        const sessionId = String(card?.sessionId ?? '')
        if (!sessionId) {
          setToast('这张卡还没有会话')
          return false
        }
        let yes = false
        try {
          yes = window.confirm('叫停这个会话？\n' + (card.title ?? card.id) + '\n\n它会停在这一步，卡等下一轮结算退回「未开」可重派。')
        } catch {
          setToast('这儿弹不出确认框，没叫停成')
          return false
        }
        if (!yes) return false
        setBusy('abort')
        setToast('')
        try {
          const res = await call('abort', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ cardId: card.id }),
          })
          if (!res?.ok) {
            setToast(res?.error || '没叫停成')
            return false
          }
          setToast('已叫停会话 ' + sessionId.slice(0, 8) + '，卡等下一轮结算退回「未开」')
          return true
        } catch (error) {
          setToast(String(error))
          return false
        } finally {
          setBusy('')
        }
      }

      // 加卡：**不发号**。发号归后端（`assignIdsToFresh`）：面板、CLI、第三方脚本
      // 三个入口各发各的号，本板就是这么长出 c* 和 t* 两套并存的。
      // 这里只把「一张没 id 的卡」递上去，拿回来的 board 里就是后端发的号。
      // 默认 todo。
      const addCard = async () => {
        const title = String(newTitle ?? '').trim()
        if (!title) {
          setToast('先写个标题')
          return
        }
        const now = new Date().toISOString()
        // 不带 id：后端给号。带上 createdAt 让它排到末尾、跟新卡一个样子。
        const draft = { title, status: 'todo', createdAt: now, updatedAt: now }
        const res = await patchCards((cards) => [...cards, draft], '加了一张卡')
        if (res) {
          // 合并语义把新卡追加在末尾，所以最后一张就是它。
          // 后端如果换了号（撞号），res.renumbered 里也有一份，但以板为准最稳。
          const list = res?.board?.cards ?? []
          const last = list[list.length - 1]
          const added = String(last?.id ?? '')
          const bumped = (res?.renumbered ?? []).find((item) => item.to === added)
          setToast(bumped ? '加了 ' + added + '（原来的 ' + bumped.from + ' 号被占了，换了这个）' : '加了 ' + added)
          setNewTitle('')
          setAdding(false)
        }
      }

      // 标题轴打标（v1 手动）。kind: 'handed'=给源会话标【已交接】，'cont'=给接手会话标【续】。
      // 权限点：接手方补标源会话【已交接】需要对该会话 rename 的写权限。宿主 title 路由
      // 走 sessionController.rename，够不够权由宿主权限投影决定。为避免「接手会话已失权/被归档
      // 后补标不成功」，这里把【已交接】摆在交接动作里手动先打（趁源会话在被交接瞬间还有权限）。
      const markRelay = async (kind, sessionId) => {
        if (!board?.mainline) {
          setToast('没有主线名，没法打标')
          return
        }
        setBusy('relay')
        setToast('')
        try {
          const res = await call('title', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, kind, mainline: board.mainline }),
          })
          setToast(res?.ok ? '已打标' : (res?.error || '打标失败'))
          if (res?.ok) setData(await call('state'))
        } catch (error) {
          setToast(String(error))
        } finally {
          setBusy('')
        }
      }

      // 存主线：宿主**没有**单独的 mainline 路由（action 表里只有 state / board / preview /
      // dispatch / …），所以走 board 那条整表 patch。mergeBoard 的可写字段白名单里有
      // mainline，而且它只写 patch 里出现过的 key——只发 { mainline } 不会碰 cards。
      const saveMainline = async () => {
        const text = String(mainlineDraft ?? '').trim()
        if (!text) {
          setToast('主线不能空')
          return
        }
        setToast('')
        try {
          const res = await call('board', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ mainline: text }),
          })
          if (!res?.ok) {
            setToast(res?.error || '没改成')
            return
          }
          setToast('主线已更新')
          setMainlineEdit(false)
          setMainlineDraft('')
          setData(await call('state'))
        } catch (error) {
          setToast(String(error))
        }
      }

      // —— 短期目标便签（c119）——
      // 数据在 board.notes，形状是数组 [{ text, done, at }]。后端 mergeBoard 的白名单里
      // 已经有 notes，且它是**整键覆盖**（不是 cards 那种按 id 合并），所以每次改完都把
      // 整个数组发上去。并发时两人同时改会互相覆盖——这是已知限制，本卡不处理。
      //
      // 老板没有 notes 键（blankBoard() 里也没给），所以要容三种形状：undefined / 字符串 / 数组。
      // 字符串按「一条」算（历史上可能有人直接手写过一句），别的类型一律当空，不许崩。
      const notesOf = (raw) => {
        if (Array.isArray(raw)) {
          return raw
            .map((item) => {
              if (typeof item === 'string') return { text: item, done: false }
              if (item && typeof item === 'object' && typeof item.text === 'string') {
                return { text: item.text, done: item.done === true, at: item.at }
              }
              return null
            })
            .filter((item) => item !== null)
        }
        const asText = typeof raw === 'string' ? raw.trim() : ''
        return asText ? [{ text: asText, done: false }] : []
      }

      // 整份 notes 写回去。只发 { notes }，mergeBoard 只写 patch 里出现过的 key，
      // 不会碰 mainline/cards。成功后立刻刷 state，不等 10 秒轮询。
      const patchNotes = async (next, doneText) => {
        setToast('')
        try {
          const res = await call('board', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ notes: next }),
          })
          if (!res?.ok) {
            setToast(res?.error || '没改成')
            return false
          }
          setToast(doneText || '好了')
          setData(await call('state'))
          return true
        } catch (error) {
          setToast(String(error))
          return false
        }
      }

      // 便签三条动作，都只是「拼出新数组 → patchNotes 整份发上去」。
      // 索引定位（不是按 text 找）——两条写一样的话也能单独勾掉/删掉其中一条。
      const addNote = async () => {
        const text = String(noteDraft ?? '').trim()
        if (!text) return
        const next = notesOf(board?.notes).concat([{ text, done: false, at: new Date().toISOString() }])
        const ok = await patchNotes(next, '记下了')
        if (ok) setNoteDraft('')
      }
      const toggleNote = async (index) => {
        const next = notesOf(board?.notes).map((note, at) => (
          at === index ? { ...note, done: note.done !== true } : note
        ))
        await patchNotes(next, '')
      }
      const removeNote = async (index) => {
        const next = notesOf(board?.notes).filter((note, at) => at !== index)
        await patchNotes(next, '删掉了')
      }
      // 原地改第 index 条的 text。不另起一条路由——跟 addNote / toggleNote / removeNote
      // 一样，整份 notes 发上去。空文本 trim 完当「取消」：一条空便签留在板上比没有更烦。
      const editNote = async (index, text) => {
        const next = String(text ?? '').trim()
        if (!next) {
          setNoteEdit(null)
          return
        }
        const ok = await patchNotes(
          notesOf(board?.notes).map((note, at) => (at === index ? { ...note, text: next } : note)),
          '改好了',
        )
        if (ok) setNoteEdit(null)
      }

      // 没拖过就贴右下角；拖过就按记下的坐标。
      // 独立窗口里不浮动、不定位，但要限宽居中。
      //
      // 2026-11-28 改：原来 standalone 直接 width:100% 铺满整屏，1440px 宽时
      // 一张卡横着拉到底、正文一行能放 100 多个字，跟内嵌小窗（330px 竖条）
      // 完全是两个东西。用户反馈「比例得一样」。现在独立窗口按最大 420px
      // 居中——比内嵌 330 稍宽（整页看卡片描述别太憋），但保持竖条比例。
      const standalone = isStandalone()
      // 宽度不再写死：内嵌默认 330、独立默认 420，各自有自己存的档位（c76）。
      // 保底一律夹到 MIN_W——存进去的旧值、手改的 localStorage 都可能低于保底。
      const STANDALONE_MAX_W = clampWidth(size?.standalone?.w, DEFAULT_SIZE.standalone.w)
      const embeddedW = clampWidth(size?.embedded?.w, DEFAULT_SIZE.embedded.w)
      // 透明度同理：60 以下不要（再低就看不清字了），100 以上没意义。
      const shellOpacity = (clampOpacity(opacity) / 100).toFixed(1)
      const placement = standalone
        ? { width: '100%', maxWidth: STANDALONE_MAX_W, height: '100vh', margin: '0 auto' }
        : pos
          ? { left: pos.x, top: pos.y }
          : homeCorner()

      // 内嵌小窗的浮层外壳：绝对固定在 DSH 页面右下角，可拖。
      // 独立窗口里这套不能要——position:fixed + 半透明阴影 + 只占一小块，
      // 在空白页上就是「面板飘在中间、周围一大片空的」。
      const shell = standalone
        ? {
            position: 'relative', fontFamily: SANS,
            border: 'none', boxShadow: 'none',
            pointerEvents: 'auto', userSelect: 'none',
          }
        : {
            position: 'fixed', zIndex: 2147483000, fontFamily: SANS,
            border: '1px solid ' + theme.border,
            boxShadow: '0 16px 40px rgba(0,0,0,0.5), 0 0 0 1px rgba(255,255,255,0.02)',
            // Electron 壳里，处在拖拽区（-webkit-app-region: drag）下面的元素收不到按下事件，
            // 必须显式声明自己是 no-drag 才能拖得动。
            pointerEvents: 'auto',
            WebkitAppRegion: 'no-drag',
            userSelect: 'none',
          }

      if (!open && !standalone) {
        // 数量 = **几个工人正在跑**（2026-12-07 改，用户原话：「缩小后显示的数字有什么用吗，
        // 你不如显示有几个工人正在跑」）。口径走 runningWorkerCount：后端判会话，
        // 前端只数长度（2026-12-12 起不再按卡的状态数，理由都在那个函数上面）。
        const runningCount = runningWorkerCount(data?.board?.cards, data?.runningSessions)
        // 收起态也认 pos（c124 改）：原来「收起固定回右下角」是为了不让胶囊挡住看板，
        // 但钉死之后挡的是 DSH 自己的界面，用户要的是「默认在这、挡了能拖走」。
        // 拖走后原位留一个虚线框当归位锚点；没拖过（pos 为空）就没有那个框。
        const anchor = pos
          ? h('div', {
            key: 'homeAnchor',
            ref: anchorRef,
            role: 'button',
            tabIndex: 0,
            'aria-label': '把管家胶囊放回原位',
            onPointerEnter: () => setAnchorHot(true),
            onPointerLeave: () => setAnchorHot(false),
            onClick: resetToHome,
            onKeyDown: (event) => {
              if (event?.key === 'Enter' || event?.key === ' ') {
                event.preventDefault?.()
                resetToHome()
              }
            },
            title: '点一下放回原位',
            style: {
              position: 'fixed', ...homeCorner(),
              width: anchorSize.w, height: anchorSize.h,
              border: '1px dashed ' + (anchorHot ? theme.accent : theme.border),
              borderRadius: 999, background: 'transparent',
              pointerEvents: 'auto', cursor: 'pointer',
              // 压在胶囊下面：胶囊拖回来时不被框盖住。
              zIndex: 2147482999,
              boxSizing: 'border-box',
            },
          })
          : null
        return h(react.Fragment, null, anchor, h('div', {
          ref: boxRef,
          role: 'button',
          tabIndex: 0,
          'aria-label': (runningCount > 0 ? '打开管家看板（在跑 ' + runningCount + ' 个）' : '打开管家看板（空闲）'),
          style: {
            ...shell, ...placement,
            padding: '6px 12px', borderRadius: 999,
            cursor: dragging ? 'grabbing' : 'pointer',
            background: theme.bg, color: theme.text, fontSize: 12,
            display: 'flex', alignItems: 'center', gap: 6,
          },
          onPointerDown: startDrag,
          // 拖过的那一下 click 不算点击：松手会紧跟着触发一次 onClick，
          // 不拦住就把「拖走」当成「点开面板」。门闩用完立刻清，纯点击照旧开合。
          onClick: () => {
            if (movedRef.current) { movedRef.current = false; return }
            toggle()
          },
          onKeyDown: (event) => {
            if (event?.key === 'Enter' || event?.key === ' ') {
              event.preventDefault?.()
              toggle()
            }
          },
          title: runningCount > 0
            ? '有 ' + runningCount + ' 个工人在跑。点开看板'
            : '现在没有工人在跑。点开看板',
        },
          h('span', { 'aria-hidden': true, style: { color: theme.accent } }, '◆'),
          '管家',
          // 0 也写出来，写「空闲」而不是留白：留白读不出是「没人跑」还是「面板没数据」。
          runningCount > 0
            ? h('span', { style: { color: theme.accent } }, '在跑 ' + runningCount)
            : h('span', { style: { color: theme.muted } }, '空闲'),
        ))
      }

      const board = data?.board
      const sessions = data?.sessions ?? []
      const cards = board?.cards ?? []
      // 派卡预设清单（agentPresets）：从 state 一起拿回来，不再单独打一条请求。
      // 宿主没有这个服务时后端回空数组 + 一句 error，这里就只把下拉置灰、不报错——
      // 「认不了预设」不是面板的故障，老宿主本来就该照常能用。
      const presetList = Array.isArray(data?.agentPresets) ? data.agentPresets : []
      const presetsError = String(data?.agentPresetsError ?? '')
      // 模型清单（modelCatalog）：跟预设一样从 state 一起拿回来，不再单独打一条请求。
      // 形状是 [{ id, name, models: [{ id, name }] }]；老宿主没有 llm 服务时后端回空数组 +
      // 一句 error，这里就把下拉置灰、不报错——「读不到清单」不是面板的故障。
      const modelCatalog = Array.isArray(data?.modelCatalog) ? data.modelCatalog : []
      const modelCatalogError = String(data?.modelCatalogError ?? '')
      // 每个在跑工人实际用的模型（卡号 → { provider, model }）。后端读不到就不放键。
      const dispatchModels = data?.dispatchModels && typeof data.dispatchModels === 'object'
        ? data.dispatchModels
        : {}
      // 归档卡不进列也不进分母：state 照常返回它们（带 archivedAt），由前端决定藏不藏。
      // 这样「归档视图」只是前端一个筛选档位的事，接口不用动，别的调用方（CLI/小窗）也看得见全量。
      const liveCards = cards.filter((card) => !isArchived(card))
      // 阶段（phases）已经整个去掉：板只认状态 + 归档，卡多了就归档，不再归阶段。
      // t39：状态筛选 + 排序。先按档位筛，筛出来的再按状态排——
      // 筛完每类只剩一种状态，排序其实退化，但顺序上必须先筛后排，逻辑才对。
      // 「已归档」档位把归档卡摆出来（取代了原来那个「显示归档」开关），排在 done 后面。
      const chips = statusChips(cards)
      const visibleCards = sortCards(filterCards(cards, statusFilter))
      const shownArchived = visibleCards.filter((card) => isArchived(card))
      const shownLive = visibleCards.filter((card) => !isArchived(card))
      // 跟收起胶囊上那个数字同一个口径（见 runningWorkerCount）：数后端判出来的在跑会话。
      // 摆在卡片区标题旁边让人能自己核对——「卡片 N 张」是板上总数，
      // 「在跑 M 个」是其中此刻真有工人在干的，两个数不同名不同义，别当成 bug。
      const runningTotal = runningWorkerCount(cards, data?.runningSessions)
      // 「在跑 N 个」旁边要能看出这 N 个各跑的是什么模型（c115）。
      // 只列真在跑的卡：runningSessions 有就按会话对，没有（老宿主）就按 doing + 有会话对，
      // 跟 runningWorkerCount 同一个口径，免得「数了 3 个、只列出 2 个模型」。
      const runningCards = (() => {
        const runningSessions = data?.runningSessions
        if (Array.isArray(runningSessions)) {
          const ids = new Set(runningSessions.map((id) => String(id ?? '')))
          return cards.filter((card) => !isArchived(card) && ids.has(String(card?.sessionId ?? '')))
        }
        return cards
          .filter((card) => !isArchived(card))
          .filter((card) => String(card?.status ?? 'todo') === 'doing')
          .filter((card) => String(card?.sessionId ?? '').trim())
      })()
      // 有模型的一行串起来；一个都没读到就整块不渲染（不给「模型：空」这种假信息）。
      const runningModelText = runningCards
        .map((card) => {
          const label = modelLabelOf(dispatchModels[String(card.id ?? '')])
          return label ? String(card.id ?? '') + ' ' + label : ''
        })
        .filter(Boolean)
        .join(' / ')
      // 会话列表（t41）：原来只列「有卡认领的会话」，用户没法在这里开一个新会话
      //（新会话还没派活，一个卡都没有）。改成列这个工作区的**全部会话**：
      // 开张要能从列表里点到它，光靠「派过活的」那几条根本点不到。
      // 每条都带「开张」按钮（= 当管家 + 推开机词），当前管家那一行整行高亮 + 「管家」胶囊。
      // 有卡认领的会话（派过活的）：只在行上打一个「派过活」小标，不再决定列不列。
      const owned = cards
        .map((card) => card.session || (card.sessionId ? sessions.find((s) => s.id === card.sessionId) : undefined))
        .filter(Boolean)
      const ownedBytes = sessions.reduce((sum, item) => sum + (item.bytes || 0), 0)
      const ownedIds = new Set(owned.map((session) => session.id))
      const butler = board?.butler && typeof board.butler === 'object' ? board.butler : {}
      const butlerId = String(butler.sessionId ?? '')
      const butlerClaimedAt = String(butler.claimedAt ?? '')
      // 会话多的工作区（实测有一个 61 个）全列出来会把面板撑满，卡片区被挤下去。
      // 默认只露最新的 SESSION_LIMIT 条（collectSessions 已经按 mtime 倒序，
      // 「刚开的新会话」天然排在最前，要开张它一定看得到），当前管家那一条永远保留。
      // 剩下的点「展开全部 N 个」再摆出来。
      const shownSessions = showAllSessions
        ? sessions
        : sessions.slice(0, SESSION_LIMIT).concat(
            butlerId && !sessions.slice(0, SESSION_LIMIT).some((item) => item.id === butlerId)
              ? sessions.filter((item) => item.id === butlerId)
              : [],
          )
      const hiddenSessions = Math.max(0, sessions.length - shownSessions.length)
      const proposals = (board?.proposals ?? []).filter((item) => item.status === 'pending')

      // c125：cardNode 提到 factory 作用域后，这里每帧造一份 env 快照——
      // 字段就是它原先闭包捕获的 40 个 Panel 变量，一个不少。
      const cardEnv = {
        abortCard, archiveOne, busy, cancelEdit,
        cancelPreview, closeInline, confirmDispatch, confirmReject,
        dispatchModels, dispatchOptsOpen, editTitle, editing,
        expanded, hoverCard, inlineFor, modelCatalog,
        modelCatalogError, openInline, openPreview, plainMode,
        post, presetList, presetsError, preview,
        previewLoading, removeCard, saveTitle, sayToCard,
        setDispatchOptsOpen, setEditTitle, setHoverCard, setInlineInput,
        setPreview, setStatus, startEdit, theme, themeRaw,
        toggleExpanded, translateCard, translating, unarchiveOne,
      }

        // 主线那张「板级信息卡」的外壳：自己一块底、自己的圆角和内边距，
      // 跟下面的卡片列表拉开 12px（8 的倍数里取大的一档）。它是一块独立信息，
      // 不该跟卡片摘要长得一样、只靠一条 1px 线分开。
      function mainlineCardStyle(theme) {
      return {
        background: theme.alt,
        borderRadius: 8,
        padding: '8px 10px',
        marginBottom: 12,
        border: '1px solid ' + theme.border,
        fontSize: FS_BODY,
        lineHeight: 1.55,
        color: theme.text,
        wordBreak: 'break-word',
      }
    }

    // 小标题条：title 可以是字符串，也可以是一组元素（会话区那个小标题要挂一颗
    // 「复制开机词」按钮，所以得能塞子节点进去）。
    // c122：title 还可以是「数组的数组」——每个内层数组当一行渲染（列方向排，行间距 4，
    // 行内仍是原来那条 flex）。单层数组 / 单个节点 / 字符串的走法一个字没变：
    // 判定只看「是不是有内层数组」，老调用（主线 / 短期目标 / 提议 / 会话区）照旧一行。
    // 小标题靠「字距 + 字重」撑层级，不靠字号压小：12px 是中文的下限，
    // 再小用户坐远了就看不清（这是 c89 改的主因）。
    // 也不挂 text-transform: uppercase——汉字没有大小写，那条声明对中文是空转
    // （measure-cjk 的 T09 就是在点这个）。
    const sectionTitleStyle = {
      color: theme.muted, fontSize: 12, letterSpacing: 0.6, marginBottom: 7,
      fontWeight: 600,
    }
    const section = (title, body) => {
      const multiRow = Array.isArray(title) && title.some((item) => Array.isArray(item))
      const titleNode = multiRow
        ? h('div', {
          style: {
            ...sectionTitleStyle,
            display: 'flex', flexDirection: 'column', alignItems: 'stretch', gap: 4,
          },
        }, title
          .filter((row) => Array.isArray(row))
          // 整行空（元素全是 null）就不占位：模型串读不到时第二行根本不该出现。
          .filter((row) => row.some((item) => item !== null && item !== undefined && item !== false))
          .map((row, i) => h('div', {
            key: '__row' + i,
            style: { display: 'flex', alignItems: 'center', gap: 6 },
          }, row)))
        : h('div', {
          style: {
            ...sectionTitleStyle,
            display: 'flex', alignItems: 'center', gap: 6,
          },
        }, title)
      return h('div', {
        style: { padding: '10px 13px', borderTop: '1px solid ' + theme.border },
      }, titleNode, body)
    }

      // c125：return 大段提到 factory 作用域后，这里每帧造一份 env 快照。
      // 字段就是它原先闭包捕获的 Panel 变量；cardNode 走 cardEnv 的薄包装。
      const panelEnv = {
        STANDALONE_MAX_W, addCard, addNote, adding,
        appearanceOpen, applyTheme, board, bootword,
        boxRef, busy, butlerClaimedAt, butlerId,
        cards, chips, copyBootword, cycleTheme,
        data, dragging, editNote, embeddedW,
        headerRef, hiddenSessions, liveCards, mainlineCardStyle,
        mainlineDraft, mainlineEdit, newTitle, noteDraft,
        noteEdit, notesOf, opacity, openWorkspace,
        opening, ownedBytes, ownedIds, pickOpacity,
        pickSize, pickStatus, placement, plainMode,
        popOut, post, proposals, removeNote,
        refreshReminders, removeReminder, reminderToggle, saveReminder,
        remindersData, remindersLoading, remindersOpen, reminderDrafts, setReminderDraft,
        runningModelText, runningTotal, saveMainline, section,
        sessions, setAdding, setAppearanceOpen, setEditing,
        setMainlineDraft, setMainlineEdit, setNewTitle, setNoteDraft,
        setNoteEdit, setShowAllSessions, shell, shellOpacity,
        showAllSessions, shownArchived, shownLive, shownSessions,
        standalone, statusFilter, theme, themeIndex, themeRaw,
        toast, toggle, toggleNote, togglePlain,
        visibleCards,
        cardNode: (card) => cardNodeView(cardEnv, card),
      }
      return panelView(panelEnv)
    }

    // 弹出来的小窗是个 app，不是浏览器：右键菜单里的「后退 / 刷新 / 另存为 /
    // 打印 / 检查」没有一个是这个面板该有的入口，整块拦掉。
    // 拦的是弹出菜单本身，Ctrl+C / Ctrl+V / Ctrl+A 这些快捷键不受影响。
    // 内嵌浮窗里只拦自己这块 DOM，不碰 DSH 主界面；独立窗口里整页都是它，
    // 连空白处的右键也一起拦掉。
    // 键盘焦点看得见（c133）：走 CSS 变量 --butler-accent，不写死色值；
    // 只加 outline，不动别的视觉属性。输入框自带的 outline: none 内联样式
    // 优先级比普通样式表高，所以这里用 !important 把它盖回来。
    const FOCUS_STYLE_ID = 'dsh-butler-focus-style'
    function ensureFocusStyle() {
      try {
        if (typeof document === 'undefined' || typeof document.createElement !== 'function') return
        if (typeof document.getElementById === 'function' && document.getElementById(FOCUS_STYLE_ID)) return
        const style = document.createElement('style')
        if (!style) return
        style.id = FOCUS_STYLE_ID
        style.textContent = 'button:focus-visible, [role="button"]:focus-visible, input:focus-visible, '
          + 'textarea:focus-visible, select:focus-visible, [tabindex]:focus-visible { '
          + 'outline: 2px solid var(--butler-accent) !important; outline-offset: 2px; }'
        const parent = document.head || document.body
        if (parent && typeof parent.appendChild === 'function') parent.appendChild(style)
      } catch { /* ignore */ }
    }

    function sealContextMenu(host) {
      const block = (event) => {
        try { event.preventDefault() } catch { /* 合成事件上偶尔没有这个方法 */ }
        try { event.stopPropagation() } catch { /* 同上 */ }
        return false
      }
      host.addEventListener('contextmenu', block, true)
      if (isStandalone()) document.addEventListener('contextmenu', block, true)
    }

    function apply(ctx) {
      if (document.getElementById(MOUNT_ID)) return
      // 只存 ctx，工作区根交给 currentWorkspacePath() 每次现算（会话随时可能切走）。
      BTX = ctx
      ensureFocusStyle()
      const host = document.createElement('div')
      host.id = MOUNT_ID
      sealContextMenu(host)
      document.body.appendChild(host)
      createRoot(host).render(h(Panel, { ctx }))
    }

    exports.apply = apply
    exports.inject = ['connection', 'sessions', 'workspaces']
    // 纯函数挂出来给 test/panel-html.mjs 直接调（行数按字符数估，不靠渲染）。
    exports.textareaRows = textareaRows
    return module.exports
  },
})
