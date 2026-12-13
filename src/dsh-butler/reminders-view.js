// 巡卡提醒的解析与文案（c118 从 index.js 的 apply 里整块搬出来，逐字未改）。
// 只做「标题 → 卡」和「错误码 → 中文」这两件事，真正的宿主调用留在 apply 里。

import {
  readBoardOrBlank,
  PATROL_TITLE_PREFIX,
  PATROL_MIN_SELECTOR_SECONDS,
} from './index.js'

/**
 * 把宿主的一条提醒 record 摊成面板/CLI 能用的形状（c104）。
 *
 * 为什么要单独摊一层，而不是把 record 原样吐出去：宿主的 record 是它的内部结构
 * （驼峰 everySeconds、branded 的 id、还有 prompt 全文），面板只需要「哪条 / 多久一次 /
 * 下次什么时候 / 对应哪张卡」。原样吐出去，面板就得懂宿主的字段名，
 * 宿主改一个字段面板全瞎。
 *
 * 对应哪张卡是**按标题认的**，不是按 id 存的：提醒是结算轮按标题前缀建的
 * （`巡卡 · c1、c2`），标题里点的是卡 id。所以这里把前缀后面那段按 `、` 拆开，
 * 逐个去 board.cards 里找 id 或 title 对得上的。认不出就给 null——
 * 卡可能已经被删了，那不是错，只是连不过去。
 */
export const reminderCardOf = (title, cards) => {
  const raw = String(title ?? '')
  if (!raw.startsWith(PATROL_TITLE_PREFIX)) return { cardId: null, patrol: false }
  const list = Array.isArray(cards) ? cards : []
  const tokens = raw.slice(PATROL_TITLE_PREFIX.length).split('、').map((item) => item.trim()).filter(Boolean)
  for (const token of tokens) {
    const hit = list.find((card) => card
      && typeof card === 'object'
      && (String(card.id ?? '') === token || String(card.title ?? '') === token))
    if (hit) return { cardId: String(hit.id ?? ''), patrol: true, cardTitle: String(hit.title ?? '') }
  }
  return { cardId: null, patrol: true }
}

// 管家会话名下的提醒从哪来：只认 board.butler.sessionId，**不碰 catalog()**——
// 那个是全机器所有会话的任务清单（c104 卡里明确不做全宿主任务管理）。
export const reminderSessionOf = async (boardPath) => {
  const loaded = await readBoardOrBlank(boardPath)
  const cards = Array.isArray(loaded.board?.cards) ? loaded.board.cards : []
  return {
    sessionId: String(loaded.board?.butler?.sessionId ?? ''),
    cards,
    missing: loaded.missing === true,
  }
}

// update 的失败码 → 人话。宿主给的是机器码，面板/CLI 直接吐码等于让用户猜。
export const reminderUpdateError = (code) => {
  switch (String(code ?? '')) {
    case 'schedule_not_found': return '这条提醒已经不在了（宿主会在会话停止时把它删掉）'
    case 'schedule_ended': return '这条提醒已经结束了，改不了'
    case 'schedule_conflict': return '这条提醒刚被别人改过，刷新页面看一眼再改'
    case 'frequency_too_high': return '间隔太短，宿主要求至少 ' + PATROL_MIN_SELECTOR_SECONDS + ' 秒'
    case 'invalid_rule': return '宿主不认这条规则（可能这条记录本身坏了）'
    case 'subagent_session': return '这个会话是子会话，宿主不接提醒'
    default: return '宿主没改成功' + (code ? '：' + code : '')
  }
}
