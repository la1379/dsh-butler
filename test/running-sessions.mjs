// 「在跑 N」到底数谁（2026-12-12 改口径）。
//
// 背景：面板写「在跑 2」、实际 3 个会话活着。老口径是数**卡**（status === 'doing' 且有会话），
// 但工人自己会 `move <卡> review`，推完还会接着收尾几分钟（c109：19:55:40 推 review，
// 19:58:36 才 turn/end）。这三分钟里卡是 review、会话还活着，按状态数就漏一个。
//
// 新口径数**会话**：collectRunningSessions() 拿卡 + collectSessions() 的扫描结果，
// 解会话日志尾巴判「此刻是不是真在跑」。为了不给面板那 10 秒一次的轮询加负担，
// 它有两把筛子（先便宜后贵）：
//   1. 只有 doing / review 的卡可能是候选
//   2. 会话日志 mtime 超过 SETTLE_STALE_MS（30 分钟）的直接跳过，连尾巴都不读
//
// 这一套验三件事：
//   ① 口径对不对（review 里真在跑的算，done/todo/归档/没会话的不算）
//   ② 两把筛子真的省了活（用 read 计数证明，而不是「看起来快了」）
//   ③ 省了多少是**可复现的数字**（末尾那段 bench，量 ms 和字节）
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import zlib from 'node:zlib'
import { collectRunningSessions } from '../src/dsh-butler/index.js'
import { checkRealBoardUnchanged, loadRealBoard } from './_lib/real-board.mjs'

const failures = []
const check = (label, ok, extra = '') => {
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + (extra ? '  ' + extra : ''))
  if (!ok) failures.push(label)
}

const REAL_BOARD = loadRealBoard()
const STALE_MS = 30 * 60 * 1000
const BASE_TIME = 1792828504889

/** 多帧 zstd 拼接（跟真日志同形状，顺便盯住「必须按魔数切帧」那个坑） */
function makeLog(records, { frames = 4 } = {}) {
  const lines = records.map((record) => JSON.stringify(record))
  const chunks = []
  const per = Math.max(1, Math.ceil(lines.length / frames))
  for (let i = 0; i < lines.length; i += per) {
    chunks.push(zlib.zstdCompressSync(Buffer.from(lines.slice(i, i + per).join('\n') + '\n', 'utf8')))
  }
  return Buffer.concat(chunks)
}

/**
 * 一条会话日志。
 * @param {'running'|'completed'} kind running = 最后一条 turn/start（还在跑）；
 *        completed = 最后一条 turn/end completed（这一轮结束了）
 */
function sessionLog(kind, { filler = 0 } = {}) {
  const records = [{ type: 'session', seq: 0, data: { origin: 'main' } }]
  for (let i = 0; i < filler; i += 1) {
    records.push({ type: 'step/start', seq: 10 + i, time: BASE_TIME + i, data: { step: i + 1 } })
  }
  records.push({ type: 'turn/start', seq: 900000, time: BASE_TIME, data: { turn: 1 } })
  if (kind === 'completed') {
    records.push({ type: 'turn/end', seq: 900001, time: BASE_TIME + 1000, data: { turn: 1, reason: { kind: 'completed' } } })
  }
  return makeLog(records)
}

/** 造一个临时 sessions 根目录，返回 {root, put, cleanup} */
function makeSessionsRoot() {
  const root = mkdtempSync(join(tmpdir(), 'butler-running-'))
  return {
    root,
    /**
     * 往某个 session id 里写一条日志，返回 collectSessions 形状的那一项。
     * ageMs > 0 时把 mtime 往回拨（模拟「早就没动静了」）。
     */
    put(id, bytes, { ageMs = 0, nowMs = Date.now() } = {}) {
      const dir = join(root, id)
      mkdirSync(dir, { recursive: true })
      const file = join(dir, 'session.v4.jsonl.zstd')
      writeFileSync(file, bytes)
      const mtime = nowMs - ageMs
      if (ageMs > 0) utimesSync(file, new Date(mtime), new Date(mtime))
      return { id, bytes: bytes.length, mtime, file }
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

// ————————————————————————————————————————————————
// 一、口径：谁算「在跑」
// ————————————————————————————————————————————————
// 一张板，把每种状态都摆一个：
//   a 在做 + 日志还在跑        → 算（老口径也算）
//   b 待验收 + 日志还在跑      → **算**（这就是这次修的东西：老口径会漏掉它）
//   c 已收 + 日志还在跑        → 不算（活已经结了，会话是残留）
//   d 卡住 + 日志还在跑        → 不算（警报到人了，不该混进在跑数）
//   e 未开 + 日志还在跑        → 不算
//   f 归档的在做 + 日志还在跑  → 不算（连看板主列都不在）
//   g 待验收 + 日志 2 小时没动 → 不算，而且**连尾巴都不该读**（第二把筛子）
//   h 在做 + 日志最后一条是 turn/end → 不算（跑完了，卡还没结算）
//   i 在做 + 会话目录里压根没有它 → 不算
//   j 在做 + 没有 sessionId    → 连候选都不是
//   k 在做 + 有 sessionId 但会话没有日志文件 → 不算（file 为空）
const box = makeSessionsRoot()
const NOW = Date.now()
const LIVE = sessionLog('running')
const sessions = [
  box.put('session-a', LIVE, { nowMs: NOW }),
  box.put('session-b', LIVE, { nowMs: NOW }),
  box.put('session-c', LIVE, { nowMs: NOW }),
  box.put('session-d', LIVE, { nowMs: NOW }),
  box.put('session-e', LIVE, { nowMs: NOW }),
  box.put('session-f', LIVE, { nowMs: NOW }),
  box.put('session-g', LIVE, { nowMs: NOW, ageMs: 2 * 60 * 60 * 1000 }),
  box.put('session-h', sessionLog('completed'), { nowMs: NOW }),
  box.put('session-k', LIVE, { nowMs: NOW }),
]
// k 的日志文件删掉，只留目录 → collectSessions 会给出 file: ''
const emptyDir = join(box.root, 'session-k')
rmSync(join(emptyDir, 'session.v4.jsonl.zstd'))
const sessionsWithK = sessions.map((item) => (item.id === 'session-k' ? { ...item, file: '', bytes: 0 } : item))

const BOARD = [
  { id: 'a', title: '在做的活', status: 'doing', sessionId: 'session-a' },
  { id: 'b', title: '推了 review 还在收尾的活', status: 'review', sessionId: 'session-b' },
  { id: 'c', title: '已经收了的活', status: 'done', sessionId: 'session-c' },
  { id: 'd', title: '卡住要人看的活', status: 'blocked', sessionId: 'session-d' },
  { id: 'e', title: '还没开的活', status: 'todo', sessionId: 'session-e' },
  { id: 'f', title: '归档掉的活', status: 'doing', archivedAt: '2026-10-01T00:00:00.000Z', sessionId: 'session-f' },
  { id: 'g', title: '两小时没动静的活', status: 'review', sessionId: 'session-g' },
  { id: 'h', title: '跑完了还没结算的活', status: 'doing', sessionId: 'session-h' },
  { id: 'i', title: '会话目录里没有它的活', status: 'doing', sessionId: 'session-i' },
  { id: 'j', title: '没派过的账本卡', status: 'doing' },
  { id: 'k', title: '有会话目录但没日志的活', status: 'doing', sessionId: 'session-k' },
]

const got = await collectRunningSessions(BOARD, sessionsWithK, { nowMs: NOW, staleMs: STALE_MS })
check('口径：只在跑的两张算进来（a 在做 + b 待验收还在收尾）',
  got.sessions.length === 2 && got.sessions.includes('session-a') && got.sessions.includes('session-b'),
  JSON.stringify(got))
check('口径：待验收但会话真在跑的**要算**（这正是老口径漏掉的那个，c109 现场）',
  got.sessions.includes('session-b'), JSON.stringify(got.sessions))
check('口径：已收 / 卡住 / 未开 都不算（活停了，会话是残留）',
  !got.sessions.includes('session-c') && !got.sessions.includes('session-d') && !got.sessions.includes('session-e'),
  JSON.stringify(got.sessions))
check('口径：归档卡不算（它连看板主列都不在）', !got.sessions.includes('session-f'), JSON.stringify(got.sessions))
check('口径：日志久不动的 review 卡不算（静默超时后它就是死的）',
  !got.sessions.includes('session-g'), JSON.stringify(got.sessions))
check('口径：跑完（turn/end）的卡不算，卡没结算也只是错位',
  !got.sessions.includes('session-h'), JSON.stringify(got.sessions))
check('口径：会话目录里没有的、没有日志文件的、没有 sessionId 的都不算',
  !got.sessions.includes('session-i') && !got.sessions.includes('session-k'),
  JSON.stringify(got.sessions))
check('口径：source 是 verdict（真判了会话，不是退回按状态数）', got.source === 'verdict', got.source)
// 候选 = doing/review + 有 sessionId + 没归档 = a b g h i k（6 个），c/d/e 状态不对、f 归档、j 没会话。
check('筛子一：候选只留 doing/review 且有会话的（6 个：a b g h i k）', got.candidates === 6, String(got.candidates))
// 真读的 = a b h（i 目录不存在、k 没日志文件、g 被 mtime 筛掉）。
check('筛子二：mtime 太老的 g 连尾巴都没读（read = 3，不是 4）', got.read === 3, String(got.read))

// 筛子二的反向验证：把 mtime 这道关掉，g 也要被读——证明 read 少的那一个真的是它省下的。
const noMtime = await collectRunningSessions(BOARD, sessionsWithK, { nowMs: NOW, staleMs: STALE_MS, skipStaleMtime: false })
check('筛子二反向：关掉 mtime 筛选后 g 也被读（read 4 > 3），说明省的那次就是它',
  noMtime.read === 4, JSON.stringify({ on: got.read, off: noMtime.read }))
check('筛子二反向：关掉 mtime 后 g 因为静默超时仍然不算在跑（读它也不会数错）',
  !noMtime.sessions.includes('session-g'), JSON.stringify(noMtime.sessions))

// 筛子一的反向验证：状态不筛时，候选会多出 c/d/e（f 归档，跟状态无关，仍然不算）。
// 这一步同时说明筛子一不只是省时间——它还是**语义闸门**：
// done/blocked/todo 的卡就算会话还活着（收尾残留），也不该被数成「在跑」。
const noStatus = await collectRunningSessions(BOARD, sessionsWithK, { nowMs: NOW, staleMs: STALE_MS, statuses: null })
check('筛子一反向：状态不筛时候选多出 c/d/e（9 个 vs 6 个；f 是归档，跟状态无关照样不算）',
  noStatus.candidates === 9 && got.candidates === 6,
  JSON.stringify({ on: got.candidates, off: noStatus.candidates }))
check('筛子一反向：状态不筛会把已收/卡住/未开的会话也数进来（a b c d e 共 5 个）——'
  + '所以这道筛子不只是省时间，它决定「谁算在跑」',
  noStatus.sessions.length === 5 && noStatus.sessions.includes('session-c') && noStatus.sessions.includes('session-d'),
  JSON.stringify({ on: got.sessions, off: noStatus.sessions }))

// ————————————————————————————————————————————————
// 二、退化路径：判不了的时候怎么办
// ————————————————————————————————————————————————
// 板上全是候选，但会话清单一个都对不上（宿主没给 sessions / 目录读不到）。
// 这时不能静默归零（0 会被读成「插件坏了」），退回老口径并明说 source。
const lonely = await collectRunningSessions(
  [{ id: 'a', status: 'doing', sessionId: 'session-x1' }, { id: 'b', status: 'review', sessionId: 'session-x2' }],
  [],
  { nowMs: NOW },
)
check('退化：会话一个都对不上时退回老口径（只数 doing），source = status',
  lonely.source === 'status' && lonely.sessions.length === 1 && lonely.sessions[0] === 'session-x1',
  JSON.stringify(lonely))

// 候选为空（板上没人在做/待验收）：直接回空数组，不碰盘。
const idle = await collectRunningSessions(
  [{ id: 'a', status: 'done', sessionId: 'session-a' }, { id: 'b', status: 'todo' }],
  sessionsWithK,
  { nowMs: NOW },
)
check('退化：没有候选时回空数组、一个日志都不读、source 仍是 verdict（判过了，就是没人跑）',
  idle.sessions.length === 0 && idle.candidates === 0 && idle.read === 0 && idle.source === 'verdict',
  JSON.stringify(idle))

// 空板 / 脏入参：不能抛。
for (const [label, cards, list] of [
  ['空板', [], []],
  ['null 卡列表', null, null],
  ['卡里混了 null', [null, { id: 'a', status: 'doing' }], sessionsWithK],
]) {
  let threw = false
  let result = null
  try {
    result = await collectRunningSessions(cards, list, { nowMs: NOW })
  } catch (error) {
    threw = true
    console.log('  抛了：' + String(error))
  }
  check('健壮：' + label + '不抛、回空数组', !threw && Array.isArray(result?.sessions) && result.sessions.length === 0,
    JSON.stringify(result))
}

// 会话 id 两种写法都要认：卡上是 session-<uuid>，目录名是裸 uuid（反过来也见过）。
const MIXED_ROOT = box.root
const mixedCards = [
  { id: 'p', status: 'doing', sessionId: 'session-a' },   // 卡带前缀，目录不带
  { id: 'q', status: 'doing', sessionId: 'b' },           // 卡不带，目录写 session-b
]
const mixedSessions = [
  { id: 'a', file: join(MIXED_ROOT, 'session-a', 'session.v4.jsonl.zstd'), mtime: NOW },
  { id: 'b', file: join(MIXED_ROOT, 'session-b', 'session.v4.jsonl.zstd'), mtime: NOW },
]
const mixed = await collectRunningSessions(mixedCards, mixedSessions, { nowMs: NOW })
check('归一化：卡上写成 session-a / 目录写成 b，两种都对得上',
  mixed.sessions.length === 2, JSON.stringify(mixed))

// 同一张卡重复出现（脏数据）只算一次。
const dup = await collectRunningSessions(
  [{ id: 'a', status: 'doing', sessionId: 'session-a' }, { id: 'a2', status: 'review', sessionId: 'session-a' }],
  sessionsWithK,
  { nowMs: NOW },
)
check('去重：同一个会话被两张卡指着也只算一个工人', dup.sessions.length === 1, JSON.stringify(dup))

box.cleanup()

// ————————————————————————————————————————————————
// 三、为什么要筛：把代价量出来（用户要的那个数字）
// ————————————————————————————————————————————————
// 形状照用户在自己板上量的：41 张卡、其中 23 张带 sessionId、会话日志合计约 9.9 MB。
// 真板里 doing/review 只有 1 张，这里也照这个比例造（1 张在做 + 22 张已收）。
//
// 量三组：
//   A. 不筛（等价于「对板上所有带 sessionId 的卡都判一遍」）→ 23 次解压
//   C. 只按状态筛（mtime 不筛）→ 也是 1 次，但证明不了第二把筛子的价值，
//      所以 C 组特意让「状态筛不掉的那些」保持 mtime 很旧，看 read 数差在哪
//   B. 两把筛子都上（正常路径）→ 1 次解压
const bench = makeSessionsRoot()
const PER_SESSION_LINES = 11_000   // 每行 32 字节随机数（不可压），压缩后 ≈ 430 KB，×23 ≈ 9.9 MB
const padded = (() => {
  const head = [{ type: 'session', seq: 0, data: { origin: 'main' } }]
  // 一次性取够随机字节再切片：11000 次 randomBytes 太慢，而且没必要。
  const noise = randomBytes(PER_SESSION_LINES * 32)
  for (let i = 0; i < PER_SESSION_LINES; i += 1) {
    head.push({
      type: 'step/start',
      seq: 10 + i,
      time: BASE_TIME + i,
      data: { step: i + 1, note: noise.subarray(i * 32, (i + 1) * 32).toString('hex') },
    })
  }
  head.push({ type: 'turn/start', seq: 900000, time: BASE_TIME, data: { turn: 1 } })
  return makeLog(head, { frames: 8 })
})()
const benchSessions = []
const benchCards = []
for (let i = 0; i < 23; i += 1) {
  const id = 'session-bench' + String(i).padStart(2, '0')
  // 22 张已收的日志都调成「一小时没动」——它们状态筛掉了，不参与；mtime 也很旧。
  benchSessions.push(bench.put(id, padded, {
    nowMs: NOW,
    ageMs: i === 0 ? 0 : 60 * 60 * 1000,
  }))
  benchCards.push({
    id: 'b' + i,
    status: i === 0 ? 'doing' : 'done',
    sessionId: id,
  })
}
// 再补 18 张没会话的账本卡，凑到 41 张（跟用户板同规模）。
for (let i = 0; i < 18; i += 1) benchCards.push({ id: 'n' + i, status: 'todo' })

const totalBytes = benchSessions.reduce((sum, item) => sum + (item.bytes || 0), 0)
const perSessionBytes = totalBytes / benchSessions.length
const mb = (totalBytes / 1024 / 1024).toFixed(1)
const ms = (t0) => Math.round((performance.now() - t0) * 10) / 10

async function once(options) {
  const t0 = performance.now()
  const out = await collectRunningSessions(benchCards, benchSessions, { nowMs: NOW, ...options })
  return { ms: ms(t0), out }
}

// 先热一次（第一轮要建 zstd 解压器的内部缓存，不热会把固定开销算进 A 组）
await once({ statuses: null, skipStaleMtime: false })

const a = await once({ statuses: null, skipStaleMtime: false })
const b = await once({})
const c = await once({ skipStaleMtime: false })
bench.cleanup()

// A 组真读进去的字节：23 × 每张的量。这是「不筛要付的账」，比 ms 更稳（不受机器负载影响）。
const aBytes = a.out.read * perSessionBytes
const aMb = (aBytes / 1024 / 1024).toFixed(1)

console.log('')
console.log('  bench：41 张卡 / 23 张有会话 / 日志合计 ' + mb + ' MB（每张 ' + Math.round(perSessionBytes / 1024) + ' KB）')
console.log('    A 全判（不筛状态、不筛 mtime）   read=' + a.out.read + '   读进 ' + aMb + ' MB   ' + a.ms + ' ms')
console.log('    C 只筛状态（mtime 不筛）         read=' + c.out.read + '  ' + c.ms + ' ms')
console.log('    B 两把筛子都上（正常路径）        read=' + b.out.read + '  ' + b.ms + ' ms')
console.log('')
check('bench：不筛的那一轮真的读了 23 张（不是空转）', a.out.read === 23, String(a.out.read))
check('bench：正常路径只读 1 张（doing 那张）', b.out.read === 1, String(b.out.read))
// 用字节数当判据而不是绝对 ms：字节数是这台机器上可复现的，ms 会随负载飘。
check('bench：全判要读进 ' + aMb + ' MB（用户实测 9.9 MB、单轮 380~460 ms，同一量级）',
  aBytes >= 8 * 1024 * 1024, aMb + ' MB')
check('bench：正常路径只读约 ' + Math.round(perSessionBytes / 1024) + ' KB（1/23）',
  b.out.read * perSessionBytes <= perSessionBytes * 1.5, String(b.out.read))
check('bench：正常路径比全判快（' + b.ms + ' ms vs ' + a.ms + ' ms）——面板每 10 秒轮询一次，这个差会一直挂着',
  b.ms < a.ms, JSON.stringify({ all: a.ms, filtered: b.ms }))

// ————————————————————————————————————————————————
// 四、收尾：真实 board 一个字节没动
// ————————————————————————————————————————————————
checkRealBoardUnchanged(REAL_BOARD, check)

console.log(failures.length ? `\n${failures.length} 项失败` : '\n全绿')
process.exitCode = failures.length ? 1 : 0
