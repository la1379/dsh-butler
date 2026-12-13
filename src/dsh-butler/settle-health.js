// —— 结算健康度（settle-health，2026-12-12）——
// 定时结算每 60 秒一轮，以前失败只由 `catch { }` 吞掉，板子锁住或 workspace.json 读坏时
// 会连续几小时什么都不做、面板上看不出任何异常。这里只做「记账」，不读盘、不写盘、不抛错：
// 状态就是三个字段，纯数据，可在内存里随便拷。
//
// consecutiveFailures 连续失败轮数（成功一轮清零）
// lastError           最后一轮的失败文本
// recent              最近 5 次失败，新的在最后，超了从头挤掉

const RECENT_LIMIT = 5

// 失败原因缺失/不是字符串时的占位。别写空串：面板上要能一眼看出「有失败，但拿不到原因」。
const FALLBACK_MESSAGE = '结算失败（原因未知）'

const asMessage = (value) => {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed ? trimmed : FALLBACK_MESSAGE
  }
  if (value instanceof Error) {
    const trimmed = String(value.message ?? '').trim()
    return trimmed ? trimmed : FALLBACK_MESSAGE
  }
  if (value === null || value === undefined) return FALLBACK_MESSAGE
  const text = String(value).trim()
  return text ? text : FALLBACK_MESSAGE
}

const asBoards = (value) => {
  if (!Array.isArray(value)) return []
  return value.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim())
}

/**
 * 初始状态。三个字段都是空值，别用 undefined 占位——面板直接 JSON 出去。 */
export function createSettleHealth() {
  return { consecutiveFailures: 0, lastError: null, recent: [] }
}

/**
 * 记一次失败，返回新状态，不改入参（面板每 10 秒轮询一次，靠这层不可变让快照一致）。 */
export function recordSettleFailure(state, { ts, message, boards } = {}) {
  const base = state && typeof state === 'object' ? state : createSettleHealth()
  const entry = {
    ts: Number.isFinite(ts) ? ts : Date.now(),
    message: asMessage(message),
    boards: asBoards(boards),
  }
  const prevRecent = Array.isArray(base.recent) ? base.recent : []
  const nextRecent = prevRecent.concat([entry])
  const trimmedRecent = nextRecent.length > RECENT_LIMIT ? nextRecent.slice(nextRecent.length - RECENT_LIMIT) : nextRecent
  const consecutiveFailures = Number.isFinite(base.consecutiveFailures) ? base.consecutiveFailures : 0
  return {
    consecutiveFailures: consecutiveFailures + 1,
    lastError: entry.message,
    recent: trimmedRecent,
  }
}

/**
 * 成功一轮：计数归零，但 lastError / recent 留着——历史不该因为后来成功了就消失，
 * 面板上「刚才红过、现在好了」比「一片空白」有用。 */
export function recordSettleSuccess(state) {
  const base = state && typeof state === 'object' ? state : createSettleHealth()
  return {
    consecutiveFailures: 0,
    lastError: typeof base.lastError === 'string' ? base.lastError : null,
    recent: Array.isArray(base.recent) ? base.recent.slice() : [],
  }
}
