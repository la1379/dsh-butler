// 给新卡发号（c118 从 index.js 的 apply 里整块搬出来，逐字未改）。
// 纯函数：吃卡数组，吐新数组 + 改了哪几张，不碰 ctx、不碰盘。

import { isGeneratedId, nextId, usedNumbers } from './card-ids.js'

/**
 * 给新加的卡发号，并把重号掐掉。
 *
 * 为什么放在后端而不是只在面板里发号：面板只是入口之一（CLI、脚本、
 * 第三方调用都能直接 POST /butler/api/board 加卡）。前端发号改一次
 * 只能管住面板那一条路，本板就是这么乱的——面板只认 `^c(\d+)$`，
 * 一批手工建的 `t*` 卡它看不见，从 c1 重新数，于是和 CLI 发的号撞。
 *
 * 规则见 card-ids.js：认号不认前缀、只增不复用。
 * 这里只处理「没有 id」和「id 撞了」两种；人工起的描述型 id
 * （`s1-bridge`、`example-1`）不参与数字号分配，原样留着。
 *
 * 不拒绝请求：加卡是用户当场点了按钮的，宁可给它换个号也不能丢。
 * 换号时会顺手把 `idWas` 记到卡上——人能看到「你写的 c5 被改成 c68 了」。
 *
 * 返回值带 `renumbered`（不是 `rejected`）：换号不是错误，只是提醒，
 * 不该让整个请求回 409。
 */
export const assignIdsToFresh = (oldCards, mergedCards) => {
  const oldIds = new Set(
    (oldCards ?? []).map((c) => (c && typeof c === 'object' ? String(c.id ?? '') : '')).filter(Boolean),
  )
  // 号（不是 id）的占用表，贯穿整个合并结果。判定用「号」而不是「id」，
  // 就是这套要治的病根：老逻辑只比 id 字符串，于是 c5 和 t5 各发各的，
  // 谁都不认为自己撞了——可人看到的就是两个 5 号。
  const takenNumbers = usedNumbers(oldCards ?? [])
  const out = []
  const renumbered = []
  const assign = () => {
    const assigned = nextId([...takenNumbers].map((n) => ({ id: 'c' + n })), 'c')
    takenNumbers.add(Number(assigned.slice(1)))
    return assigned
  }
  for (const card of mergedCards) {
    if (!card || typeof card !== 'object') {
      out.push(card)
      continue
    }
    const id = String(card.id ?? '').trim()
    // 旧卡（含刚被合并过的）照旧，不动它的号——哪怕板上本来就有重号。
    // 历史重号该由人决定留哪个，不该被一次普通写板悄悄改掉。
    if (id && oldIds.has(id)) {
      const n = Number((id.match(/^[A-Za-z]*(\d+)$/) ?? [])[1])
      if (Number.isFinite(n)) takenNumbers.add(n)
      out.push(card)
      continue
    }
    if (!id) {
      out.push({ ...card, id: assign() })
      continue
    }
    // 新卡带号：人工起的描述型 id（s1-bridge / example-1）原样留着，
    // 它不占数字号；生成型的号要看号撞没撞，撞了就换。
    if (!isGeneratedId(id)) {
      out.push(card)
      continue
    }
    const n = Number((id.match(/^[A-Za-z]*(\d+)$/) ?? [])[1])
    if (!Number.isFinite(n) || takenNumbers.has(n)) {
      const assigned = assign()
      renumbered.push({ from: id, to: assigned })
      out.push({ ...card, id: assigned, idWas: id })
      continue
    }
    takenNumbers.add(n)
    out.push(card)
  }
  return { cards: out, renumbered }
}
