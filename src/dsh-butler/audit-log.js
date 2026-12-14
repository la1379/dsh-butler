// audit-log.js —— 审计流水的写入口（按年月分文件）。
//
// 现有交接打标那笔流水（index.js 的 appendRelayAudit）长这样：
//   audit/<YYYY-MM>.jsonl，一行一个 JSON，字段 ts / event / reason ...
// 自动批准也走同一个目录、同一种行格式，所以抽到这里，两边不会再写出两种形状。
//
// 只做一件事：追加一行。不读、不改、不轮转。写失败由调用方决定怎么办。

import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

// reason 只留前 200 字：审批原因可能很长（工具参数都塞在里面），
// 审计只需要「为什么批的」这一眼。
export const REASON_LIMIT = 200

/**
 * 审计目录：跟 board.json 同级。
 * 没给 boardPath 就落到当前工作目录下的 audit/。
 */
export function auditDirFor(boardPath) {
  const base = boardPath ? dirname(boardPath) : process.cwd()
  return join(base, 'audit')
}

/**
 * 追加一笔审计。返回写进去的那一行（不带换行），方便调用方/测试核对。
 *
 * record 推荐字段：{ ts, event, toolName, reason, sessionId }
 * options.dir 显式指定目录；不给就 options.boardPath 同级；再不给就用 cwd。
 * 写盘失败会抛出——调用方要自己决定是吞掉还是报错。
 */
export async function appendAutoApprove(record = {}, options = {}) {
  const ts = typeof record.ts === 'string' && record.ts ? record.ts : new Date().toISOString()
  const dir = options.dir || auditDirFor(options.boardPath)
  const reason = typeof record.reason === 'string' ? record.reason.slice(0, REASON_LIMIT) : null
  const line = JSON.stringify({
    ts,
    event: record.event || 'approval_auto_allowed',
    toolName: record.toolName ?? null,
    reason,
    sessionId: record.sessionId ?? null,
  })
  await mkdir(dir, { recursive: true })
  // 文件名只用年月：ts 一定带 T，slice(0, 7) 就是 YYYY-MM。
  await appendFile(join(dir, ts.slice(0, 7) + '.jsonl'), line + '\n', 'utf8')
  return line
}

/** 越界写盘流水的 event 名（固定，查账时按它过滤）。 */
export const OUT_OF_SCOPE_EVENT = 'out_of_scope_write'

/**
 * 追加一笔越界写盘。返回写进去的那一行（不带换行）。
 *
 * record 必须带 { ts, cardId, file }；event 固定为 out_of_scope_write。
 * options 的 dir / boardPath 跟 appendAutoApprove 同一个口径。
 * 写盘失败会抛出——调用方要自己决定是吞掉还是报错。
 */
export async function appendOutOfScopeWrite(record = {}, options = {}) {
  const ts = typeof record.ts === 'string' && record.ts ? record.ts : new Date().toISOString()
  const dir = options.dir || auditDirFor(options.boardPath)
  const line = JSON.stringify({
    ts,
    event: OUT_OF_SCOPE_EVENT,
    cardId: record.cardId ?? null,
    file: record.file ?? null,
  })
  await mkdir(dir, { recursive: true })
  await appendFile(join(dir, ts.slice(0, 7) + '.jsonl'), line + '\n', 'utf8')
  return line
}

// —— 错误事件（c132）——
// 自动批准和越界写盘只记「做了什么」，错误流水记「哪里坏了」：
// 结算失败、派卡失败、写板失败、读板坏 JSON……都往同一份 audit/<YYYY-MM>.jsonl 里追加。
// 字段沿用 ts/event 风格，其余字段固定下来方便查账：where 是失败分支的短名，
// message 是错误原文（过长截断），cardId / sessionId 有就带上。
export const ERROR_EVENT = 'butler_error'

// 错误原文只留前 500 字：堆栈/日志可能很长，审计只需要能认出错的那一句。
export const ERROR_MESSAGE_LIMIT = 500

/**
 * 追加一笔错误审计。返回写进去的那一行（不带换行）。
 *
 * record 推荐字段：{ ts, where, message, cardId?, sessionId? }；
 * event 固定为 butler_error（传了也不改，查账时按它过滤）。
 * options 的 dir / boardPath 跟 appendAutoApprove 同一个口径。
 * 写盘失败会抛出——调用方要自己决定是吞掉还是报错。
 */
export async function appendError(record = {}, options = {}) {
  const ts = typeof record.ts === 'string' && record.ts ? record.ts : new Date().toISOString()
  const dir = options.dir || auditDirFor(options.boardPath)
  const message = typeof record.message === 'string'
    ? record.message.slice(0, ERROR_MESSAGE_LIMIT)
    : record.message == null
      ? null
      : String(record.message).slice(0, ERROR_MESSAGE_LIMIT)
  const line = JSON.stringify({
    ts,
    event: ERROR_EVENT,
    where: record.where ?? null,
    message,
    cardId: record.cardId ?? null,
    sessionId: record.sessionId ?? null,
  })
  await mkdir(dir, { recursive: true })
  await appendFile(join(dir, ts.slice(0, 7) + '.jsonl'), line + '\n', 'utf8')
  return line
}

// 去重缓存：目录 → { day, seen }。seen 是那天已记过的「卡号|文件」组合。
// 必须按天失效（day 变了就整份丢掉重读），且进程重启后靠读盘补齐。
const seenCache = new Map()

const dayKeyOf = (ts) => String(ts).slice(0, 10)

/**
 * 读「今天已经记过哪些 卡+文件」。用来去重：同卡+同文件+同天只记一条。
 *
 * 读的是 ts 所在那个月的流水，收集其中同一天的 { cardId|file } 组合。
 * 文件不存在当空集；某行 JSON 坏了跳过那一行，不整批放弃。
 */
export async function readOutOfScopeSeen(dir, ts) {
  const day = dayKeyOf(ts)
  const cached = seenCache.get(dir)
  if (cached && cached.day === day) return new Set(cached.seen)
  let text = ''
  try {
    text = await readFile(join(dir, day.slice(0, 7) + '.jsonl'), 'utf8')
  } catch {
    return new Set()
  }
  const seen = new Set()
  for (const line of text.split('\n')) {
    if (!line) continue
    let rec
    try { rec = JSON.parse(line) } catch { continue }
    if (rec.event !== OUT_OF_SCOPE_EVENT || dayKeyOf(rec.ts) !== day) continue
    seen.add(rec.cardId + '|' + rec.file)
  }
  seenCache.set(dir, { day, seen })
  return new Set(seen)
}

/** 组合键：卡号 + 文件。两个都原样拼，不规范化路径。 */
const pairKeyOf = (cardId, file) => String(cardId) + '|' + String(file)

/**
 * 去重追加：同卡+同文件+同一天已经记过就不再记。返回 { line, appended }。
 * appended=false 表示今天这条已经记过了（line 为 null）。
 *
 * 判重靠 readOutOfScopeSeen（内存缓存按天失效 + 重启后读盘补齐）；
 * 记成功后当场把这一组加进缓存，同一轮里再来同一条也不会重复读盘。
 */
export async function appendOutOfScopeWriteOnce(record = {}, options = {}) {
  const ts = typeof record.ts === 'string' && record.ts ? record.ts : new Date().toISOString()
  const dir = options.dir || auditDirFor(options.boardPath)
  const key = pairKeyOf(record.cardId, record.file)
  const seen = await readOutOfScopeSeen(dir, ts)
  if (seen.has(key)) return { line: null, appended: false }
  const line = await appendOutOfScopeWrite({ ts, cardId: record.cardId, file: record.file }, { dir })
  const cached = seenCache.get(dir)
  if (cached && cached.day === dayKeyOf(ts)) cached.seen.add(key)
  return { line, appended: true }
}
