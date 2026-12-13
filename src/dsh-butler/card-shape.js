// 卡字段与状态口径（c118 从 index.js 的 apply 里整块搬出来，逐字未改）。
// 都是常量与纯函数，不碰 ctx、不碰闭包——搬出来只为让 apply 小一点。

// 排法照宿主的：先 order，再 id。order 缺省或非数字的排最后——
// 面板下拉的顺序只影响好看，真正要紧的是「有哪几个」，所以不为此报错。
export const presetOrderKey = (item) => {
  const order = Number(item?.order)
  return Number.isFinite(order) ? order : Number.POSITIVE_INFINITY
}
// 卡上由系统写入、面板编辑条从来不碰的生命周期字段。前端发回来的卡缺这些字段，
// 只可能是它手里的快照本来就没有（前端 bug / 老版本前端 / 手搓的请求），
// 不是「要清掉」，所以缺了就沿用旧值。
// 唯一硬还原的是 sessionId：抹掉它等于把派出去的活悄悄降级成台账卡，
// 那正是验收闸要防的那件事，显式给空也不接受。
export const HARD_KEEP_CARD_FIELDS = ['sessionId']

/**
 * 能归档的状态白名单：只有 done。
 *
 * 归档的语义是「这活干完了，记录留着，但别占着主看板」。所以只放行终态。
 * 参考设计 kira905/dsh-task-board-local 放的是 done/failed，我们板子上没有 failed，
 * 最接近的是 blocked——**故意不放行**：blocked 不是终态，它是「卡住了，要人来看」的报警，
 * 归档它等于把报警关掉，而看板上最该被看见的就是那几张。真要清掉一张没救的卡，
 * 那是删除的活（走 replaceCards 整表替换），不是归档。
 * review 同理：还没结账的活不能自己藏起来。
 */
export const ARCHIVABLE_STATUSES = ['done']
// 报错文案用的中文状态名。前端有 STATUS_LABEL，后端只在这句错误里用得上，不必共享。
export const CARD_STATUS_LABEL = { done: '已收', doing: '在做', todo: '未开', blocked: '卡住', review: '待验收' }
// state() 现算出来的派生字段，从来不进 board.json。万一历史板被写脏过带上了，
// 也不能靠「缺失即保留」把它一直续命下去。
export const DERIVED_CARD_FIELDS = ['session']
export const hasField = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key)
/**
 * 合法权限档，只有这三个（宿主侧只认这些 preset 名）。
 * 卡上写别的值就是错，不静默忽略——静默忽略会让卡作者以为权限设上了。
 */
export const PERMISSION_PRESETS = ['read-only', 'workspace-write', 'danger-full-access']
