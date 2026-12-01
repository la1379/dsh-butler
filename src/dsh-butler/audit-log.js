// audit-log.js —— 审计流水的写入口（按年月分文件）。
//
// 现有交接打标那笔流水（index.js 的 appendRelayAudit）长这样：
//   audit/<YYYY-MM>.jsonl，一行一个 JSON，字段 ts / event / reason ...
// 自动批准也走同一个目录、同一种行格式，所以抽到这里，两边不会再写出两种形状。
//
// 只做一件事：追加一行。不读、不改、不轮转。写失败由调用方决定怎么办。

import { appendFile, mkdir } from 'node:fs/promises'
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
