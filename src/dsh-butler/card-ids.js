// 统一发号器：卡 c<N>，提议 p<N>。
//
// 为什么要有这个文件：原来发号逻辑有三份——CLI 里的 nextId、面板加卡时手写的一份、
// 后端 mergeCards 对新卡干脆不验。三份各数各的，本板就是这么乱起来的。
//
// 直接的病根：CLI 只认 `^c(\d+)$`。一批手工建的 `t*` 卡它根本看不见，
// 所以从 c1 重新数；面板同样只认 c，于是两套前缀各发各的号，
// 板上同时出现 c5 和 t5——两个「5 号」，人一看到就觉得乱。
//
// 规则（两条，都是为了「以后不会乱」）：
//
//   1. **认号不认前缀**。c9、t9、k9 都算「9 号已被用掉」。板上只要有一个 t9，
//      新卡就绝不会再拿 9。这一条直接断掉「两套号并存」。
//   2. **只增不复用**。新号永远是「已用最大号 + 1」，删卡留下的洞不补。
//      理由是复用会出事：卡 note 里写着「见 c5」，你把 c5 删了又发一张新 c5，
//      那句引用就指到另一张卡上去了。洞留着不碍事，号被顶替才要命。
//
// 新板（一张卡都没有）从 c1 开始，就是干净的 c1 c2 c3……

/** 卡的号只认「字母前缀 + 纯数字」，且不能有后缀：c1 算，c1-改 / c1a / s1-bridge 都不算。 */
const NUMBERED = /^[A-Za-z]+(\d+)$/

/**
 * 从一串条目里取出「已经用掉的号」。
 *
 * 认所有前缀（c/t/k/…），也认手写成数字的 id（`"id": 5`）。
 * 带连字符的描述型 id（`s1-bridge`、`example-1`）不是一个号，直接忽略——
 * 那是另一套命名法，不该参与数字号的分配。
 *
 * @param {Array<{id?: unknown}>} items 卡或提议
 * @returns {Set<number>} 已用过的号
 */
export function usedNumbers(items) {
  const used = new Set()
  for (const item of items ?? []) {
    const raw = item?.id
    if (raw == null) continue
    const text = String(raw)
    if (/^\d+$/.test(text)) {
      used.add(Number(text))
      continue
    }
    const match = text.match(NUMBERED)
    if (match) used.add(Number(match[1]))
  }
  return used
}

/**
 * 发一个新号：已用最大号 + 1。
 *
 * @param {Array<{id?: unknown}>} items 现有条目（卡用 cards，提议用 proposals）
 * @param {string} prefix 字母前缀，默认 'c'；非字母会被剔掉
 * @returns {string} 形如 'c7'
 */
export function nextId(items, prefix = 'c') {
  const letter = String(prefix ?? 'c').replace(/[^A-Za-z]/g, '') || 'c'
  const used = usedNumbers(items)
  if (!used.size) return letter + '1'
  return letter + (Math.max(...used) + 1)
}

/**
 * 这个 id 是不是本插件发的号（字母前缀 + 纯数字，可带后缀说明）。
 *
 * 只用来**提示**，不用来拒绝：手工写的 `s1-bridge` 也能正常用，
 * 只是它不参与数字号的分配，界面上会单独标一下「手工编号」。
 */
export function isGeneratedId(id) {
  const text = String(id ?? '')
  if (!text) return false
  if (/^\d+$/.test(text)) return true
  return NUMBERED.test(text)
}

/**
 * 重号体检：哪些号被两条以上条目用着。
 *
 * 不自动修。重号说明历史上同时发过号（比如 CLI 和面板各发一个），
 * 该保留哪一个只有人知道。`board --check` 和面板顶栏用它报出来。
 *
 * @param {Array<{id?: unknown}>} items
 * @returns {Array<{number: number, ids: string[]}>} 空的表示没重号
 */
export function duplicateNumbers(items) {
  const byNumber = new Map()
  for (const item of items ?? []) {
    const id = item?.id == null ? '' : String(item.id)
    if (!id) continue
    let number = null
    if (/^\d+$/.test(id)) number = Number(id)
    else {
      const match = id.match(NUMBERED)
      if (!match) continue
      number = Number(match[1])
    }
    if (!byNumber.has(number)) byNumber.set(number, [])
    byNumber.get(number).push(id)
  }
  const out = []
  for (const [number, ids] of byNumber) {
    if (ids.length > 1) out.push({ number, ids })
  }
  out.sort((a, b) => a.number - b.number)
  return out
}
