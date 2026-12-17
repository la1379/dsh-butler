import { spawn as spawnProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { appendFile, mkdir, open, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'
import { appendAutoApprove, appendError, appendOutOfScopeWriteOnce } from './audit-log.js'
import { withFileLock } from './board-lock.js'
import { isGeneratedId, nextId, usedNumbers } from './card-ids.js'
import { resolveDataDir } from './data-dir.js'
import { createSettleHealth, recordSettleFailure, recordSettleSuccess } from './settle-health.js'
import { ARCHIVABLE_STATUSES, CARD_STATUS_LABEL, DERIVED_CARD_FIELDS, HARD_KEEP_CARD_FIELDS, PERMISSION_PRESETS, hasField, presetOrderKey } from './card-shape.js'
import { isLoopback, localHostOk, requestToken } from './http-guards.js'
import { workerFallbackBody, scopeBlockOf, skillsBlockOf, plainPrompt, tidyPlain } from './worker-text.js'
import { reminderCardOf, reminderSessionOf, reminderUpdateError } from './reminders-view.js'
import { assignIdsToFresh } from './card-ids-fresh.js'
import { defaultConfig } from './config-shape.js'
import { BOOTWORD_FILE, WORKER_RULES_FILE, WORKER_RULES_LOCAL_FILE, CLI_PLACEHOLDER, bundledCliPath, expandCliPlaceholder } from './bootword-consts.js'
import { AUTO_APPROVE_ESCALATE, AUTO_APPROVE_TEST, AUTO_APPROVE_VETO } from './approve-patterns.js'
import { staticFiles } from './static-files.js'

// 三者本来就可以不同：cordis.patch.yml 里 insert.name 是包名（宿主拿去解析模块），
// insert.id 是补丁里的标签，这里导出的 name 是插件运行期身份。同机 dsh-see-screen
// 就是包名 dsh-see-screen / patch id: see-screen / 导出 name = 'see-screen'。
// 2026-12-03 曾只改包名（→ dsh-butler-board），另外两个保持不动；
// 2026-12-07 包名统一回 dsh-butler，三者现在同值，但语义仍不同，将来可各自变动。
export const name = 'dsh-butler'
// sessionController 故意不写进这里：inject 是强依赖，宿主没这个服务的话整个插件都起不来，
// 而面板（state/board/titles/panel）根本不需要它。改成 apply 里用 ctx.inject 软订阅，
// 宿主有就拿到手，没有就只是派卡/改名这两条路报「不可用」，插件照常起。
export const inject = ['webServer', 'connection']

const ROUTE = '/butler/api'
export const HERE = dirname(fileURLToPath(import.meta.url))
// 压缩次数不需要秒级新鲜度，60 秒一次够用，避免每轮轮询重解日志。
const COMPACTION_TTL_MS = 60_000

// —— 执行结算（t32）——
// 会话跑完要在会话日志里留一条 turn/end，卡据此从「在做」推到「待验收」。
// 结算不是实时需求（等人来看的活），60 秒一轮足够，别去挤 state 的响应时间。
export const SETTLE_INTERVAL_MS = 60_000
// 一轮最多结算多少张卡 / 多少块板：卡多的时候不能把整轮拉成几十秒。
const SETTLE_MAX_CARDS = 20
const SETTLE_MAX_BOARDS = 20
// 只读日志尾部这么多字节。turn/end 是最后写的，尾部一定够；读到的是「最近几轮」，
// 正好也是判断「最后有没有配对 turn/end」要的那一段。
const SETTLE_TAIL_BYTES = 512 * 1024
// 日志多久没动就认作断了。实测 952 个真实轮次里，一轮之内的最长静默是 9 分 19 秒
// （等一个慢工具回话），所以 30 分钟留了三倍余量，正常跑着的会话不会被误判成中断。
export const SETTLE_STALE_MS = 30 * 60 * 1000
// —— 三档判活 ——
// 刚派出去的会话不能被判死：派卡到会话落盘、起第一个 turn 之间有一段窗口，
// 这段时间里日志文件可能还不存在、或者刚建好还是空的，任何「没活动」的判定都是假的。
const SESSION_START_GRACE_MS = 30_000
// 待结算的卡在「会话已经不在跑」之后还要静默多久才算超时。
// 跟 SETTLE_STALE_MS（30 分钟兜底上限）不是一回事：那个是「多久没动就认作断了」，
// 这个是「已经确认它不在了，再等多久就收摊」，所以更短。
const STALE_PENDING_SETTLE_MS = 10 * 60_000
// 结算那把锁的超时。结算在锁里要读最多 SETTLE_MAX_CARDS 张卡的会话日志（每张最多读
// 512KB 尾巴），默认 10 秒不够；超时会让整轮结算白跑（settleRound 吞错，看着像「没结算」）。
// 60 秒够 20 张卡慢慢读，又不至于真出问题时要人等太久。
const SETTLE_LOCK_TIMEOUT_MS = 60_000
// turn/end 的 reason.kind → 卡该去的状态。
// 实测（全机 4272 条 turn/end）只有下面五种：
//   completed 4084 / error 89 / aborted 72 / interrupted 26 / blocked 1
// 前四种是任务卡里定的口径（completed → review，其余 → todo 可重派）。
// 第五种 blocked 是实测多出来的（seq 929 那一条）：这一轮是被卡住的（等审批/等人回话），
// 会话已经不在跑，但也不是「干完了」，更不是「报错」。板上本来就有 blocked 这个档位，
// 语义一模一样（「卡住了，要人来看」的报警，不是终态），所以直接落到 blocked，
// 比让它永远停在 doing、用户根本不知道要来看，强得多。
// 表里没有的 kind（宿主以后又加了新值）一律不结算——认不出就不猜。
const SETTLE_KIND_STATUS = {
  completed: 'review',
  error: 'todo',
  aborted: 'todo',
  interrupted: 'todo',
  blocked: 'blocked',
}

// —— 定时巡卡（2026-12-07）——
// 开机词第 9 条写着「派完卡 20 分钟看第一次、之后每半小时扫一眼」，但那只是一句话：
// 这一轮聊完模型就不存在了，等下一句用户消息进来才醒，所以纯对话里没人执行得下去。
// 现在落到插件执行层：结算轮顺带确认管家会话名下有没有巡卡提醒，没有就建一条。
//
// 每半小时跟开机词对齐；设 0 = 整机关掉（调试或不想被打断时用）。
export const PATROL_INTERVAL_MS = 30 * 60 * 1000
// 认领只认这个前缀：删的时候只删自己建的，用户自己建的提醒绝不连带删。
export const PATROL_TITLE_PREFIX = '巡卡 · '
// 宿主的 every/after selector 有下限 60 秒，低于会被拒。这里先夹一道，
// 免得把 patrolIntervalMs 配成 30 秒的人得到「建提醒失败」而不是「按 60 秒跑」。
export const PATROL_MIN_SELECTOR_SECONDS = 60

/**
 * 宿主的 HTTP 端口。每次重启都变，只能从 $DSH_WEB_URL 读，不能写死。
 * 读不到（没设 / 不是合法 URL）返回空串，由调用方在文案里说清要手动传 --port。
 */
const dshWebPort = () => {
  const raw = String(process.env.DSH_WEB_URL ?? '').trim()
  if (!raw) return ''
  try {
    const url = new URL(raw)
    if (url.port) return url.port
    return url.protocol === 'https:' ? '443' : '80'
  } catch {
    return ''
  }
}

// 执行历史（t15）：一张卡可能被派不止一次（修完一轮再派一轮），可 card.sessionId
// 只留最后一次，前面几轮是哪个会话、跑出什么结果全看不见。card.executions 补这条账。
//
// 只留最近 20 条：这是给人看的时间线，不是审计日志。老卡没有这个字段时一律当空数组，
// 但**不**给老卡补写 []——那会让 board.json 无谓地长出一堆空数组。
const EXECUTION_HISTORY_MAX = 20

// —— 卡监督（t44）——
// settle 每轮只回答「跑完没有」，running 一律跳过，等于不看它在干什么。
// 这里补的是「读日志尾部 → 看最近碰了哪些文件 → 跟卡上的 scope 比」。
//
// 距最后一次写文件多久算空转。
//
// 2026-11-28 改：原来按「连续多少步没写」判（阈值 8），不成立——步数和耗时没有
// 稳定关系。跑一次 `node test/all.mjs` 是一步，可能三分钟；读八个小文件是八步，
// 可能二十秒。当晚 c69/c71 各报一次「空转 0 分钟」，那会儿它们都在等全量测试跑完。
// 现在看绝对时间：最后一次写盘到现在的距离。
const WATCH_STALL_WRITE_IDLE_MS = 15 * 60_000
// 空转判定的最小观察窗：派出后这段时间内即使没写过文件也不报。
// 理由：工人开局必然要摸清现状（读卡、读 scope、读要改的文件、读测试口径），
// 这段时间本来就不写盘，按「最后一次写」判会把它当成空转。
// 15 分钟 = 一次正常「摸清+动手」的节奏；真的卡死的卡在 15 分钟后照样报。
const WATCH_STALL_MIN_AGE_MS = 15 * 60_000
// 会话「彻底没人管了」的阈值（2026-12-02 加，第三档 level='dead'）。
//
// 为什么要它：settle 只会回答「这一轮跑完没有」，会话进程没了、日志再也不写，
// 卡片可以一直停在「在做」，而 watch 之前只会报越界和空转——「空转」看着像
// 「在等一个慢工具」，跟「这个会话已经死了」是两件事。
//
// 为什么是 2 小时，而不是复用 30 分钟的 SETTLE_STALE_MS：
//   · 30 分钟是判「这一轮断了」——依据是一轮内最长静默 9 分 19 秒 × 三倍余量；
//   · 2 小时是判「这个会话彻底没人管了」——比它保守四倍，因为「去救一个
//     还在正常跑长任务的会话」代价远大于漏报一次。
//   · 长任务（跑全量测试、下载大模型）中间静默一小时是见过的，2 小时留了余量。
// 判据是「日志 mtime」和「卡上 dispatchedAt」两个时间戳都过线才报，
// 刚接手（重派）的卡不会被上一位留下的老日志直接判死。
// **只报信号，不自动改状态、不自动 abort。**
const WATCH_DEAD_IDLE_MS = 2 * 60 * 60_000
// card.watch.recentTools 记几个工具名。5 个够看出「它在干嘛」（读?搜?跑命令?），
// 又不至于把 watch 撑成一份日志。
const WATCH_RECENT_TOOLS = 5

// —— 盯卡提醒（t25）——
// 光有角标不够：角标得有人去看 board 才看得见，而「想起来去看 board」正是
// 这个项目反复栽跟头的那件事（11-04 两次，一次四小时没人看）。
// 所以异常要主动推给管家会话，不指望人想起来。
//
// 同一张卡多久最多提醒一次。30 分钟对齐「每半小时抽查一次」的节奏：
// 提醒次数跟人该看的次数一致，多了就是刷屏，少了就漏。
const WATCH_ALERT_GAP_MS = 30 * 60_000

// —— 板上提醒（2026-12-02）：卡在等的东西，不能等人想起来去看板 ——
//
// 盯卡提醒只管「做着做着不对劲」。活正常干完、或者板上有卡在等人点，
// 以前一句话都没有——今天已经因此漏过一次（c75 派出后 1 小时 22 分没人看）。
// 所以三类各按自己的周期主动说话：
//
//   review 24 小时：待验收放满一天 = 过了一个工作日，再放就是被忘了。
//   blocked 72 小时：卡住经常是等外部条件，三天还没动静才值得喊；
//                    比这更短，会把「今天卡住明天就解决」的正常情况也算进去。
//   handoff 24 小时：板上没有在做的卡、距上次交接又过了一天，说明这轮已经收工
//                    却没留交接档，下一轮开局得从零猜。
//
// 三类合成一条消息发（一个类别一条会刷屏），节流记在板上 board.reminders。
const REMIND_REVIEW_MS = 24 * 60 * 60_000
const REMIND_BLOCKED_MS = 72 * 60 * 60_000
const REMIND_HANDOFF_MS = 24 * 60 * 60_000

// 时间戳解析：判不出来的当「不知道」，一律不让它命中（宁可漏报也不误报）。
const parseIsoMs = (value) => {
  const ms = Date.parse(String(value ?? ''))
  return Number.isFinite(ms) ? ms : null
}

/**
 * 算这一轮板上有哪几类事在等人（第 1/2/3 类）。
 *
 * 三类各自按 `board.reminders.<key>` 节流：上次说过这个类别是什么时候。
 * 用「现在 − 上次」跟自己那档阈值比，过了才再说一次。存时间戳而不是布尔，
 * 是因为三类周期不同：review 一天一提醒，blocked 三天一提醒。
 *
 * 「距上次交接」没有可靠的板上字段：交接由 CLI 写 `relayPending.seenAt`，
 * 而 processRelayAuto 兑现后就把 relayPending 删了。所以这里退一步：
 * 只要 relayPending 还在（说明交接过、还没被下一轮接手），且 seenAt 距今
 * 不满一天，就不催交接档；提醒频率本身由 `reminders.handoff` 节流兜住。
 */
const collectBoardReminders = (board, cards, nowMs, prevReminders) => {
  const prev = prevReminders && typeof prevReminders === 'object' && !Array.isArray(prevReminders)
    ? prevReminders
    : {}
  const list = (Array.isArray(cards) ? cards : []).filter((card) => card && typeof card === 'object')
  const out = { review: [], blocked: [], handoff: false, handoffCards: 0, changed: false, next: null }

  const cooledDown = (key, spanMs) => {
    const at = parseIsoMs(prev[key])
    return at === null || nowMs - at >= spanMs
  }
  const olderThan = (card, spanMs) => {
    const at = parseIsoMs(card.updatedAt)
    return at !== null && nowMs - at >= spanMs
  }

  // 先算「条件成不成立」，再算「这一轮要不要说」。两件事必须分开：
  // 条件成立、但还在节流里——这时的候选集是空的，如果拿它去判断节流戳，
  // 戳会被当成「这一类已经清空了」删掉，下一轮立刻又能说，节流等于没有。
  const rawReview = list
    .filter((card) => card.status === 'review' && olderThan(card, REMIND_REVIEW_MS))
    .map((card) => ({ id: card.id, title: clean(card.title ?? '') }))
  const rawBlocked = list
    .filter((card) => card.status === 'blocked' && olderThan(card, REMIND_BLOCKED_MS))
    .map((card) => ({ id: card.id, title: clean(card.title ?? '') }))
  // 「没有在做的卡」= 没有一张卡在 doing 或 todo（归档的不算，它等于不在了）。
  // review / blocked / done 都放行：review 是「等人点」、blocked 是「等人救」、
  // done 是「收工」——三种都没有人在干活，正是该考虑出一份交接档的时候。
  // （这一条必须跟「review 超期」「blocked 太久」能同时成立，否则一块板
  //   只剩几张等人点的卡时，反而永远催不出交接档。）
  const alive = list.filter(
    (card) => !card.archivedAt && (card.status === 'doing' || card.status === 'todo'),
  )
  // 「上次交接」：交接档写完 CLI 会写 relayPending.seenAt，下一轮接手时
  // processRelayAuto 把它删掉。于是「有 relayPending 且不满一天」= 刚交接过，
  // 先别催第二份。没有这个字段就当没交接过。
  const pendingSeenAt = parseIsoMs(board?.relayPending?.seenAt)
  const handoffHolds = list.length > 0
    && alive.length === 0
    && (pendingSeenAt === null || nowMs - pendingSeenAt >= REMIND_HANDOFF_MS)

  if (cooledDown('review', REMIND_REVIEW_MS)) out.review = rawReview
  if (cooledDown('blocked', REMIND_BLOCKED_MS)) out.blocked = rawBlocked
  if (cooledDown('handoff', REMIND_HANDOFF_MS) && handoffHolds) {
    out.handoff = true
    out.handoffCards = list.length
  }

  // 节流戳的三种结局，一次算清：
  //   这一轮真说了     → 戳改成现在（从这一刻起重新计时）
  //   条件没了         → 删掉（这一类已经清空，别让旧戳压住下一次）
  //   条件还在但没说   → 原样不动（重要：动了就等于每轮把倒计时清零，永远不再说）
  // 第二条是「状态变了要能重新提醒」的实现：review 卡全被点通过之后，
  // 如果留着旧戳，明天新来一张过期的 review 卡会被 24 小时节流压住，
  // 那张卡就等于没人管。清空比分状态机简单，也不会多说话。
  const now = new Date(nowMs).toISOString()
  const next = { ...prev }
  let touched = false
  const settleKey = (key, holds, said) => {
    if (said) {
      next[key] = now
      touched = true
    } else if (!holds && Object.prototype.hasOwnProperty.call(next, key)) {
      delete next[key]
      touched = true
    }
  }
  settleKey('review', rawReview.length > 0, out.review.length > 0)
  settleKey('blocked', rawBlocked.length > 0, out.blocked.length > 0)
  settleKey('handoff', handoffHolds, out.handoff)
  out.next = touched ? next : null
  out.changed = touched
  return out
}

// 会写文件的工具：只有这些算「这一步写了东西」。
// 为什么只认写：守则明说「读到就够了」，读别处的文件是允许的；
// 把读也算进越界，每张卡都会因为读 board.json / AGENTS.md 立刻报 out-of-scope，
// 那份报警就没用了。空转同理——「只在读」本来就是空转的定义。
const WATCH_WRITE_TOOLS = new Set([
  'write', 'edit', 'multiedit', 'multi_edit', 'apply_patch', 'applypatch',
  'create_file', 'str_replace_editor', 'delete_file', 'move_file', 'notebook_edit',
])
// 命令行工具：工具名本身看不出写没写，得看命令内容（见 WATCH_SHELL_WRITE_RE）。
// 注意：这里只用来判「这一步算不算写过」，**不从命令串里抽路径**——
// 工人守则要求跑 scripts/sync-plugin.ps1 同步 profile，那个路径天生在 scope 外，
// 从命令串抽路径会让每次合法同步都报越界，报警就没人看了。
const WATCH_SHELL_TOOLS = new Set(['pwsh', 'powershell', 'bash', 'sh', 'shell', 'run_command', 'terminal', 'exec', 'cmd'])
// 命令行里出现这些就是在写盘：重定向、PowerShell 的写文件 cmdlet、常见的复制/移动/删除、
// git 落盘动作（add/commit 会动 .git 索引和工作区）。
const WATCH_SHELL_WRITE_RE = /(^|[\s;|&(])(set-content|out-file|add-content|new-item|copy-item|move-item|remove-item|rename-item|mkdir|touch|tee|cp|mv|rm)\b|\s>>?\s|\|\s*out-file\b|git\s+(add|commit|checkout|apply|stash)\b/i
// 参数里哪些键装的是文件路径。工具不同叫法不同：file_path / path / dir / target / files。
const WATCH_PATH_KEY_RE = /^(path|paths|file|files|file_path|filepath|file_paths|notebook_path|dir|directory|folder|cwd|target|targets|destination|dest|source|sources|output|out)$/i

/** $DSH_HOME，默认 ~/.dsh */
export function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

/**
 * DSH 的核心状态文件。**只读，绝不写**——写坏了整个工作区列表会崩。
 * global.archivedSessionIds 记着「用户已经归档、不想再看到」的会话。
 */
function workspaceStatePath() {
  return join(dshHome(), 'storages', 'workspace.json')
}

/**
 * 会话 id 有两种写法：目录名可能是裸 uuid，也可能是 `session-<uuid>`；
 * 归档表里统一是后者。比较前把前缀抹掉，两边才对得上。
 */
export function normalizeSessionId(value) {
  return String(value ?? '').replace(/^session-/, '')
}

/**
 * 读归档会话 id 集合。文件不存在 / JSON 坏了 / 字段缺失 / 类型不对，
 * 一律当空集合——读失败只能少过滤，不能把整个会话列表拖挂。
 * 读盘容错风格照 readTitles/readCompactionCache：catch 掉返回兜底值。
 */
export async function readArchivedSessionIds() {
  try {
    const state = await readJson(workspaceStatePath())
    const ids = state?.global?.archivedSessionIds
    if (!Array.isArray(ids)) return new Set()
    return new Set(ids.map(normalizeSessionId).filter(Boolean))
  } catch {
    return new Set()
  }
}

/**
 * 会话投影缓存目录。宿主的 sessionController 每次请求都会把「这个会话现在用的模型」
 * 落到 `modelSelection.val.lastUsed` 里，我们**只读**它，绝不解 zstd 会话日志。
 */
function sessionProjCacheDir() {
  return join(dshHome(), 'storages', 'session_projcache', 'sessions')
}

/**
 * 读一个工人会话**上一次落盘的模型选择**。
 *
 * 为什么要说「上一次」：这个值来自 projcache 的 `modelSelection.val.lastUsed`，
 * 是宿主处理完一次模型请求才写进去的。派卡那一瞬间会话还没跑过任何一轮，
 * 所以这里读到的一定是**上一次**的值（新会话就是读不到）。
 * 读不到就当不知道（返回 null），绝不猜——猜出来的模型名进了面板，
 * 用户会当成账看，那比什么都不显示坏得多。
 *
 * 容错：文件不存在 / 两种命名都没有 / JSON 坏了 / 字段缺失，一律返回 null。
 * 这是「显示」用的数据，不是账，读坏了只能少显示一条。
 */
export async function readSessionModelSelection(sessionId, options = {}) {
  const id = normalizeSessionId(sessionId)
  if (!id) return null
  const dir = options.dir || sessionProjCacheDir()
  // 目录名两种写法都见过（session-<uuid> 和裸 uuid），两种都试一遍。
  for (const name of ['session-' + id + '.json', id + '.json']) {
    let data
    try {
      data = JSON.parse(await readFile(join(dir, name), 'utf8'))
    } catch {
      continue
    }
    const lastUsed = data?.record?.rows?.modelSelection?.val?.lastUsed
    const provider = clean(lastUsed?.provider)
    const model = clean(lastUsed?.model)
    if (!provider || !model) continue
    return { provider, model, reasoningEffort: clean(lastUsed?.reasoningEffort) || '' }
  }
  return null
}

/**
 * 卡号 → 这个工人**上一次**实际用的模型（`{ provider, model, reasoningEffort }`）。
 *
 * 只算「真派的、还在做或待验收的、没归档的」卡：面板上「在跑 N」旁边要用的正是这一批，
 * 而 state 是 10 秒一次轮询的接口，不适合把整板的卡都读一遍。
 * 读不到某张卡就**不放进结果里**（而不是放一个空对象），面板据此显示「不知道」。
 */
export async function collectDispatchModels(cards, options = {}) {
  const out = {}
  const dir = options.dir || sessionProjCacheDir()
  for (const card of Array.isArray(cards) ? cards : []) {
    if (!card || typeof card !== 'object' || card.archivedAt) continue
    const cardId = clean(card.id)
    const sessionId = clean(card.sessionId)
    if (!cardId || !sessionId) continue
    const status = String(card.status ?? 'todo')
    if (status !== 'doing' && status !== 'review') continue
    const selection = await readSessionModelSelection(sessionId, { dir })
    if (selection) out[cardId] = selection
  }
  return out
}

/**
 * 解析 `provider/model` 写法。模型名里带斜杠的情况（网关转发的 id）按**第一个**
 * 斜杠切：后面的整段都算模型名，这样才留得住 `anthropic/claude-x` 这种 id。
 * 写错（没有斜杠 / 斜杠在头尾）返回 null，由调用方报错，别猜。
 */
export function parseModelSpec(value) {
  const raw = clean(value)
  const cut = raw.indexOf('/')
  if (cut <= 0 || cut === raw.length - 1) return null
  const provider = raw.slice(0, cut).trim()
  const model = raw.slice(cut + 1).trim()
  if (!provider || !model) return null
  return { provider, model }
}

/**
 * 会话目录按 cwd 编码：`--` + 路径（盘符冒号去掉、分隔符变 `-`、
 * 非 [A-Za-z0-9._-] 的字符写成 `~` + 4 位大写十六进制）+ `--`。
 * 例：C:\Users\x\default-workspace -> --C-Users-x-default-workspace--
 */
export function encodeCwd(cwd) {
  const norm = String(cwd).replace(/[\\/]+$/, '')
  let out = ''
  for (const ch of norm) {
    if (ch === '\\' || ch === '/') {
      out += '-'
    } else if (ch === ':') {
      continue
    } else if (/[A-Za-z0-9._-]/.test(ch)) {
      out += ch
    } else {
      out += '~' + ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')
    }
  }
  return '--' + out + '--'
}

const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd]

/**
 * 会话日志是「多帧 zstd 拼接」的 jsonl，Node 一次只解第一帧，
 * 所以按魔数切开一帧一帧解。只读文件头，够拿到标题和第一句人话。
 */
async function readSessionHead(file, maxBytes = 262144) {
  const handle = await open(file, 'r')
  try {
    const buf = Buffer.alloc(maxBytes)
    const { bytesRead } = await handle.read(buf, 0, maxBytes, 0)
    return buf.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

function decodeFrames(buf, maxFrames = 40) {
  const starts = []
  for (let i = 0; i + 4 <= buf.length; i += 1) {
    if (
      buf[i] === ZSTD_MAGIC[0] && buf[i + 1] === ZSTD_MAGIC[1] &&
      buf[i + 2] === ZSTD_MAGIC[2] && buf[i + 3] === ZSTD_MAGIC[3]
    ) {
      starts.push(i)
    }
  }
  let text = ''
  for (let i = 0; i < Math.min(starts.length, maxFrames); i += 1) {
    const from = starts[i]
    const to = i + 1 < starts.length ? starts[i + 1] : buf.length
    try {
      text += zlib.zstdDecompressSync(buf.subarray(from, to)).toString('utf8')
    } catch {
      /* 切歪了，跳过这一帧 */
    }
  }
  return text
}

export const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()

// 标题轴（参考 09 篇 §4）。接力轴前缀放最前、主线名永远在尾段。
// 字节预算（最保守档 ≤59，覆盖宿主的 min(80−前缀,64)）：
//   整条 label = 前缀 + 主线名，控制在 ≤59 字节内 → 主线名预算 = 59 − 前缀字节。
//   【续】=3B → 主线 ≤56B；【已交接】=15B → 主线 ≤44B。两条都落进「最终形态
//   带【完成】【续】共 21B 前缀 ⇒ 80−21=59」那一档之内，不会被宿主再截一次。
const RELAY_PREFIX = { cont: '【续】', handed: '【已交接】' }
const RELAY_LABEL_BYTES = 59

// 派卡时给会话起的标题（t43）：「卡id · 卡标题」。
// 为什么也要卡字节：标题栏是同一个宿主字段，超了会被它自己再截一次，
// 那时候截断点落在哪就不由我们决定了（可能把「·」切成半个字符）。
// 用跟交接轴一样的 59B 预算，最保守档，跟 RELAY_LABEL_BYTES 一个理由。
const DISPATCH_TITLE_BYTES = 59

/** 按 UTF-8 字节上限截断，不把中文/emoji 切成半个字符 */
export function truncateUtf8Bytes(text, maxBytes) {
  let str = String(text ?? '')
  while (Buffer.byteLength(str, 'utf8') > maxBytes && str.length > 0) {
    str = str.slice(0, -1)
  }
  return str
}

/** 拼交接轴标签：前缀(接力轴)+ 净化后的主线名(尾段)。kind: 'cont'=【续】/ 'handed'=【已交接】 */
export function buildRelayLabel(kind, mainline) {
  const prefix = RELAY_PREFIX[kind] ?? '【续】'
  const baseBudget = RELAY_LABEL_BYTES - Buffer.byteLength(prefix, 'utf8')
  const base = truncateUtf8Bytes(clean(mainline), baseBudget)
  return { prefix, mainline: base, label: prefix + base }
}

/** 从会话日志头部认人：子代理有 label，普通会话有 title，兜底用第一句人话 */
export function summarizeSessionText(text) {
  let label = ''
  let title = ''
  let firstUser = ''
  let origin = ''
  for (const line of text.split('\n')) {
    if (!line) continue
    let record
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    if (record.type === 'session') {
      origin = record.origin ?? ''
    } else if (record.type === 'subagent/descriptor') {
      label = record.data?.label ?? label
    } else if (record.type === 'session/title') {
      title = record.data?.title ?? title
    } else if (record.type === 'user/message' && !firstUser) {
      const joined = (record.data?.content ?? []).map((part) => part?.text ?? '').join(' ')
      if (joined && !joined.startsWith('<system-reminder>')) firstUser = joined
    }
  }
  return { label: clean(label), title: clean(title), firstUser: clean(firstUser), origin }
}

async function describeSession(file) {
  try {
    return summarizeSessionText(decodeFrames(await readSessionHead(file)))
  } catch {
    return { label: '', title: '', firstUser: '', origin: '' }
  }
}

const ZSTD_MAGIC_BUF = Buffer.from(ZSTD_MAGIC)

/** 全量切帧：日志里可能有假魔数，切歪的帧往后并一帧重试，仍解不开就跳过 */
function decodeAllFrames(buf) {
  const starts = []
  let at = buf.indexOf(ZSTD_MAGIC_BUF)
  while (at >= 0) {
    starts.push(at)
    at = buf.indexOf(ZSTD_MAGIC_BUF, at + 1)
  }
  let text = ''
  let i = 0
  while (i < starts.length) {
    let stepped = false
    for (let span = 1; span <= 4 && i + span <= starts.length; span += 1) {
      const from = starts[i]
      const to = i + span < starts.length ? starts[i + span] : buf.length
      try {
        text += zlib.zstdDecompressSync(buf.subarray(from, to)).toString('utf8')
        i += span
        stepped = true
        break
      } catch {
        /* 切歪了（假魔数），并上下一帧再试 */
      }
    }
    if (!stepped) i += 1
  }
  return text
}

/**
 * 读日志尾部（默认最后 512KB）。turn/end 是会话跑完才写的，只在尾部，
 * readSessionHead 那种读头的办法永远看不到它。
 *
 * 从末尾往前读，但起点要往前挪到最近一个 zstd 魔数上：尾巴里第一帧几乎必然是被
 * 截断的半帧，硬解只会抛错；对齐到魔数以后，除了那一帧（解不开，decodeAllFrames
 * 自己会跳过）之外都是完整帧。
 *
 * 文件比 maxBytes 小时整份读，等于「小日志走全量」，不特殊处理。
 */
async function readSessionTail(file, maxBytes = SETTLE_TAIL_BYTES) {
  const handle = await open(file, 'r')
  try {
    const { size } = await handle.stat()
    if (size <= 0) return { buf: Buffer.alloc(0), complete: true }
    const want = Math.min(size, Math.max(4, maxBytes))
    const from = size - want
    const buf = Buffer.alloc(want)
    const { bytesRead } = await handle.read(buf, 0, want, from)
    const sliced = buf.subarray(0, bytesRead)
    // 从头开始读的（文件本来就小）：第一个魔数就在 0 位，不用挪。
    if (from === 0) return { buf: sliced, complete: true }
    // 截断读：把起点对齐到魔数，前面那半帧直接丢掉。
    const at = sliced.indexOf(ZSTD_MAGIC_BUF)
    if (at < 0) return { buf: Buffer.alloc(0), complete: false }
    return { buf: sliced.subarray(at), complete: false }
  } finally {
    await handle.close()
  }
}

/**
 * 从一段解压出来的 jsonl 里找「最后一个轮次事件」。
 *
 * 判活只认 turn/start 和 turn/end 的先后：
 *   - 最后一条是 turn/end → 这一轮结束了，按 reason.kind 结算
 *   - 最后一条是 turn/start → 新的一轮还在跑，**不结算**
 *   - 一条都没有 → 没得判断，不结算
 * 别的记录（step/tool/assistant…）一概不看：它们跟「跑没跑完」没有确定关系。
 */
export function findLastTurnEvent(text) {
  let last = null
  for (const line of String(text ?? '').split('\n')) {
    if (!line || !line.includes('turn/')) continue
    let record
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    if (record?.type === 'turn/start') {
      last = { kind: 'start', turn: record.data?.turn ?? null, time: record.time ?? null }
    } else if (record?.type === 'turn/end') {
      last = {
        kind: 'end',
        turn: record.data?.turn ?? null,
        time: record.time ?? null,
        reason: String(record.data?.reason?.kind ?? ''),
      }
    }
  }
  return last
}

/**
 * 最后一条轮次事件之后，输入队列里还排着活吗。
 *
 * 为什么需要：findLastTurnEvent 只看 turn/start 和 turn/end 的先后，可日志里还有第三种
 * 跟「马上要起新轮」直接相关的记录——agent/inbox/spliced（一条排队消息插进输入队列）。
 * 真实的顺序是
 *   turn/end → agent/inbox/spliced → （窗口）→ 新的 turn/start
 * 窗口里最后一条**轮次**事件仍然是 turn/end，只认轮次事件的判活就会把这段误判成「这一轮结束了」。
 * 实测本工区 31 个会话：46 个这样的窗口，中位 73.7 秒、26 个超过 60 秒——正好能落进
 * settle 的 60 秒一轮里，所以在结算前必须再看一眼队列。
 *
 * data.target 的两种语义（证据在下面 say/queue 那段注释里）：
 *   next-turn = followup/queue，排到这一轮后面
 *   next-step = steer，插到下一步边界
 * 两种都算「队列里有活」。
 *
 * **只认 inserted 非空的记录**：实测同一个 type 也用来表示「队列里的东西被取走了」，
 * 那种记录带 removedCount、inserted 是空数组（本工区真日志里就这么写的）。把它也算成
 * 排队中的活，那就成了「跑完的轮次永远判不出结束」，方向正好反了。
 *
 * 纯函数：不读文件、不解析时间字符串、不做 IO。坏行跳过，跟 findLastTurnEvent 一个口径。
 *
 * @returns {{queued: boolean, count: number, targets: string[], lastSeq: number|null, lastTime: number|null}}
 */
export function parseQueuedInputAfterTurnEnd(text) {
  let lastTurnAt = -1 // 最后一条轮次事件（turn/start 或 turn/end）的行号
  const spliced = []
  const lines = String(text ?? '').split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (!line) continue
    // 先粗筛：一行既不像轮次事件也不像 spliced，就别 JSON.parse 了。
    const maybeTurn = line.includes('turn/start') || line.includes('turn/end')
    const maybeSpliced = line.includes('agent/inbox/spliced')
    if (!maybeTurn && !maybeSpliced) continue
    let record
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    if (record?.type === 'turn/start' || record?.type === 'turn/end') {
      lastTurnAt = i
      continue
    }
    if (record?.type !== 'agent/inbox/spliced') continue
    const inserted = Array.isArray(record?.data?.inserted) ? record.data.inserted : []
    // 空 inserted = 消费/移除，不是排队。
    if (!inserted.length) continue
    spliced.push({
      index: i,
      target: String(record?.data?.target ?? ''),
      seq: Number.isFinite(Number(record?.seq)) ? Number(record.seq) : null,
      time: Number.isFinite(Number(record?.time)) ? Number(record.time) : null,
    })
  }
  const after = spliced.filter((item) => item.index > lastTurnAt)
  return {
    queued: after.length > 0,
    count: after.length,
    targets: [...new Set(after.map((item) => item.target).filter(Boolean))],
    lastSeq: after.length ? after[after.length - 1].seq : null,
    lastTime: after.length ? after[after.length - 1].time : null,
  }
}

/**
 * 判一个会话是不是还活着——三档，不是两档。
 *
 * 返回 { determined, alive, reason }：
 *   determined=false  判不了（宿主没告诉我们它有哪些会话），调用方不许结算
 *   alive=true        宿主说它正在跑 turn
 *   alive=false       宿主还能列出来，但没在跑（idle）；或者列都列不出来（missing）
 *
 * 为什么要 determined：以前 session.list 读不到时，代码直接当 running，
 * 「行为对但语义不清」——后面的人看不出这里到底是「确认在跑」还是「不知道」。
 * 分开之后，调用方遇到 determined=false 能明确地「这轮跳过」，而不是靠猜。
 *
 * index（SessionLivenessIndex）的形状：
 *   known          boolean          宿主能不能报出会话清单；false 时不许结算
 *   running        Set<string>      正在跑 turn 的会话 id
 *   listed         Set<string>      还列得出来的会话 id（比 running 宽）
 *   lastActivity   Map<string,number>  每个会话最后一次活动时间戳（epoch ms），可选
 *
 * @param {string} sessionId
 * @param {{known?: boolean, running?: Set<string>, listed?: Set<string>, lastActivity?: Map<string, number>}} index
 */
export function isExecutionAlive(sessionId, index) {
  // 先挡住「没有 id」：没有 id 就没有会话，这是确定的不活（不是判不了）。
  if (sessionId === undefined || sessionId === '') {
    return { determined: true, alive: false, reason: 'no-session-id' }
  }
  // 宿主报不出清单：判不了，谁也不许据此结算。
  if (!index || !index.known) return { determined: false, alive: false, reason: 'liveness-unknown' }
  const running = index.running instanceof Set ? index.running : null
  if (running && running.has(sessionId)) return { determined: true, alive: true, reason: 'session-running' }
  const listed = index.listed instanceof Set ? index.listed : null
  if (listed && listed.has(sessionId)) return { determined: true, alive: false, reason: 'session-idle' }
  return { determined: true, alive: false, reason: 'session-missing' }
}

/**
 * 待结算的卡是不是已经「静默超时」——可以收摊了。
 *
 * 三个条件全满足才是 stale：
 *   1. 会话那边已经确实结束了（sessionEnded === true，即判定过 alive=false）
 *   2. 从派出去到现在至少过了 thresholdMs（给刚派出去的卡留起步宽限）
 *   3. 从「最后一次活动」到现在至少过了 thresholdMs
 *
 * 第 3 条里的 last 是 `Math.max(startedAt, lastActivityAt)`——**这是核心，别改坏**。
 * c40 那次误判（2026-11-07）就是缺了它：05:40 派出，06:17 因为「从派出到现在超过阈值」
 * 被判 interrupted，可那个会话的日志一直写到 11:03，判完又活了 4 小时 47 分才交活。
 * 只要还有活动证据（lastActivityAt 比 startedAt 新），就绝不算超时。
 *
 * @param {{sessionEnded?: boolean, startedAt?: number, lastActivityAt?: number, now?: number, thresholdMs?: number}} input
 */
export function isStalePendingSettlement(input) {
  const src = input ?? {}
  if (src.sessionEnded !== true) return false
  const thresholdMs = src.thresholdMs ?? STALE_PENDING_SETTLE_MS
  // 阈值必须是正的有限数：0 / NaN / 负数都等于「立刻超时」，那是灾难，直接不判。
  if (!Number.isFinite(thresholdMs) || thresholdMs <= 0) return false
  if (!Number.isFinite(src.startedAt) || src.startedAt <= 0) return false
  const now = Number(src.now ?? Date.now())
  if (!Number.isFinite(now)) return false
  if (now - src.startedAt < thresholdMs) return false
  const lastActivityAt = Number(src.lastActivityAt)
  const last = Math.max(src.startedAt, Number.isFinite(lastActivityAt) ? lastActivityAt : 0)
  return now - last >= thresholdMs
}

/**
 * 判一个会话现在是什么状态。返回：
 *   { state: 'running' }                      还在跑 / 读不出来 —— 一律不结算
 *   { state: 'ended', reason, turn, at }      这一轮结束了，reason 是 reason.kind
 *   { state: 'stale' }                        日志长时间没动又找不到 turn/end，认作断了
 *
 * 宁可不结算也不猜：读不到日志、日志坏了、解不出任何 turn 事件，全部落到 running。
 * 理由很直接——把还在跑的会话误判成「干完了」，比这张卡一直卡在「在做」糟得多。
 *
 * 顺手带回另外两个字段，给 settle 里的卡监督复用（t44）：
 *   text    已经解压出来的日志尾部原文——监督要抽 tool/call，别为同一个文件再读一遍
 *   idleMs  日志 mtime 到现在过了多久——running 的卡靠它算「空转多少分钟」
 * text 在「读不到 / 解不开」时是空字符串，调用方据此跳过监督，不当成「它没干活」。
 */
export async function readSessionVerdict(file, options = {}) {
  const nowMs = options.nowMs ?? Date.now()
  const staleMs = options.staleMs ?? SETTLE_STALE_MS
  const notAlive = (reason) => ({ determined: true, alive: false, reason })
  if (!file) {
    // 没有日志文件 = 宿主的会话清单里没有它。这是「确定的不活」，不是「判不了」。
    return { state: 'running', liveness: notAlive('session-missing'), why: '没有日志文件', text: '', idleMs: null }
  }

  let info
  try {
    info = await stat(file)
  } catch {
    return { state: 'running', liveness: notAlive('session-missing'), why: '日志文件读不到', text: '', idleMs: null }
  }
  const idleMs = Math.max(0, nowMs - info.mtimeMs)
  // 派出去的时刻：结算调用方从 card.dispatchedAt 传进来。没传就退回「只看 mtime」的老路，
  // 这样不带 startedAt 的调用方（旧测试、手工排查）行为不变。
  const startedAt = Number.isFinite(Number(options.startedAt)) && Number(options.startedAt) > 0
    ? Number(options.startedAt)
    : 0

  let text = ''
  try {
    const { buf } = await readSessionTail(file, options.tailBytes ?? SETTLE_TAIL_BYTES)
    text = decodeAllFrames(buf)
  } catch {
    // 日志损坏/正在写：解不出来就当还在跑，绝不猜完成。
    // 判不了 = determined:false，调用方据此不结算。
    return {
      state: 'running',
      liveness: { determined: false, alive: false, reason: 'liveness-unknown' },
      why: '日志解不开',
      text: '',
      idleMs,
    }
  }

  const last = findLastTurnEvent(text)
  // 最后一次活动的证据：日志文件 mtime、调用方给的 lastActivityAt、最后一条轮次事件的时间，取最大。
  // c40 那次误判就死在这——只要还有活动证据比派出时刻新，就绝不算超时。
  const lastEventAt = Number(last?.time)
  const givenActivityAt = Number(options.lastActivityAt)
  const lastActivityAt = Math.max(
    info.mtimeMs,
    Number.isFinite(givenActivityAt) ? givenActivityAt : 0,
    Number.isFinite(lastEventAt) ? lastEventAt : 0,
  )
  // 宿主给的会话清单（可选）。传了就把它当第一道闸：判不了（determined=false）一律不结算，
  // 宿主说还在跑（alive=true）也一律不结算——宿主比日志可信。
  // 没传（老调用方）就只靠日志，行为不变。
  let liveness = null
  if (options.liveness && options.sessionId !== undefined) {
    liveness = isExecutionAlive(String(options.sessionId ?? ''), options.liveness)
    if (!liveness.determined) {
      return { state: 'running', liveness, why: '宿主没给出会话清单，判不了', text, idleMs, lastActivityAt }
    }
    if (liveness.alive) {
      return { state: 'running', liveness, why: '宿主说这一轮还在跑', text, idleMs, lastActivityAt }
    }
  }
  const livenessOf = (reason) => (reason === 'session-running'
    ? { determined: true, alive: true, reason }
    : notAlive(reason))

  if (last?.kind === 'end') {
    const reason = last.reason
    // 闸门：最后一条轮次事件是 turn/end，但那之后还有排队的输入（agent/inbox/spliced）。
    // 真实日志的顺序是 turn/end → spliced → （几十秒到几十分钟的窗口）→ 新的 turn/start，
    // 窗口里只看轮次事件就会把「马上要接着干」判成「这一轮结束了」，卡被误推到待验收。
    // 所以先查队列，再谈结算——这一闸必须排在 reason 判定之前，否则 completed 直接就过去了。
    const queuedInput = parseQueuedInputAfterTurnEnd(text)
    if (queuedInput.queued) {
      return {
        state: 'running',
        liveness: livenessOf('session-running'),
        why: '队列里还有活，下一轮马上开始',
        text,
        idleMs,
        lastActivityAt,
      }
    }
    if (!Object.prototype.hasOwnProperty.call(SETTLE_KIND_STATUS, reason)) {
      // 认不出的 kind（以后宿主加了新值）：不猜，保持在做，等人来看。
      return {
        state: 'running',
        liveness: livenessOf('session-idle'),
        why: '认不出的 turn/end 原因：' + (reason || '(空)'),
        text,
        idleMs,
        lastActivityAt,
      }
    }
    return {
      state: 'ended',
      liveness: livenessOf('session-idle'),
      reason,
      turn: last.turn,
      at: last.time,
      text,
      idleMs,
      lastActivityAt,
    }
  }

  // 静默超时：两个条件同时满足才算——会话已经不在跑（这里就是最后一条是没配对的
  // turn/start，或者干脆没有轮次事件），并且「最后一次活动」够久了。
  //   · 传了 startedAt 走 isStalePendingSettlement（双重时间戳 + 起步宽限）
  //   · 没传走老的 mtime 兜底，行为不变
  // 刚派出去的 30 秒内一律不判死：会话可能还没起第一个 turn，文件也可能刚建好。
  const staleNow = () => {
    if (startedAt > 0) {
      if (nowMs - startedAt < SESSION_START_GRACE_MS) return false
      return isStalePendingSettlement({
        sessionEnded: true,
        startedAt,
        lastActivityAt,
        now: nowMs,
        thresholdMs: staleMs,
      })
    }
    return idleMs > staleMs
  }

  if (last?.kind === 'start') {
    // 最后一条是 turn/start：这一轮没配对 turn/end，还在跑（alive=true）。
    // 但要是日志已经很久没写了（进程被杀 / 机器睡了），这一轮其实回不来了，
    // 认作中断，让卡回 todo 能重派——这就是静默超时兜底。
    if (staleNow()) {
      return { state: 'stale', liveness: notAlive('session-missing'), reason: 'interrupted', idleMs, lastActivityAt, text }
    }
    return { state: 'running', liveness: livenessOf('session-running'), why: '最后一轮还没结束', text, idleMs, lastActivityAt }
  }

  // 一段 turn 事件都没读到：可能截断读的窗口里正好没有，也可能日志还没写。
  // 同样用静默超时兜底，其余情况保持 running。
  if (staleNow()) {
    return { state: 'stale', liveness: notAlive('session-missing'), reason: 'interrupted', idleMs, lastActivityAt, text }
  }
  return { state: 'running', liveness: livenessOf('session-running'), why: '日志里没有轮次事件', text, idleMs, lastActivityAt }
}

// 「可能有工人在跑」的两档状态。别的状态（done / blocked / todo）就算会话还挂着，
// 那也是错位：活已经收了或者压根没人在干，不该拖慢面板那 10 秒一次的轮询。
const RUNNING_CANDIDATE_STATUS = new Set(['doing', 'review'])

/**
 * 「现在到底有几个工人在跑」——按**会话**判，不按卡的状态判。
 *
 * 为什么不能按卡状态数（2026-12-12 用户报的现场，面板写「在跑 2」实际 3 个会话活着）：
 * 工人自己会 `move <卡> review`（工人守则就是这么教它的），推完 review 它还会接着
 * 跑几分钟收尾——c109 就是这么跑的：19:55:40 推 review，19:58:36 才 turn/end。
 * 那三分钟里卡是 review、会话还活着，按 `status === 'doing'` 数就少算一个。
 * 「卡在做」是人在账本上的记号，「工人在跑」是机器此刻的状态，本来就是两件事。
 *
 * 数据不用另读一遍盘：state() 里 collectSessions 已经把会话目录扫过一遍，
 * 每条的 file / mtime 都在手上。两把筛子，先便宜后贵：
 *   1. 只有 doing / review 的卡可能在跑（见 RUNNING_CANDIDATE_STATUS）
 *   2. 会话日志 mtime 超过 staleMs（默认 30 分钟）的直接跳过，**连尾巴都不读**——
 *      跑着的会话每个 step 都在追加日志，mtime 一定是新的；一个 stat 就能砍掉绝大多数
 * 剩下的才 readSessionVerdict 去解日志尾巴。面板 10 秒轮询一次，不考虑这个代价，
 * 卡一多整个 state() 就会慢到肉眼可见（实测 23 张卡全判一轮 380~460 ms，
 * 读 9.9 MB 尾巴；筛完只剩 1 张、0.5 MB）。
 *
 * 兜底：一个候选都对不上会话记录（宿主没给 sessions / 会话目录读不到 / 老宿主）
 * 时退回老口径（在做 + 有会话），并让 source 说出来。数字突然变 0 比少算一个
 * 更容易被当成插件坏了。
 *
 * @param {Array<object>} cards     板上的卡（含归档卡也没关系，这里按 archivedAt 剔掉）
 * @param {Array<object>} sessions  collectSessions 的结果（id / file / mtime）
 * @param {{nowMs?: number, staleMs?: number, statuses?: Set<string>|null, skipStaleMtime?: boolean}} [options]
 *        statuses / skipStaleMtime 是给测试量「筛子值多少」用的开关，正常运行别传。
 * @returns {Promise<{sessions: string[], source: 'verdict'|'status', candidates: number, read: number}>}
 */
export async function collectRunningSessions(cards, sessions, options = {}) {
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now()
  const staleMs = Number.isFinite(Number(options.staleMs)) && Number(options.staleMs) > 0
    ? Number(options.staleMs)
    : SETTLE_STALE_MS
  const statuses = options.statuses === null
    ? null
    : (options.statuses instanceof Set ? options.statuses : RUNNING_CANDIDATE_STATUS)
  const skipStaleMtime = options.skipStaleMtime !== false

  // 会话索引：目录名可能是裸 uuid 也可能是 session-<uuid>，两种写法都登记（卡上两种都见过）。
  const byId = new Map()
  for (const session of Array.isArray(sessions) ? sessions : []) {
    if (!session || !session.id) continue
    byId.set(session.id, session)
    byId.set('session-' + normalizeSessionId(session.id), session)
    byId.set(normalizeSessionId(session.id), session)
  }

  const candidates = (Array.isArray(cards) ? cards : []).filter((card) => card && typeof card === 'object'
    && !card.archivedAt
    && String(card.sessionId ?? '').trim()
    && (statuses === null || statuses.has(String(card.status ?? 'todo'))))

  const running = []
  const seen = new Set()
  let read = 0
  let resolved = 0
  for (const card of candidates) {
    const session = byId.get(String(card.sessionId))
    if (!session || !session.file) continue
    resolved += 1
    // 第二把筛子：日志这么久没动过的会话不可能还在跑。这里省掉的是整次解压。
    if (skipStaleMtime && Number.isFinite(session.mtime) && session.mtime > 0
      && nowMs - session.mtime > staleMs) continue
    // 派出时刻用来算「刚派出去的宽限」：没记 dispatchedAt 的老卡传 0，退回只看 mtime。
    const dispatchedAtMs = Date.parse(String(card.dispatchedAt ?? ''))
    read += 1
    let verdict
    try {
      verdict = await readSessionVerdict(session.file, {
        nowMs,
        staleMs,
        startedAt: Number.isFinite(dispatchedAtMs) ? dispatchedAtMs : 0,
        sessionId: String(card.sessionId),
      })
    } catch {
      // 读不出来就当没在跑——这是「数数」不是「结账」，宁可少算一个也不要把它数成活的。
      continue
    }
    if (verdict?.state !== 'running') continue
    const id = String(card.sessionId)
    if (seen.has(id)) continue
    seen.add(id)
    running.push(id)
  }

  // 候选一个都对不上会话记录：判不了，退回老口径（在做 + 有会话）。
  if (candidates.length > 0 && resolved === 0) {
    return {
      sessions: candidates.filter((card) => String(card.status ?? 'todo') === 'doing')
        .map((card) => String(card.sessionId)),
      source: 'status',
      candidates: candidates.length,
      read,
    }
  }
  return { sessions: running, source: 'verdict', candidates: candidates.length, read }
}

/** 解析一段可能是 JSON 字符串的入参；解不开就返回 null（不抛） */
function parseMaybeJson(value) {
  if (value && typeof value === 'object') return value
  if (typeof value !== 'string') return null
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/**
 * 从一次工具调用的入参里把文件路径挑出来。
 *
 * 只认已知的路径键名（path / file_path / files / dir / target…），不靠"看着像路径"
 * 去猜字符串——命令串、正则、正文里到处都带斜杠，猜出来的"路径"全是噪音。
 */
function collectCallPaths(args, depth = 0) {
  const out = []
  if (!args || typeof args !== 'object' || depth > 3) return out
  if (Array.isArray(args)) {
    for (const item of args) out.push(...collectCallPaths(item, depth + 1))
    return out
  }
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === 'string') {
      if (WATCH_PATH_KEY_RE.test(key) && value.trim()) out.push(value.trim())
    } else if (value && typeof value === 'object') {
      // files: [{ path: '...' }] 这种嵌套：键名本身也算，往下再翻一层。
      if (Array.isArray(value) && WATCH_PATH_KEY_RE.test(key)) {
        for (const item of value) if (typeof item === 'string' && item.trim()) out.push(item.trim())
      }
      out.push(...collectCallPaths(value, depth + 1))
    }
  }
  return [...new Set(out)]
}

/**
 * 从会话日志尾部文本里抽最近的 tool/call（工具名 + 参数里的文件路径 + step + 时间）。
 *
 * **只读传进来的 text，不碰磁盘。** readSessionVerdict 已经把尾部解成文本了，
 * 调用方把它递进来即可——每轮最多 20 张卡，一张卡再读一遍 512KB 尾巴是不必要的 IO。
 *
 * 返回 {
 *   calls: [{ name, step, time, paths, write, writePaths }],  // 日志顺序，旧→新
 *   recentTools: string[],   // 最后几个工具名（去重，最多 WATCH_RECENT_TOOLS 个）
 *   stepsSinceWrite: number, // 最后一次写盘之后又走了几个 tool/call（2026-11-28 起不再参与
 *                            // 空转判定——步数跟耗时没有稳定关系，改成看绝对时间了；字段留着，
 *                            // 别的地方可能在用）
 *   lastAt: number|null,     // 最后一次 tool/call 的时间戳
 * }
 *
 * 「写了没有」的判定只认写工具和白名单里的命令行写动作（重定向 / Set-Content / git add…）。
 * 读、搜、列目录都不算写——守则本来就允许「读别处的文件」，把读算成写会让空转永远测不出来。
 */
export function readSessionActivity(text) {
  const calls = []
  for (const line of String(text ?? '').split('\n')) {
    if (!line || !line.includes('tool/call')) continue
    let record
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    if (record?.type !== 'tool/call') continue
    const name = String(record.data?.name ?? '')
    const lower = name.toLowerCase()
    const args = parseMaybeJson(record.data?.arguments)
    const paths = collectCallPaths(args)
    const shell = WATCH_SHELL_TOOLS.has(lower)
    const command = shell ? String(args?.command ?? args?.script ?? args?.cmd ?? '') : ''
    const write = WATCH_WRITE_TOOLS.has(lower) || (shell && WATCH_SHELL_WRITE_RE.test(command))
    calls.push({
      name,
      step: Number.isFinite(record.data?.step) ? record.data.step : null,
      time: Number.isFinite(record.time) ? record.time : null,
      paths,
      write,
      // 命令行工具的路径不从命令串里抽：守则要求跑 scripts/sync-plugin.ps1 同步 profile，
      // 那个目标目录天生在 scope 外，抽出来会让每次合法同步都变成越界报警。
      // 命令行只用来回答「这一步写过东西没有」，不回答「写了哪个文件」。
      writePaths: write && !shell ? paths : [],
    })
  }

  const recentTools = []
  for (let i = calls.length - 1; i >= 0 && recentTools.length < WATCH_RECENT_TOOLS; i -= 1) {
    const toolName = calls[i].name
    if (!toolName || recentTools.includes(toolName)) continue
    recentTools.unshift(toolName)
  }

  let lastWrite = -1
  for (let i = 0; i < calls.length; i += 1) if (calls[i].write) lastWrite = i
  const stepsSinceWrite = lastWrite < 0 ? calls.length : calls.length - 1 - lastWrite

  return {
    calls,
    recentTools,
    stepsSinceWrite,
    lastAt: calls.length ? calls[calls.length - 1].time : null,
  }
}

/**
 * 把工具入参里的路径折成「相对工作区」的形式，好跟卡上的 scope 比。
 *
 * 卡上的 scope 是相对路径（`src/dsh-butler/index.js`、`test/`），工具入参里可能是
 * 绝对路径（`D:\...\src\dsh-butler\index.js`），也可能就是相对的。
 * 反斜杠统一成正斜杠、去 ./ 、小写——Windows 上大小写不该让比对失败。
 *
 * 返回 { rel, inWorkspace }：绝对路径落在工作区外面时 inWorkspace=false，
 * rel 保留原样的绝对路径（这种写盘一律算 scope 外，没什么好含糊的）。
 */
function resolveWatchPath(raw, workspaceCwd) {
  let p = String(raw ?? '').trim().replace(/\\/g, '/')
  if (!p) return null
  const cwd = String(workspaceCwd ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '')
  const absolute = /^[A-Za-z]:\//.test(p) || p.startsWith('/')
  if (absolute) {
    if (cwd && p.toLowerCase().startsWith(cwd.toLowerCase() + '/')) {
      return { rel: p.slice(cwd.length + 1).toLowerCase(), inWorkspace: true }
    }
    // 大小写不同的同一条绝对路径也要认（盘符/目录名的大小写不固定）
    if (cwd && p.toLowerCase() === cwd.toLowerCase()) return { rel: '', inWorkspace: true }
    return { rel: p.toLowerCase(), inWorkspace: false }
  }
  p = p.replace(/^\.\//, '').replace(/\/{2,}/g, '/')
  // ../ 跑出工作区：不能算命中任何 scope，按工作区外处理。
  if (p.startsWith('../') || p === '..') return { rel: p.toLowerCase(), inWorkspace: false }
  return { rel: p.toLowerCase(), inWorkspace: true }
}

/**
 * 把卡上的 scope（相对工作区的路径数组）折成绝对路径。
 *
 * 为什么现在就要：卡上 13 张的 scope 写的是 `src/dsh-butler/index.js` 这种相对路径，
 * 能这么写全靠「板、工人会话、代码在同一个工作区」。板一旦挪到 ~/.dsh/butler/，
 * 相对路径就没了基准——所以卡自己要记住派出去时的工作区（card.workspaceCwd），
 * 这里按它把相对路径拼回绝对路径。以后做越界检测（拿工具入参的绝对路径跟这里比）
 * 就用这一份口径，别在检测处另写一套拼法。
 *
 * 规则（故意很少）：
 *   - scope 不是数组 / null → 返回 []，不抛（老卡没有这个字段是常态）
 *   - 每项先 trim，空的跳过（`['', ' ]` 这种手搓数据不该拼出一个工作区根目录）
 *   - 已是绝对路径原样返回（不 relative 化、不改大小写，检测要拿它比字面量）
 *   - 相对路径按 workspaceCwd 拼，分隔符统一成正斜杠（跟 resolveWatchPath 一个口径）
 *   - workspaceCwd 为空时，相对路径原样返回：没有基准就别编一个出来
 *
 * 不做越界判断：`../x` 拼出来落在工作区外面也照拼。判断是以后检测那一段的事，
 * 这个函数只负责「相对 → 绝对」，判断错了最坏是检测误报，不该顺手把路径改掉。
 */
export function resolveScopePaths(scope, workspaceCwd) {
  if (!Array.isArray(scope)) return []
  const base = String(workspaceCwd ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '')
  const out = []
  for (const raw of scope) {
    let item = String(raw ?? '').trim()
    if (!item) continue
    if (isAbsolutePath(item)) {
      out.push(item)
      continue
    }
    item = item.replace(/^\.\//, '').replace(/\\/g, '/')
    out.push(base ? base + '/' + item : item)
  }
  return out
}

/** 相对路径是否落在卡的 scope 里：文件要精确命中，目录项（结尾带 /）按前缀命中 */
function watchPathInScope(rel, scopeList) {
  if (!rel) return false
  for (const raw of scopeList) {
    const entry = String(raw ?? '').trim().replace(/\\/g, '/').toLowerCase()
    if (!entry) continue
    const dir = entry.endsWith('/') || entry.endsWith('**') ? entry.replace(/\*+$/, '') : ''
    if (dir) {
      if (rel === dir.replace(/\/+$/, '') || rel.startsWith(dir)) return true
      continue
    }
    if (rel === entry) return true
  }
  return false
}

/**
 * 裸名字（`state_tmp` 而不是 `state_tmp/`）的兜底：它在磁盘上**真的是个目录**时按目录算。
 *
 * 为什么要有（2026-12-01）：scope 里写目录必须带结尾斜杠，写成裸名字就只按文件精确比。
 * c64、c69/c70 全栽在这上面——工人把临时脚本放进 `state_tmp`（scope 里写的就是裸名），
 * 每张卡白报一次越界。规矩（必须写斜杠）不变，但「裸名恰好是真实目录」太容易踩，
 * 加一层探测兜底：只把「原本报越界」的翻成「不越界」，不会反过来。
 *
 * 三条硬约束：
 *   - **纯函数不动**：watchPathInScope 里一个文件系统调用都不能有（它被单测直接调用），
 *     探测全在这个薄包装里做，命中的裸名改写成 `名字/` 再交给纯函数。
 *   - **不许跑出工作区**：拼完 resolve，前缀必须还在 workspaceCwd 下面；`..`、`../outside`
 *     这类 resolve 到外面的项一律当「不是目录」，退回精确匹配。
 *   - **探测失败一律当不是目录**：statSync 抛错（不存在 / 没权限）就退回原逻辑。
 *     宁可漏判一次越界，也不能把「文件不存在」当成目录——那会让真正越界的写静默过去。
 *
 * 每个裸名一次调用里只 stat 一次（本轮这些写路径共用一份缓存）。故意不做跨调用缓存：
 * 目录会在两轮之间被建出来 / 删掉，而且同一台机器上测试反复造拆同名目录，跨轮缓存
 * 会让「没有这个目录」的用例被上一轮的 true 污染。一轮一次的代价可以忽略。
 */
export function watchPathInScopeWithDisk(rel, scopeList, workspaceCwd) {
  const list = Array.isArray(scopeList) ? scopeList : []
  let probe = null
  const decorated = []
  for (const raw of list) {
    const entry = String(raw ?? '').trim().replace(/\\/g, '/')
    // 空项、已经带 / 或 ** 的项：纯函数自己会处理，原样交过去
    if (!entry || entry.endsWith('/') || entry.endsWith('**')) {
      decorated.push(raw)
      continue
    }
    if (!probe) probe = makeBareDirProbe(workspaceCwd)
    decorated.push(probe(entry) ? entry + '/' : raw)
  }
  return watchPathInScope(rel, decorated)
}

/** 造一个「这个裸名字在 workspaceCwd 下是不是目录」的探测器（带一次调用内的缓存） */
function makeBareDirProbe(workspaceCwd) {
  const cache = new Map()
  const base = String(workspaceCwd ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '')
  if (!base) return () => false
  const root = resolve(base)
  const rootKey = root.replace(/\\/g, '/').toLowerCase()
  return (relName) => {
    if (cache.has(relName)) return cache.get(relName)
    let ok = false
    const name = String(relName ?? '').trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')
    if (name && name !== '.') {
      try {
        const target = resolve(root, name)
        const key = target.replace(/\\/g, '/').toLowerCase()
        // 必须严格在 root 下面：root 自己（比如 `x/..` 又 resolve 回来）不算目录项，
        // 否则等于给整张卡开了「工作区随便写」。
        if (key !== rootKey && key.startsWith(rootKey + '/')) ok = statSync(target).isDirectory()
      } catch {
        ok = false
      }
    }
    cache.set(relName, ok)
    return ok
  }
}

/**
 * 给一张在跑的卡做一次监督：它在碰哪些文件、有没有写、跟 scope 对不对得上。
 *
 * **只产出结论，不动卡。** 状态、abort、note 都不在这里碰——检测和处置分开，
 * 由人（或以后的处置卡）决定要不要拦。这里写错一个字的最坏后果是面板角标难看，
 * 不是把一张正在干活的卡掐掉。
 *
 * level 四档（按判定优先级从上到下）：
 *   out-of-scope  碰了 scope 外的文件（写盘才算；读别处是守则允许的）
 *   dead          会话日志已 WATCH_DEAD_IDLE_MS 没写过，**且**卡上派出也过了同样时长。
 *                 这是「这个会话彻底没人管了」，不是「在等一个慢工具」——t27 补的那一档。
 *                 判它需要读得到日志（calls 非空）和拿得到 mtime（idleMs 非 null），
 *                 任一条拿不到就不报：分不清是死了还是路径不对，宁可漏报。
 *                 **只报信号。**这里不改状态、不 abort：救一个还在正常跑长任务的会话，
 *                 代价比晚报一次大得多。
 *   stalled       距最后一次写文件已满 WATCH_STALL_WRITE_IDLE_MS，**且**派出已满 WATCH_STALL_MIN_AGE_MS
 *   ok            都对得上，而且还在写
 *
 * 两张盾：
 *   - 卡上没有 scope（老卡）→ 返回 null，不检查，也不凭空给它编一个范围
 *   - 解析不出任何 tool/call（读不到日志 / 尾部正好没有调用）→ 返回 null，不误报
 *     「空转」：没有证据不等于它没干活。（dead 也因此自动不报——它是第四档之上的结论，
 *     连结论都没有的时候不该凭空多出一个。）
 *
 * 「空转」按什么算（2026-11-28 改）：看绝对时间，不看步数。
 *   - 起点 = 最后一个 write === true 的 call 的 time；
 *     一条 write 都没有 → 用第一条 call 的 time（比 dispatchedAt 保守：派出到第一条
 *     call 之间通常只隔几秒）。
 *   - 起点拿不到（没有 calls，或 time 全是 null）→ 不报 stalled。宁可漏报。
 *   - 步数估时间不成立：跑一次全量测试是一步、三分钟，读八个小文件是八步、二十秒。
 *     当晚 c69/c71 各报一次「空转 0 分钟」，那会儿都在等测试跑完。
 *   - 只给 stalled 加时间维。越界是硬信号，派出后第一分钟碰了也是碰了，照报。
 *   - options.ageMs 缺失（老卡没有 dispatchedAt）→ 一律不报 stalled。宁可漏报。
 *   - 这里仍然是纯函数：时间也由调用方算好传进来，不在这里解析时间戳。
 */
function buildCardWatch(activity, scope, options = {}) {
  const scopeList = Array.isArray(scope) ? scope.filter((item) => typeof item === 'string' && item.trim()) : []
  if (!scopeList.length) return null
  if (!activity || !Array.isArray(activity.calls) || !activity.calls.length) return null

  const outOfScope = []
  const seen = new Set()
  for (const call of activity.calls) {
    for (const raw of call.writePaths ?? []) {
      const resolved = resolveWatchPath(raw, options.workspaceCwd)
      if (!resolved) continue
      if (resolved.inWorkspace && watchPathInScopeWithDisk(resolved.rel, scopeList, options.workspaceCwd)) continue
      const label = resolved.rel || String(raw)
      if (seen.has(label)) continue
      seen.add(label)
      outOfScope.push(label)
    }
  }

  // 派出后过了多久。没传 / 传了乱七八糟的值 → null，走「宁可漏报」那一档。
  const ageMs = Number.isFinite(Number(options.ageMs)) && Number(options.ageMs) >= 0
    ? Number(options.ageMs)
    : null

  // 最后一次写盘的时刻。一条 write 都没有 → 退到第一条 call 的时间。
  // 全拿不到（没有 time 字段）→ null，不报 stalled。
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now()
  let lastWriteAt = null
  for (const call of activity.calls) {
    if (call.write && Number.isFinite(call.time)) lastWriteAt = call.time
  }
  if (lastWriteAt === null) {
    const first = activity.calls[0]?.time
    if (Number.isFinite(first)) lastWriteAt = first
  }
  const idleWriteMs = lastWriteAt === null ? null : Math.max(0, nowMs - lastWriteAt)

  // 「日志多久没写了」。null = 拿不到（日志不存在/读不到/没有 mtime），
  // 这时候**不能**当成 0 秒，也不能当成很久——分不清是死了还是路径不对，一律不判 dead。
  const idleLogMs = Number.isFinite(options.idleMs) ? Math.max(0, options.idleMs) : null

  // 三档的优先级：越界 > dead > 空转 > ok。
  //
  // 为什么 dead 排在 stalled 前面：dead 的判据里日志静默 2 小时，早就越过
  // 空转的 15 分钟线了，不排前面的话死掉的会话永远显示成「空转」，
  // 而「空转」读起来像「在等一个慢工具」——这正是要补的那个误读。
  //
  // 为什么越界还排最前：越界是硬信号（碰了 scope 外的文件），跟会话活不活
  // 无关，死了的会话也该把「它碰过什么」说清楚。
  //
  // 为什么 dead 要 ageMs（dispatchedAt）也过线：日志 mtime 是这**一个会话**
  // 的，卡上的 dispatchedAt 是这**一次派活**的。上一任留下的老日志 + 刚重派
  // 的新会话，只看日志会立刻把新会话判死。宁可漏报。
  let level = 'ok'
  if (outOfScope.length) level = 'out-of-scope'
  else if (
    idleLogMs !== null
    && idleLogMs >= WATCH_DEAD_IDLE_MS
    && ageMs !== null
    && ageMs >= WATCH_DEAD_IDLE_MS
  ) level = 'dead'
  else if (
    idleWriteMs !== null
    && idleWriteMs >= WATCH_STALL_WRITE_IDLE_MS
    && ageMs !== null
    && ageMs >= WATCH_STALL_MIN_AGE_MS
  ) level = 'stalled'

  const idleMs = idleLogMs ?? 0
  return {
    at: new Date(nowMs).toISOString(),
    idleMin: Math.round(idleMs / 60_000),
    // 最后一次写文件距今几分钟。面板/CLI 以后要看这个：
    // 「空转」的直接证据是它，不是步数。拿不到起点时留 null（不写假的 0）。
    idleWriteMin: idleWriteMs === null ? null : Math.round(idleWriteMs / 60_000),
    level,
    outOfScope: outOfScope.slice(0, 8),
    recentTools: activity.recentTools.slice(0, WATCH_RECENT_TOOLS),
  }
}

/**
 * 数这个会话被压缩过几次。压缩记录不在文件头，必须整份解压才数得到，
 * 所以只给卡片认领的会话算（24 个会话里有 19MB 的巨型日志）。
 */
export async function summarizeCompaction(file) {
  let buf
  try {
    buf = await readFile(file)
  } catch {
    return { compactions: 0, prunes: 0 }
  }
  let compactions = 0
  let prunes = 0
  for (const line of decodeAllFrames(buf).split('\n')) {
    if (!line.includes('compaction/')) continue
    let record
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    if (record.type === 'compaction/start') compactions += 1
    else if (record.type === 'compaction/prune') prunes += 1
  }
  return { compactions, prunes }
}

async function readJson(path) {
  const text = await readFile(path, 'utf8')
  return JSON.parse(text)
}

// —— 原子写的 rename 重试（c102）——
// withFileLock 管得住两个**写者**排队，管不住**读句柄**：杀软扫描 / OneDrive 同步 /
// 编辑器 / 索引服务在那一瞬间开着 board.json，Windows 上 rename 直接返回 EPERM
// （实测连抛三次）。会话其实已经跑完了，整次写入却失败，卡状态停在旧值上。
// 所以只给 rename 这一句加重试；mkdir（recursive 幂等）和 writeFile（新建 tmp）不用。
//
// 只重试这三种：都是「别人占着句柄，过一会儿就好」。写死成白名单，
// 不做「除了这些以外都重试」——那会把磁盘满、跨卷这种真问题多掩盖五遍然后照样失败。
// 特别地 EEXIST 不在里面：写 board.json 时 tmp 名字撞了是 bug，不是竞争。
const RENAME_RETRYABLE_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
// 重试前的等待（毫秒）：总共 5 段 = 最多 6 次尝试，累计 620ms。
// 太短没意义（对方句柄还没放），太长会把面板写盘拖成秒级。
export const RENAME_RETRY_DELAYS = Object.freeze([20, 40, 80, 160, 320])

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// rename 抽成模块级引用，只为让测试塞一个「前 N 次必抛 EPERM」的假实现。
// 生产路径上它就是 node:fs/promises 的 rename，别的调用方不受影响。
let renameImpl = rename
let lastRenameAttemptState = null
let lastRenameFailureState = null

/** 测试专用：传 null 恢复真的 rename。生产代码不该调。 */
export function setRenameImplForTest(impl) {
  renameImpl = impl ?? rename
}

// settleRound 是 apply 闭包里的 const，外面够不着。要验证「一轮失败怎么记账」就得有个
// 能把它替换掉的缝——照 renameImpl 的老套路，模块级引用 + 一个 setter，生产路径上保持
// null，谁都不传就还是真的 settleRound。
let settleRoundImplForTest = null

/** 测试专用：传一个 async (options) => round 的假实现来制造失败；传 null 恢复。 */
export function setSettleRoundImplForTest(impl) {
  settleRoundImplForTest = typeof impl === 'function' ? impl : null
}

/** 最近一次原子写的重试情况（成功也记）：{attempts, retries, code, from, to} 或 null。 */
export function lastRenameAttempt() {
  return lastRenameAttemptState
}

/** 最近一次**耗尽重试**的现场：{attempts, retries, code, from, to}；成功后清成 null。 */
export function lastRenameFailure() {
  return lastRenameFailureState
}

// c136：写板成功后的通知钩子。订阅者（SSE）在 apply 里按本次实例订阅，
// 钩子放模块级是因为 writeJsonAtomic 是顶层函数，拿不到 apply 闭包。
// 只传被写入的文件路径，由订阅方自己决定要不要广播（board.json 之外的缓存不推）。
const jsonWriteListeners = new Set()

// 导出只是为了测试能直接打它；签名仍是 (path, value)，12 处调用点不用改。
export async function writeJsonAtomic(path, value) {
  await mkdir(dirname(path), { recursive: true })
  const tmp = path + '.tmp-' + process.pid
  await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8')
  const record = { attempts: 0, retries: 0, code: null, from: tmp, to: path }
  for (let attempts = 1; ; attempts += 1) {
    try {
      await renameImpl(tmp, path)
      record.attempts = attempts
      record.retries = attempts - 1
      record.code = null
      lastRenameAttemptState = record
      // 成功就把上一次的失败现场清掉：accessor 报的是「当前是否有现场」。
      lastRenameFailureState = null
      // c136：写盘成功之后通知订阅者（SSE 的 /butler/api/events）。
      // 放在 rename 成功之后而不是函数入口：写失败时 tmp 还在、盘上没变，不能广播。
      // 监听器抛错不能影响写盘结果——写回去的东西已经落盘了。
      for (const listener of jsonWriteListeners) {
        try {
          listener(path)
        } catch {
          // 广播失败只影响刷新提醒，不影响这次写盘。
        }
      }
      return
    } catch (error) {
      const code = error?.code ?? ''
      record.attempts = attempts
      record.retries = attempts - 1
      record.code = code
      lastRenameAttemptState = record
      // 不可恢复的码 / 延迟用完 —— 抛给调用方，且**不删 tmp**：留给人看现场。
      if (!RENAME_RETRYABLE_CODES.has(code) || record.retries >= RENAME_RETRY_DELAYS.length) {
        lastRenameFailureState = { ...record }
        throw error
      }
      await sleep(RENAME_RETRY_DELAYS[record.retries])
    }
  }
}

/**
 * 某个 cwd 目录下所有会话的体量（压缩后的会话日志大小 + 最后修改时间）。
 * 传了 archived（归档 id 集合）就跳过这些会话：用户归档过的不该再出现在面板上。
 */
async function collectSessions(sessionsRoot, cwd, archived = null) {
  const out = []
  const dir = join(sessionsRoot, encodeCwd(cwd))
  let entries = []
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (archived && archived.has(normalizeSessionId(entry.name))) continue
    const sessionDir = join(dir, entry.name)
    let files = []
    try {
      files = await readdir(sessionDir, { withFileTypes: true })
    } catch {
      continue
    }
    let bytes = 0
    let mtime = 0
    let main = ''
    for (const file of files) {
      if (!file.isFile()) continue
      const full = join(sessionDir, file.name)
      try {
        const info = await stat(full)
        bytes += info.size
        if (info.mtimeMs > mtime) mtime = info.mtimeMs
        if (/\.jsonl\.zstd$/.test(file.name)) main = full
      } catch {
        /* 文件正在写，跳过 */
      }
    }
    out.push({ id: entry.name, bytes, mtime, file: main })
  }
  out.sort((a, b) => b.mtime - a.mtime)
  return out
}

function json(res, status, body) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(body))
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
      if (raw.length > 2_000_000) req.destroy()
    })
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {})
      } catch {
        resolve({})
      }
    })
    req.on('error', () => resolve({}))
  })
}

/** 绝对路径校验：win 盘符开头，或 posix 以 / 开头；相对路径一律拒绝（防穿越）。 */
export function isAbsolutePath(p) {
  return /^[A-Za-z]:[\\/]/.test(p) || /^\//.test(p)
}

/**
 * 空白板：工作区合法、目录也在，但里面还没有 board.json 时用的兜底结构。
 * 只在内存里当「这个工作区还没开张」用；真要写（建卡/改卡）才落盘成 board.json。
 * 读路径绝不因为它是空白板就往人家工作区里塞文件。
 */
/**
 * 当前 board.json 顶层 schema 版本。缺这个字段的旧板在 normalizeBoard/migrateBoard
 * 里补成这个数并标 migrated（只读路径不改磁盘，下一次正常写板才落盘）。
 */
export const BOARD_SCHEMA_VERSION = 1

export function blankBoard() {
  return { schemaVersion: BOARD_SCHEMA_VERSION, project: '', mainline: '', cards: [], proposals: [] }
}

/**
 * 把旧版 board 迁到当前 schema 版本（纯函数，不碰磁盘）。
 *
 * 返回 { board, migrated, corrupt, reason }：
 *   - schemaVersion 缺失：视为旧板，补当前版本，migrated: true
 *   - 当前版本：直通，migrated: false
 *   - 版本比当前高：corrupt: true，reason 说明不兼容，不静默降级
 *   - 版本号不是正整数：corrupt: true（不是合法版本）
 * 以后加版本就在 switch 里逐级迁移；当前只有 v1，直通。
 */
export function migrateBoard(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { board: raw, migrated: false, corrupt: false, reason: '' }
  }
  const version = raw.schemaVersion
  if (version === undefined) {
    return {
      board: { ...raw, schemaVersion: BOARD_SCHEMA_VERSION },
      migrated: true,
      corrupt: false,
      reason: '',
    }
  }
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    return {
      board: raw,
      migrated: false,
      corrupt: true,
      reason: 'schemaVersion 不合法（' + JSON.stringify(version) + '），只认正整数',
    }
  }
  if (version > BOARD_SCHEMA_VERSION) {
    return {
      board: raw,
      migrated: false,
      corrupt: true,
      reason: 'schemaVersion ' + version + ' 比支持的当前版本 ' + BOARD_SCHEMA_VERSION
        + ' 高，版本不兼容（不降级、不丢字段）',
    }
  }
  let board = raw
  let migrated = false
  switch (version) {
    case 1:
      // 当前版本：直通 + 归一（归一在 normalizeBoard 里做）。
      break
    default:
      // 预留：将来新增更老版本时在这里逐级往上迁，再把 migrated 置 true。
      break
  }
  return { board, migrated, corrupt: false, reason: '' }
}

// 卡片状态的合法全集。别拿 SETTLE_KIND_STATUS 的值域当状态表——那张表是
// 「结算原因 → 状态」的映射，值域碰巧相同，但语义是另一回事，改一处不会带动另一处。
export const CARD_STATUSES = Object.freeze(['todo', 'doing', 'review', 'done', 'blocked'])
const CARD_STATUS_SET = new Set(CARD_STATUSES)

/**
 * 把读进来的 board.json 洗成一个能用的板（c103）。分三层，粒度从粗到细：
 *
 *   1. 顶层不是对象（数组 / null / 字符串）→ 空板 + 一条 console.error
 *   2. cards 不是数组（字符串 / 数字 / 没有这个键）→ 空板 + 一条 console.error
 *   3. 单张卡不合格 → **只扔这一张**，其余照常返回；status 认不出就落回 'todo'
 *
 * 为什么要这一层：以前 readJson 一抛，20 多个接口一起报「读不到 board.json」，
 * 手改时少一个大括号整块看板就空了。而 board.json 本来就是要手改的（AGENTS.md
 * 「单一真相，手改先备份」），所以坏一个字该降级，不该让整个工作区瘫掉。
 *
 * 为什么 status 认不出要落回 todo 而不是扔卡：未来版本写进来的新状态（比如 'archived'），
 * 老版本宁可把它当待办（看得见、能重派），也不该让它整张消失。
 *
 * 为什么坏卡也要喊一声：容错是给手改兜底的，不是替人把错藏起来。看不见的降级
 * 会让用户以为「卡被程序吃掉了」。日志里一定带上是第几张卡、哪一处不合格。
 *
 * 纯函数：不改 raw，不碰磁盘，只回一个 { board, corrupt, reason }。readBoardOrBlank
 * 拿它的 corrupt 决定 missing 怎么给，写路径拿 reason 拼「这次为什么不改盘」。
 */
export function normalizeBoard(raw) {
  const blank = (why) => {
    console.error('[butler] board.json ' + why + '，按空板继续（原文件没动，改坏了先修好它）')
    return { board: blankBoard(), corrupt: true, reason: why, migrated: false }
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    const actual = Array.isArray(raw) ? '数组' : raw === null ? 'null' : typeof raw
    return blank('顶层不是一个对象（实际是' + actual + '）')
  }
  if (!Array.isArray(raw.cards)) {
    const actual = raw.cards === undefined ? '没有这个键' : typeof raw.cards
    return blank('cards 不是数组（' + actual + '）')
  }
  const migration = migrateBoard(raw)
  if (migration.corrupt) return blank(migration.reason)
  const cards = []
  migration.board.cards.forEach((card, index) => {
    const at = '第 ' + (index + 1) + ' 张卡'
    if (card === null || typeof card !== 'object' || Array.isArray(card)) {
      console.error('[butler] board.json ' + at + '不是一个对象，已跳过（其余卡照常读出）')
      return
    }
    const id = typeof card.id === 'string' ? card.id.trim() : ''
    if (!id) {
      console.error('[butler] board.json ' + at + '的 id 不是非空字符串，已跳过（其余卡照常读出）')
      return
    }
    const status = typeof card.status === 'string' && CARD_STATUS_SET.has(card.status) ? card.status : 'todo'
    // 状态本来就是对的就原样放回同一个对象（合法板要逐字不变），
    // 只有补/改过状态时才拷贝一张，绝不原地改调用方手里那份。
    cards.push(status === card.status ? card : { ...card, status })
  })
  return {
    board: { ...migration.board, cards },
    corrupt: false,
    reason: '',
    migrated: migration.migrated,
  }
}

/**
 * 板读出来是降级空板（corrupt）时给用户的统一说法。
 *
 * 为什么写路径一律挡住、而不是照空白板写回去：降级出来的空板写下去，就是把用户
 * 手改坏的那个文件覆盖成「一张卡都没有」——那才是真丢卡。容错的边界是
 * 「只降级、只记日志、不写盘」，写盘必须等人把文件修好。
 */
const corruptBoardError = (boardPath) => 'board.json 内容坏了（不是合法 JSON 或结构不对），'
  + '这次没读卡、也没写盘。先把 ' + boardPath + ' 修好（或从 board.json.bak-… 恢复）再试；'
  + '不会自动覆盖它。'

/** 目录存在且真的是目录；路径指向文件、没权限、不存在一律 false。 */
function isDirectory(p) {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

/**
 * 「这个配置项没配」的判定。空串、纯空白、null、undefined 都算没配。
 *
 * 为什么不能只看 `=== ''`：cordis.patch.yml 里写字面 `boardPath:` 出来的是 null，
 * 有人手写成 `''` 也是空串，用户把整行注释掉又是 undefined。对插件来说这三种
 * 意思完全一样——「我没指定，你看着办」，所以出口统一成一个布尔。
 */
export function isUnsetConfig(value) {
  return value === undefined || value === null || String(value).trim() === ''
}

/**
 * 推导工作区目录（c6 分享第一关：换机器不用手改路径）。
 *
 * 顺序固定三条，取第一个**真实存在且是目录**的：
 *   1. process.env.DSH_WORKSPACE —— 给「插件装在 A、管 B 工作区」的显式指定留口
 *   2. process.cwd()             —— DSH 进程的工作目录，装完即用就是这个
 *   3. dshHome()                 —— 最后兜底，一定有个位置能放板
 *
 * 为什么每条都要 stat：环境变量写错、cwd 是个被删掉的目录都可能发生。
 * 直接拿字符串拼路径的话，插件会把 board.json 写到不存在的地方，
 * 小窗报「读不到板」而不是「你这个路径不对」——排障时差这一句。
 */
export function deriveWorkspaceCwd(env = process.env) {
  const candidates = [env.DSH_WORKSPACE, process.cwd(), dshHome()]
  for (const raw of candidates) {
    const candidate = typeof raw === 'string' ? raw.trim() : ''
    if (!candidate) continue
    if (isDirectory(candidate)) return candidate
  }
  // 一条都不成立：dshHome() 是最后一条候选，理论上总会返回，这里只是不让函数返回 undefined。
  return dshHome()
}

/**
 * 算出这次 apply 真正要用的 boardPath / workspaceCwd，并记下**哪个是推导来的**。
 *
 * 规则（c6）：
 *   - config 里显式给了 boardPath   ⇒ 原样用，哪怕它指向的文件还不存在（用户自己的选择）
 *   - 没给 boardPath、给了 workspaceCwd ⇒ boardPath = <workspaceCwd>/board.json
 *   - 两个都没给                   ⇒ 先 deriveWorkspaceCwd()，再拼 board.json
 *   - 显式给了 workspaceCwd 但没给 boardPath ⇒ workspaceCwd 照样算「用户指定的」
 *
 * derived 只看 boardPath 是怎么来的：workspaceCwd 显式给了、boardPath 没给，
 * 那个 board.json 仍然是推导出来的，面板要说实话。
 *
 * @returns {{boardPath: string, workspaceCwd: string, derived: boolean, derivedFrom: string}}
 */
export function derivePaths(rawConfig = {}, env = process.env) {
  const cfg = rawConfig && typeof rawConfig === 'object' ? rawConfig : {}
  const explicitBoard = isUnsetConfig(cfg.boardPath) ? '' : clean(cfg.boardPath)
  const explicitWs = isUnsetConfig(cfg.workspaceCwd) ? '' : clean(cfg.workspaceCwd)

  // 工作区：显式优先，没有就按 env → cwd → home 推。
  const derivedWs = !explicitWs
  const workspaceCwd = explicitWs || deriveWorkspaceCwd(env)

  if (explicitBoard) {
    return { boardPath: explicitBoard, workspaceCwd, derived: false, derivedFrom: 'config.boardPath' }
  }
  return {
    boardPath: join(workspaceCwd, 'board.json'),
    workspaceCwd,
    // boardPath 是推出来的，就算 workspaceCwd 是用户给的也算推导——
    // 用户要能看见「插件自己挑了这个文件」，不然换机器又得猜。
    derived: true,
    derivedFrom: derivedWs ? 'workspace' : 'config.workspaceCwd',
  }
}

/**
 * 按请求里的 ws 参数解析本次请求对应的板路径与会话收集根。
 * ws 是 encodeURIComponent 过的绝对路径；空/非法/目录不存在时回落 config 的静态默认。
 * opts: { boardPath, workspaceCwd }
 *
 * 判定只看「工作区目录在不在」，不看「里面有没有 board.json」——
 * 没有板就等于空白板（blankBoard），交给调用方按空板处理。
 * 早先的写法是「有 board.json 才切过去，否则回落默认板」，结果 11 个工作区里
 * 9 个没建板的在工作区里全显示默认工作区的卡，等于切不过去。
 */
export function resolveBoardForReq(req, opts = {}) {
  let ws = ''
  if (req?.url) {
    try {
      ws = new URL(req.url, 'http://dsh.internal').searchParams.get('ws') ?? ''
    } catch {
      ws = ''
    }
  }
  if (ws && isAbsolutePath(ws) && isDirectory(ws)) {
    return { ws, boardPath: join(ws, 'board.json'), workspaceCwd: ws }
  }
  return {
    ws: '',
    boardPath: opts.boardPath || join(HERE, 'board.json'),
    workspaceCwd: opts.workspaceCwd ?? '',
  }
}

/**
 * 错误留痕（c132）：最近 N 条错误放内存环形缓冲，同时 best-effort 写审计
 * <audit>/<YYYY-MM>.jsonl（event=butler_error）。审计写失败只 warn，绝不反过来
 * 让主流程失败——失败很可能正是写盘写不了，不能因为留痕再炸一次。
 */
export const ERROR_HEALTH_LIMIT = 20
const errorHealth = { recent: [], count: 0 }

/** 给 state() 用的快照：recent 最多 ERROR_HEALTH_LIMIT 条，count 是累计条数。 */
export function errorsHealthView() {
  return { recent: errorHealth.recent.slice(), count: errorHealth.count }
}

/** 测试用：清空内存里的错误缓冲，免得套件之间互相影响。 */
export function resetErrorsHealthForTest() {
  errorHealth.recent = []
  errorHealth.count = 0
}

/**
 * 记一条错误：先入内存（不管盘上写不写得进去），再写审计；审计写失败吞掉并 warn。
 * 返回入缓冲的那条记录，调用方照旧走原来的返回值。
 */
async function recordError(record = {}, boardPath) {
  const entry = {
    ts: typeof record.ts === 'string' && record.ts ? record.ts : new Date().toISOString(),
    where: record.where ?? null,
    message: String(record.message ?? ''),
    cardId: record.cardId ?? null,
    sessionId: record.sessionId ?? null,
  }
  errorHealth.count += 1
  errorHealth.recent.push(entry)
  if (errorHealth.recent.length > ERROR_HEALTH_LIMIT) {
    errorHealth.recent.splice(0, errorHealth.recent.length - ERROR_HEALTH_LIMIT)
  }
  try {
    await appendError(entry, { boardPath })
  } catch (auditError) {
    console.warn('[butler] 错误审计写失败：' + String(auditError?.message ?? auditError))
  }
  return entry
}

/**
 * 读侧取板：没有 board.json 就返回空白板（missing=true），不抛、不建文件。
 *
 * 内容坏掉（不是合法 JSON / 顶层不是对象 / cards 不是数组）时不再往上抛，
 * 改成空板 + corrupt=true：板上确实有这个文件，所以 missing 必须是 false——
 * 上层靠 missing 区分「你没有板」和「你的板坏了」，文案完全不同。
 *
 * 除这两种以外的读错（EACCES、EISDIR、磁盘没响应）照旧抛出去：那不是内容问题，
 * 遮成空板只会让人以为卡丢了。
 */
export async function readBoardOrBlank(boardPath) {
  let raw
  try {
    raw = await readJson(boardPath)
  } catch (error) {
    if (error?.code === 'ENOENT') return { board: blankBoard(), missing: true, corrupt: false }
    // JSON.parse 的 SyntaxError 没有 code，readFile 的错误都有。用这个区分
    // 「内容坏了」和「文件读不出来」，别拿 message 文本去猜。
    if (error instanceof SyntaxError || error?.name === 'SyntaxError') {
      console.error(
        '[butler] ' + boardPath + ' 不是合法 JSON，按空板继续（原文件没动，改坏了先修好它）：'
          + String(error?.message ?? error),
      )
      await recordError(
        { where: 'read_board_bad_json', message: String(error?.message ?? error) },
        boardPath,
      )
      return { board: blankBoard(), missing: false, corrupt: true }
    }
    throw error
  }
  const { board, corrupt, reason, migrated } = normalizeBoard(raw)
  if (corrupt) {
    console.error('[butler] ' + boardPath + ' 结构不对：' + reason)
    await recordError(
      { where: 'read_board_corrupt', message: String(reason ?? '') },
      boardPath,
    )
  }
  return { board, missing: false, corrupt, migrated: migrated === true }
}

/**
 * 路径归一化：realpath 成功就用真身，失败（路径还不存在/没权限）退回原串。
 * 只用来做等值比较，不改写任何状态。
 */
function normalizePathForMatch(p) {
  const raw = String(p ?? '').trim()
  if (!raw) return ''
  let resolved = raw
  try {
    resolved = realpathSync(raw)
  } catch { /* 路径不存在就按原样比 */ }
  return resolved.replace(/[\\/]+$/, '').toLowerCase()
}

/**
 * 按层读守则文件并拼起来（c97）。
 *
 * `layers` 是「每一层一组候选绝对路径」，层内前一个不通就试后一个（工作区那份优先，
 * 插件自带兜底）。每层最多取一份；哪层读不到就跳过那层，两层都没读到返回空串
 * （dispatch 就不拼这段，不报错）。两层都非空时用**一个空行**拼起来，通用层在前。
 *
 * 拆成模块级函数是为了让测试能直接喂假路径：`readWorkerRules` 是 apply 里的闭包，
 * 壳子外面碰不到，而「两个都没有要返回空串」这条根本没法在真源码树上造出来
 * （插件自带那两份永远在）。
 */
export async function readRulesLayers(layers, options = {}) {
  const expand = typeof options.expand === 'function' ? options.expand : (text) => text
  const parts = []
  for (const candidates of layers) {
    const seen = new Set()
    let picked = ''
    for (const file of candidates) {
      const key = normalizePathForMatch(file) || file
      if (seen.has(key)) continue
      seen.add(key)
      try {
        const text = await readFile(file, 'utf8')
        if (text.trim()) {
          picked = expand(text.trim())
          break
        }
      } catch { /* 没有就试下一个候选 */ }
    }
    if (picked) parts.push(picked)
  }
  return parts.join('\n\n')
}

/**
 * 按工作区绝对路径反查 workspace.json 里的工作区 id。
 *
 * 为什么需要：`sessionController.create` 只有传 `workspaceId` 那条分支才会调
 * `workspace.attachSession`，会话才会进 `sessionIds` 索引、面板才看得见。
 * 只传 `cwd` 建出来的会话能跑，但永远不进索引。
 *
 * 读不到 / JSON 坏了 / 没匹配到，一律返回 ''，调用方退回按 cwd 建会话（不比现在差）。
 */
export async function findWorkspaceIdByPath(targetPath) {
  const want = normalizePathForMatch(targetPath)
  if (!want) return ''
  let state
  try {
    state = await readJson(workspaceStatePath())
  } catch {
    return ''
  }
  const table = state?.tables?.workspaces
  if (!table || typeof table !== 'object') return ''
  for (const [id, record] of Object.entries(table)) {
    if (!record || typeof record !== 'object') continue
    if (normalizePathForMatch(record.path) === want) return id
  }
  return ''
}

/**
 * Host 头白名单：只认本机这四种写法（可带端口）。
 *
 * 为什么需要：`isLoopback` 看的是 `req.socket.remoteAddress`，浏览器发来的请求永远
 * 是 `127.0.0.1`。所以任意网页把 `evil.com` 解析到 127.0.0.1（DNS rebinding）之后，
 * 同源策略失效、回环判断也失效——只有 Host 头能区分「用户自己开的面板」和「陌生域名
 * 借道打进来的请求」。空 Host 一律拒：宁可让人手开一次，也不静默放行。
 *
 * @param {unknown} hostHeader `req.headers.host` 原值
 * @returns {boolean}
 */
export function isLocalHostHeader(hostHeader) {
  const raw = String(hostHeader ?? '').trim().toLowerCase()
  if (!raw) return false
  // 裸 IPv6 loopback：Host 头里没有端口可拆。
  if (raw === '::1') return true
  let hostname = raw
  let port = ''
  let portBoth = false
  if (raw.startsWith('[')) {
    const close = raw.indexOf(']')
    if (close < 0) return false
    hostname = raw.slice(0, close + 1)
    const rest = raw.slice(close + 1)
    if (rest) {
      if (!rest.startsWith(':')) return false
      port = rest.slice(1)
      portBoth = true
    }
  } else if (raw.includes(':')) {
    const at = raw.indexOf(':')
    // 多个冒号 = 裸 IPv6 想带端口，不是我们认的写法。
    if (raw.indexOf(':', at + 1) >= 0) return false
    hostname = raw.slice(0, at)
    port = raw.slice(at + 1)
    portBoth = true
  }
  // 有冒号就必须有端口：`127.0.0.1:` / `[::1]:` 都不是合法 Host，不猜。
  if (portBoth && !/^\d+$/.test(port)) return false
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]'
}

// 「弹出面板」= 让 Edge 用 `--app` 开一个无边框小窗（t95 / c95）。
//
// 为什么不用 window.open：宿主主进程会把它拦下来交给系统浏览器，开出来的是带标签栏
// 的普通网页（标题还会变成「…和另外 N 个页面」），用户还得自己裁窗口。服务端自己
// spawn Edge --app 才是真的独立小窗，而且尺寸由这里说了算。
//
// **必须**带独立 `--user-data-dir`：不带的话 Edge 会把新窗口并进主实例，标签栏、
// 最小化到 (-32000,-32000) 唤不回来这些毛病全回来。`--single-process` 在本机 Edge
// 起不来（0 进程），别加。

/** 候选 Edge 路径：环境变量优先，然后是本机两个 Program Files（实测只有 x86 那份）。 */
function edgeCandidates() {
  return [
    String(process.env.BUTLER_EDGE ?? '').trim(),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean)
}

/**
 * 找到本机 Edge 可执行文件。全都没有返回 `''`（调用方据此报「没找到 Edge」）。
 * @returns {string}
 */
export function resolveEdgeExe() {
  for (const candidate of edgeCandidates()) {
    try {
      if (existsSync(candidate)) return candidate
    } catch {
      // 路径非法 / 权限不对：当作没有，继续试下一个。
    }
  }
  return ''
}

/** 面板小窗用的高度档：太短看不见内容，太高会在 1536×864 的屏上顶出屏幕。 */
const POPOUT_MIN_HEIGHT = 480
const POPOUT_MAX_HEIGHT = 800
const POPOUT_DEFAULT_HEIGHT = 680
const POPOUT_WIDTH = 420

/** 记「这只窗口还开着」的文件名，落在小窗自己的 profile 目录里。 */
const POPOUT_PID_FILE = 'butler-window.json'

/** 小窗的固定 profile 目录（localStorage 全靠它，不能每次换新的）。 */
export function popOutProfileDir() {
  return join(String(process.env.LOCALAPPDATA ?? '') || homedir(), 'butler-panel-profile')
}

/**
 * 读上一次起的那只窗口的 pid（没有/读坏了都返回 0）。
 * @param {string} profileDir
 * @returns {number}
 */
function readPopOutPid(profileDir) {
  try {
    const raw = JSON.parse(readFileSync(join(profileDir, POPOUT_PID_FILE), 'utf8'))
    const pid = Number(raw?.pid)
    return Number.isInteger(pid) && pid > 0 ? pid : 0
  } catch {
    return 0
  }
}

/**
 * 写/清那只 pid 记录。失败了不算错——只是下一次点「弹出」会退化成「看不见已有窗口」。
 * @param {string} profileDir
 * @param {number} pid 0 = 清掉
 */
function writePopOutPid(profileDir, pid) {
  try {
    mkdirSync(profileDir, { recursive: true })
    const file = join(profileDir, POPOUT_PID_FILE)
    if (!pid) {
      rmSync(file, { force: true })
      return
    }
    writeFileSync(file, JSON.stringify({ pid, at: new Date().toISOString() }), 'utf8')
  } catch {
    // profile 目录不可写（权限/被占）：窗口照样能开，只是下次认不出来。
  }
}

/** pid 还活着吗（signal 0 = 只探活，不真发信号）。 */
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM = 进程在，只是不归我们管；ESRCH 才是真没了。
    return error?.code === 'EPERM'
  }
}

/**
 * 起一个 Edge `--app` 小窗指向面板。
 *
 * 安全边界：**只收 ws 目录**，URL 一律服务端自己拼（origin 取自已校验过的 Host 头）。
 * 前端传什么 URL 都不会进 spawn 的参数表。
 *
 * @param {{ws?: unknown, h?: unknown, availH?: unknown}} body
 * @param {{headers?: Record<string, unknown>}} req 用来看 Host 头拼 origin
 * @param {{spawn?: Function}} [deps] 测试用来替掉真 spawn
 * @returns {{ok: boolean, error?: string, pid?: number, width?: number, height?: number}}
 */
export function popOutWindow(body = {}, req = {}, deps = {}) {
  const ws = String(body?.ws ?? '').trim()
  if (!ws || !isAbsolutePath(ws) || !isDirectory(ws)) {
    return { ok: false, error: 'ws 不是有效目录：' + (ws || '(空)') }
  }
  const edge = resolveEdgeExe()
  if (!edge) {
    return { ok: false, error: '没找到 Edge（试过 ' + edgeCandidates().join('、') + '）' }
  }
  const host = String(req?.headers?.host ?? '').trim()
  if (!isLocalHostHeader(host)) {
    return { ok: false, error: '只允许从本机面板弹出' }
  }

  let height = Number(body?.h)
  if (!Number.isFinite(height)) height = POPOUT_DEFAULT_HEIGHT
  height = Math.round(height)
  if (height < POPOUT_MIN_HEIGHT) height = POPOUT_MIN_HEIGHT
  if (height > POPOUT_MAX_HEIGHT) height = POPOUT_MAX_HEIGHT
  const availH = Number(body?.availH)
  if (Number.isFinite(availH) && availH > 0) {
    height = Math.min(height, Math.round(availH))
  }

  const url = 'http://' + host + '/butler/panel?ws=' + encodeURIComponent(ws)
  const profileDir = popOutProfileDir()
  // Edge 是单实例的：同一个 profile 第二次 spawn，新进程会立刻退出，**而且不会把
  // 已经在的那只窗口提到前台**。以前这里闭眼 spawn 完就回 ok:true，人看到的是
  // 「点了没反应」。现在先认一遍上次记下的 pid：还活着就直说 alreadyOpen，不 spawn。
  const knownPid = readPopOutPid(profileDir)
  if (knownPid && isPidAlive(knownPid)) {
    return { ok: true, alreadyOpen: true, pid: knownPid, width: POPOUT_WIDTH, height }
  }

  const args = [
    '--app=' + url,
    '--user-data-dir=' + profileDir,
    '--window-size=' + POPOUT_WIDTH + ',' + height,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-sync',
    '--disable-background-networking',
    '--disable-breakpad',
  ]

  const spawnImpl = typeof deps.spawn === 'function' ? deps.spawn : spawnProcess
  // detached + ignore：DSH 重启/退出不该带走这个窗，也不抢它的 stdio。
  const child = spawnImpl(edge, args, { detached: true, stdio: 'ignore' })
  // 异步 error（路径被删/权限不对）不接住会变成 unhandled 'error'，直接把宿主带崩。
  if (typeof child?.on === 'function') child.on('error', () => {})
  if (typeof child?.unref === 'function') child.unref()
  const pid = child?.pid ?? 0
  // 记下来「这只窗口开着」：下次点「弹出」就能凭它认出 alreadyOpen，而不是默默
  // spawn 一个立刻退出的进程、再回一个什么都没发生的 ok:true。
  writePopOutPid(profileDir, pid)
  return { ok: true, alreadyOpen: false, pid, width: POPOUT_WIDTH, height }
}

export function apply(ctx, rawConfig = {}) {
  const config = defaultConfig(rawConfig)

  // —— 路径推导（c6：分享出去的第一个硬障碍）——
  //
  // 为什么在这里、而不是放在每个用 config.boardPath 的地方：
  // 这个文件里读板路径的地方有二十几处（state / 派卡 / 结算 / 写标 / 开张…），
  // 每处各推一次就会推出不同结果。所以只在 apply 开始时算一次，写回 config，
  // 后面所有代码看到的都是同一个已解析值，不必知道它是推出来的还是配的。
  //
  // 为什么必须放在 `...rawConfig` 之后：spread 会把上面的默认 '' 覆盖成配置里的值。
  // 配置里那两项留空（或整行注释掉）时，spread 进来的仍是空，这里才动手推导。
  //
  // 推导**不静默**：结果连同 derived 标志进 /butler/api/state 和 /ping，
  // 用户在面板/CLI 上一眼能看到插件到底在读哪个文件（见 configSummary）。
  const derivedPaths = derivePaths(rawConfig)
  config.boardPath = derivedPaths.boardPath
  config.workspaceCwd = derivedPaths.workspaceCwd

  /**
   * 配置摘要：插件到底在读哪块板、哪个工作区，以及这些值是配的还是推的。
   *
   * 为什么要把 derived 摆到接口上：推导本身是好事（换机器不用手改），
   * 但「悄悄换了个路径」比「读不到」更难查——用户看到界面上的卡不对，
   * 会以为是板坏了，而不是「插件在另一个目录找板」。所以每个能问状态的路由
   * 都把这份摘要带上，用户随时能核对自己在改的是不是插件在读的那份。
   *
   * 每次调用现拼：config 在 apply 里算完就不动了，但别让调用方拿到同一个对象
   * 改坏内部状态。
   */
  const configSummary = () => ({
    boardPath: config.boardPath,
    workspaceCwd: config.workspaceCwd,
    derived: derivedPaths.derived,
    derivedFrom: derivedPaths.derivedFrom,
  })

  // 定时结算的失败记账（settle-health.js）。以前 tick 里 `catch { }` 把错吞了，板被锁住
  // 或 workspace.json 坏了的时候会连续几小时什么都不做、面板上一个字都看不出异常。
  //
  // 存在闭包里、跨 tick 保留；只在内存里攒，绝不落盘——失败很可能正是写盘写不了，
  // 再写一次只是再失败一次。state() 每 10 秒被轮询，所以那边只读这份现成值。
  let settleHealth = createSettleHealth()

  /**
   * 给路由用的快照：浅拷一次，免得调用方拿到同一个对象把闭包里的状态改坏。
   * 纯内存读取，不读盘、不算任何东西。
   */
  const settleHealthView = () => ({
    consecutiveFailures: settleHealth.consecutiveFailures,
    lastError: settleHealth.lastError,
    recent: settleHealth.recent.slice(),
  })

  /** c132：记一条错误（内存环形缓冲 N=20 + 审计按月落盘，写失败吞掉只 warn）。 */
  const auditError = (record, boardPath = config.boardPath) => recordError(record, boardPath)

  // 软注入的 sessionController。宿主提供服务时由 ctx.inject 回调填进来，
  // 服务卸载（重启宿主/热重载）时清空。拿不到也不影响插件本体启动。
  let sessionCtl = null

  /**
   * 取 sessionController。三条路依次试，全部包在 try/catch 里：
   * ctx.sessionController 在服务未就绪时会直接抛
   * `cannot get required service "..." in inactive context`，不能让路由 500。
   */
  const getSessionController = () => {
    if (sessionCtl) return sessionCtl
    try {
      const direct = ctx.sessionController
      if (direct) return direct
    } catch { /* 未注入或未就绪，往下试 */ }
    try {
      if (typeof ctx.get === 'function') {
        const viaGet = ctx.get('sessionController')
        if (viaGet) return viaGet
      }
    } catch { /* 同上 */ }
    return null
  }

  // 软订阅：有就填进 sessionCtl，没有就静静不执行。deps 用数组即「无 intercept 配置」。
  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['sessionController'], (c) => {
        sessionCtl = c.sessionController
        return () => { sessionCtl = null }
      })
    }
  } catch { /* 老版本 cordis 没有 ctx.inject 就退化成按需 ctx.get */ }

  // 软注入的 commands 服务，只给「派卡时设权限档」用。
  //
  // 为什么不写进 inject：inject 是硬依赖，宿主没这个服务时整个插件起不来，
  // 而面板/看板/改名一条都不需要它。拿不到就只在「卡上指定了 permission」时报
  // 「commands 服务不可用」，其余功能照常——跟 sessionController 一个取舍。
  let commandsCtl = null
  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['commands'], (c) => {
        commandsCtl = c.commands
        return () => { commandsCtl = null }
      })
    }
  } catch { /* 同 sessionController：老版本没有 ctx.inject 就一直是 null */ }

  // 软注入的 agentPresets 服务，只给「派卡时按预设建会话」用。
  //
  // 为什么不写进硬依赖：老宿主没有这个服务（它是后来才有的），而看板/面板/
  // 改名一条都不需要它。为它把整个插件拖成起不来，等于用新功能换掉老功能。
  // 拿不到就退回「不传 agentPreset」的老行为，跟 sessionController 一个取舍。
  let agentPresetsCtl = null
  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['agentPresets'], (c) => {
        agentPresetsCtl = c.agentPresets
        return () => { agentPresetsCtl = null }
      })
    }
  } catch { /* 老版本没有 ctx.inject 就一直是 null */ }

  // 软注入的 skills 服务：把「聊天入口工作流」注册成插件自带的 skill（c137）。
  //
  // 为什么不写进 inject：inject 是强依赖，宿主没有 skills 服务（老宿主/测试假 ctx）
  // 时整个插件都会起不来；而看板/派卡/改名一条都不需要它。拿不到只是少一个 skill，
  // 插件照常起——跟 sessionController / agentPresets 一个取舍。
  //
  // 非作用域上下文注册落 global 层，任何工作区的 skill 目录都会合并 global（宿主
  // SkillRegistry.collectFresh），所以装一次所有工作区都能用，不用在每个工区放副本。
  const skillBodyUrl = new URL('./butler-workflow.md', import.meta.url)
  const skillCandidate = {
    name: 'butler-workflow',
    description: '聊天入口工作流（项目管家）。用户不点【开张】直接说要求时：先提问确认需求和素材，判断复杂/简单，复述要求给出计划并等确认，再派卡或自己动手；派完用 schedule_create 定时盯卡与验收。触发词：你来当管家、派卡、盯卡、开张。',
    invocation: { modelInvocable: true, userInvocable: true },
    provider: 'dsh-butler',
    source: 'plugin',
    resourceBase: { kind: 'directory', path: HERE },
    rank: 600,
    locator: skillBodyUrl,
  }
  const skillProvider = {
    name: 'dsh-butler',
    list: () => Promise.resolve([skillCandidate]),
    async get(_candidate) {
      return {
        name: skillCandidate.name,
        description: skillCandidate.description,
        invocation: skillCandidate.invocation,
        provider: skillCandidate.provider,
        source: skillCandidate.source,
        resourceBase: skillCandidate.resourceBase,
        content: await readFile(skillBodyUrl, 'utf8'),
      }
    },
  }
  let skillsDispose = null
  const registerButlerSkill = (skills) => {
    if (!skills || typeof skills.registerProvider !== 'function') return
    if (skillsDispose) return
    try {
      const dispose = skills.registerProvider(() => skillProvider)
      skillsDispose = typeof dispose === 'function' ? dispose : null
    } catch { /* 重复注册/宿主拒绝：不影响插件本体 */ }
  }
  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['skills'], (c) => {
        try { registerButlerSkill(c.skills) } catch { /* 服务未就绪时 c.skills 可能抛，忽略 */ }
        return () => {
          try { skillsDispose?.() } catch { /* 卸载失败不拦插件退出 */ }
          skillsDispose = null
        }
      })
    }
  } catch { /* 老版本没有 ctx.inject 就退化成下面按需 ctx.skills */ }
  // 宿主有 skills 但没 ctx.inject（测试假 ctx 等）：直接试一次；已有或拿不到就跳过。
  try {
    if (!skillsDispose) registerButlerSkill(ctx.skills)
  } catch { /* ctx.skills 在服务未就绪时会抛，不能让插件起不来 */ }

  /**
   * 取 agentPresets 服务。三条路依次试，全部包 try/catch——
   * ctx.agentPresets 在服务未就绪时会直接抛，不能让路由 500。
   */
  const getAgentPresets = () => {
    if (agentPresetsCtl) return agentPresetsCtl
    try {
      const direct = ctx.agentPresets
      if (direct) return direct
    } catch { /* 未注入或未就绪 */ }
    try {
      if (typeof ctx.get === 'function') {
        const viaGet = ctx.get('agentPresets')
        if (viaGet) return viaGet
      }
    } catch { /* 同上 */ }
    return null
  }

  // 软注入的 agentDefaultModel，只给「派卡临时换模型、事后把全局默认还回去」用。
  //
  // 为什么需要它：宿主 `session/selectModel` 的实现里有一句
  // `agentDefaultModel.saveSelection(selected)`——它会顺手把**用户全局的默认模型**
  // 也改成这次派卡选的那个。用户在切模型的时候被插件悄悄改设置，比模型漂移更难受，
  // 所以调之前存原值、调完立刻写回（见 dispatch 里 selectModel 那段）。
  // 拿不到这个服务就不还（老宿主 / 服务没起来），也不因此拦派卡。
  const getAgentDefaultModel = () => {
    try {
      const direct = ctx.agentDefaultModel
      if (direct) return direct
    } catch { /* 未注入或未就绪 */ }
    try {
      if (typeof ctx.get === 'function') {
        const viaGet = ctx.get('agentDefaultModel')
        if (viaGet) return viaGet
      }
    } catch { /* 同上 */ }
    return null
  }

  // 软注入的 schedule 服务，只给「巡卡提醒」用（2026-12-07）。
  //
  // 为什么不写进 export const inject：那是硬依赖，老宿主没有 schedule 时
  // 整个插件起不来，而看板/面板/派卡一条都不需要它。拿不到就只是巡卡不建，
  // 其余功能照常——跟 sessionController / agentPresets 一个取舍。
  let scheduleCtl = null
  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['schedule'], (c) => {
        scheduleCtl = c.schedule
        return () => { scheduleCtl = null }
      })
    }
  } catch { /* 老版本没有 ctx.inject 就一直是 null */ }

  /**
   * 取 schedule 服务。三条路依次试，全部包 try/catch——
   * ctx.schedule 在服务未就绪时会直接抛，不能让结算路由 500。
   */
  const getSchedule = () => {
    if (scheduleCtl) return scheduleCtl
    try {
      const direct = ctx.schedule
      if (direct) return direct
    } catch { /* 未注入或未就绪 */ }
    try {
      if (typeof ctx.get === 'function') {
        const viaGet = ctx.get('schedule')
        if (viaGet) return viaGet
      }
    } catch { /* 同上 */ }
    return null
  }


  /**
   * 列出可用预设。**不抛**：服务不可用/读清单抛错都返回 { ok:false, error, presets:[] }，
   * 由调用方决定是「拦下派卡」还是「照常派、只在报告里提一句」。
   *
   * 为什么不在这里缓存：预设是用户在宿主配置里改的东西，缓存一份就等于
   * 「改了配置面板还显示旧的」，而且这张卡是派卡时才真要它，一次 list 很便宜。
   */
  const listAgentPresets = async () => {
    const svc = getAgentPresets()
    if (!svc || typeof svc.list !== 'function') {
      return { ok: false, error: 'agentPresets 服务不可用', presets: [] }
    }
    let raw
    try {
      raw = await svc.list()
    } catch (error) {
      return { ok: false, error: '读预设清单失败：' + (error?.message ?? error), presets: [] }
    }
    const presets = (Array.isArray(raw) ? raw : [])
      .map((item) => ({
        id: String(item?.id ?? ''),
        name: String(item?.name ?? ''),
        description: String(item?.description ?? ''),
        order: item?.order,
        broken: item?.broken === true,
      }))
      .filter((item) => item.id)
      .sort((a, b) => {
        const delta = presetOrderKey(a) - presetOrderKey(b)
        return Number.isFinite(delta) && delta !== 0 ? delta : a.id.localeCompare(b.id)
      })
    return { ok: true, error: '', presets }
  }

  // 软注入的 llm 服务，给「说人话」用。跟 sessionController 一个套路：
  // 宿主没装 dsh-llm 或者还在启动时拿不到，那就让翻译路由报「不可用」，
  // 面板其余功能一点都不受影响（插件本体绝不能因为缺这个起不来）。
  let llmCtl = null
  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['llm'], (c) => {
        llmCtl = c.llm
        return () => { llmCtl = null }
      })
    }
  } catch { /* 同上：老版本没有 ctx.inject */ }

  /**
   * 取 llm 服务。ctx.llm 在服务未就绪时会直接抛，所以三条路都包 try/catch，
   * 拿不到返回 null，让调用方回明确的错误而不是 500。
   */
  const getLlm = () => {
    if (llmCtl) return llmCtl
    try {
      const direct = ctx.llm
      if (direct) return direct
    } catch { /* 未注入或未就绪 */ }
    try {
      if (typeof ctx.get === 'function') {
        const viaGet = ctx.get('llm')
        if (viaGet) return viaGet
      }
    } catch { /* 同上 */ }
    return null
  }

  /**
   * 列出宿主当前的模型清单：`[{ id, name, models:[{ id, name }] }]`。
   *
   * **不抛**，形状跟 listAgentPresets 对齐：服务不可用/读清单抛错都返回
   * `{ ok:false, error, providers: [] }`，由调用方决定是「拦下这次派卡」还是「照常派、
   * 退回老行为」。也不缓存——catalog 会随用户切模型/装 provider 变，缓存一份就等于
   * 「改了配置面板还显示旧的」。
   *
   * 故意**不**调 `resolveModelInfo` 去取 reasoning efforts：面板下拉只需要 id 和名字，
   * 而 state 是 10 秒一次的轮询接口，每个模型多打一次 IPC 不值。
   */
  const listModelCatalog = async () => {
    const svc = getLlm()
    if (!svc || typeof svc.listProviders !== 'function' || typeof svc.listModels !== 'function') {
      return { ok: false, error: 'llm 服务不可用', providers: [] }
    }
    let rawProviders
    try {
      rawProviders = await svc.listProviders()
    } catch (error) {
      return { ok: false, error: '读模型清单失败：' + (error?.message ?? error), providers: [] }
    }
    const providers = []
    for (const item of Array.isArray(rawProviders) ? rawProviders : []) {
      const id = clean(item?.id)
      if (!id) continue
      let models = []
      try {
        const rawModels = await svc.listModels(id)
        models = (Array.isArray(rawModels) ? rawModels : [])
          .map((model) => ({ id: clean(model?.id), name: clean(model?.name) || clean(model?.id) }))
          .filter((model) => model.id)
      } catch { models = [] }
      providers.push({ id, name: clean(item?.name) || id, models })
    }
    if (!providers.length) return { ok: false, error: '宿主没报出任何 provider', providers: [] }
    return { ok: true, error: '', providers }
  }

  // 板所在目录 = 用户工作区（board.json / 开机词 / 工人守则 / project.md 都在这）。
  // 这些文件用户要能在自己项目里看见、自己改，所以**不跟着数据目录走**。
  const boardDir = (bp) => dirname(bp || config.boardPath || join(HERE, 'board.json'))

  // 数据目录：跟着插件走（~/.dsh/butler/workspaces/<编码>/）。
  // 只给「板子的缓存和账」用：titles / compaction / audit / token。
  // 用户要能看见、能自己改的文件（开机词 / 工人守则 / project.md）不走这里。
  const dataDirOf = (boardPath) => {
    const ws = config.workspaceCwd || dirname(boardPath || config.boardPath || join(HERE, 'board.json'))
    return resolveDataDir(ws, config)
  }

  const titlesPath = (boardPath) => join(dataDirOf(boardPath), 'titles.json')
  const logTitlesPath = (boardPath) => join(dataDirOf(boardPath), 'session-titles.json')
  const logCompactionPath = (boardPath) => join(dataDirOf(boardPath), 'session-compaction.json')



  // .butler-token 属于「插件的运行数据」，按数据目录（dataDirOf）算。
  // 但**老工作区的 token 还在 board.json 旁边**（c49 之前生成的，没人会去重新生成），
  // 所以每个工作区按「数据目录 → 板目录」两个位置都认一次：老 token 照旧能用，
  // 新生成的落在数据目录。接受范围没有变宽（还是这两个位置里的文件）。
  //
  // 无板工作区里两个位置都可能没有 token，这时再回落到 config 那份的两个位置——
  // 老行为本来就是「无板时整条链都走 config」，接受的 token 集合没变宽。
  const tokenDirsFor = (bp) => [dataDirOf(bp), boardDir(bp)]
  const expectedButlerToken = async (req) => {
    const { boardPath } = resolveBoardForReq(req, {
      boardPath: config.boardPath,
      workspaceCwd: config.workspaceCwd,
    })
    const boardless = (await readBoardOrBlank(boardPath)).missing
    const tokenDirs = boardless
      ? [...tokenDirsFor(boardPath), ...tokenDirsFor(config.boardPath)]
      : tokenDirsFor(boardPath)
    for (const dir of new Set(tokenDirs)) {
      try {
        const token = (await readFile(join(dir, '.butler-token'), 'utf8')).trim()
        if (token) return token
      } catch { /* 这个目录没有 token，试下一个 */ }
    }
    return ''
  }


  const tokenMatches = async (req) => {
    const got = requestToken(req)
    if (!got) return false
    const expected = await expectedButlerToken(req)
    return Boolean(expected) && got === expected
  }

  // c136：EventSource 不能带请求头（独立窗的 x-butler-token 递不进去），所以
  // /butler/api/events 多收一道 query 里的 token。威胁模型不变：仍然要过
  // loopback + Host 头 + 跟 .butler-token 文件一致的 token；只开在 events
  // 这条只读长连接上，不扩散到写操作。内嵌窗走宿主 connection 的 fence，
  // 不拼 token，照旧放行。
  const queryToken = (req) => {
    try {
      return String(new URL(req.url ?? '/', 'http://dsh.internal').searchParams.get('token') ?? '').trim()
    } catch {
      return ''
    }
  }
  const fencedEvents = async (req) => {
    if (await fenced(req)) return true
    if (!isLoopback(req)) return false
    if (!localHostOk(req)) return false
    const got = queryToken(req)
    if (!got) return false
    const expected = await expectedButlerToken(req)
    return Boolean(expected) && got === expected
  }

  // 统一 fence：先问宿主的 connection（浏览器里带着 DSH 自己的登录态）。
  // 被判定为拒绝时再给一条窄路：只收 loopback 来源 + 必须带对的 .butler-token。
  //
  // 这条窄路是给 /butler/panel 那个独立窗口开的（t11）：它是宿主外面的浏览器页，
  // 手上没有 DSH 的 connection 上下文，fence 一律 403，于是整个窗口成了只读摆设。
  // 判定条件跟 localGate（CLI 那条路）完全一样，威胁模型没变宽：
  // 能读到板目录 .butler-token 的进程本来就能直接改 board.json。
  const fenced = async (req) => {
    if (!ctx.connection || typeof ctx.connection.requestRejection !== 'function') return true
    try {
      if (ctx.connection.requestRejection(req) === undefined) return true
    } catch {
      return true
    }
    if (!isLoopback(req)) return false
    // 窄路再收一道 Host：这条路上 remoteAddress 永远是 127.0.0.1，
    // 靠它挡不住 DNS rebinding，必须看 Host 头（反 DNS rebinding）。
    if (!localHostOk(req)) return false
    return await tokenMatches(req)
  }

  // 无板工作区没有板目录可写缓存文件，但标题/压缩次数还是得缓存，
  // 否则面板每 10 秒轮询都要重新解压一遍会话日志。放内存里，进程重启丢了就重算，
  // 反正是可以随时重算的缓存。有板的工作区照旧落盘（跨进程/跨窗口共享）。
  const memoryCache = new Map()
  const memSlot = (boardPath) => {
    let slot = memoryCache.get(boardPath)
    if (!slot) {
      slot = { titles: {}, compaction: {} }
      memoryCache.set(boardPath, slot)
    }
    return slot
  }

  const readTitles = async (boardPath, missing) => {
    if (missing) return memSlot(boardPath).titles
    try {
      return await readJson(titlesPath(boardPath))
    } catch {
      return {}
    }
  }

  const readLogTitles = async (boardPath, missing = false) => {
    if (missing) return memSlot(boardPath).titles
    try {
      return await readJson(logTitlesPath(boardPath))
    } catch {
      return {}
    }
  }

  const writeLogTitles = async (boardPath, cache, missing) => {
    if (missing) {
      memSlot(boardPath).titles = cache
      return
    }
    await writeJsonAtomic(logTitlesPath(boardPath), cache)
  }

  const readCompactionCache = async (boardPath, missing = false) => {
    if (missing) return memSlot(boardPath).compaction
    try {
      return await readJson(logCompactionPath(boardPath))
    } catch {
      return {}
    }
  }

  const writeCompactionCache = async (boardPath, cache, missing) => {
    if (missing) {
      memSlot(boardPath).compaction = cache
      return
    }
    await writeJsonAtomic(logCompactionPath(boardPath), cache)
  }

  // —— C 任务：交接自动打标（宿主侧）。butler.mjs handoff --as <源会话> 会在 board 顶层
  // 写临时字段 relayPending:{seenAt,sourceSession}；新会话靠 butler <id> 认领时补 nextSession。
  // 宿主观察到 relayPending 就自动兑现一次：源会话【已交接】+ 接手会话（若有）【续】，
  // 然后清掉该临时字段（一次性，靠 panel 轮询 state 触发）。没给接手会话就只标源并记 audit。
  // 交接打标的审计流水也属于「板子的账」，落在数据目录下的 audit/。
  const auditDir = () => join(dataDirOf(config.boardPath), 'audit')
  const appendRelayAudit = async (record) => {
    const ym = new Date().toISOString().slice(0, 7)
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      event: record.event,
      relayId: record.relayId ?? null,
      sourceSession: record.sourceSession ?? null,
      nextSession: record.nextSession ?? null,
      mainline: record.mainline ?? null,
      ok: record.ok ?? null,
      reason: record.reason ?? null,
    })
    await mkdir(auditDir(), { recursive: true })
    await appendFile(join(auditDir(), ym + '.jsonl'), line + '\n', 'utf8')
    return line
  }

  /**
   * 交接收尾打标：读 board 里的 relayPending，把源会话标【已交接】、接手会话（若有）标【续】，
   * 兑现后删掉 relayPending 写回（原子）。无 relayPending ⇒ 空操作返回 null。
   *
   * t-lock：整段读-改-写放进 withFileLock，**锁内重新读板**。
   * 传进来的 board 只是 state() 刚读的那份快照，不能拿它当写回底稿——读完到写回之间
   * 别的进程可能已经改了卡，拿旧快照写回去就是丢卡。锁内重读，改完把结果**原地**
   * 覆盖回调用方那个对象（面板这一轮显示的就是打标后的板），返回值不变。
   */
  const processRelayAuto = async (board, boardPath) => {
    if (!board?.relayPending || typeof board.relayPending !== 'object') return null
    return withFileLock(boardPath, {}, async () => {
      const { board: fresh, missing, corrupt } = await readBoardOrBlank(boardPath)
      // 无板 / 期间被别人清掉了 relayPending：这轮没得打标，照原样返回。
      // 板内容坏了更不能往下走：待办那栏的空白板会被写回盘，冲掉用户手改的东西。
      if (missing || corrupt || !fresh?.relayPending || typeof fresh.relayPending !== 'object') return null
      const pending = fresh.relayPending
      const source = String(pending.sourceSession ?? '')
      const next = String(pending.nextSession ?? '')
      const mainline = String(fresh?.mainline ?? '')
      const done = []
      const failures = []
      const rename = async (sessionId, kind) => {
        if (!sessionId) return null
        const { label } = buildRelayLabel(kind, mainline)
        const r = await renameSession(sessionId, label)
        return r
      }
      if (source) {
        const r = await rename(source, 'handed')
        if (r?.ok) done.push('handed:' + source.slice(0, 8))
        else failures.push({ target: source, kind: 'handed', error: r?.error })
      }
      if (next) {
        const r = await rename(next, 'cont')
        if (r?.ok) done.push('cont:' + next.slice(0, 8))
        else failures.push({ target: next, kind: 'cont', error: r?.error })
      }
      if (source) {
        await appendRelayAudit({
          event: next ? 'relay_auto_mark' : 'relay_auto_mark_source_only',
          sourceSession: source,
          nextSession: next || null,
          mainline: mainline || null,
          ok: failures.length === 0,
          reason: next ? null : 'new_session_not_specified',
        })
      }
      // 一次性：清掉临时字段原子写回（写入永远走 tmp+rename）。
      delete fresh.relayPending
      fresh.updated = new Date().toISOString()
      try {
        await writeJsonAtomic(boardPath, fresh)
      } catch (error) {
        await auditError(
          { where: 'write_board_relay', message: '接力自动标记写 board.json 失败：' + String(error?.message ?? error) },
          boardPath,
        )
        throw error
      }
      // 调用方手里那份快照同步成落盘的这份（面板这轮显示的板要跟盘上一致）。
      for (const key of Object.keys(board)) {
        if (!(key in fresh)) delete board[key]
      }
      Object.assign(board, fresh)
      return { done, failures }
    })
  }

  const state = async (req) => {
    const { boardPath, workspaceCwd } = resolveBoardForReq(req, { boardPath: config.boardPath, workspaceCwd: config.workspaceCwd })
    // config 摘要跟着每次 state 回：面板/CLI 据此显示「插件在读这份板」，
    // 推导来的（derived:true）尤其要说出来，别让用户猜。
    const result = { ok: true, boardPath, workspaceCwd, config: configSummary(), settleHealth: settleHealthView(), errorsHealth: errorsHealthView() }
    // 预设清单跟着 state 回（面板派卡下拉要用）。放这里而不是新开一条路由：
    // 面板每 10 秒已经在轮询 state，让它多打一次请求只为了一个下拉选项没必要，
    // 而且清单跟板一起到达，就不会出现「下拉有项但板已经换了工区」的错位。
    // 服务不可用时回空数组 + 一句原因，面板据此把下拉置灰，谁也不因此报错。
    const presets = await listAgentPresets()
    result.agentPresets = presets.presets
    result.agentPresetsError = presets.ok ? '' : presets.error
    // 模型清单同理：面板派卡时给下拉，默认项「跟宿主默认」= 不传 --model。
    // 拿不到（老宿主 / llm 没装）就空数组 + 原因，面板把下拉置灰，派卡行为退回老样子。
    const catalog = await listModelCatalog()
    result.modelCatalog = catalog.providers
    result.modelCatalogError = catalog.ok ? '' : catalog.error

    if (!boardPath) {
      return {
        ...result, ok: false, error: 'boardPath 未配置', board: null, sessions: [], runningSessions: [], runningSessionsSource: 'status',
      }
    }
    let loaded
    try {
      loaded = await readBoardOrBlank(boardPath)
    } catch (error) {
      await auditError(
        { where: 'state_read_board', message: '读不到 board.json：' + String(error?.message ?? error) },
        boardPath,
      )
      return { ...result, errorsHealth: errorsHealthView(), ok: false, error: '读不到 board.json：' + (error?.message ?? error), board: null, sessions: [] }
    }
    // 读板本身可能刚记了一条错误（坏 JSON / 结构不对），快照要在读完之后再取。
    result.errorsHealth = errorsHealthView()
    const board = loaded.board
    const missing = loaded.missing
    // 没有 board.json = 这个工作区还没开张：回空白板（不落盘、不建文件），
    // 面板照样能显示工作区名和会话列表，只是没有卡。
    result.missing = missing
    // 板内容坏了（降级成空板）时单独给一个标记：面板据此说「board.json 坏了」
    // 而不是「你还没有板」。missing 和 corrupt 互斥，一个文件不会同时是这两种。
    result.corrupt = loaded.corrupt === true
    result.relayAuto = missing ? null : await processRelayAuto(board, boardPath)
    result.board = board
    // 归档表每次 state 现读：用户在 DSH 里归档完，面板下一轮轮询就该跟上。
    // 读失败返回空集合，等于不过滤（不会让列表挂掉）。
    const archived = config.hideArchivedSessions === false ? null : await readArchivedSessionIds()
    const sessions = workspaceCwd
      ? await collectSessions(config.sessionsRoot, workspaceCwd, archived)
      : []
    const cache = await readLogTitles(boardPath, missing)
    let dirty = false
    for (const session of sessions) {
      const cached = cache[session.id]
      if (cached && cached.mtime === session.mtime && cached.file === session.file) {
        Object.assign(session, { title: cached.title, sub: cached.sub, origin: cached.origin })
        continue
      }
      const info = session.file
        ? await describeSession(session.file)
        : { label: '', title: '', firstUser: '', origin: '' }
      const title = clean(info.label || info.title || info.firstUser).slice(0, 40)
      const sub = clean(info.label ? (info.title || info.firstUser) : info.firstUser).slice(0, 60)
      Object.assign(session, { title, sub, origin: info.origin })
      cache[session.id] = { mtime: session.mtime, file: session.file, title, sub, origin: info.origin }
      dirty = true
    }
    if (dirty) await writeLogTitles(boardPath, cache, missing)

    // 「管家管着的」= 有卡认领的会话；其余只是同一个工作区里别的活，只报个数
    const byId = new Map(sessions.map((session) => [session.id, session]))
    const cardList = result.board?.cards ?? []
    const claimed = new Set()
    for (const card of cardList) {
      if (card.sessionId && byId.has(card.sessionId)) claimed.add(card.sessionId)
    }
    // 压缩次数要整份解压才数得到，只给认领的会话算。
    // 当前会话一直在写，mtime 每轮都变，所以按时间节流：距上次计算不足 60 秒直接吃缓存。
    const compactionCache = await readCompactionCache(boardPath, missing)
    const nowMs = Date.now()
    let compactionDirty = false
    for (const id of claimed) {
      const session = byId.get(id)
      const cached = compactionCache[id]
      if (
        cached &&
        typeof cached.computedAt === 'number' &&
        nowMs - cached.computedAt < COMPACTION_TTL_MS
      ) {
        Object.assign(session, { compactions: cached.compactions ?? 0, prunes: cached.prunes ?? 0 })
        continue
      }
      const stats = session.file
        ? await summarizeCompaction(session.file)
        : { compactions: 0, prunes: 0 }
      Object.assign(session, stats)
      compactionCache[id] = {
        mtime: session.mtime,
        computedAt: nowMs,
        compactions: stats.compactions,
        prunes: stats.prunes,
      }
      compactionDirty = true
    }
    if (compactionDirty) await writeCompactionCache(boardPath, compactionCache, missing)

    const cards = cardList.map((card) => {
      const session = card.sessionId ? byId.get(card.sessionId) : undefined
      return {
        ...card,
        session: session
          ? {
              id: session.id, bytes: session.bytes, mtime: session.mtime, title: session.title, sub: session.sub,
              origin: session.origin, compactions: session.compactions ?? 0, prunes: session.prunes ?? 0,
            }
          : null,
      }
    })
    const owned = new Set(cards.filter((card) => card.session).map((card) => card.session.id))
    result.board = { ...result.board, cards }
    result.sessions = sessions
    // 「在跑 N」的真相在这里（2026-12-12 改）：按会话判，不按卡状态判。
    // 口径和为什么要两把筛子都在 collectRunningSessions 的注释里，这里只说代价：
    // state() 是面板 10 秒一次轮询的接口，所以只读 doing/review 且日志还热的那几张。
    const running = await collectRunningSessions(cards, sessions, { nowMs })
    result.runningSessions = running.sessions
    // source 一并回：'status' 表示退回老口径了（宿主给不了会话清单），
    // 面板/CLI 要能说出「这个数是按状态数的」而不是干瞪眼。
    result.runningSessionsSource = running.source
    result.ownedCount = owned.size
    result.otherCount = Math.max(0, sessions.length - owned.size)
    // 每张在跑的卡「用的哪个模型」：读的是那个工人会话 projcache 里**上一次**落盘的
    // lastUsed（宿主处理完一轮请求才写），所以是「上次落盘的」不是「此刻的」。
    // 只查 doing/review 那几张，读不到就不给键，面板据此显示「不知道」。
    result.dispatchModels = await collectDispatchModels(cards)
    result.now = Date.now()
    return result
  }


  /**
   * 逐张卡合并 patch.cards：字段保护 + 验收闸（后端这道是底线，前端藏按钮只是体验）。
   * 返回 { cards, rejected }：撞闸的卡整张按旧值写回（那次改动一点都不落），
   * 其余卡照常采用——一张卡撞闸不该把同一请求里别的卡的正常改动一起废掉。
   *
   * 字段保护的口径：旧卡有、新卡连键都没给的字段一律沿用旧值（前端手里根本没有它，
   * 不是「要清掉」）；新卡显式给了（哪怕空串/null）就是真实意图，照收，
   * 不然 note 这类可编辑字段就永远清不掉了。
   * 例外只有 sessionId：显式抹空也还原，见上。
   *
   * 验收闸判据一律看**旧卡**：新卡里把 sessionId 抹掉再标 done，也还是同一张派出去的活。
   * 台账卡（没 sessionId）不受限制，跟 scripts/butler.mjs 的 setCardStatus 一个口径。
   * 正常验收路径是 review → done（人在面板点「通过」，走 reviewCard 路由），
   * 所以旧卡已经是 review 或者已经是 done 时放行——前者是验收，后者只是原样存回去。
   *
   * 两种写板语义由调用方显式选（options.replace）：
   *   replace=false（默认，按 id 合并）：只改请求里提到的那几张，没提到的旧卡原样留在板上。
   *   replace=true（整表替换）：请求里的 cards 就是整块新板，没提到的一律删掉——删卡走这条。
   * 默认必须是合并：这个函数逐张跟旧卡比对、做字段保护、过验收闸，思路全是「按 id 合并」，
   * 行为却整表替换的话，任何只发部分卡的调用方（CLI / 另一个前端 / 第三方脚本）都会静默删卡。
   */
  const mergeCards = (oldCards, newCards, options = {}) => {
    const replace = options.replace === true
    const byId = new Map()
    for (const card of oldCards) {
      if (card && typeof card === 'object') byId.set(String(card.id ?? ''), card)
    }
    // 整表替换语义的结果：按请求里的顺序排，就是「整块新板」。
    const replaced = []
    // 合并语义的结果：请求里点到名的卡号 → 合并后那张卡该长什么样。
    const resolved = new Map()
    // 旧卡里没有的新卡（面板加的卡）：合并语义下追加到结果末尾。
    const fresh = []
    const rejected = []
    for (const card of newCards) {
      if (!card || typeof card !== 'object') {
        if (replace) replaced.push(card)
        else fresh.push(card)
        continue
      }
      const id = String(card.id ?? '')
      // 没 id 的卡没有身份可比，只能当新卡收下；旧板上没 id 的卡一律原样留着。
      // 这样「两张都没 id」不会被误判成同一张而互相覆盖。
      const old = id ? byId.get(id) : undefined
      // 面板新加的卡：没有旧值可比，原样收下（加卡功能不能动）。
      // 只把派生字段剥掉——那玩意儿从来不是板里的数据。
      if (!old) {
        if (DERIVED_CARD_FIELDS.some((key) => hasField(card, key))) {
          const clean = { ...card }
          for (const key of DERIVED_CARD_FIELDS) delete clean[key]
          if (replace) replaced.push(clean)
          else fresh.push(clean)
        } else if (replace) {
          replaced.push(card)
        } else {
          fresh.push(card)
        }
        continue
      }
      const next = { ...card }
      // state() 现算出来的派生字段不许落盘：前端只要漏剥一次（t7 那个坑），
      // board.json 就会多出一坨会话体量数据，而且以后每轮都被当旧值续命。
      for (const key of DERIVED_CARD_FIELDS) delete next[key]
      for (const key of Object.keys(old)) {
        if (DERIVED_CARD_FIELDS.includes(key)) continue
        // 键都没有 = 前端手里就没有这个字段，沿用旧值；
        // 显式给了（哪怕空串/null）就是用户的真实意图，照收。
        if (!hasField(next, key)) {
          next[key] = old[key]
          continue
        }
        // 唯一例外：sessionId 抹空等于把派出去的活降级成台账卡，不接受。
        if (HARD_KEEP_CARD_FIELDS.includes(key) && !next[key]) next[key] = old[key]
      }
      if (old.sessionId && next.status === 'done' && old.status !== 'review' && old.status !== 'done') {
        rejected.push({
          id,
          error: id + ' 是派出去的活，不能自己结账。先 move ' + id + ' review，等人在面板点通过',
        })
        // 整张卡按旧值写回：一个想绕过验收闸的请求，这张卡上任何字段都不该被采信。
        if (replace) replaced.push(old)
        else resolved.set(id, old)
        continue
      }
      // 真走了验收路径（review → done）就补一个 approvedAt：面板编辑条上的「已收」
      // 和验收条上的「通过」都该在板上留下同一份证据，别一条有戳一条没有。
      if (old.status === 'review' && next.status === 'done' && !next.approvedAt) {
        next.approvedAt = new Date().toISOString()
      }
      if (replace) replaced.push(next)
      else resolved.set(id, next)
    }
    if (replace) return { cards: replaced, rejected }

    // 合并语义：结果顺序按**旧卡顺序**排——请求里点到的用合并后的那张，没点到的原样留着。
    // 没被提到的旧卡必须补回：调用方只发了一张卡，不代表要删掉别的卡。
    // 删卡必须显式走 replace（前端把那张卡从整表里 filter 掉、带 replaceCards 再发）。
    // 所以「不带 replaceCards 的空数组」到这里就是「一张都没改」，不是「全删」——
    // 这条兜底比前端那句「拉不到板就拒发」更靠得住，第三方脚本发空数组也删不掉东西。
    const cards = []
    for (const old of oldCards) {
      // 旧板里混进了非对象：本来就不是卡，无从匹配，留着别丢。
      if (!old || typeof old !== 'object') {
        cards.push(old)
        continue
      }
      const id = String(old.id ?? '')
      // 有 id：请求里点到名就用合并后的那张，没点到名的原样留着。
      // 没 id 的旧卡无从匹配，一律留着（上面也没把它当任何新卡的旧值）。
      cards.push(id && resolved.has(id) ? resolved.get(id) : old)
    }
    for (const card of fresh) cards.push(card)
    return { cards, rejected }
  }


  /**
   * 面板写板（加卡/改主线/存提议）。这是写侧，所以无板时**可以**落盘：
   * 拿空白板当底，把 patch 叠上去写成新 board.json——用户在这个工作区
   * 真动了手，才该多出这个文件。
   *
   * cards 是唯一一张一张合并的字段：整表替换既能把 sessionId/approvedAt 这类
   * 系统字段冲掉（t7 那个 session 派生字段的坑），也能绕过验收闸，所以走 mergeCards。
   * 合并还是整表替换由 patch.replaceCards 显式指定：不带 = 按 id 合并（没提到的卡留着），
   * 带 true = 整表替换（没提到的卡删掉，删卡走这条）。
   * 返回 { board, rejected }，撞闸的卡在 rejected 里带一句原因，其余照常落盘。
   */
  const mergeBoard = async (patch, req) => {
    const { boardPath } = resolveBoardForReq(req, { boardPath: config.boardPath, workspaceCwd: config.workspaceCwd })
    // t-lock：读-合并-写回整段在锁里，且**锁内重新读**。锁外先读再传进来等于没加锁：
    // 读完到写回之间别的进程改的卡会被这份旧快照整段覆盖掉。
    return withFileLock(boardPath, {}, async () => {
      const { board, corrupt } = await readBoardOrBlank(boardPath)
      // 板坏了就一个字都别写：这时候的 board 是空白板，写回等于把用户的卡全清掉。
      if (corrupt) {
        return { board, rejected: [], renumbered: [], corrupt: true, error: corruptBoardError(boardPath) }
      }
      const next = { ...board }
      let rejected = []
      // 被换过号的新卡（撞号/没号）。这不是错误，但要让人看见，
      // 所以单独带在响应里，不塞进 rejected（那会让整批回 409）。
      let renumbered = []
      // 只认严格 true：第三方脚本手滑传个字符串 'true' 不该变成删卡。
      const replaceCards = patch.replaceCards === true
      // 可写字段白名单。phases（阶段）已经整个去掉：板只认状态 + 归档。
      // 老 board.json 里残留的 phases / card.phase 字段不在这里出现，
      // 但 next 是 {...board} 展开的，写回时会原样带过去——不主动删用户的旧数据，
      // 也不再有任何代码读它们（前端/CLI 都不认，读到就当没有）。
      for (const key of ['project', 'mainline', 'cards', 'proposals', 'notes']) {
        if (patch[key] === undefined) continue
        if (key === 'cards') {
          if (!Array.isArray(patch.cards)) throw new Error('cards 必须是数组')
          const oldCards = Array.isArray(board.cards) ? board.cards : []
          const merged = mergeCards(oldCards, patch.cards, { replace: replaceCards })
          // 发号闸：面板/CLI/第三方脚本谁把新卡塞进来，号都在这里统一发，
          // 不靠各个入口自己数（那是本板 c/t 两套号并存的根因）。
          const numbered = assignIdsToFresh(oldCards, merged.cards)
          next.cards = numbered.cards
          rejected = merged.rejected
          if (numbered.renumbered.length > 0) renumbered = numbered.renumbered
          continue
        }
        next[key] = patch[key]
      }
      next.updated = new Date().toISOString()
      try {
        await writeJsonAtomic(boardPath, next)
      } catch (error) {
        await auditError(
          { where: 'write_board_merge', message: '写 board.json 失败：' + String(error?.message ?? error) },
          boardPath,
        )
        throw error
      }
      return { board: next, rejected, renumbered }
    })
  }

  /**
   * 派卡后给新建的会话改名（t43），让会话列表一眼看出在干哪张卡。
   *
   * 拼法：`卡id · 卡标题`（比如 `c12 · 修 dispatch 不传 workspaceId`）。
   * 为什么带 id：标题可能重名、也可能被用户改过，id 是板上唯一的锚。
   * 太长的按字节截断（truncateUtf8Bytes，不切半个汉字），预算见 DISPATCH_TITLE_BYTES。
   *
   * 只负责拼 + 调 rename，**不吞错也不抛**：返回 renameSession 的原样结果，
   * 由调用方决定「失败要不要影响派卡」——这里不替它做主。
   */
  const renameDispatchedSession = async (sessionId, card) => {
    const id = clean(card?.id)
    const title = clean(card?.title)
    const label = truncateUtf8Bytes(id && title ? id + ' · ' + title : id || title, DISPATCH_TITLE_BYTES)
    if (!label) return { ok: false, error: '卡没有 id 也没有标题，拼不出会话名', sessionId }
    return renameSession(sessionId, label)
  }


  /**
   * 给某个会话设权限档（c44）。
   *
   * 为什么走斜杠命令、不靠审批：工人跑测试被沙箱挡住时提审批、再由 autoApprove
   * 自动批，中间有一段时间它是在旧权限下干活的，还有被挡后走偏的风险。派卡时
   * 直接 `/permission <preset>` 把权限设好，会话从第一条消息起就在该有的权限里。
   *
   * 写法照源仓库 host-runner.ts:522 的实测：sessionController.create → rename →
   * [permission] → prompt，`commands.execute(agent, '/permission ' + preset, [], signal)`
   * 返回 `{ result }`，`result.kind === 'success'` 才算设上。
   *
   * 全程**不抛**：拿不到服务、拿不到 agent、命令执行失败都返回 { ok:false, error }，
   * 由 dispatch 决定要不要因此不派卡。
   */
  const setSessionPermission = async (sessionId, preset, signal) => {
    if (!commandsCtl) return { ok: false, error: 'commands 服务不可用' }
    const controller = getSessionController()
    if (!controller) return { ok: false, error: 'sessionController 不可用' }
    if (!sessionId) return { ok: false, error: 'sessionId 必填' }
    if (typeof controller.resolveAgent !== 'function') {
      return { ok: false, error: '这个宿主的 sessionController 没有 resolveAgent，拿不到 agent' }
    }
    try {
      const resolved = await controller.resolveAgent(sessionId)
      const agent = resolved?.agent
      if (!agent) {
        const why = resolved?.error?.message ?? resolved?.error
        return { ok: false, error: '拿不到会话的 agent：' + String(why ?? 'resolveAgent 没返回 agent') }
      }
      const out = await commandsCtl.execute(agent, '/permission ' + preset, [], signal)
      // 宿主返回 { result }，测试里的假 commands 可能只给 result 本身，两种都认。
      const result = out?.result ?? out
      if (result?.kind === 'success') return { ok: true, preset }
      return { ok: false, error: String(result?.text ?? '设置权限失败（result.kind 不是 success）'), preset }
    } catch (error) {
      return { ok: false, error: '执行 /permission 抛错：' + (error?.message ?? error), preset }
    }
  }

  /**
   * dispatch 第一段（c127 从 dispatch 里搬出来，行为不变）：
   * 在锁里读板、过并发上限、把待办提议就地转成卡。
   *
   * 成功返回 { ok: true, board, cards, card }；失败直接返回要原样交回去的
   * { ok: false, ... }（里面的 runningCards / maxConcurrentDoing 一个都不少），
   * 由 dispatch 原样 return。提议转卡那段会写盘，所以它必须在锁里被调。
   */
  const loadDispatchTarget = async (boardPath, cardId) => {
    // 无板 = 这个工作区一张卡都没有，没东西可派。不自动建板（派卡不是建板的理由），
    // 直接把话说明白，让用户先在面板上建一张卡。
    const { board, missing, corrupt } = await readBoardOrBlank(boardPath)
    if (missing) return { ok: false, error: '这个工作区还没有板（没有 board.json），先在面板上建一张卡' }
    // 板坏了：按空白板往下走会「没有这张卡」，然后提议转卡那段还可能写盘。
    // 所以在这里就停，把真实原因说清楚。
    if (corrupt) return { ok: false, error: corruptBoardError(boardPath) }
    const cards = Array.isArray(board.cards) ? board.cards : []
    let card = cards.find((item) => item.id === cardId)

    // 并发上限（2026-11-27）：数一遍现在有几张真在跑，超了就不派。
    //
    // 为什么放在这里、放在提议转卡之前：提议转卡会写一次盘（把提议标 accepted、
    // 把卡推进 cards）。要是在那之后再拒绝，板上就留下一个「提议被接受了但
    // 卡没派出去」的半截状态，下次看板的人不知道为什么。所以先判、后写。
    //
    // 为什么不把正在派的这张卡算进去：重新派一张 doing 卡（改了 prompt 再派）
    // 是常规操作，它本来就在 doing 里，算进去等于自占一个名额，上限就变成
    // 「最多 2 张」了。所以排除它自己。
    //
    // 0 = 不限：老行为，给「我知道自己在干什么」的人留个后门。
    const maxDoing = Number(config.maxConcurrentDoing)
    if (Number.isFinite(maxDoing) && maxDoing > 0) {
      const running = cards.filter(
        (item) => item.status === 'doing' && item.sessionId && item.id !== cardId,
      )
      if (running.length >= maxDoing) {
        const list = running
          .slice(0, 5)
          .map((item) => item.id + '「' + String(item.title ?? '').slice(0, 20) + '」')
          .join('、')
        return {
          ok: false,
          error: '现在已经有 ' + running.length + ' 张卡在做（上限 ' + maxDoing + ' 张）：'
            + list + (running.length > 5 ? ' 等' : '')
            + '。要么等它们跑完，要么先 abort 一张，'
            + '要么把配置 maxConcurrentDoing 调大（0 = 不限）。',
          runningCards: running.map((item) => item.id),
          maxConcurrentDoing: maxDoing,
        }
      }
    }

    // 提议那栏的按钮发的也是 dispatch，但传过来的是 p1 这种提议 id。
    // 认出来就地转成卡：卡记提议的标题，提议标 accepted，再照常派这张新卡。
    if (!card) {
      const proposal = (board.proposals ?? []).find(
        (item) => item.id === cardId && item.status === 'pending',
      )
      if (!proposal) return { ok: false, error: '没有这张卡，也没有这个待办提议：' + cardId }
      let max = 0
      for (const item of cards) {
        const match = /^c(\d+)$/.exec(String(item.id ?? ''))
        if (match) max = Math.max(max, Number(match[1]))
      }
      card = { id: 'c' + (max + 1), title: proposal.title, status: 'todo', note: '来自提议 ' + proposal.id }
      if (proposal.prompt) card.prompt = proposal.prompt
      cards.push(card)
      proposal.status = 'accepted'
      proposal.acceptedAt = new Date().toISOString()
      proposal.cardId = card.id
      board.cards = cards
      try {
        await writeJsonAtomic(boardPath, { ...board, cards, updated: new Date().toISOString() })
      } catch (error) {
        await auditError(
          { where: 'write_board_proposal', message: '提议转卡后写 board.json 失败：' + String(error?.message ?? error), cardId: card.id },
          boardPath,
        )
        throw error
      }
    }

    return { ok: true, board, cards, card }
  }

  /**
   * dispatch 的权限档一段（c127 搬出，行为不变）。
   * 同步的：没有要 await 的东西，别给它加 async——调用时序要和原来一样。
   *
   * 成功返回 { ok: true, effectivePermission, explicitPermission }；非法值返回 { ok: false, error }。
   * explicitPermission = 这个档是有人明确指定的（--permission 或卡上 permission），
   * 不是兜底档——建完会话后设权限失败时，靠它决定「拦不拦派卡」。
   */
  const resolveDispatchPermission = (card, permissionFromBody) => {
    // 权限档：请求带的（CLI --permission）优先于卡上的，两者都没有就用
    // dispatchDefaultPermission（默认 danger-full-access，理由见 config 处的注释）。
    //
    // 校验放在建会话之前是故意的：非法值在建会话之前报错，就不会留下一个
    // 没人认领的野会话。值必须是三个合法 preset 之一，写错不静默忽略——
    // 静默忽略等于让人以为权限设上了，实际是默认档。报错要说清是哪儿给的值：
    // 「卡上的」和「--permission 传的」是两处不同来源，混在一句话里没法排查。
    const bodyPermission = clean(permissionFromBody)
    const cardPermission = clean(card.permission)
    if (bodyPermission && !PERMISSION_PRESETS.includes(bodyPermission)) {
      return {
        ok: false,
        error: '--permission 传的值不合法：' + bodyPermission
          + '。合法值只有三个：' + PERMISSION_PRESETS.join(' / '),
      }
    }
    if (cardPermission && !PERMISSION_PRESETS.includes(cardPermission)) {
      return {
        ok: false,
        error: '卡上的 permission 值不合法：' + cardPermission
          + '。合法值只有三个：' + PERMISSION_PRESETS.join(' / '),
      }
    }
    // 兜底档同样要校验：配错了要么报出来，要么就当没配，不能带病下发。
    const fallbackPermission = clean(config.dispatchDefaultPermission)
    if (fallbackPermission && !PERMISSION_PRESETS.includes(fallbackPermission)) {
      return {
        ok: false,
        error: 'dispatchDefaultPermission 配置不合法：' + fallbackPermission
          + '。合法值只有三个：' + PERMISSION_PRESETS.join(' / ') + '，或空串表示不设权限',
      }
    }
    // 这一趟实际用哪个档：请求 > 卡 > 派卡默认档。三处都空才不动权限。
    return {
      ok: true,
      effectivePermission: bodyPermission || cardPermission || fallbackPermission,
      explicitPermission: Boolean(bodyPermission || cardPermission),
    }
  }

  /**
   * dispatch 的预设一段（c127 搬出，行为不变）。
   * 成功返回 { ok: true, appliedPreset, presetNote }；非法值返回 { ok: false, error }。
   */
  const resolveDispatchPreset = async (card, presetFromBody) => {
    // 预设：另一层，跟权限档互不相干（权限决定「能改什么」，预设决定
    // 「这个会话装了哪些工具」）。同样「请求 > 卡」，请求的（CLI --preset）不写回卡。
    //
    // 校验必须在建会话之前，理由跟权限档一样：不合法的值在建会话那一步才被宿主
    // 拒掉的话，会话可能已经建出来了，那就是一个没人认领的野会话。
    //
    // 但跟权限档有一处关键不同：合法值清单不是本插件写死的，是宿主给的
    // （agentPresets.list()）。老宿主根本没这个服务，那种情况下**不能拦**——
    // 拦下来等于「装了新版插件就派不出卡」，比「预设没生效」严重得多。
    const bodyPreset = clean(presetFromBody)
    const cardPreset = clean(card.agentPreset)
    const effectivePreset = bodyPreset || cardPreset
    // 真正要传给宿主的那个值：默认就是 effectivePreset，只在「校验不了」时清空。
    // 清空的理由：老宿主的 create schema 未必认 agentPreset 这个键，硬塞进去
    // 可能被 reject，那就成了「装了新版插件就派不出卡」，比预设没生效严重得多。
    let appliedPreset = effectivePreset
    // 服务不可用的原因（空 = 没出问题）。不挡派卡，但要进返回值让面板/人看得见
    // 「这个宿主认不了预设，这次建会话没带它」。
    let presetNote = ''
    if (effectivePreset) {
      const listed = await listAgentPresets()
      if (!listed.ok) {
        // 老宿主 / 服务没起来：放行，不带预设，只在报告里提一句。
        presetNote = listed.error + '（这次没带预设，按宿主默认预设建会话）'
        appliedPreset = ''
      } else {
        const known = listed.presets.map((item) => item.id)
        const available = known.length ? known.join(' / ') : '（宿主没配任何预设）'
        // 报错要分清是 --preset 传的还是卡上的：两个来源混在一句话里没法排查。
        if (bodyPreset && !known.includes(bodyPreset)) {
          return {
            ok: false,
            error: '--preset 传的值不合法：' + bodyPreset + '。可用预设：' + available,
          }
        }
        if (cardPreset && !known.includes(cardPreset)) {
          return {
            ok: false,
            error: '卡上的 agentPreset 值不合法：' + cardPreset + '。可用预设：' + available,
          }
        }
      }
    }
    return { ok: true, appliedPreset, presetNote }
  }

  /**
   * dispatch 的模型校验一段（c127 搬出，行为不变）。
   * 成功返回 { ok: true, appliedModel, modelNote }；写法/清单不对返回 { ok: false, error }。
   */
  const resolveDispatchModel = async (modelFromBody) => {
    // 模型（2026-12-12）：`--model provider/model` 只对这一次派卡生效。
    //
    // 两件不同的事，别混：
    // 1. **可见**：工人到底用的哪个模型，从 projcache 的 lastUsed 读（state 里回），
    //    不靠这里。这一段的职责只是「这次指定」。
    // 2. **校验必须在建会话之前**：`create` 已经把会话造出来了，再拿一个不存在的
    //    provider/model 去 `selectModel`，宿主会拒，而我们手上就留了一个建好却没派活、
    //    卡上也没记 sessionId 的野会话——面板上看不见，它却占着工作区资源。
    //    所以先查清单，值不对直接返回，一个字都没造。
    //
    // 老宿主 / llm 服务拿不到清单：**放行、不带模型、只在报告里说一句**，
    // 跟 agentPreset 的三层降级一个套路（拦下来等于「装新版插件就派不出卡」）。
    let appliedModel = null
    let modelNote = ''
    const bodyModel = clean(modelFromBody)
    if (bodyModel) {
      const parsedModel = parseModelSpec(bodyModel)
      if (!parsedModel) {
        return {
          ok: false,
          error: '--model 的写法不对：' + bodyModel + '。应该是 provider/model，例如 llamacpp/qwen3-8b。',
        }
      }
      const catalog = await listModelCatalog()
      if (!catalog.ok) {
        modelNote = catalog.error + '（这次没指定模型，按宿主默认模型跑）'
      } else {
        const providerEntry = catalog.providers.find((item) => item.id === parsedModel.provider)
        const availableProviders = catalog.providers.map((item) => item.id).join(' / ')
        if (!providerEntry) {
          return {
            ok: false,
            error: '--model 里的 provider 不在清单里：' + parsedModel.provider + '。可用 provider：' + availableProviders,
          }
        }
        const knownModels = providerEntry.models.map((item) => item.id)
        if (!knownModels.includes(parsedModel.model)) {
          const availableModels = knownModels.length ? knownModels.join(' / ') : '（这个 provider 没报出任何模型）'
          return {
            ok: false,
            error: '--model 里的模型不在清单里：' + parsedModel.model + '。'
              + providerEntry.id + ' 可用的模型：' + availableModels,
          }
        }
        appliedModel = parsedModel
      }
    }
    return { ok: true, appliedModel, modelNote }
  }

  /**
   * dispatch 建完会话后的「换模型 + 还原全局默认」一段（c127 搬出，行为不变）。
   * 没指定模型就什么都不做，返回 { ok: true }；
   * selectModel 抛错返回 { ok: false, error, sessionId }，由 dispatch 原样 return。
   */
  const selectDispatchModel = async (controller, sessionId, appliedModel) => {
    // 真正换模型：`session/selectModel`（service sessionController）。
    //
    // 为什么不能用 `create({ model })`：SessionCreateRequest 的 schema 只有
    // workspaceId / cwd / sessionId / agentPreset 四个键，strict codec 是
    // additionalProperties: false，多塞一个 provider/model 会被宿主直接拒。
    //
    // 顺序是 create → selectModel → 还原全局默认 → prompt：
    // selectModel 只对「下一个请求」生效（selectForNextRequest），所以必须在
    // prompt 之前调；还原全局默认只是改设置，放 prompt 之前之后都行，
    // 但早还原早安全——万一 prompt 抛了，设置也已经回原样了。
    //
    // **副作用要处理**：宿主那版 selectModel 末尾有一句
    // `agentDefaultModel.saveSelection(selected)`，会把用户**全局默认模型**
    // 也改成这次选的那个。用户在切模型时被插件悄悄改设置，比模型漂移更难受。
    // 所以先读原值，调完立刻写回；写回失败要 console.warn 一行说清，别静默。
    if (!appliedModel) return { ok: true }
    const defaults = getAgentDefaultModel()
    let previousSelection = null
    try {
      if (defaults && typeof defaults.currentSelection === 'function') {
        previousSelection = defaults.currentSelection()
      }
    } catch (error) {
      console.warn('[dsh-butler] 读全局默认模型失败，这次换模型后无法还原：', error?.message ?? error)
      previousSelection = null
    }
    try {
      await controller.selectModel({
        sessionId,
        provider: appliedModel.provider,
        model: appliedModel.model,
      })
    } catch (error) {
      // 会话已经建出来了，这时不该装没事继续跑：工人会用**不是我指定的**模型干活，
      // 而卡上记的 sessionId 又确实是这个会话。照旧返回但把 sessionId 带上，
      // 让调用方/人能去收尸。
      return {
        ok: false,
        error: '会话建好了但换模型失败：' + (error?.message ?? error),
        sessionId,
      }
    }
    if (previousSelection && defaults && typeof defaults.saveSelection === 'function') {
      try {
        await defaults.saveSelection(previousSelection)
      } catch (error) {
        // 写回失败 = 用户的全局默认已经被这次派卡改掉了。这条必须能看见。
        console.warn(
          '[dsh-butler] 全局默认模型没能还原成 ' + previousSelection.provider + '/' + previousSelection.model
          + '，请手动检查设置：', error?.message ?? error,
        )
      }
    }
    return { ok: true }
  }

  /**
   * dispatch 收尾的「改卡字段 + 写盘」一段（c127 搬出，行为不变）。
   * 改的是传进来那个 card 对象本身，然后整板写一次盘。
   */
  const markCardDispatched = async (boardPath, board, cards, card, sessionId, dispatchCwd, effectivePermission, fallbackPermissionSkipped) => {
    card.status = 'doing'
    card.sessionId = sessionId
    card.dispatchedAt = new Date().toISOString()
    // 执行历史：每次派卡追加一条。result/settledAt/settleReason 留空，等结算回填。
    // 老卡没有 executions → 当空数组起步；但只在真要 append 时才建这个字段（上面那原则）。
    {
      const startedAt = card.dispatchedAt
      const history = Array.isArray(card.executions) ? card.executions : []
      history.push({ sessionId, startedAt, result: '', settledAt: '', settleReason: '', error: '' })
      card.executions = history.length > EXECUTION_HISTORY_MAX ? history.slice(-EXECUTION_HISTORY_MAX) : history
    }
    // 派卡时的工作区绝对路径，写进卡里。
    //
    // 为什么卡要自己记这个：卡上的 scope 写的是相对路径（`src/dsh-butler/index.js`），
    // 现在能这么写，全靠「板、工人会话、代码在同一个工作区」。板将来挪到
    // ~/.dsh/butler/ 之后就没了这个基准，相对路径会变成无根之木。
    // 记下来以后，resolveScopePaths(card.scope, card.workspaceCwd) 就能还原成绝对路径。
    //
    // 值就是 dispatchCwd（= ws || workspaceCwd），跟建会话、跟结算里算
    // 会话日志目录用的是同一个来源——三处口径必须一致，不然检测会拿错目录。
    // 空值不写：没有工作区的老派法写个空串只会让人以为「记过了」。
    if (dispatchCwd) card.workspaceCwd = dispatchCwd
    // 兜底档没设上时记一笔。不写成 permission 字段（那会让下一次派卡误以为
    // 这是卡上指定的权限），单独一个字段，含义是「这次其实没换上目标权限」。
    if (fallbackPermissionSkipped) {
      card.permissionSkipped = { permission: effectivePermission, reason: fallbackPermissionSkipped, at: new Date().toISOString() }
    } else {
      delete card.permissionSkipped
    }
    // 重新派卡 = 这张卡又开始了。上一次结算留下的戳必须清掉，不然面板上会一直挂着
    // 「会话跑完 · 自动结算」而卡其实正在做——那比不显示更误导人。
    delete card.settledAt
    delete card.settleReason
    // 通知戳同理会过期：重派之后这张卡再结算就是一次新的「干完了」，
    // 不清掉的话第二次结算会被当成「已经通知过」，管家永远收不到那条。
    delete card.settledNotifiedAt
    try {
      await writeJsonAtomic(boardPath, { ...board, cards, updated: new Date().toISOString() })
    } catch (error) {
      await auditError(
        { where: 'write_board_dispatch', message: '派卡后写 board.json 失败：' + String(error?.message ?? error), cardId: card.id },
        boardPath,
      )
      throw error
    }
  }

  // permissionFromBody：这一次派卡临时指定的权限档（CLI 的 --permission），
  // 不写回卡。它优先于 card.permission——「临时改一下这一次」比改卡更小，
  // 也不该因为派了一次就把卡上的值冲掉。
  //
  // presetFromBody：同上，这一次派卡临时指定的 agentPreset（CLI 的 --preset），
  // 优过卡上的 card.agentPreset，同样不写回卡。
  //
  // modelFromBody：同上，这一次派卡临时指定用哪个模型（CLI 的 `--model provider/model`）。
  // **不写回卡**、**不碰 profile 配置**，只对这一个会话生效一次。
  // 为什么不做成「卡上带模型」：模型是环境属性（catalog 随 provider 增减、用户切模型），
  // 卡是任务属性；把两者焊死，用户一切模型卡就报错，那时插件会显得在跟用户对着干。
  const dispatch = async (cardId, req, permissionFromBody, presetFromBody, modelFromBody) => {
    const { ws, boardPath, workspaceCwd } = resolveBoardForReq(req, { boardPath: config.boardPath, workspaceCwd: config.workspaceCwd })
    const controller = getSessionController()
    if (!controller) {
      await auditError({ where: 'dispatch_no_controller', message: 'sessionController 不可用' }, boardPath)
      return { ok: false, error: 'sessionController 不可用' }
    }

    // t-lock：整段在锁里。这里锁的范围比别的写路径大（含建会话 + 发 prompt），
    // 是故意的：dispatch 有两处写板（提议转卡、派完改卡），中间夹着建会话。
    // 只给两次写各自加锁的话，两路同时派同一张卡会**各建一个会话**，
    // 后写的那路把先写的 sessionId 覆盖掉，另一个会话就成了没人认领的野会话。
    // 代价是派卡期间别的写板要排队（最长一个建会话+发消息的时间），
    // 换来的是「同一张卡只会派出去一次」。
    return withFileLock(boardPath, {}, async () => {
      const target = await loadDispatchTarget(boardPath, cardId)
      if (!target.ok) return target
      const { board, cards, card } = target

      const permissionCheck = resolveDispatchPermission(card, permissionFromBody)
      if (!permissionCheck.ok) return permissionCheck
      const { effectivePermission, explicitPermission } = permissionCheck

      const presetCheck = await resolveDispatchPreset(card, presetFromBody)
      if (!presetCheck.ok) return presetCheck
      const { appliedPreset, presetNote } = presetCheck

      const modelCheck = await resolveDispatchModel(modelFromBody)
      if (!modelCheck.ok) return modelCheck
      const { appliedModel, modelNote } = modelCheck

      // 硬闸门（2026-12-12）：**卡正文为空就不许派。**
      //
      // 病根实测：以前这里 `card.prompt || workerFallbackBody(card)` 会兜一句
      // 「任务卡 c12：标题 / 目标是把这个活干完」，工人收到一行标题加一句废话，
      // 自然会跑到外面去找输入——有一次为了找一个不存在的作业要求跑了 186 次
      // 目录枚举，最后在别的文件夹里撞上一张同名作业的图就照着干了。
      // 兜底不是「让派卡不至于失败」，是**把一张没写完的卡伪装成写完了的卡**。
      //
      // 位置：放在建会话之前，且在任何写盘之后（提议转卡已经落盘，那张卡
      // 确实存在了，只是不能派——这没问题，人要的是「卡在板上，补完正文再派」）。
      // 一句话说清怎么办，别只说「不能派」。
      const cardPromptText = typeof card.prompt === 'string' ? card.prompt : ''
      if (!cardPromptText.trim()) {
        return {
          ok: false,
          cardId: card.id,
          error: '这张卡没写正文，工人收到的只有一行标题。先把要做的事写进卡里再派。',
        }
      }

      // 派出去的会话拿到的是「卡的正文 + 范围 + 工人守则」。
      //
      // 拼法抽在 composeWorkerText 里（和 POST butler/api/preview 共用一个实现）：
      // 面板派卡前摊给用户看的那段话，必须和这里发出去的**逐字节相同**。
      // 两处各拼一遍迟早会飘，那时「派之前先看一眼」看的就是假话。
      // 守则读不到就只发卡本身——它是加强项，不该因为它缺失就派不出去。
      const rules = await readWorkerRules(boardPath).catch(() => '')
      const { text } = composeWorkerText(card, rules)
      // 建会话必须传 workspaceId：sessionController 只有走 workspaceId 分支才会调
      // workspace.attachSession，会话才会进 workspace.json 的 sessionIds，面板才看得见。
      // 只传 cwd 建出来的会话能跑，但永远不进索引（2026-11-01 交接的根因）。
      // 优先用请求带过来的工作区路径（切板时更准），其次 config 的 workspaceCwd；
      // 查不到 id 就退回 cwd 分支——跟改之前一样，能跑只是不入索引，不比现在差。
      const dispatchCwd = ws || workspaceCwd
      const workspaceId = await findWorkspaceIdByPath(dispatchCwd)
      let created
      // 预设只在真有值时才进请求体：空值传 `agentPreset: undefined` 虽然宿主多半也认，
      // 但那会让「这次没指定预设」跟「指定了一个空预设」在调用参数里长得一样，
      // 假 controller 的断言也就分不清了。没值就一个键都不带，行为跟改之前逐字节相同。
      const presetField = appliedPreset ? { agentPreset: appliedPreset } : {}
      try {
        created = workspaceId
          ? await controller.create({ workspaceId, ...presetField })
          : await controller.create({ cwd: dispatchCwd || undefined, ...presetField })
      } catch (error) {
        const detail = String(error?.message ?? error)
        await auditError({ where: 'dispatch_create', message: '建会话失败：' + detail, cardId: card.id }, boardPath)
        return { ok: false, error: '建会话失败：' + detail }
      }
      const sessionId = created?.sessionId ?? created?.id
      if (!sessionId) {
        await auditError({ where: 'dispatch_no_session', message: '建会话没有返回 sessionId', cardId: card.id }, boardPath)
        return { ok: false, error: '建会话没有返回 sessionId' }
      }
      // 兜底权限档没设上时的原因（空 = 没出问题）。写在下面 prompt 之后，
      // 跟卡一起落盘，让面板/人看得见「这次其实没在目标权限下跑」。
      let fallbackPermissionSkipped = ''

      const modelSwitch = await selectDispatchModel(controller, sessionId, appliedModel)
      if (!modelSwitch.ok) {
        await auditError(
          { where: 'dispatch_select_model', message: String(modelSwitch.error ?? ''), cardId: card.id, sessionId },
          boardPath,
        )
        return modelSwitch
      }

      // 权限档在 prompt 之前设好：会话收到第一条消息时就已经在该有的权限里，
      // 不用「先被沙箱挡住 → 提审批 → 等自动批」这一圈（那圈里它可能已经走偏）。
      // 设权限失败就不 prompt：半截派出去比没派出去更难收场（卡没记 sessionId，
      // 面板上看不见，会话却在跑）。这里直接返回，卡留在 todo，用户可以重派。
      //
      // 但**兜底档失败不拦派卡**（2026-11-10）：兜底是「没人指定时给个合理值」，
      // 不是什么人的明确要求。宿主没装 commands 服务时（老宿主、测试桩），
      // 为了一个没人要过的默认值把整张卡派不出去，是本末倒置——
      // 这种情况下退回老行为（不设权限、照常派），并在卡上记一笔原因。
      // 显式给的（--permission / 卡上 permission）失败才是真错误，照旧拦。
      if (effectivePermission) {
        const permission = await setSessionPermission(sessionId, effectivePermission, new AbortController().signal)
        if (!permission.ok) {
          if (explicitPermission) {
            await auditError(
              { where: 'dispatch_set_permission', message: '设置权限档失败：' + String(permission.error ?? ''), cardId: card.id, sessionId },
              boardPath,
            )
            return { ok: false, error: '设置权限档失败：' + permission.error, sessionId }
          }
          // 兜底档没设上：不拦，但要让派出去的那张卡和人都看得见。
          fallbackPermissionSkipped = permission.error
        }
      }

      // sessionController.prompt 的签名是 (request, signal)，不是 (sessionId, text)。
      // 签名照 dsh-onebot-qq/kernel/dsh-driver.js:379 的实调用法抄：
      //   prompt({ requestId, sessionId, mode: 'queue', content: [{type:'text',text}] }, signal)
      // 传错会抛 `signal.throwIfAborted is not a function`（拿字符串当 request 了）。
      try {
        await controller.prompt(
          {
            requestId: randomUUID(),
            sessionId,
            mode: 'queue',
            content: [{ type: 'text', text }],
          },
          new AbortController().signal,
        )
      } catch (error) {
        const detail = String(error?.message ?? error)
        await auditError(
          { where: 'dispatch_prompt', message: '会话建好了但发消息失败：' + detail, cardId: card.id, sessionId },
          boardPath,
        )
        return { ok: false, error: '会话建好了但发消息失败：' + detail, sessionId }
      }

      // 会话已经建好、任务已经发出去，这里改标题只是「让列表好看点」。
      // 所以：失败只记在返回值里（renamed/renameError），绝不改 ok——派卡成没成
      // 由会话和 prompt 决定，标题改不上不该把一次成功的派卡报成失败。
      // 也不提前 return：下面写板（status/sessionId）必须照常跑完，不然卡停在 todo，
      // 用户会以为没派出去，又派一次，同一张卡挂两个会话。
      const renamed = await renameDispatchedSession(sessionId, card)

      await markCardDispatched(boardPath, board, cards, card, sessionId, dispatchCwd, effectivePermission, fallbackPermissionSkipped)
      return {
        ok: true,
        sessionId,
        title: renamed?.ok ? renamed.title : null,
        renameError: renamed?.ok ? null : renamed?.error ?? null,
        workspaceCwd: dispatchCwd || null,
        permissionSkipped: fallbackPermissionSkipped || null,
        // 这一趟实际用的预设（空 = 没指定，宿主用自己配置的默认预设）。
        // 回给 CLI/面板，也方便真跑验收时核对「建出来的会话是不是这个预设」。
        // 回的是**真正传进去的那个**，不是想要的那个：服务不可用时这里是 null，
        // 加上 agentPresetNote，人一眼能看出「卡上写了但这次没用上」。
        agentPreset: appliedPreset || null,
        // 预设有值但宿主没这个服务/清单读不到时的原因（不挡派卡，只提示）。
        agentPresetNote: presetNote || null,
        // 这一趟实际换上去的模型（`provider/model`，空 = 没指定，跟宿主默认）。
        // 回的是**真正调成功的那个**，不是想要的那个：清单拿不到时这里是 null，
        // 配上 modelNote 人一眼能看出「--model 写了但这次没用上」。
        model: appliedModel ? appliedModel.provider + '/' + appliedModel.model : null,
        modelNote: modelNote || null,
      }
    })
  }

  /**
   * POST /butler/api/preview：派卡之前，把工人**真正会收到的那段话**摊出来。
   *
   * 为什么需要：之前面板点「派出去」立刻建会话、拼正文、发过去，人在派之前
   * 一个字都看不到。于是问题全在派完之后才暴露——卡正文里夹着写错的前提、
   * scope 漏了临时目录、兜底正文太干。到那时候只能 abort 重来。
   * 这条路由让「改完再派」变成可能：先看、能改、点通过才真派。
   *
   * 两条硬约束：
   * 1. **只读**。不写板、不建会话、不碰任何文件。带上 `ws` 查询参数也只读那个板的卡。
   * 2. 拼法必须和 dispatch 完全一致——所以它调的就是 dispatch 那个 composeWorkerText，
   *    不自己拼一遍。不然预览出来的和真发出去的不是同一段话，这个功能就是骗人的。
   *
   * 权限档按 dispatch 同一套优先级取（请求 > 卡 > 派卡默认档），但这里没有 body 里的
   * 临时权限（预览就是预览，用户点的还是面板上那颗按钮），所以是「卡 > 派卡默认档」。
   * 这里**不做合法值校验**：dispatch 遇到不合法的档会拦下报错，那是派卡时的账；
   * 预览的职责是如实显示卡上现在写着什么，好让人当场看出来「这张卡的档写错了」。
   * 顺手做校验反而会让面板显示一个卡上根本没写的档，把人骗过去。
   *
   * agentPreset 同口径：只回卡上写的那个（没有就空串），不替它挑默认值、不校验。
   * 面板据此显示「这次用哪个预设」，下拉里另给全量清单。
   */
  const previewDispatch = async (cardId, req) => {
    const { boardPath } = resolveBoardForReq(req, { boardPath: config.boardPath, workspaceCwd: config.workspaceCwd })
    let loaded
    try {
      loaded = await readBoardOrBlank(boardPath)
    } catch (error) {
      return { ok: false, error: '读不到 board.json：' + (error?.message ?? error) }
    }
    const cards = Array.isArray(loaded.board.cards) ? loaded.board.cards : []
    const card = cards.find((item) => item.id === cardId)
    // 文案跟 dispatch 的「没有这张卡」区分开：这是预览，不是派卡，
    // 报「板上没有这张卡」比报「派卡失败」更贴近人此刻在做的事。
    if (!card) return { ok: false, error: '板上没有这张卡：' + cardId }

    const rules = await readWorkerRules(boardPath).catch(() => '')
    const { text, bytes, fromCardPrompt, canDispatch, segments } = composeWorkerText(card, rules)

    // clean() 就是模块顶上那个（跟 dispatch 里判权限用的是同一个），
    // 别再在函数里定义一个同名局部的——两份清洗规则迟早会飘。
    const permission = clean(card.permission) || clean(config.dispatchDefaultPermission) || ''
    // 预设：只回卡上写的，不套默认档——预设的默认值在宿主配置里，插件这边看不到，
    // 瞎猜一个回给面板就是在骗人。空串的含义是「这次不指定，用宿主默认预设」。
    // 清单不从这里回：那是 GET state 的活（面板下拉每次轮询都要它），预览别重复列一遍。
    const agentPreset = clean(card.agentPreset)

    return {
      ok: true,
      cardId: card.id,
      title: card.title ?? '',
      status: card.status ?? 'todo',
      permission,
      agentPreset,
      fromCardPrompt,
      // canDispatch：这张卡现在能不能真派出去（跟 dispatch 的硬闸门同源）。
      // 面板拿它禁用「通过并派出去」并显红字，不用自己再判一遍 prompt 空不空——
      // 两处各判一遍迟早飘，那时按钮能点、点了被后端拒，人只会觉得「面板坏了」。
      canDispatch,
      bytes,
      segments,
      text,
    }
  }

  /**
   * 从请求里解析出「这次要说给哪个会话听」（t42）。
   *
   * 两种寻址：{ cardId } 通过卡反查 sessionId，{ sessionId } 直接指定。
   * 返回 { ok:true, sessionId, card, boardPath } 或 { ok:false, error }。
   * 校验一律给明确的话：卡不存在 / 卡没派会话 / 两个都没给，三种错法要分开说，
   * 不然 CLI 那头只会看到一句「失败了」，还得回头猜。
   *
   * 只有 cardId 那条路才读 board.json：直接给 sessionId 的调用方（CLI --session、
   * 别的脚本）不该被「这个工作区有没有板」拖住。
   */
  const resolveSayTarget = async (body, req) => {
    const sessionIdIn = String(body?.sessionId ?? '').trim()
    const cardId = String(body?.cardId ?? '').trim()
    if (sessionIdIn) return { ok: true, sessionId: sessionIdIn, card: null, boardPath: '' }
    if (!cardId) return { ok: false, error: '缺 cardId 或 sessionId：要说给哪个会话听' }

    const { boardPath } = resolveBoardForReq(req, { boardPath: config.boardPath, workspaceCwd: config.workspaceCwd })
    let loaded
    try {
      loaded = await readBoardOrBlank(boardPath)
    } catch (error) {
      return { ok: false, error: '读不到 board.json：' + (error?.message ?? error) }
    }
    const cards = Array.isArray(loaded.board.cards) ? loaded.board.cards : []
    const card = cards.find((item) => item.id === cardId)
    if (!card) return { ok: false, error: '没有这张卡：' + cardId }
    const sessionId = String(card.sessionId ?? '').trim()
    if (!sessionId) {
      return { ok: false, error: cardId + ' 还没派会话（卡上没有 sessionId），没有能说话的会话' }
    }
    return { ok: true, sessionId, card, boardPath }
  }

  /**
   * POST /butler/api/say：给已经派出去的会话补一句话（t42）。
   *
   * 为什么需要：dispatch 建出来的是**真实会话**，不是子代理——`send_message` 到不了它
   * （实测报 `subagent "xxx" is unavailable`）。改卡的 note 又要等它下次读卡才看得见，
   * 派错方向只能干等它跑完。这条路由直接把话递进那个会话的输入队列。
   *
   * mode 的取舍（源码证据，别改回去）：
   *   - dsh-api-session-controller/lib/index.js:949
   *       if (request.mode === "steer") agent.steer(message)
   *       else agent.followup(message)
   *   - dsh-agent-loop/lib/index.js:807-812
   *       followup(input) { this.send(input, "next-turn", true) }   // queue
   *       steer(input)    { this.send(input, "next-step", true) }   // steer
   *   - dsh-agent-loop/lib/index.js:1001-1009：只有 next-step 空了这一轮才收尾；
   *     next-step 在**每一步之间**领取（preStep），next-turn 只在轮次边界领。
   * 所以：
   *   steer = 插到下一步的边界，当前这一步（工具调用）跑完就带上它 → 这才是「中途纠方向」。
   *   queue = 排到这一轮后面，当前轮跑完才生效 → 对「别走这条路了」太慢，只适合「接着干这个」。
   * 默认用 steer；要排队就显式传 mode:'queue'。
   *
   * 会话空闲（idle）时 steer 也不会丢：send 的 wakeup=true 会 wakeDriver() 开新轮，
   * 新轮第一次 preStep 的 target 是 next-turn，而 claim 是「先取光 next-step，再取一条
   * next-turn」，所以这条消息照样被消费掉（agent-loop.js:104-112）。
   *
   * 只递消息，不写板：说一句话不该改 board.json。卡的状态归结算管。
   */
  const sayToSession = async (body, req) => {
    const text = String(body?.text ?? '').trim()
    if (!text) return { ok: false, error: 'text 不能空：说清楚要它干什么' }
    // 只认 'queue' 这一个例外值，其余（含没传、传错）一律 steer：
    // 这条路由的默认语义就是「现在就要它知道」，悄悄退回排队是最坏的结果。
    const mode = body?.mode === 'queue' ? 'queue' : 'steer'

    const target = await resolveSayTarget(body, req)
    if (!target.ok) return target

    const controller = getSessionController()
    if (!controller) return { ok: false, error: 'sessionController 不可用' }

    try {
      await controller.prompt(
        {
          requestId: randomUUID(),
          sessionId: target.sessionId,
          mode,
          content: [{ type: 'text', text }],
        },
        new AbortController().signal,
      )
    } catch (error) {
      return {
        ok: false,
        error: '发消息失败：' + (error?.message ?? error),
        sessionId: target.sessionId,
        mode,
      }
    }
    return { ok: true, sessionId: target.sessionId, mode, cardId: target.card?.id ?? null }
  }

  /**
   * POST /butler/api/abort：叫停一张卡认领的会话（t42）。
   *
   * 方法名是 `cancel`，不是 `abort`：sessionController 对外暴露的是
   *   cancel({ sessionId }) → { accepted: true }   （Remote("cancel")，
   *   dsh-api-session-controller/lib/index.js:1061-1067 → agent.cancel({kind:'user'}, {keepInbox:true})）
   * 插件里原来那处 `controller.abort()`（translatePlain）是**超时用的 AbortController**，
   * 跟会话控制不是一回事，别照抄。
   *
   * 卡会不会卡在 doing？不会。取消之后 agent 会写 turn/end，reason.kind = 'aborted'
   * （agent-loop.js:1011-1019：catch 里 cause 存在就把 turnEnds 设成 {kind:'aborted',reason:cause}），
   * 而结算表 SETTLE_KIND_STATUS.aborted = 'todo'，所以下一轮结算会把卡退回「未开」可重派。
   * 这里**不直接改卡的状态**：状态归结算那一条路管，两处都写迟早对不上。
   * 想立刻看到卡退回去，就再打一次 POST /butler/api/settle。
   */
  const abortSession = async (body, req) => {
    const target = await resolveSayTarget(body, req)
    if (!target.ok) return target

    const controller = getSessionController()
    if (!controller) return { ok: false, error: 'sessionController 不可用' }
    if (typeof controller.cancel !== 'function') {
      return { ok: false, error: '这个宿主的 sessionController 没有 cancel，叫停不了' }
    }

    try {
      await controller.cancel({ sessionId: target.sessionId })
    } catch (error) {
      return {
        ok: false,
        error: '叫停失败：' + (error?.message ?? error),
        sessionId: target.sessionId,
      }
    }
    return { ok: true, sessionId: target.sessionId, cardId: target.card?.id ?? null }
  }

  /**
   * 面板验收：review 卡只能由人在面板上点「通过」或「打回」。
   * approve → done + approvedAt(ISO)；reject → todo + rejectedAt(ISO) + 打回原因进 note。
   * 只认 review 状态的卡：状态不对一律拒绝，免得面板按钮被误用到没到验收点的卡上。
   * 路径跟着 ws 走（resolveBoardForReq），别硬编码；写入永远 tmp+rename。
   */
  const reviewCard = async (body, req) => {
    const cardId = String(body?.cardId ?? '').trim()
    if (!cardId) return { ok: false, error: '缺 cardId' }
    const verdict = body?.verdict === 'approve' ? 'approve' : body?.verdict === 'reject' ? 'reject' : ''
    if (!verdict) return { ok: false, error: 'verdict 只能是 approve 或 reject' }
    const reason = String(body?.reason ?? '').trim()
    if (verdict === 'reject' && !reason) return { ok: false, error: '打回要写一句原因' }

    const { boardPath } = resolveBoardForReq(req, { boardPath: config.boardPath, workspaceCwd: config.workspaceCwd })
    // t-lock：读-改-写整段在锁里，锁内重新读（见 mergeBoard 那段注释）。
    return withFileLock(boardPath, {}, async () => {
      let loaded
      try {
        loaded = await readBoardOrBlank(boardPath)
      } catch (error) {
        return { ok: false, error: '读不到 board.json：' + (error?.message ?? error) }
      }
      // 无板 = 一张卡都没有，下面「没有这张卡」自然兜住，不用单独分支。
      const board = loaded.board
      // 板坏了：下面找不到卡会报「没有这张卡」，那句会让人以为是自己记错了卡号。
      const corrupt = loaded.corrupt === true
      if (corrupt) return { ok: false, error: corruptBoardError(boardPath) }
      const cards = Array.isArray(board.cards) ? board.cards : []
      const card = cards.find((item) => item.id === cardId)
      if (!card) return { ok: false, error: '没有这张卡：' + cardId }
      if (card.status !== 'review') return { ok: false, error: '这张卡不在待验收' }

      const now = new Date().toISOString()
      if (verdict === 'approve') {
        card.status = 'done'
        card.approvedAt = now
      } else {
        card.status = 'todo'
        card.rejectedAt = now
        // 原因写进 note，跟已有备注拼一起：老备注是全角空格起来的，接着写一段打回说明。
        const note = String(card.note ?? '').trim()
        card.note = (note ? note + ' ' : '') + '打回：' + reason
      }
      card.updatedAt = now
      try {
        await writeJsonAtomic(boardPath, { ...board, cards, updated: now })
      } catch (error) {
        await auditError(
          { where: 'write_board_review', message: '验收写 board.json 失败：' + String(error?.message ?? error), cardId: card.id },
          boardPath,
        )
        throw error
      }
      return { ok: true, card }
    })
  }

  /**
   * POST /butler/api/archive 与 /butler/api/unarchive 的共用实现。
   *
   * 归档 = 在卡上写一个 archivedAt（ISO 字符串，跟 dispatchedAt/approvedAt/doneAt 一个风格），
   * 卡**不离开 board.json**，所以 note / prompt / sessionId / 执行历史一个都不丢，
   * 恢复就是把字段删掉。这就是归档跟删除的分工：归档可恢复，删除走 replaceCards 真删。
   *
   * 为什么走这条路由而不是面板的 POST board：归档是「改一个系统字段」，不该要求调用方
   * 手里握着整张卡的完整快照。走 board 的话前端得把整表发回来，字段保护全靠调用方自觉；
   * 这里只认 cardId，改一个字段，天然碰不到别的卡，也天然不需要 replaceCards。
   *
   * 校验：卡存在 / 归档时状态在 ARCHIVABLE_STATUSES 里 / 已经归档的再归档算幂等成功。
   * 无板不建板（跟 dispatch 一个口径）：没板就是没卡，下面「没有这张卡」自然兜住。
   */
  const archiveCard = async (body, req, archived) => {
    const cardId = String(body?.cardId ?? '').trim()
    if (!cardId) return { ok: false, error: '缺 cardId' }

    const { boardPath } = resolveBoardForReq(req, { boardPath: config.boardPath, workspaceCwd: config.workspaceCwd })
    // t-lock：归档和恢复各有一条写板，两条都在这把锁里，锁内重新读。
    return withFileLock(boardPath, {}, async () => {
      let loaded
      try {
        loaded = await readBoardOrBlank(boardPath)
      } catch (error) {
        return { ok: false, error: '读不到 board.json：' + (error?.message ?? error) }
      }
      const board = loaded.board
      // 板坏了：下面「没有这张卡」会误导（让人以为卡号记错了）。
      if (loaded.corrupt === true) return { ok: false, error: corruptBoardError(boardPath) }
      const cards = Array.isArray(board.cards) ? board.cards : []
      const card = cards.find((item) => item.id === cardId)
      if (!card) return { ok: false, error: '没有这张卡：' + cardId }

      const now = new Date().toISOString()
      if (archived) {
        // 已经归档的卡再归档：幂等成功，不刷新 archivedAt
        // （刷了会让人以为「刚刚才归档」，也把当初归档的时间点弄丢了）。
        if (card.archivedAt) return { ok: true, card, already: true }
        // 只有终态能归档。没干完就归档，等于把活藏起来——那正是这个功能要防的事。
        if (!ARCHIVABLE_STATUSES.includes(String(card.status ?? ''))) {
          const label = CARD_STATUS_LABEL[card.status] ?? String(card.status ?? '未开')
          return {
            ok: false,
            error: cardId + ' 现在是「' + label + '」，只有干完的卡能归档（没干完就归档，等于把活藏起来）',
          }
        }
        card.archivedAt = now
        card.updatedAt = now
        try {
          await writeJsonAtomic(boardPath, { ...board, cards, updated: now })
        } catch (error) {
          await auditError(
            { where: 'write_board_archive', message: '归档写 board.json 失败：' + String(error?.message ?? error), cardId: card.id },
            boardPath,
          )
          throw error
        }
        return { ok: true, card, already: false }
      }

      // 恢复：字段删掉就是「回到板上」。本来就没归档的，幂等成功。
      if (card.archivedAt) {
        delete card.archivedAt
        card.updatedAt = now
        try {
          await writeJsonAtomic(boardPath, { ...board, cards, updated: now })
        } catch (error) {
          await auditError(
            { where: 'write_board_unarchive', message: '恢复归档写 board.json 失败：' + String(error?.message ?? error), cardId: card.id },
            boardPath,
          )
          throw error
        }
        return { ok: true, card, already: false }
      }
      return { ok: true, card, already: true }
    })
  }

  /**
   * settleDispatchedCards 的会话索引一段（c128 搬出，行为不变）：
   * loadIndex 只跑一次、懒加载的语义照旧。
   *
   * 返回 { lookup, livenessIndex }：lookup 原样；livenessIndex 是读当前判活索引的
   * 取值器（loadIndex 跑过之后才有值，主循环只在 lookup 之后读它）。
   */
  const createSessionLookup = (sessionsRoot, workspaceCwd) => {
    let byId = null
    let livenessIndex = null
    const loadIndex = async () => {
      if (byId) return
      // collectSessions 只扫一个 cwd 目录，够用：派出去的会话就建在这个工作区下。
      // 传 null 表示不过滤归档——归档只影响面板显示，不影响这张卡跑没跑完。
      //
      // known 单独探一次：collectSessions 把 readdir 的错吞了、返回空数组，
      // 「目录读不到」和「目录里真没有会话」在它那里长得一模一样。
      // 这两种情况必须分开——前者判不了（不许结算），后者是真没有（可以结算）。
      let known = false
      try {
        await readdir(join(sessionsRoot, encodeCwd(workspaceCwd)))
        known = true
      } catch {
        known = false
      }
      const list = known ? await collectSessions(sessionsRoot, workspaceCwd, null) : []
      byId = new Map(list.map((item) => [item.id, item]))
      // 判活索引：本插件拿不到宿主「正在跑 turn」的清单，running 只能是空集——
      // 收敛在「日志 + 目录清单」上，宁可少结算，不猜它在跑。
      const listed = new Set()
      for (const item of list) {
        listed.add(item.id)
        listed.add('session-' + normalizeSessionId(item.id))
        listed.add(normalizeSessionId(item.id))
      }
      livenessIndex = { known, running: new Set(), listed }
    }
    const lookup = async (sessionId) => {
      await loadIndex()
      // 目录名可能是裸 uuid，也可能是 session-<uuid>，两种写法都试。
      return byId.get(sessionId) || byId.get('session-' + normalizeSessionId(sessionId)) || null
    }
    return { lookup, livenessIndex: () => livenessIndex }
  }

  /**
   * settleDispatchedCards 的 running 分支（c128 搬出，行为不变）：
   * 卡监督 buildCardWatch → 越界审计 → 「变没变才写」→ 盯卡提醒。
   * 只写 card.watch / result.alerts / result.skipped，不改卡状态。
   */
  const applyCardWatch = async ({ card, verdict, result, nowMs, now, boardPath, dispatchedAtMs, workspaceCwd, sessionId }) => {
    // —— 卡监督（t44）——
    // 以前这里直接 continue：卡在 doing、会话还在跑，插件完全不看它在干什么。
    // 现在顺手把「最近碰了哪些文件、有没有写、跟 scope 对不对得上」写进 card.watch。
    //
    // 只用已经解出来的 verdict.text，不再读一次日志：一轮最多 20 张卡，
    // 每张再读 512KB 尾巴是白花的 IO（readSessionVerdict 已经把 text 带回来了）。
    //
    // 只写 card.watch：不改状态、不 abort、不动 note。检测和处置分开——
    // 这里判断错了最坏是角标难看，不是把一张正在干活的卡掐掉。
    //
    // ageMs = 这张卡派出到现在多久，空转判定要用它挡掉「刚派出去就在连读」的误报。
    // 老卡没记 dispatchedAt → 传 undefined，buildCardWatch 按「不报空转」处理。
    const watch = buildCardWatch(readSessionActivity(verdict.text), card.scope, {
      nowMs,
      idleMs: verdict.idleMs,
      workspaceCwd,
      ageMs: Number.isFinite(dispatchedAtMs) ? nowMs - dispatchedAtMs : undefined,
    })
    // —— 越界审计（事后可回溯）——
    // card.watch.outOfScope 只留最近 8 个、下一轮就覆盖，事后查不到。
    // 这里把每一笔逐条追加进板目录下的 audit/<YYYY-MM>.jsonl，
    // 同卡+同文件+同一天只记一条。
    //
    // 审计是副作用，不是板子的改动：这里绝不碰 result.changed。
    // 写失败只 warn 一行、照常往下走——审计挂了不能拖垮结算，
    // 也不能让越界「看起来没发生」（下面的 card.watch 照旧写）。
    for (const file of watch?.outOfScope ?? []) {
      try {
        await appendOutOfScopeWriteOnce(
          { ts: now, cardId: String(card.id ?? ''), file },
          { boardPath },
        )
      } catch (error) {
        console.warn('[butler] 越界审计写失败：' + String(error?.message ?? error))
      }
    }
    if (watch) {
      // 写不写：只看「实质内容」变没变，不看时间戳漂移。
      //
      // 2026-11-07 改。原来这里每轮都刷新，注释里估的代价是「一分钟多写一次板，
      // 不算事」——估小了。c42 那张卡跑测试时抓到：「真实 board.json 没被改」
      // 这条断言开始失败。原因是有 doing+带 scope 的卡在跑时，watch.at 每轮都变，
      // 于是 board 永远处于「被改过」的状态，60 秒写一次盘。
      // 后果不只是多一次 IO：任何「拿前后快照比有没有被改」的东西都会失效
      // （测试、别的插件、手写对比脚本），而且 t29 那把锁每分钟被抢一次。
      //
      // 现在：level / outOfScope / recentTools 是实质内容，变了才写。
      // at 和 idleMin 是「这次看一眼」的读数，随它漂——面板要准确时间，
      // 从外面按 sessionId 读日志 mtime 现算，别指望板里这个字段是最新的。
      const prev = card.watch
      const same = Boolean(prev)
        && prev.level === watch.level
        && JSON.stringify(prev.outOfScope ?? []) === JSON.stringify(watch.outOfScope ?? [])
        && JSON.stringify(prev.recentTools ?? []) === JSON.stringify(watch.recentTools ?? [])

      // —— 盯卡提醒（t25）：异常不只在角标里躺着，要推给管家 ——
      //
      // 为什么在这里判、不另开一趟扫描：这一轮已经把日志尾巴读出来了、
      // 已经把 watch 算出来了，再读一遍是白花 IO。
      //
      // alertedAt 跟着 watch 一起写进卡里，跟上面的「变没变才写」不冲突：
      // 提醒本身就是要写盘的那件事（它改了 alertedAt），下一轮 same 又成立，
      // 板不会因为提醒而过上每 60 秒一写的生活。
      //
      // 记账先于发送：这里只把「该提醒」写进 result.alerts，真正发消息在锁外
      // （settleRound 里）。在锁里发 prompt 会把一次建会话+发消息的耗时
      // 塞进锁里，别的写板要排队。代价是「标记了但发送失败会白等 30 分钟」——
      // 认了：发送失败本来就少见，而每条提醒都不是命，下一张卡还会再提醒。
      //
      // alertedAt 必须三条分支都照顾到（2026-11-28 修）：buildCardWatch 返回的
      // watch 不带 alertedAt，只有真发提醒那一支才该更新它。其它两支漏了它就等于
      // 把节流记录冲掉——level 在 ok 和 stalled 之间振荡一次，下一轮
      // prev?.alertedAt 为空、当成第一次，2 分钟后又报一条。
      const keptAlertedAt = prev && typeof prev === 'object' ? prev.alertedAt : undefined
      if (watch.level !== 'ok') {
        const lastAlert = Date.parse(String(prev?.alertedAt ?? ''))
        if (!Number.isFinite(lastAlert) || nowMs - lastAlert >= WATCH_ALERT_GAP_MS) {
          card.watch = { ...watch, alertedAt: now }
          result.changed = true
          result.alerts.push({
            id: String(card.id ?? ''),
            title: String(card.title ?? ''),
            level: watch.level,
            outOfScope: watch.outOfScope ?? [],
            idleMin: watch.idleMin,
            sessionId,
          })
        } else if (!same) {
          card.watch = { ...watch, alertedAt: keptAlertedAt }
          result.changed = true
        }
      } else if (!same) {
        card.watch = { ...watch, alertedAt: keptAlertedAt }
        result.changed = true
      }
    }
    result.skipped.push({ id: card.id, why: verdict.why ?? '还在跑' })
  }

  /**
   * settleDispatchedCards 的非 running 分支（c128 搬出，行为不变）：
   * 改卡结算 + 执行历史回填 + result.settled + 「活干完了」的 notices。
   * 同步的：这一块里没有 await，别给它加 async。
   */
  const settleOneCard = ({ card, status, reason, now, sessionId, result }) => {
    // 结算字段就这两个，不往 note 里塞：note 是用户自己写的地方，
    // 系统结算再往里追加，用户改一次备注就把它冲没了。
    card.status = status
    card.settledAt = now
    card.settleReason = reason
    card.updatedAt = now
    // 执行历史回填：按 sessionId 从后往前找最后一条（同一会话被派两次时认最近那条）。
    // 老卡没有 executions / 找不到对应条目 → 什么都不补，绝不凭空建空数组。
    if (Array.isArray(card.executions) && card.executions.length) {
      for (let i = card.executions.length - 1; i >= 0; i -= 1) {
        const entry = card.executions[i]
        if (!entry || typeof entry !== 'object') continue
        if (String(entry.sessionId ?? '') !== sessionId) continue
        entry.result = status
        entry.settledAt = now
        entry.settleReason = reason
        break
      }
    }
    const title = clean(card.title ?? '')
    result.settled.push({ id: card.id, status, reason, title })
    result.changed = true
    // —— 第 0 类：「活干完了」要主动说一声 ——
    // 盯卡提醒只发异常，活正常干完时没有任何东西会告诉管家，它只能人肉轮询 board
    // 或者等人来问（2026-12-02 因此漏看 c75 一小时二十二分）。
    // settledNotifiedAt 不是节流而是「这条已经通知过」的记号：写在同一次写盘里，
    // 所以发送失败也不会回滚、下一轮也不会重发。
    if (!card.settledNotifiedAt) {
      card.settledNotifiedAt = now
      result.notices.settled.push({ id: card.id, title, status, reason })
    }
  }

  /**
   * settleDispatchedCards 的结算自纠一段（c128 搬出，行为不变）。
   */
  const correctSettledCards = (cards, now, result) => {
    // —— 结算自纠：settleReason 和 status 对不上的卡 ——
    // 实测矛盾（c40）：settleReason=interrupted、settledAt=06:17，但 status=review。
    // 来路是「结算只处理 doing 卡」——工人拿到结果后自己 move 到 review，
    // 结算那轮只写了 settleReason、没纠正 status；下一轮它已经不在 doing，被整段跳过，
    // 于是「被中断」的卡永远挂着待验收。
    //
    // 只修这一种组合：有 settleReason、且 status === 'review'。
    // 别的状态一概不碰，尤其：
    //   - 人工设的 blocked（blocked 是报警态，不是结算能改的）
    //   - completed 的 review（表里就是 review，算出来跟现状一样，不动）
    //   - todo/done 上有 settleReason（重派清戳没跟上等，属别的问题，不在这里猜）
    for (const card of cards) {
      if (!card || typeof card !== 'object') continue
      if (card.status !== 'review') continue
      const reason = String(card.settleReason ?? '')
      if (!reason) continue
      if (!Object.prototype.hasOwnProperty.call(SETTLE_KIND_STATUS, reason)) continue
      const want = SETTLE_KIND_STATUS[reason]
      if (!want || want === card.status) continue
      const from = card.status
      card.status = want
      card.updatedAt = now
      result.corrected.push({ id: card.id, from, to: want })
      result.changed = true
    }
  }

  /**
   * 执行结算：把「派出去跑完的会话」对应的 doing 卡推到 review。
   *
   * 为什么要它：dispatch 之后卡停在 doing，用户必须自己去看会话列表、
   * 再手动 move review——「派卡成会话后，不知道新会话做完没做完」。
   * 现在会话跑完的凭据就在会话日志里（turn/end + reason.kind），读出来就能结算。
   *
   * 只碰 status === 'doing' 且带 sessionId 的卡，别的状态一律不摸：
   * review/done 已经是人的地盘，todo/blocked 不是「在跑」的语义。
   *
   * 判活闸门宁可严：readSessionVerdict 只在「最后一条轮次事件是 turn/end」时给结论，
   * 还在跑（最后是 turn/start）一律不结算。误判一张正在跑的卡「干完了」，
   * 比这张卡多卡在 doing 一轮糟得多。
   *
   * 返回 { settled, skipped, failed, changed }，全部是卡号数组/计数，方便测试和排查。
   */
  const settleDispatchedCards = async (boardPath, options = {}) => {
    const nowMs = options.nowMs ?? Date.now()
    const maxCards = options.maxCards ?? SETTLE_MAX_CARDS
    // notices：这一轮要主动推给管家会话的「平安报」和「板上提醒」。
    // 跟 alerts（盯卡异常）分开：alerts 是「在做的卡出问题了」，notices 是
    // 「活干完了」和「板子静悄悄没人管」——前者要处置，后者只是告知。
    const result = {
      settled: [],
      skipped: [],
      failed: [],
      corrected: [],
      alerts: [],
      notices: { settled: [], review: [], blocked: [], handoff: false, handoffCards: 0 },
      changed: false,
    }
    if (!boardPath) return result

    // t-lock：结算也是「读板 → 改卡 → 写回」。整段在锁里，且锁内重新读：
    // 结算读的是会话日志（慢），锁外读完再写回，期间面板改的卡会被整段覆盖。
    // 锁范围含读日志，所以这里把超时放宽——一块板 20 张卡的日志读下来，
    // 默认 10 秒不够，超时会让整轮结算失败（settleRound 会吞掉这个错，看起来像「没结算」）。
    return withFileLock(boardPath, { timeoutMs: SETTLE_LOCK_TIMEOUT_MS }, async () => {
      let loaded
      try {
        loaded = await readBoardOrBlank(boardPath)
      } catch (error) {
        // 板读不出来（JSON 坏了 / 没权限）：结算不是救命功能，这轮就算了。
        await auditError(
          { where: 'settle_read_board', message: '板读不出来：' + String(error?.message ?? error) },
          boardPath,
        )
        return result
      }
      // 无板工作区不结算，也不建板：没板就是没卡。
      if (loaded.missing) return result
      // 板坏了也不结算：这时 board 是空白板，万一将来有别的分支写回，
      // 写下去就把用户手改的文件清空了。这轮就算了，账目下一轮再算。
      if (loaded.corrupt === true) return result
      const board = loaded.board
      const cards = Array.isArray(board.cards) ? board.cards : []

      // 会话日志按 cwd 分目录，板所在目录就是派卡时的 cwd（dispatch 用 ws||workspaceCwd）。
      const workspaceCwd = options.workspaceCwd || dirname(boardPath)
      const sessionsRoot = options.sessionsRoot || config.sessionsRoot
      const sessionLookup = createSessionLookup(sessionsRoot, workspaceCwd)
      const lookup = sessionLookup.lookup

      const now = new Date(nowMs).toISOString()
      let checked = 0
      for (const card of cards) {
        if (!card || typeof card !== 'object') continue
        if (card.status !== 'doing') continue
        const sessionId = String(card.sessionId ?? '')
        if (!sessionId) continue
        if (checked >= maxCards) {
          result.skipped.push({ id: card.id, why: '这一轮名额用完了' })
          continue
        }
        checked += 1

        const session = await lookup(sessionId)
        if (!session || !session.file) {
          // 宿主清单读不到（known=false）：判不了，这轮一张都不结算。这是三档里的第二档——
          // 以前这里和「真没有这个会话」混在一起走，看不出区别。
          const livenessIndex = sessionLookup.livenessIndex()
          if (livenessIndex && !livenessIndex.known) {
            result.skipped.push({ id: card.id, why: '会话清单读不到，判不了' })
            continue
          }
          // 清单读得到、里面没有它：确定的不活（session-missing），但日志都没有，
          // 没法知道它是跑完了还是被删了——不猜，保持 doing。
          result.skipped.push({ id: card.id, why: '找不到会话日志' })
          continue
        }

        // 把卡上的派出时刻带进去：读法用它算「刚派出去的宽限」和「双重时间戳」。
        // 没记 dispatchedAt 的老卡（t32 之前派出去的）传 0，走 mtime 兜底那条老路。
        // 提到 try 外面是因为下面的卡监督也要用同一份：空转判定要知道这张卡派出多久了。
        const dispatchedAtMs = Date.parse(String(card.dispatchedAt ?? ''))
        let verdict
        try {
          verdict = await readSessionVerdict(session.file, {
            nowMs,
            staleMs: options.staleMs,
            startedAt: Number.isFinite(dispatchedAtMs) ? dispatchedAtMs : 0,
            liveness: sessionLookup.livenessIndex(),
            sessionId,
          })
        } catch (error) {
          await auditError(
            { where: 'settle_read_log', message: '读日志出错：' + String(error?.message ?? error), cardId: card.id },
            boardPath,
          )
          result.failed.push({ id: card.id, why: '读日志出错' })
          continue
        }
        if (verdict.state === 'running') {
          await applyCardWatch({ card, verdict, result, nowMs, now, boardPath, dispatchedAtMs, workspaceCwd, sessionId })
          continue
        }

        const reason = verdict.reason
        const status = SETTLE_KIND_STATUS[reason]
        if (!status) {
          result.skipped.push({ id: card.id, why: '认不出的结算原因' })
          continue
        }

        settleOneCard({ card, status, reason, now, sessionId, result })
      }

      // —— 补结算：工人自己 move 到 review 的卡（c142） ——
      // 工人守则让工人干完自己 move review；等结算轮跑到，卡已经不在 doing，
      // 上面主循环直接跳过它 → settleOneCard 不执行 → settledNotifiedAt 不写，
      // 「活干完了」的结算通知永远发不出来，执行历史也一直空着。
      // 这里只补「review + 有 sessionId + 还没通知过」的卡：会话确实结束了
      // （verdict 不是 running）才补，卡状态不动；结论必须是「干完了」，
      // 其余结论（被中断等）留给 correctSettledCards 按原规则处理。
      for (const card of cards) {
        if (!card || typeof card !== 'object') continue
        if (card.status !== 'review' || card.archivedAt) continue
        if (card.settledNotifiedAt) continue
        const sessionId = String(card.sessionId ?? '')
        if (!sessionId) continue
        if (checked >= maxCards) {
          result.skipped.push({ id: card.id, why: '这一轮名额用完了' })
          continue
        }
        checked += 1
        const session = await lookup(sessionId)
        if (!session || !session.file) continue
        const dispatchedAtMs = Date.parse(String(card.dispatchedAt ?? ''))
        let verdict
        try {
          verdict = await readSessionVerdict(session.file, {
            nowMs,
            staleMs: options.staleMs,
            startedAt: Number.isFinite(dispatchedAtMs) ? dispatchedAtMs : 0,
            liveness: sessionLookup.livenessIndex(),
            sessionId,
          })
        } catch {
          continue
        }
        if (verdict.state === 'running') continue
        const reason = verdict.reason
        if (SETTLE_KIND_STATUS[reason] !== 'review') continue
        if (!card.settledAt) card.settledAt = now
        if (!card.settleReason) card.settleReason = reason
        if (Array.isArray(card.executions) && card.executions.length) {
          for (let i = card.executions.length - 1; i >= 0; i -= 1) {
            const entry = card.executions[i]
            if (!entry || typeof entry !== 'object') continue
            if (String(entry.sessionId ?? '') !== sessionId) continue
            if (!entry.result) entry.result = card.status
            if (!entry.settledAt) entry.settledAt = now
            if (!entry.settleReason) entry.settleReason = reason
            break
          }
        }
        const title = clean(card.title ?? '')
        card.settledNotifiedAt = now
        result.settled.push({ id: card.id, status: card.status, reason, title })
        result.notices.settled.push({ id: card.id, title, status: card.status, reason })
        result.changed = true
      }

      correctSettledCards(cards, now, result)

      // —— 第 1/2/3 类：板上在等人的事（review 超期 / blocked 挂太久 / 该写交接档） ——
      // 放在 changed 判断之前：板上全是 review 卡时主循环一张都不碰、changed 恒为 false，
      // 要是放到 return 之后，这种「最该提醒的板」反而永远不会提醒。
      // 打标记也要算进 changed，否则这次算出来的节流时间戳写不进盘，下一轮又发一遍。
      const reminders = collectBoardReminders(board, cards, nowMs, board.reminders)
      if (reminders.changed) {
        // next 为 null = 三类都没命中、旧戳该清掉。写 null 会在板上留个
        // 「reminders: null」的疤，索性别留着（board.reminders 本来就可以不存在）。
        if (reminders.next) board.reminders = reminders.next
        else delete board.reminders
        result.notices.review = reminders.review
        result.notices.blocked = reminders.blocked
        result.notices.handoff = reminders.handoff
        result.notices.handoffCards = reminders.handoffCards
        result.changed = true
      }

      if (!result.changed) return result
      try {
        await writeJsonAtomic(boardPath, { ...board, cards, updated: now })
      } catch (error) {
        await auditError(
          { where: 'write_board_settle', message: '结算写 board.json 失败：' + String(error?.message ?? error) },
          boardPath,
        )
        throw error
      }
      // 管家会话 id 带出去：提醒要在锁外发（见 settleRound 里的注释）。
      // 先把状态写进盘、再发消息：发失败不能让状态回滚（notices 也一样）。
      const hasNotices = result.notices.settled.length || result.notices.review.length
        || result.notices.blocked.length || result.notices.handoff
      if (result.alerts.length || hasNotices) {
        result.butlerSessionId = String(board?.butler?.sessionId ?? '')
      }
      return result
    })
  }

  /**
   * 把这一轮的监督异常推给管家会话（t25）。
   *
   * 只报异常、不报平安：`ok` 的卡一条都不发。理由跟角标一样——「一切正常」
   * 每 30 分钟来一条，人很快就会学会无视它，等真出事那条也不会被看见。
   *
   * 用 queue 而不是 steer：管家可能正在跑自己的活，steer 会插进它当前这一步，
   * 而提醒不是紧急叫停，排在它这一轮之后就够。
   *
   * 发不出去不抛：提醒是锦上添花，不能因为它让整轮结算失败。
   */
  const sendWatchAlerts = async (alerts, butlerSessionId) => {
    if (!Array.isArray(alerts) || !alerts.length) return { sent: false, why: '没有要提醒的' }
    if (!butlerSessionId) return { sent: false, why: '这个工作区还没有管家' }
    const controller = getSessionController()
    if (!controller) return { sent: false, why: 'sessionController 不可用' }

    // dead 跟 stalled 必须说得不一样（t27）。两者都是「很久没动静」，但处置完全不同：
    // 空转是「它还在等，可能只是慢」，去看看就够；dead 是「这个会话可能已经没了」，
    // 人要做的是确认进程还在不在、要不要重派——文案里点明这一层，别让人当成同一件事。
    const headOf = (level) => {
      if (level === 'out-of-scope') return '越界'
      if (level === 'dead') return '可能已死'
      return '空转'
    }
    const detailOf = (item) => {
      if (item.level === 'out-of-scope') {
        return '碰了 scope 之外的文件：' + (item.outOfScope.slice(0, 4).join('、') || '（没记到具体文件）')
      }
      if (item.level === 'dead') {
        return '会话日志已经 ' + item.idleMin + ' 分钟没写过，派出也过了这么久——会话可能已经退出，'
          + '卡片却还停在「在做」'
      }
      return '已经 ' + item.idleMin + ' 分钟没写文件了'
    }
    const lines = alerts
      .map((item) => '- 卡 ' + item.id + '「' + item.title + '」' + headOf(item.level) + '：' + detailOf(item))
    const hasDead = alerts.some((item) => item.level === 'dead')
    const text = [
      '【盯卡提醒】有 ' + alerts.length + ' 张在做的卡不对劲：',
      ...lines,
      '',
      hasDead
        ? '去查一下再决定：跑偏了用 say 纠方向，或者 abort 叫停。'
          + '标「可能已死」的先确认那个会话的进程还在不在（没了就是真没了，卡片不会自己动），'
          + '再决定 abort 还是重派。同一张卡 30 分钟内不会再提醒。'
        : '去查一下再决定：跑偏了用 say 纠方向，或者 abort 叫停。同一张卡 30 分钟内不会再提醒。',
    ].join('\n')

    try {
      await controller.prompt(
        {
          requestId: randomUUID(),
          sessionId: butlerSessionId,
          mode: 'queue',
          content: [{ type: 'text', text }],
        },
        new AbortController().signal,
      )
      return { sent: true }
    } catch (error) {
      return { sent: false, why: '发消息失败：' + (error?.message ?? error) }
    }
  }

  /**
   * 把「活干完了」和「板上在等人的事」推给管家会话（2026-12-02）。
   *
   * 跟 sendWatchAlerts 分开：那条报的是异常（越界/空转/可能已死），要人处置；
   * 这条报的是正常进度和该点的事，只是告知。两条各自一次 prompt，一班最多两条。
   *
   * 四类合成一条消息：先报结算（最有用的、带卡号和结论），再报三类待办。
   * 一个类别一条会刷屏——而提醒一旦刷屏，人就会把整条通道静音，等于没做。
   *
   * 发不出去不抛：这条消息是为了少漏事，不能因为它让整轮结算失败。
   */
  const sendBoardNotices = async (notices, butlerSessionId) => {
    const settled = Array.isArray(notices?.settled) ? notices.settled : []
    const review = Array.isArray(notices?.review) ? notices.review : []
    const blocked = Array.isArray(notices?.blocked) ? notices.blocked : []
    const handoff = Boolean(notices?.handoff)
    if (!settled.length && !review.length && !blocked.length && !handoff) {
      return { sent: false, why: '没有要提醒的' }
    }
    if (!butlerSessionId) return { sent: false, why: '这个工作区还没有管家' }
    const controller = getSessionController()
    if (!controller) return { sent: false, why: 'sessionController 不可用' }

    // 结算的结论要说人话：只给 status 值（review/todo）人是看不懂的，
    // 得说「待验收 / 未开 / 卡住」，再补一句人接下来该干什么。
    const whyOf = (reason) => {
      if (reason === 'completed') return '干完了'
      if (reason === 'error') return '报错了'
      if (reason === 'aborted') return '被叫停了'
      if (reason === 'interrupted') return '被中断了'
      if (reason === 'blocked') return '自己说卡住了'
      return '结束了'
    }
    const lines = []
    if (settled.length) {
      lines.push('【结算】有 ' + settled.length + ' 张卡干完了：')
      for (const item of settled) {
        const label = CARD_STATUS_LABEL[item.status] ?? item.status
        lines.push(
          '- ' + item.id + '「' + item.title + '」' + whyOf(item.reason)
            + '，结算成 ' + label + '（' + item.status + '）'
            + (item.status === 'review' ? '，等你点通过' : ''),
        )
      }
    }
    const pending = []
    if (review.length) {
      pending.push('【待验收】' + review.length + ' 张卡在等你点通过：'
        + review.map((c) => c.id).join('、'))
    }
    if (blocked.length) {
      pending.push('【卡住】' + blocked.length + ' 张卡挂了 3 天以上，要不要归档或重开：'
        + blocked.map((c) => c.id).join('、'))
    }
    if (handoff) {
      pending.push('【交接】这张板没有在做的卡了（' + (notices.handoffCards ?? 0)
        + ' 张里没有一张在 doing 或 todo），要不要出一份交接档')
    }
    const text = [...lines, ...(lines.length && pending.length ? [''] : []), ...pending].join('\n')

    try {
      await controller.prompt(
        {
          requestId: randomUUID(),
          sessionId: butlerSessionId,
          mode: 'queue',
          content: [{ type: 'text', text }],
        },
        new AbortController().signal,
      )
      return { sent: true }
    } catch (error) {
      return { sent: false, why: '发消息失败：' + (error?.message ?? error) }
    }
  }

  /**
   * 巡卡提醒的正文：到点送给管家自己看的一段指令（2026-12-07）。
   *
   * 文案口径照开机词第 9 条：说清工作区绝对路径、CLI 绝对路径、端口、现在几张在做、
   * 查证三样、三种立刻停下来查的情况、该催用 say 该停用 abort。
   * 这些话必须自带——到点送到的是**另一个会话**，它不记得当时为什么派卡。
   */
  const patrolPromptText = (boardPath, doingCards) => {
    const cli = bundledCliPath()
    const port = dshWebPort()
    const ws = boardDir(boardPath)
    const lines = [
      '【巡卡】',
      '工作区：' + ws,
      '板：' + boardPath,
      'CLI：node ' + cli,
      '端口：' + (port || '（没读到 DSH_WEB_URL，命令里手动加 --port）'),
      '',
      '现在 ' + doingCards.length + ' 张卡在做：',
      ...doingCards.map((card) => '- ' + card.id + '「' + clean(card.title ?? '') + '」'),
      '',
      '查三样：文件时间戳（它说改过的文件，mtime 是不是这几分钟内的）、'
        + 'git status（是不是真的多出了改动）、交付物在不在（卡上要交的那个文件存不存在）。',
      '三样里有一处对不上，就当没做完。它说的和你查到的不一致时，信你查到的。',
      '',
      '三种情况一出现就停下来查，别等它跑完：',
      '1. 碰的文件不在 scope 里（跑偏）',
      '2. 最后一次写文件已超过 15 分钟（空转）',
      '3. 它自己说做完了，但上面三样对不上（虚报）',
      '',
      '要纠方向、催进度：node ' + cli + ' say <卡id> <一句话>' + (port ? ' --port ' + port : ''),
      '要叫停：node ' + cli + ' abort <卡id>' + (port ? ' --port ' + port : ''),
      '',
      '这条提醒由插件建、也由插件删：板上没有在做的卡了它就自动消失，不用手动清理。',
    ]
    return lines.join('\n')
  }

  /**
   * 确认管家会话名下有且仅有这一块板的巡卡提醒（2026-12-07）。
   *
   * 四种情况各做一件事：
   *   有在做的卡 + 名下没提醒  → create 一条
   *   有在做的卡 + 名下已有    → 不动（不重复建，也不重置计时）
   *   没有在做的卡 + 名下有    → delete 掉（活干完了还每半小时喊一次是骚扰）
   *   没有在做的卡 + 也没提醒  → 什么都不做
   *
   * 为什么要「每轮自愈」而不是「建一次管一辈子」：宿主会在会话停止时删掉该会话名下
   * 所有提醒（workspace/session-stop → stopSessionTasks），一次性的建法撑不过一次停止。
   *
   * 认领只认标题前缀：用户可能自己建了同名同时间的提醒，删的时候绝不能连带删掉。
   *
   * 不抛：调用方（settleRound）在锁外调它，但一轮结算不能因为建提醒失败而整轮失败。
   */
  const ensurePatrolReminder = async (boardPath, options = {}) => {
    const intervalMs = options.patrolIntervalMs ?? config.patrolIntervalMs
    if (!intervalMs || Number(intervalMs) <= 0) return { action: 'off', why: 'patrolIntervalMs 是 0' }
    let loaded
    try {
      loaded = await readBoardOrBlank(boardPath)
    } catch (error) {
      return { action: 'skipped', why: '读板失败：' + (error?.message ?? error) }
    }
    if (loaded.missing) return { action: 'skipped', why: '没有板' }
    const board = loaded.board
    const butlerSessionId = String(board?.butler?.sessionId ?? '')
    if (!butlerSessionId) return { action: 'skipped', why: '这个工作区还没有管家' }

    const schedule = getSchedule()
    if (!schedule || typeof schedule.list !== 'function') {
      return { action: 'skipped', why: 'schedule 服务不可用' }
    }

    const cards = Array.isArray(board.cards) ? board.cards : []
    const doingCards = cards.filter((card) => card
      && typeof card === 'object'
      && !card.archivedAt
      && card.status === 'doing')

    let records
    try {
      records = await schedule.list({ sessionId: butlerSessionId })
    } catch (error) {
      return { action: 'skipped', why: '列提醒失败：' + (error?.message ?? error) }
    }
    // 只认自己建的：标题前缀对不上的（用户自己建的）一律不进这次算账。
    const owned = (Array.isArray(records) ? records : [])
      .filter((record) => record && String(record.title ?? '').startsWith(PATROL_TITLE_PREFIX))

    if (!doingCards.length) {
      if (!owned.length) return { action: 'none', why: '没有在做的卡，也没有巡卡提醒' }
      const deleted = []
      for (const record of owned) {
        try {
          await schedule.delete({ id: record.id, sessionId: butlerSessionId })
          deleted.push(record.id)
        } catch { /* 一条删不掉不该挡住其余的 */ }
      }
      return {
        action: deleted.length ? 'deleted' : 'failed',
        sessionId: butlerSessionId,
        deleted,
        why: deleted.length ? '活干完了，巡卡提醒撤掉' : '删提醒失败',
      }
    }

    const ids = doingCards.map((card) => card.id)
    if (owned.length) {
      return { action: 'kept', sessionId: butlerSessionId, ids, reminderId: owned[0].id, why: '已有巡卡提醒' }
    }

    // 宿主的 every_seconds 下限 60 秒，夹一道再递：配置配得太小也别被拒。
    const seconds = Math.max(PATROL_MIN_SELECTOR_SECONDS, Math.round(Number(intervalMs) / 1000))
    const request = {
      title: PATROL_TITLE_PREFIX + (ids.join('、') || '在做卡'),
      prompt: patrolPromptText(boardPath, doingCards),
      every_seconds: seconds,
    }
    try {
      const record = await schedule.create(butlerSessionId, request)
      return {
        action: 'created',
        sessionId: butlerSessionId,
        ids,
        reminderId: String(record?.id ?? ''),
        everySeconds: seconds,
        why: '建了巡卡提醒',
      }
    } catch (error) {
      return {
        action: 'failed',
        sessionId: butlerSessionId,
        ids,
        why: '建提醒失败：' + (error?.message ?? error),
      }
    }
  }


  const reminderView = (record, cards) => {
    const title = String(record?.title ?? '')
    const { cardId, patrol, cardTitle } = reminderCardOf(title, cards)
    // 下次到期时间就是 record.scheduledAt（宿主 every 记录里它指「下一个该跑的整点」）。
    const nextAt = String(record?.scheduledAt ?? '')
    const everySeconds = Number(record?.everySeconds)
    return {
      id: String(record?.id ?? ''),
      title,
      kind: String(record?.kind ?? ''),
      everySeconds: Number.isFinite(everySeconds) && everySeconds > 0 ? everySeconds : null,
      nextAt,
      cardId,
      cardTitle: cardTitle ?? null,
      patrol,
    }
  }


  /**
   * 只读：管家会话名下的提醒清单（c104）。
   *
   * 服务没就绪时回 available:false 而不是报错——「这台宿主没有 schedule 服务」
   * 是正常状态（老宿主），面板该显示一句解释，不该弹一个失败。
   */
  const remindList = async (req) => {
    const { boardPath } = resolveBoardForReq(req, {
      boardPath: config.boardPath,
      workspaceCwd: config.workspaceCwd,
    })
    let info
    try {
      info = await reminderSessionOf(boardPath)
    } catch (error) {
      return { ok: false, error: '读板失败：' + (error?.message ?? error) }
    }
    const schedule = getSchedule()
    if (!schedule || typeof schedule.list !== 'function') {
      return { ok: true, available: false, reminders: [], sessionId: info.sessionId }
    }
    if (!info.sessionId) {
      // 没有管家就没有提醒可言：提醒全绑在管家会话上。这不是故障，是还没开张。
      return { ok: true, available: true, reminders: [], sessionId: '', why: '这个工作区还没有管家会话' }
    }
    let records
    try {
      records = await schedule.list({ sessionId: info.sessionId })
    } catch (error) {
      return { ok: true, available: true, reminders: [], sessionId: info.sessionId,
        error: '列提醒失败：' + (error?.message ?? error) }
    }
    const reminders = (Array.isArray(records) ? records : [])
      .map((record) => reminderView(record, info.cards))
      .sort((a, b) => String(a.nextAt).localeCompare(String(b.nextAt)) || a.id.localeCompare(b.id))
    return { ok: true, available: true, reminders, sessionId: info.sessionId }
  }


  /**
   * 改 / 删一条提醒（c104）。
   *
   * update 要走宿主的乐观并发：`expected` 必须是**当前那条完整 record**，
   * 所以这里先 list 一次拿它——不能拿前端传上来的旧值，那是「我昨天看到的」，
   * 宿主一比对 isDeepStrictEqual 就会回 schedule_conflict。
   *
   * 间隔下限 60 秒是宿主的硬限制（every_seconds < 60 直接抛 frequency_too_high），
   * 这里先拦一道，把「为什么不行」说在人话里，别让用户拿到一个机器码。
   */
  const remindAction = async (body, req) => {
    const action = String(body?.action ?? '').trim()
    const id = String(body?.id ?? '').trim()
    if (action !== 'update' && action !== 'delete') {
      return { ok: false, error: 'action 只能是 update 或 delete' }
    }
    if (!id) return { ok: false, error: '缺 id' }

    const { boardPath } = resolveBoardForReq(req, {
      boardPath: config.boardPath,
      workspaceCwd: config.workspaceCwd,
    })
    let info
    try {
      info = await reminderSessionOf(boardPath)
    } catch (error) {
      return { ok: false, error: '读板失败：' + (error?.message ?? error) }
    }
    if (!info.sessionId) {
      return { ok: false, error: '这个工作区还没有管家会话——提醒绑在管家会话上，没有就改不了' }
    }
    const schedule = getSchedule()
    if (!schedule) return { ok: false, error: '宿主的提醒服务没就绪，改不了' }

    if (action === 'delete') {
      if (typeof schedule.delete !== 'function') return { ok: false, error: '宿主没有提供删提醒的接口' }
      let result
      try {
        result = await schedule.delete({ id, sessionId: info.sessionId })
      } catch (error) {
        return { ok: false, error: '删提醒失败：' + (error?.message ?? error) }
      }
      if (result && result.deleted === false) {
        return { ok: false, error: reminderUpdateError(result.code) }
      }
      return { ok: true, id, deleted: true }
    }

    const everySeconds = Number(body?.everySeconds)
    if (!Number.isInteger(everySeconds)) {
      return { ok: false, error: 'everySeconds 要给一个整数秒数（下限 ' + PATROL_MIN_SELECTOR_SECONDS + ' 秒）' }
    }
    if (everySeconds < PATROL_MIN_SELECTOR_SECONDS) {
      return {
        ok: false,
        error: '间隔不能小于 ' + PATROL_MIN_SELECTOR_SECONDS + ' 秒（宿主的 every 下限，再短会被拒）',
      }
    }
    if (typeof schedule.list !== 'function' || typeof schedule.update !== 'function') {
      return { ok: false, error: '宿主没有提供改提醒的接口' }
    }
    let records
    try {
      records = await schedule.list({ sessionId: info.sessionId })
    } catch (error) {
      return { ok: false, error: '列提醒失败：' + (error?.message ?? error) }
    }
    const current = (Array.isArray(records) ? records : []).find((record) => String(record?.id ?? '') === id)
    if (!current) {
      return { ok: false, error: reminderUpdateError('schedule_not_found') }
    }
    let result
    try {
      // change 必须带 kind：宿主按 change.kind 分派，`{ every_seconds }` 裸给会被判 invalid_rule。
      result = await schedule.update({
        sessionId: info.sessionId,
        id,
        expected: current,
        change: { kind: 'every', every_seconds: everySeconds },
      })
    } catch (error) {
      return { ok: false, error: '改提醒失败：' + (error?.message ?? error) }
    }
    if (!result || result.updated !== true) {
      return { ok: false, error: reminderUpdateError(result?.code) }
    }
    return {
      ok: true,
      id,
      updated: true,
      reminder: reminderView(result.record ?? current, info.cards),
    }
  }

  /**
   * 一轮扫描：把「默认板 + 各个有 doing 卡的工作区板」都结算一遍。
   * 上限 SETTLE_MAX_BOARDS 块板，避免工作区多的时候一轮拖太久。
   *
   * 不读 workspace.json 里的全量工作区：那玩意儿是宿主的核心状态文件（只读不写），
   * 读它只是想知道「哪些目录可能有板」。读不到就只结算默认板，不影响主流程。
   */
  const settleRound = async (options = {}) => {
    const out = {
      boards: 0,
      settled: 0,
      corrected: [],
      skipped: [],
      failed: [],
      details: [],
      alerts: [],
      notices: [],
      // 这一轮每块板的巡卡提醒结论（见 ensurePatrolReminder 的返回形状）。
      // 路由把整个 round 摊给调用方，实测时能直接看到「真的建/删了」。
      patrol: [],
    }
    // staleMs 默认取 config.settleStaleMs（可配置：跑长任务的机器可以放宽），
    // 调用方显式传了就用传的（测试靠这个把兜底路径逼出来）。
    const staleMs = options.staleMs ?? config.settleStaleMs
    const paths = []
    const pushPath = (p) => {
      if (p && !paths.includes(p)) paths.push(p)
    }
    pushPath(config.boardPath)
    if (options.extraBoardPaths) for (const p of options.extraBoardPaths) pushPath(p)

    for (const boardPath of paths.slice(0, SETTLE_MAX_BOARDS)) {
      // 会话日志按 cwd 分目录：结算一块板，得知道这板对应的会话收集根是哪个 cwd。
      // 默认板用 config.workspaceCwd（它可能不等于 board.json 所在目录，别猜）；
      // 别的工作区的板，目录就是它的 cwd。options.workspaceCwd 是测试/调用方显式覆盖。
      const workspaceCwd = options.workspaceCwd
        || (boardPath === config.boardPath
          ? (config.workspaceCwd || dirname(boardPath))
          : dirname(boardPath))
      try {
        const one = await settleDispatchedCards(boardPath, { ...options, workspaceCwd, staleMs })
        out.boards += 1
        out.settled += one.settled.length
        // 自纠明细原样汇总：每项就是卡上定的 {id, from, to}。
        for (const item of one.corrected ?? []) out.corrected.push(item)
        // 跳过/失败的原因只在默认板上汇总回给路由：多工作区混在一起分不清是哪张卡的。
        if (boardPath === config.boardPath) {
          out.skipped = one.skipped
          out.failed = one.failed
        }
        if (one.settled.length) out.details.push({ boardPath, settled: one.settled })
        // 盯卡提醒：锁已经放开了才发（发 prompt 要建会话级的东西，塞进锁里
        // 会让别的写板排队等一次 AI 调用）。一块板一轮最多推一条汇总。
        if (one.alerts?.length) {
          const sent = await sendWatchAlerts(one.alerts, one.butlerSessionId)
          for (const item of one.alerts) out.alerts.push({ ...item, boardPath, sent: sent.sent, why: sent.why })
        }
        // 板上提醒：结算/待验收/卡住/该交接，四类合成一条。
        // 同样在锁外发，理由跟上面一样。一条都没有就不发（不报平安）。
        const notices = one.notices
        const hasNotices = notices?.settled?.length || notices?.review?.length
          || notices?.blocked?.length || notices?.handoff
        if (hasNotices) {
          const sent = await sendBoardNotices(notices, one.butlerSessionId)
          out.notices.push({
            boardPath,
            sent: sent.sent,
            why: sent.why,
            settled: notices.settled ?? [],
            review: notices.review ?? [],
            blocked: notices.blocked ?? [],
            handoff: Boolean(notices.handoff),
            handoffCards: notices.handoffCards ?? 0,
          })
        }
        // 巡卡提醒：确认管家会话名下有没有该有的提醒，没有就建、活干完了就删（2026-12-07）。
        //
        // 为什么放在这里、而不是塞进 settleDispatchedCards：那段整段在 withFileLock 里，
        // 建提醒是宿主的动作（还可能写宿主的调度表），塞进去会拉长锁时间，
        // 别的写板全得排队。放在锁外、发完 alerts/notices 之后，一块板一轮最多一次。
        //
        // 为什么每轮都要过一遍：宿主会在会话停止时删掉该会话名下所有提醒
        // （workspace/session-stop → stopSessionTasks），「建一次管一辈子」撑不过一次停止。
        //
        // 抛错不能拖垮整轮结算：拿不到状态就在 out.patrol 里留一条 why，下一轮再来。
        try {
          const patrol = await ensurePatrolReminder(boardPath, options)
          out.patrol.push({ boardPath, ...patrol })
        } catch (error) {
          out.patrol.push({ boardPath, action: 'failed', why: '巡卡出错：' + (error?.message ?? error) })
        }
      } catch (error) {
        // 一块板出错不该拖垮整轮，下一块继续。
        await auditError(
          { where: 'settle_board', message: '结算这块板出错：' + String(error?.message ?? error) },
          boardPath,
        )
      }
    }
    return out
  }

  // 定时器 / 手动结算都走这一层：生产路径上就是 settleRound 本身，只有测试塞了
  // setSettleRoundImplForTest 才会换掉。这样「一轮失败」不用等真的锁失败也能验。
  const runSettleRound = async (options = {}) => (
    typeof settleRoundImplForTest === 'function'
      ? settleRoundImplForTest(options)
      : settleRound(options)
  )

  /**
   * 一轮扫描要看的板：默认板 + workspace.json 里登记过、目录里真有 board.json 的工作区。
   *
   * 为什么读 workspace.json：多工作区下每块板各有自己的 doing 卡，只扫默认板会漏。
   * 这个文件只读不写（写坏了整个工作区列表会崩），读不到就只扫默认板。
   * 目录里没有 board.json 的一律跳过——结算绝不能顺手给人建板。
   */
  const settleCandidateBoardPaths = async () => {
    const paths = []
    const push = (p) => {
      if (p && !paths.includes(p)) paths.push(p)
    }
    push(config.boardPath)
    let state
    try {
      state = await readJson(workspaceStatePath())
    } catch {
      return paths
    }
    const table = state?.tables?.workspaces
    if (!table || typeof table !== 'object') return paths
    for (const record of Object.values(table)) {
      const dir = String(record?.path ?? '')
      if (!dir || !isAbsolutePath(dir)) continue
      const candidate = join(dir, 'board.json')
      try {
        await stat(candidate)
      } catch {
        continue
      }
      push(candidate)
      if (paths.length >= SETTLE_MAX_BOARDS) break
    }
    return paths
  }

  /**
   * 定时结算一轮。**不在 state 路由里做**：state 是只读的轮询接口（面板 10 秒一次），
   * 带上「读日志 + 写 board.json」的副作用，会让每次轮询都可能改盘，也让响应时间
   * 取决于日志大小。独立定时器 60 秒一次，跟面板刷新节奏解耦。
   *
   * 卸载时一定要清掉：ctx.effect 返回 dispose，热重载/停用插件不留野定时器。
   * 定时器自己吞掉所有异常——结算失败不该冒泡到宿主，更不能把插件带崩。
   */
  ctx.effect(() => {
    if (config.settleIntervalMs === 0) return () => {}
    const intervalMs = Number(config.settleIntervalMs) > 0
      ? Number(config.settleIntervalMs)
      : SETTLE_INTERVAL_MS
    let stopped = false
    let running = false
    const tick = async () => {
      if (stopped || running) return
      running = true
      // 本轮试过哪些板：settleCandidateBoardPaths 自己抛错时这里还是空的，
      // 那就如实记空数组，别编一个板名出来。
      let attemptedBoards = []
      try {
        attemptedBoards = (await settleCandidateBoardPaths()).filter((p) => p !== config.boardPath)
        await runSettleRound({ extraBoardPaths: attemptedBoards })
        // 成功一轮：连续失败计数归零，lastError/recent 留着当历史。
        settleHealth = recordSettleSuccess(settleHealth)
      } catch (error) {
        // 仍然静默：结算失败不该冒泡到宿主，更不能把插件带崩。但现在要留痕——
        // 以前这里是个空 catch，板被锁住时能连续几小时什么都不做而面板全绿。
        // 只记内存 + 打一行日志，绝不写盘（失败很可能正是写盘写不了）。
        settleHealth = recordSettleFailure(settleHealth, {
          ts: Date.now(),
          message: error?.message ?? error,
          boards: attemptedBoards,
        })
        console.warn(
          `[butler] 定时结算失败（连续 ${settleHealth.consecutiveFailures} 轮）：${settleHealth.lastError}`,
        )
        await auditError(
          { ts: new Date().toISOString(), where: 'settle_tick', message: String(settleHealth.lastError ?? '') },
          config.boardPath,
        )
      } finally {
        running = false
      }
    }
    const timer = setInterval(tick, intervalMs)
    // Node 里定时器默认会拖住进程退出，unref 掉：插件卸载后不该留一个活着的句柄。
    if (typeof timer.unref === 'function') timer.unref()
    return () => {
      stopped = true
      clearInterval(timer)
    }
  })

  /**
   * POST /butler/api/settle：手动结算一轮（排查用，或者别的脚本想主动推一把）。
   * 定时器已经自动做了，这条路由是给人「现在就看一眼」用的，返回这轮结算了哪几张。
   */
  const settleNow = async () => {
    let extraBoardPaths = []
    try {
      extraBoardPaths = (await settleCandidateBoardPaths()).filter((p) => p !== config.boardPath)
    } catch (error) {
      // 跟定时器同一套记法：抛错不外泄，留痕后照常回 200，settleHealth 里看原因。
      settleHealth = recordSettleFailure(settleHealth, {
        ts: Date.now(),
        message: error?.message ?? error,
        boards: extraBoardPaths,
      })
      console.warn(
        `[butler] 手动结算失败（连续 ${settleHealth.consecutiveFailures} 轮）：${settleHealth.lastError}`,
      )
      await auditError(
        { ts: new Date().toISOString(), where: 'settle_candidate_boardpaths', message: String(settleHealth.lastError ?? '') },
        config.boardPath,
      )
      return { ok: false, error: settleHealth.lastError, boardPathsError: true, settleHealth: settleHealthView() }
    }
    let round
    try {
      round = await runSettleRound({ extraBoardPaths })
    } catch (error) {
      settleHealth = recordSettleFailure(settleHealth, {
        ts: Date.now(),
        message: error?.message ?? error,
        boards: extraBoardPaths,
      })
      console.warn(
        `[butler] 手动结算失败（连续 ${settleHealth.consecutiveFailures} 轮）：${settleHealth.lastError}`,
      )
      await auditError(
        { ts: new Date().toISOString(), where: 'settle_now', message: String(settleHealth.lastError ?? '') },
        config.boardPath,
      )
      return { ok: false, error: settleHealth.lastError, settleHealth: settleHealthView() }
    }
    settleHealth = recordSettleSuccess(settleHealth)
    // 默认板那块的明细单独摘出来，其余工作区的放 others，回给调用方看。
    const main = round.details.find((item) => item.boardPath === config.boardPath)
    return {
      ok: true,
      settled: main?.settled ?? [],
      skipped: round.skipped,
      failed: round.failed,
      others: round.details.filter((item) => item.boardPath !== config.boardPath),
      totalSettled: round.settled,
      boards: round.boards,
      // 自纠过的卡：{ id, from, to }（别的板上的带 boardPath）。
      corrected: round.corrected,
      // 这一轮推给管家的盯卡提醒：{ id, title, level, outOfScope, idleMin, sessionId, sent, why }。
      // 没有异常就是空数组——刻意不返回「平安」项，见 sendWatchAlerts 的注释。
      alerts: round.alerts,
      // 这一轮推给管家的板上提醒（结算 / 待验收 / 卡住 / 该交接）：
      // { boardPath, sent, why, settled: [{id,title,status,reason}], review: [{id,title}],
      //   blocked: [{id,title}], handoff, handoffCards }。一条都没发就是空数组。
      notices: round.notices,
      // 这一轮每块板的巡卡提醒结论：{ boardPath, action, sessionId?, ids?, reminderId?,
      //   everySeconds?, deleted?, why }。action 是 created / kept / deleted / none /
      //   off / skipped / failed —— off 是 patrolIntervalMs 设了 0（整机关掉）。
      patrol: round.patrol,
      // 定时结算最近失败过几轮、卡在哪：{ consecutiveFailures, lastError,
      //   recent: [{ts, message, boards}] }。只想看「现在是不是在卡着」就看
      //   consecutiveFailures —— 它不是 0 就说明轮询一直在失败。
      settleHealth: settleHealthView(),
    }
  }




  /** 某个板的工人守则绝对路径。 */
  const workerRulesPath = (boardPath) => join(boardDir(boardPath), WORKER_RULES_FILE)

  /** 某个板的本仓库层守则绝对路径（c97）。 */
  const workerRulesLocalPath = (boardPath) => join(boardDir(boardPath), WORKER_RULES_LOCAL_FILE)

  /**
   * 按层读守则：`[['通用', 板目录, 插件自带], ['本仓库', 板目录, 插件自带]]`。
   * 同一层里工作区那份优先，没有就退到插件自带；两层都非空就用空行拼起来（通用在前）。
   * 逐层的拼接逻辑在模块级 `readRulesLayers` 里（测试要直接喂假路径）。
   *
   * c97 为什么要分两层：通用层每张卡都下发，必须瘦到 1500 字符内；只对某个工作区成立的
   * 规则（目录白名单、本机路径）放 local 层，换项目就换掉，不跟着插件走。
   */
  const readWorkerRules = async (boardPath) => readRulesLayers([
    [workerRulesPath(boardPath), join(HERE, WORKER_RULES_FILE)],
    [workerRulesLocalPath(boardPath), join(HERE, WORKER_RULES_LOCAL_FILE)],
  ], { expand: expandCliPlaceholder })




  /**
   * 拼出「工人会话真正收到的那段话」：卡正文 + 范围 + 点名的 skill + 工人守则，
   * 段与段之间用分隔线隔开。
   *
   * 为什么分段而不是全塞卡里：卡只该写这一件事（做什么/已知/路径/验收），
   * 守则是每张卡都要的通用边界，抄进卡里会让卡长到读不完，反而更容易跑偏。
   * 守则读不到就只有卡本身——它是加强项，不该因为它缺失就派不出去。
   *
   * 返回里带 segments（各段分开给）：面板要能分段显示「哪一段是守则」，
   * preview 路由也用它，不再自己拼一遍。
   */
  const composeWorkerText = (card, rules) => {
    // 判定口径跟 dispatch 的硬闸门**必须同一把尺子**：去掉首尾空白之后还有东西
    // 才算「写了正文」。写一串空格跟一个字没写对工人是一回事——他收到的都是一行
    // 空行。所以这里也按 trim 判，`fromCardPrompt` 同时就是 `canDispatch`：
    // 面板拿它决定那颗「通过并派出去」按钮能不能点，后端拿同一处判定拦派卡。
    //
    // 兜底正文（workerFallbackBody）保留，但**只在预览里出现**：预览要能显式告诉人
    // 「你现在什么都没写，工人会收到下面这句废话」，空态才有意义。真派卡那条路
    // 在 dispatch 里已经被闸门挡住，走不到这里。
    const promptText = String(card.prompt ?? '')
    const fromCardPrompt = promptText.trim().length > 0
    const cardBody = fromCardPrompt ? promptText : workerFallbackBody(card)
    const scopeText = scopeBlockOf(card)
    // skill 段紧挨着守则：两者都是「怎么干」的元信息。
    const skillsText = skillsBlockOf(card)
    const rulesText = String(rules ?? '')
    const segments = { card: cardBody, scope: scopeText, skills: skillsText, rules: rulesText }
    const text = [cardBody, scopeText, skillsText, rulesText].filter(Boolean).join('\n\n---\n\n')
    return {
      cardBody,
      scopeText,
      skillsText,
      text,
      bytes: Buffer.byteLength(text, 'utf8'),
      fromCardPrompt,
      // 能不能派：跟 dispatch 闸门同源，面板据此禁用「通过并派出去」。
      canDispatch: fromCardPrompt,
      segments,
    }
  }

  /** 某个板的开机词绝对路径。切板（ws）时板路径会变，开机词跟着一起变。 */
  const bootwordPath = (boardPath) => join(boardDir(boardPath), BOOTWORD_FILE)  /**
   * 插件自带的开机词路径。HERE 是 index.js 所在目录：源码里是 src/dsh-butler/，
   * 装进 profile 后是 node_modules/dsh-butler/——两种布局下它都在插件目录里，
   * 所以不用判断自己在哪，直接用。
   */
  const bundledBootwordPath = () => join(HERE, BOOTWORD_FILE)

  /**
   * 按优先级列出「可能放开机词的地方」。去重：工作区的板目录恰好就是插件目录时
   * （本地开发时确实会这样），只留一份，别把同一个文件读两遍。
   * from 只用来给报错/提示分档，不影响读取逻辑。
   */
  const bootwordCandidates = (boardPath) => {
    const list = [
      { file: bootwordPath(boardPath), from: 'workspace' },
      { file: bundledBootwordPath(), from: 'plugin' },
    ]
    const seen = new Set()
    return list.filter((item) => {
      const key = normalizePathForMatch(item.file) || item.file
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
  }

  /**
   * POST /butler/api/butler：在面板上直接任命一个会话当管家（t41）。
   *
   * 跟 CLI 的 `node scripts/butler.mjs butler <会话id>` 写**同一个字段、同一个形状**：
   * board.butler = { sessionId, claimedAt }。CLI 那边一个字不改，两边一个口径，
   * 谁先认领都算数（面板任命完，CLI 的 `butler` 命令读到的就是它）。
   *
   * 为什么不走 mergeBoard：butler 是 board 顶层字段，不是卡。mergeBoard 的字段白名单
   * （['project','mainline','cards','proposals','notes']）管的是「面板编辑条能写什么」，
   * 往里加 butler 等于给整表写开一个能顺手改管家的口子。这里只认 sessionId、只改这一个字段，
   * 天然碰不到任何卡，也就不需要 replaceCards / mergeCards 那套保护。
   *
   * 权限：走统一 fence（跟 review / archive / plain 一样，写侧一律 fence）。
   * fence 拦的是「不是本机 UI 发来的请求」，不是「你有没有资格当管家」——
   * 首次认领（还没有管家）谁都能认领，这件事由面板把按钮摆在会话列表上保证，
   * 后端不另设一道「只有当前管家能任命」的闸：那样第一个管家永远任命不出来。
   */
  const appointButler = async (body, req) => {
    const sessionId = String(body?.sessionId ?? '').trim()
    if (!sessionId) return { ok: false, error: '缺 sessionId' }
    // 会话 id 会写进 board.json，CLI 还会把它当命令行参数用。带空格/引号/换行的
    // 一律当错——别把脏数据写进板，也别给下游留一个引号注入的口子。
    if (!/^[A-Za-z0-9._-]+$/.test(sessionId)) {
      return { ok: false, error: 'sessionId 形状不对（只允许字母数字和 - _ .）：' + sessionId }
    }

    const { boardPath } = resolveBoardForReq(req, { boardPath: config.boardPath, workspaceCwd: config.workspaceCwd })
    // t-lock：读-改-写整段在锁里，锁内重新读。
    // 这里尤其要紧：面板任命和 CLI `butler` 认领会同时写 board.butler，
    // 锁外读旧快照再写回，会把另一边刚认领的管家冲掉。
    return withFileLock(boardPath, {}, async () => {
      let loaded
      try {
        loaded = await readBoardOrBlank(boardPath)
      } catch (error) {
        return { ok: false, error: '读不到 board.json：' + (error?.message ?? error) }
      }
      const board = loaded.board
      // 板坏了：认领管家要写整块板回去，写下去会把用户手改坏的那个文件换成空壳。
      if (loaded.corrupt === true) return { ok: false, error: corruptBoardError(boardPath) }
      const current = board.butler && typeof board.butler === 'object' ? board.butler : {}
      const claimedAt = String(current.claimedAt ?? '')
      // 已经是管家了：幂等成功，一个字不写盘。重写一遍会把 claimedAt 刷成「刚刚」，
      // 把「什么时候认领的」这条证据弄丢（跟 archive 那边「早就归档了」一个口径）。
      if (String(current.sessionId ?? '') === sessionId) {
        return { ok: true, already: true, butler: { sessionId, claimedAt }, missing: loaded.missing }
      }

      const butler = { sessionId, claimedAt: new Date().toISOString() }
      // 无板工作区认领管家 = 用户真动手了，可以落盘（跟 mergeBoard 的写侧口径一致：
      // 在这个工作区点了按钮，才该多出 board.json）。空白板当底，别写出个缺字段的板。
      const next = { ...board, butler, updated: butler.claimedAt }
      try {
        await writeJsonAtomic(boardPath, next)
      } catch (error) {
        await auditError(
          { where: 'write_board_appoint', message: '写 board.json 失败：' + String(error?.message ?? error) },
          boardPath,
        )
        return { ok: false, error: '写 board.json 失败：' + (error?.message ?? error) }
      }
      return { ok: true, already: false, butler, board: next, missing: loaded.missing }
    })
  }

  /**
   * GET /butler/api/bootword：把 管家开机词.md 的全文吐给面板，「一键复制」就不用
   * 先开文件、自己选中、再粘。
   *
   * 查找顺序（t43）：工作区里那份优先（项目自己定制过就用它），没有就退到插件
   * 自带的那份（所有工作区共用），两份都没有才报错。
   *
   * 找不到 / 读不动 / 是空文件，一律 ok:false + 一句中文原因，**不抛 500**：
   * 这是「哪儿都没放开机词」，不是服务器坏了。
   *
   * 空文件按「这份不算数」处理，继续试下一层——不然用户在某个工作区留了个空的
   * 管家开机词.md，就把插件自带的那份彻底挡住了。
   */
  const readBootword = async (req) => {
    const { boardPath } = resolveBoardForReq(req, { boardPath: config.boardPath, workspaceCwd: config.workspaceCwd })
    const candidates = bootwordCandidates(boardPath)
    const tried = []

    for (const item of candidates) {
      let text
      try {
        text = await readFile(item.file, 'utf8')
      } catch (error) {
        tried.push({ path: item.file, from: item.from, error: error?.code === 'ENOENT' ? 'missing' : (error?.message ?? String(error)) })
        continue
      }
      if (!text.trim()) {
        // 空文件不当成「读到了」：记一笔，接着看下一层。
        tried.push({ path: item.file, from: item.from, error: 'empty' })
        continue
      }
      return {
        ok: true,
        path: item.file,
        from: item.from,
        bundled: item.from === 'plugin',
        bytes: Buffer.byteLength(text, 'utf8'),
        text,
      }
    }

    // 两份都没成。报错里把找过的路径都点出来，用户知道该去哪儿放文件。
    // 空文件的情况要单独说清是「哪一份空了」——只报一句「是空的」，用户会以为
    // 插件自带那份坏了，其实是他在工作区留了个空壳把优先级最高的位置占了。
    const paths = candidates.map((item) => item.file)
    const emptyList = tried.filter((item) => item.error === 'empty').map((item) => item.path)
    const missingList = tried.filter((item) => item.error === 'missing').map((item) => item.path)
    let error
    if (emptyList.length && missingList.length) {
      error = '工作区的 ' + BOOTWORD_FILE + ' 是空的（' + emptyList.join('、') + '），插件目录那份也没有（' + missingList.join('、') + '）'
    } else if (emptyList.length) {
      error = BOOTWORD_FILE + ' 是空的：' + emptyList.join('、')
    } else if (missingList.length) {
      error = '这个工作区和插件目录都没有 ' + BOOTWORD_FILE + '（工作区那份放 board.json 旁边，插件那份放插件目录）'
    } else {
      // 读不动（没权限之类）：把真实原因带出来，别伪装成「没有」。
      error = '读不到 ' + BOOTWORD_FILE + '：' + tried.map((item) => item.error).join('；')
    }
    return { ok: false, path: paths[0], paths, tried, error }
  }

  /**
   * 开张时给工作区补一份 `project.md` 骨架（工作区里还没有的话）。
   *
   * 为什么要这一步（2026-11-27 加）：用户拿 new-project skill 配合管家用时发现，
   * 管家不会自己写 project.md 和 README——因为开机词里只说「维护 board.md」，
   * project.md 只在工人守则里作为「查踩坑」出现，没人负责建它。而 new-project
   * 第一条就是「新建项目文件夹，立即写 project.md 骨架」。两套文档口径对不上，
   * 结果就是新工区开张了却没有 project.md。
   *
   * 做法刻意很轻：
   *   - **只建不覆盖**。已经有 project.md 就一个字都不动（那是用户的文件，
   *     哪怕只有一行也是他写的）。用 flag: 'wx' 写，靠文件系统保证不覆盖，
   *     而不是「先 stat 再写」——两步之间有别的进程插进来就覆盖了。
   *   - 只写骨架（标题 + 四行待填），不编内容。编内容等于替他做决定，
   *     而项目目标只有他知道。
   *   - 失败不算开张失败（project.md 是加分项，不是开张的必要条件），
   *     但要把原因带回去，别静默吞掉。
   */
  const ensureProjectSkeleton = async (boardPath) => {
    const file = join(boardDir(boardPath), 'project.md')
    const skeleton = [
      '# 项目',
      '',
      '## 目标',
      '',
      '（一句话说清这个项目最后要交付什么。管家接下来所有拆卡都围绕这句。）',
      '',
      '## 现状',
      '',
      '（现在做到哪儿了。老项目从上一轮的交接档抄过来。）',
      '',
      '## 踩坑与教训',
      '',
      '（踩过一次的坑记在这里，下次开工先读这段，别重复踩。）',
      '',
      '## 待办',
      '',
      '（还没做的、以及为什么现在不做。）',
      '',
    ].join('\n')
    try {
      await writeFile(file, skeleton, { encoding: 'utf8', flag: 'wx' })
      return { ok: true, created: true, path: file }
    } catch (error) {
      if (error?.code === 'EEXIST') return { ok: true, created: false, path: file }
      return { ok: false, created: false, path: file, error: String(error?.message ?? error) }
    }
  }

  /**
   * POST /butler/api/open：**开张**。一个按钮把新工区从「什么都没有」推到「能干活」。
   *
   * 干三件事，一次做完：
   *   1. 任命这个会话当管家 —— 直接复用 appointButler，不另写一份写板逻辑
   *      （board.json 在一次请求里只写一遍，重不重复写是这里最容易翻车的地方）
   *   2. 读开机词（工作区那份优先，没有退到插件自带）
   *   3. 把开机词**推进那个会话**，用它自己的 sessionController.prompt
   *
   * 为什么是「推进去」而不是「复制到剪贴板让人自己粘」：
   * 用户原话是「我想偷懒」。复制粘贴这一步看着只有两下，但它要求用户切回会话、
   * 找到输入框、粘、回车——而插件明明能直接往那个会话里递消息（say 那条路早就在跑了）。
   * 复制按钮留着不删：它还有用（想把开机词给别人、想自己改两句再发）。
   *
   * 递消息的 mode 用 queue，不用 steer：
   *   steer 插的是「当前这一步跑完」的边界，适合纠方向；开张不是纠方向，是给一个
   *   空会话发第一段指令。queue（followup）排到这一轮后面，语义就是「接着干这个」。
   *   会话 idle 时两种都能唤醒它（send 的 wakeup=true），所以不存在递不进去。
   *
   * 三件事里任何一件失败，都回 ok:false + 说清**卡在哪一步**，并且不假装成功：
   * 板子建好了但开机词没推进去，用户得知道「开张了一半」，而不是以为全成了。
   * 已成功的部分不回收（板子和管家身份都是对的结果，回滚反而更乱）。
   */
  const openWorkspace = async (body, req) => {
    const sessionId = String(body?.sessionId ?? '').trim()
    if (!sessionId) return { ok: false, error: '缺 sessionId' }
    if (!/^[A-Za-z0-9._-]+$/.test(sessionId)) {
      return { ok: false, error: 'sessionId 形状不对（只允许字母数字和 - _ .）：' + sessionId }
    }

    // 第一步：任命。appointButler 内部整段在文件锁里，锁内重新读板，
    // 所以这里拿到的 already / claimedAt 是权威值，不另读一遍板。
    const appointed = await appointButler(body, req)
    if (!appointed.ok) {
      return { ok: false, step: 'butler', error: appointed.error }
    }

    // 顺手补一份 project.md 骨架（没有才建，有就一个字不动）。
    // 放在任命之后、开机词之前：它不阻塞开张，失败了照样往下走。
    const { boardPath: openBoardPath } = resolveBoardForReq(req, {
      boardPath: config.boardPath,
      workspaceCwd: config.workspaceCwd,
    })
    const projectFile = await ensureProjectSkeleton(openBoardPath)

    // 第二步：拿开机词。拿不到不算「开张成功」——一个没有开机词的管家会话，
    // 用户还得自己去找文件，就白点了这个按钮。
    const boot = await readBootword(req)
    if (!boot.ok) {
      return {
        ok: false,
        step: 'bootword',
        error: '板子和管家都好了，但拿不到开机词：' + boot.error,
        butler: appointed.butler,
        board: appointed.board,
        missing: appointed.missing,
        already: appointed.already,
        projectFile,
      }
    }

    // 第三步：推进会话。
    const controller = getSessionController()
    if (!controller) {
      return {
        ok: false,
        step: 'prompt',
        error: '板子和管家都好了，但 sessionController 不可用，开机词没推进去',
        butler: appointed.butler,
        missing: appointed.missing,
        already: appointed.already,
        projectFile,
      }
    }

    try {
      await controller.prompt(
        {
          requestId: randomUUID(),
          sessionId,
          mode: 'queue',
          content: [{ type: 'text', text: boot.text }],
        },
        new AbortController().signal,
      )
    } catch (error) {
      return {
        ok: false,
        step: 'prompt',
        error: '板子和管家都好了，但开机词没推进去：' + (error?.message ?? error),
        butler: appointed.butler,
        missing: appointed.missing,
        already: appointed.already,
        projectFile,
      }
    }

    return {
      ok: true,
      sessionId,
      mode: 'queue',
      // already = 它本来就是管家，这次只补了开机词。面板据此换句话，别报「又任命了一遍」。
      already: appointed.already,
      // createdBoard = 这个工作区原来没有 board.json，是这次开张建出来的。
      createdBoard: appointed.missing === true,
      butler: appointed.butler,
      bootwordFrom: boot.from,
      bootwordBundled: boot.bundled,
      bootwordBytes: boot.bytes,
      // createdProject = 这次顺手建了 project.md 骨架；already 有就 false。
      projectFile,
    }
  }

  /**
   * 给某个会话改名（标题轴用）。label 由调用方拼好（含接力轴前缀+主线名）。
   * 走 sessionController.rename(sessionId, title)——只按 sessionId 寻址，契合
   * 本项目「会话是 card.sessionId 认领」的模型，比 sessionTitle.rename(需要 session 对象)更直接。
   * 权限点说明：接手方补标源会话【已交接】需要对源会话 rename 的写权限。
   * 当前方案:调用侧趁源会话还没失权时先打标（交接动作开头调）。宿主这边一切
   * 调用都走同一 sessionController，能否改到源会话由宿主自身权限投影决定，这里不复检。
   */
  const renameSession = async (sessionId, label) => {
    const controller = getSessionController()
    if (!controller) return { ok: false, error: 'sessionController 不可用' }
    if (typeof sessionId !== 'string' || !sessionId) return { ok: false, error: 'sessionId 必填' }
    if (typeof label !== 'string' || !label.trim()) return { ok: false, error: 'label 必填' }
    try {
      const result = await controller.rename(sessionId, label)
      return { ok: true, sessionId, title: result?.title ?? label }
    } catch (error) {
      return { ok: false, error: '改名失败：' + (error?.message ?? error), sessionId }
    }
  }



  /**
   * 调一次模型，把卡翻成大白话。返回 { ok, plain } 或 { ok:false, error }。
   * 关键约定：**任何失败都不返回 plain**，调用方据此决定不落盘，
   * 免得把一句报错/空串写进卡的 plain 字段，下次读缓存读出一堆垃圾。
   *
   * 分片形状照 @deepseek-ai/dsh-llm 的 StreamChunk 协议（从 asar 抽出的 dsh-llm 源码
   * 里确认过：BlockAssembler.push 与 joinAssistantStreamText 都读 chunk.text）：
   *   { type: 'block-start', index, blockType }
   *   { type: 'text-delta', index, text }      ← 正文在这，字段名是 text
   *   { type: 'usage', usage }
   *   { type: 'finish', reason: { kind: 'stop'|'error'|'aborted', failure? } }
   * 失败/取消都走 finish，failure.code 是稳定 code（NO_ADAPTER / AUTH / RATE_LIMIT …）。
   * 这个服务不缓存，缓存由调用方自己存（存进卡的 plain 字段）。
   */
  const translatePlain = async (card) => {
    const ctl = getLlm()
    if (!ctl || typeof ctl.stream !== 'function') {
      return { ok: false, error: '宿主没有 llm 服务，翻不了（面板其余功能照常）' }
    }
    const provider = String(config.plainProvider ?? '').trim()
    const model = String(config.plainModel ?? '').trim()
    if (!provider || !model) {
      return { ok: false, error: '没配翻译用的模型（config.plainProvider / plainModel）' }
    }

    const controller = new AbortController()
    const timeoutMs = Math.max(1000, Number(config.plainTimeoutMs) || 20_000)
    let timer = null
    let text = ''
    let failure = ''
    try {
      timer = setTimeout(() => {
        failure = 'TIMEOUT'
        controller.abort()
      }, timeoutMs)
      for await (const chunk of ctl.stream({
        provider,
        model,
        signal: controller.signal,
        messages: [{ role: 'user', content: [{ type: 'text', text: plainPrompt(card) }] }],
      })) {
        if (chunk?.type === 'text-delta') {
          if (typeof chunk.text === 'string') text += chunk.text
        } else if (chunk?.type === 'finish') {
          const kind = chunk.reason?.kind
          if (kind === 'error' || kind === 'aborted') {
            failure = String(chunk.reason?.failure?.code ?? kind)
          }
        }
      }
    } catch (error) {
      failure = String(error?.message ?? error)
    } finally {
      if (timer) clearTimeout(timer)
    }

    if (failure) return { ok: false, error: '模型调用失败：' + failure }
    const plain = tidyPlain(text)
    if (!plain) return { ok: false, error: '模型没给出结果' }
    return { ok: true, plain }
  }

  /**
   * POST /butler/api/plain
   * body: { cardId } 翻某张卡并落盘；{ text } 只翻一段话不落盘；两者都给以 cardId 为准。
   * force: true 才覆盖已有的 plain —— 默认不覆盖，省一次模型调用（缓存就在卡里）。
   * 失败一律不写盘：宁可这张卡还是原文，也不能把报错写进 plain。
   */
  const plainCard = async (body, req) => {
    const cardId = String(body?.cardId ?? '').trim()
    const force = body?.force === true
    const rawText = String(body?.text ?? '').trim()

    // 只给 text：翻一段话，没地方存，直接返回结果。
    if (!cardId) {
      if (!rawText) return { ok: false, error: '缺 cardId 或 text' }
      const r = await translatePlain({ title: rawText })
      return r.ok ? { ok: true, plain: r.plain, cached: false } : r
    }

    const { boardPath } = resolveBoardForReq(req, { boardPath: config.boardPath, workspaceCwd: config.workspaceCwd })
    // t-lock：翻译要调模型（最长 plainTimeoutMs = 20 秒），把它整段包进锁里，
    // 20 秒内所有别的写板都得排队，那不行。所以分两段：
    //   第一段（锁内）：只读，认卡、看缓存、决定要不要翻。读完就放锁。
    //   第二段（锁内）：拿到翻译结果后**重新读板**、重新定位这张卡，再写回。
    // 第二段必须重读：翻译这 20 秒里面板可能改过这张卡的备注/状态，
    // 拿第一段的旧快照写回会把那些改动整段冲掉。
    let plan
    plan = await withFileLock(boardPath, {}, async () => {
      let loaded
      try {
        loaded = await readBoardOrBlank(boardPath)
      } catch (error) {
        return { done: { ok: false, error: '读不到 board.json：' + (error?.message ?? error) } }
      }
      if (loaded.missing) return { done: { ok: false, error: '这个工作区还没有板，没卡可翻' } }
      if (loaded.corrupt === true) return { done: { ok: false, error: corruptBoardError(boardPath) } }
      const board = loaded.board
      const cards = Array.isArray(board.cards) ? board.cards : []
      const card = cards.find((item) => item.id === cardId)
      if (!card) return { done: { ok: false, error: '没有这张卡：' + cardId } }

      // 有缓存就不调模型了，除非明确要重翻。
      const cached = typeof card.plain === 'string' ? card.plain.trim() : ''
      if (cached && !force) return { done: { ok: true, plain: cached, cached: true } }
      // 把要翻的内容抄出来（调模型期间不能碰板上那个对象）。
      return { source: { id: card.id, title: card.title, note: card.note, prompt: card.prompt } }
    })
    if (plan.done) return plan.done

    const result = await translatePlain(plan.source)
    if (!result.ok) return result

    // 第二段：重新读板定位这张卡再写。卡在这期间被删了就不写，报一句实话。
    return withFileLock(boardPath, {}, async () => {
      let loaded
      try {
        loaded = await readBoardOrBlank(boardPath)
      } catch (error) {
        return { ok: false, error: '读不到 board.json：' + (error?.message ?? error) }
      }
      const board = loaded.board
      // 第二段（拿到翻译后再读一次）：这次读到坏板同样不能写——写下去会把用户手改坏的
      // 那个文件整段换成空壳，卡就真没了。
      if (loaded.corrupt === true) return { ok: false, error: corruptBoardError(boardPath) }
      const cards = Array.isArray(board.cards) ? board.cards : []
      const card = cards.find((item) => item.id === cardId)
      if (!card) return { ok: false, error: '翻译期间这张卡被删了：' + cardId }
      card.plain = result.plain
      card.plainAt = new Date().toISOString()
      try {
        await writeJsonAtomic(boardPath, { ...board, cards, updated: new Date().toISOString() })
      } catch (error) {
        await auditError(
          { where: 'write_board_plain', message: '翻译写 board.json 失败：' + String(error?.message ?? error), cardId: card.id },
          boardPath,
        )
        throw error
      }
      return { ok: true, plain: result.plain, cached: false }
    })
  }

  // c136：/butler/api/events 的订阅者（SSE 长连接）。面板靠它收到「板变了」后刷新，
  // 不用继续盲轮询。只在写盘成功后推一条，推的是「变了」这个事实，不带板内容——
  // 订阅方拿事件后自己走 /butler/api/state 取全量，避免把整块板塞进广播。
  const eventClients = new Set()
  const broadcastBoardWrite = (writtenPath) => {
    for (const client of eventClients) {
      // 每息条连接按自己请求里的 ws 解析出的板路径过滤：同一次写只推给看这块板的人。
      if (client.boardPath && writtenPath !== client.boardPath) continue
      try {
        client.res.write('event: board\ndata: {}\n\n')
      } catch {
        // 对端已断开，close 事件里会把它从集合里摘掉。
      }
    }
  }
  ctx.effect(() => {
    jsonWriteListeners.add(broadcastBoardWrite)
    return () => {
      jsonWriteListeners.delete(broadcastBoardWrite)
      for (const client of eventClients) {
        try { client.res.end() } catch { /* 已断 */ }
      }
      eventClients.clear()
    }
  })

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'prefix',
      path: ROUTE,
      handler: async (req, res) => {
        const path = new URL(req.url ?? '/', 'http://dsh.internal').pathname
        const action = path.slice(ROUTE.length).replace(/^\/+/, '')

        try {
          // c136：/butler/api/events 的 EventSource 带不了请求头，独立窗只能把
          // token 拼在 query 里，所以这条先单独过 fencedEvents（loopback +
          // Host + query token）；其它路由照旧走 fenced 的 header token。
          if (action === 'events' && req.method === 'GET') {
            if (!(await fencedEvents(req))) {
              json(res, 403, { ok: false, error: 'forbidden' })
              return
            }
            // 先把响应头落下去（长连接不能走 json()，那个会 end()），
            // 连接登记进 eventClients，写板成功时 broadcastBoardWrite 往这里 write。
            res.statusCode = 200
            res.setHeader('content-type', 'text/event-stream; charset=utf-8')
            res.setHeader('cache-control', 'no-store')
            res.setHeader('connection', 'keep-alive')
            if (typeof res.flushHeaders === 'function') res.flushHeaders()
            res.write(': connected\n\n')
            const { boardPath } = resolveBoardForReq(req, { boardPath: config.boardPath, workspaceCwd: config.workspaceCwd })
            const client = { res, boardPath }
            eventClients.add(client)
            const cleanup = () => { eventClients.delete(client) }
            if (typeof req.on === 'function') req.on('close', cleanup)
            if (typeof res.on === 'function') res.on('close', cleanup)
            return
          }
          if (!(await fenced(req))) {
            json(res, 403, { ok: false, error: 'forbidden' })
            return
          }
          if (action === 'state' && req.method === 'GET') {
            json(res, 200, await state(req))
            return
          }
          if (action === 'board' && req.method === 'POST') {
            const body = await readBody(req)
            const { board: written, rejected, renumbered } = await mergeBoard(body, req)
            // 板本身坏了：mergeBoard 一个字没写，这里直接把原因报出去。
            // 不并进 rejected（那不是「某张卡撞闸」，是整批都没写）。
            if (written?.corrupt === true) {
              json(res, 500, { ok: false, error: written.error })
              return
            }
            // 有卡撞验收闸：别的卡该改的都改完了，这一张按旧值写回。
            // 回 ok:false 只是为了让面板把原因 toast 出来，不是整批没写。
            if (rejected.length > 0) {
              json(res, 409, {
                ok: false,
                error: rejected.map((item) => item.error).join('；'),
                rejected,
                renumbered,
                board: written,
              })
              return
            }
            json(res, 200, { ok: true, board: written, renumbered })
            return
          }
          // 派卡前的预览：只读，不写盘、不建会话。
          // 必须排在 dispatch 之前（两条路只是名字不同，别看错位置）。
          // 只认 POST：预览虽然只读，但它走 body 传 cardId，GET 拿不到卡号，
          // 回 404 比回「缺 cardId」更像「这条路没有这个方法」。
          if (action === 'preview' && req.method === 'POST') {
            const body = await readBody(req)
            json(res, 200, await previewDispatch(String(body.cardId ?? ''), req))
            return
          }
          if (action === 'dispatch' && req.method === 'POST') {
            const body = await readBody(req)
            // 面板/CLI 都可以在 body 里带一次性权限档（不写回卡），见 dispatch 开头。
            // --preset 同理：这一次派卡临时换个预设，也不写回卡。
            // --model 同理：这一次派卡临时指定模型（`provider/model`），也不写回卡。
            json(res, 200, await dispatch(String(body.cardId ?? ''), req, body.permission, body.agentPreset, body.model))
            return
          }
          if (action === 'say' && req.method === 'POST') {
            // 给已经派出去的会话补一句话（t42）。写侧（真往别的会话里递消息），
            // 所以走统一的 fence，跟 review / archive / plain 一个口径。
            // 失败也回 200 + ok:false：这是「这句话没递进去」，不是服务器故障。
            const body = await readBody(req)
            json(res, 200, await sayToSession(body, req))
            return
          }
          if (action === 'abort' && req.method === 'POST') {
            // 叫停一张卡认领的会话（t42）。同样是写侧，同样走 fence。
            // 注意：这里只中止会话，**不改卡的状态**——那归结算管，见 abortSession 的注释。
            const body = await readBody(req)
            json(res, 200, await abortSession(body, req))
            return
          }
          if (action === 'review' && req.method === 'POST') {
            // 验收闸的另一半：卡推到 review 后，只有人在面板点「通过/打回」才动得了。
            // fence 在上面统一那道，这里不另开免 fence 的路。
            const body = await readBody(req)
            json(res, 200, await reviewCard(body, req))
            return
          }
          if (action === 'archive' && req.method === 'POST') {
            // 归档是写侧（往卡上写 archivedAt），跟 review / plain 一样走统一的 fence。
            // 失败回 200 + ok:false：这是「点了没归档成」（比如卡还没干完），不是服务器故障。
            const body = await readBody(req)
            json(res, 200, await archiveCard(body, req, true))
            return
          }
          if (action === 'unarchive' && req.method === 'POST') {
            // 恢复：把 archivedAt 删掉，卡回到板上。同样是写侧，同样走 fence。
            const body = await readBody(req)
            json(res, 200, await archiveCard(body, req, false))
            return
          }
          if (action === 'plain' && req.method === 'POST') {
            // 说人话：写侧（会把 plain 写进 board.json），所以走统一的 fence，不另开免 fence 的口。
            // 失败也回 200 + ok:false：这是「点了没翻成」，不是服务器故障，面板照 toast 显示原因。
            const body = await readBody(req)
            json(res, 200, await plainCard(body, req))
            return
          }
          if (action === 'title' && req.method === 'POST') {
            // 标题轴改名。带 fence：这是写侧（真改会话标题），不能只按本机只读路由放开。
            const body = await readBody(req)
            const sessionId = String(body?.sessionId ?? '')
            const kind = body?.kind === 'handed' ? 'handed' : 'cont'
            let mainline = body?.mainline ?? ''
            const { boardPath } = resolveBoardForReq(req, { boardPath: config.boardPath, workspaceCwd: config.workspaceCwd })
            if (!mainline && boardPath) {
              try { mainline = (await readJson(boardPath))?.mainline ?? '' } catch { /* 读不到就用空 */ }
            }
            const { label } = buildRelayLabel(kind, mainline)
            json(res, 200, await renameSession(sessionId, label))
            return
          }
          if (action === 'titles' && req.method === 'POST') {
            const body = await readBody(req)
            const incoming = body?.titles ?? {}
            const { boardPath } = resolveBoardForReq(req, { boardPath: config.boardPath, workspaceCwd: config.workspaceCwd })
            const missing = (await readBoardOrBlank(boardPath)).missing
            const titles = await readTitles(boardPath, missing)
            let changed = 0
            for (const [id, title] of Object.entries(incoming)) {
              if (typeof title !== 'string' || !title.trim()) continue
              if (titles[id] !== title) {
                titles[id] = title
                changed += 1
              }
            }
            // 无板工作区不落 titles.json：那是板目录里的缓存文件，用户只是路过
            // 这个工作区，不该在里面多出文件。改成存内存（跟 state 那份共用），
            // 独立小窗读到的还是同一份标题；真建了板以后 state 会自己补落盘。
            if (changed > 0) await writeLogTitles(boardPath, titles, missing)
            json(res, 200, { ok: true, changed })
            return
          }
          if (action === 'settle' && req.method === 'POST') {
            // 手动结算一轮。定时器已经在做，这条是「现在就看一眼」的入口，
            // 跟 archive/plain 一样是写侧，走统一的 fence。
            json(res, 200, await settleNow())
            return
          }
          if (action === 'reminders' && req.method === 'GET') {
            // 只读：管家会话名下的提醒清单（c104）。服务不可用时回 available:false，
            // 不回错误——老宿主没有 schedule 服务是常态，不是面板故障。
            json(res, 200, await remindList(req))
            return
          }
          if (action === 'reminders' && req.method === 'POST') {
            // 写侧（真去改宿主的调度表），跟 settle 一个口径走统一的 fence。
            const body = await readBody(req)
            const result = await remindAction(body, req)
            // 失败回 200 + ok:false：这是「这次没改成」（间隔太小 / 那条没了），
            // 不是服务器故障，面板该把原因 toast 出来而不是当异常。
            json(res, 200, result)
            return
          }
          if (action === 'butler' && req.method === 'POST') {
            // 面板上直接任命管家（t41）。写侧：走统一的 fence，跟 review/archive/plain 一个口径。
            // 失败回 200 + ok:false：这是「点了没任命成」（比如 sessionId 空），不是服务器故障。
            const body = await readBody(req)
            json(res, 200, await appointButler(body, req))
            return
          }
          if (action === 'open' && req.method === 'POST') {
            // 开张：任命 + 建板 + 开机词推进会话，一次做完。
            // 写侧（改 board.json + 往别的会话递消息），跟 butler / say 一个口径走 fence。
            // 失败回 200 + ok:false + step：这是「点了没开成 / 开了一半」，不是服务器故障。
            const body = await readBody(req)
            json(res, 200, await openWorkspace(body, req))
            return
          }
          if (action === 'bootword' && req.method === 'GET') {
            // 只读：把开机词全文吐出来给面板「一键复制」。找不到文件也回 200 + ok:false，
            // 让面板把原因 toast 出来，而不是拿一个 500 页。
            json(res, 200, await readBootword(req))
            return
          }
          if (action === 'ping') {
            // config 摘要也在这儿给一份：ping 是「插件活着吗」的那条最轻的路，
            // 排障时先打它就能确认读的是哪块板，不用拉整份 state。
            json(res, 200, { ok: true, name, boardPath: config.boardPath, config: configSummary() })
            return
          }
          json(res, 404, { ok: false, error: '没有这个动作：' + action })
        } catch (error) {
          json(res, 500, { ok: false, error: String(error?.message ?? error) })
        }
      },
    }),
  )


  for (const item of staticFiles) {
    ctx.effect(() =>
      ctx.webServer.register({
        kind: 'exact',
        path: item.path,
        handler: async (req, res) => {
          try {
            const body = await readFile(join(HERE, item.file), 'utf8')
            res.statusCode = 200
            res.setHeader('content-type', item.type)
            res.setHeader('cache-control', 'no-store')
            res.end(body)
          } catch (error) {
            res.statusCode = 404
            res.end('读不到 ' + item.file + '：' + (error?.message ?? error))
          }
        },
      }),
    )
  }

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: '/butler/panel',
      handler: async (req, res) => {
        try {
          const html = await readFile(join(HERE, 'panel.html'), 'utf8')
          // token 只注入给本机浏览器页。拿不到（没初始化）就注入空串，
          // 壳那边照常能读、写操作会 403 并把原因说出来，不是白屏。
          //
          // 这是独立窗口用的窄路，所以 Host 白名单就是反 DNS rebinding 那道闸：
          // 页面本身谁都能取，带着真 token 的只有 Host 是本机那几种写法时才给。
          let token = ''
          if (localHostOk(req)) {
            try {
              token = await expectedButlerToken(req)
            } catch { /* 没板/没权限就当没有 token */ }
          }
          const injected = html.replace(
            '<!--butler-token-->',
            '<script>window.__BUTLER_TOKEN__=' + JSON.stringify(token).replace(/</g, '\\u003c') + '</script>',
          )
          res.statusCode = 200
          res.setHeader('content-type', 'text/html; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(injected)
        } catch (error) {
          res.statusCode = 500
          res.end('panel.html 读不到：' + (error?.message ?? error))
        }
      },
    }),
  )

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'prefix',
      path: '/butler/panel-data',
      handler: async (req, res) => {
        // 只读不等于免校验：这份 JSON 里有 boardPath 绝对路径、每张卡的 prompt 原文、
        // 会话 ID，谁都能读等于把板子和会话清单送给任意网页（DNS rebinding 打进来）。
        // 跟 c88 的 fenced() 窄路同一道判定，只认本机 Host 写法。
        if (!localHostOk(req)) {
          json(res, 403, { ok: false, error: 'forbidden' })
          return
        }
        try {
          json(res, 200, await state(req))
        } catch (error) {
          json(res, 500, { ok: false, error: String(error?.message ?? error) })
        }
      },
    }),
  )

  // 本地入口的公共闸：给管家 CLI（scripts/butler.mjs dispatch / say / abort）用。
  // 不走 connection fence——CLI 拿不到浏览器 cookie，裸打 /butler/api/* 只会 403。
  // 改成自己校验两条：只收 loopback 来源 + 必须带 x-butler-token 头，
  // token 存在板目录的 .butler-token 文件里（butler.mjs token 生成，已 gitignore）。
  // 写侧路由，所以 fence 之外必须留下这两道闸，别学 panel-data 那样完全放开。
  //
  // 返回 true 表示闸门放行；返回 false 表示已经自己回过响应了，调用方直接收工。
  const localGate = async (req, res) => {
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, error: '只接受 POST' })
      return false
    }
    if (!isLoopback(req)) {
      json(res, 403, { ok: false, error: '只允许本机调用' })
      return false
    }
    const expected = await expectedButlerToken(req)
    const got = requestToken(req)
    if (!expected || got !== expected) {
      json(res, 403, {
        ok: false,
        error: 'token 不对或未初始化（先跑 node scripts/butler.mjs token 生成）',
      })
      return false
    }
    return true
  }

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'prefix',
      path: '/butler/local/dispatch',
      handler: async (req, res) => {
        try {
          if (!(await localGate(req, res))) return
          const body = await readBody(req)
          const cardId = String(body.cardId ?? '').trim()
          if (!cardId) {
            json(res, 400, { ok: false, error: '缺 cardId' })
            return
          }
          // dispatch 自己读 req.url 里的 ws（req.url 已含 query），这里原样透传。
          // body.permission 是这一次派卡的一次性权限档（CLI --permission），优先于卡上的。
          // body.agentPreset 同理（CLI --preset），也优先于卡上的 agentPreset。
          // body.model 同理（CLI --model），只对这一次生效，不写回卡。
          const result = await dispatch(cardId, req, body.permission, body.agentPreset, body.model)
          json(res, result.ok ? 200 : 500, result)
        } catch (error) {
          json(res, 500, { ok: false, error: String(error?.message ?? error) })
        }
      },
    }),
  )

  // 本地「给会话说一句话」（t42）：CLI `say` 走这条。闸门跟 dispatch 完全一样，
  // 因为这条路由真的会往别人的会话里递消息，比派卡更该守住。
  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'prefix',
      path: '/butler/local/say',
      handler: async (req, res) => {
        try {
          if (!(await localGate(req, res))) return
          const body = await readBody(req)
          const result = await sayToSession(body, req)
          json(res, result.ok ? 200 : 400, result)
        } catch (error) {
          json(res, 500, { ok: false, error: String(error?.message ?? error) })
        }
      },
    }),
  )

  // 本地「叫停会话」（t42）：CLI `abort` 走这条。同样两道闸。
  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'prefix',
      path: '/butler/local/abort',
      handler: async (req, res) => {
        try {
          if (!(await localGate(req, res))) return
          const body = await readBody(req)
          const result = await abortSession(body, req)
          json(res, result.ok ? 200 : 400, result)
        } catch (error) {
          json(res, 500, { ok: false, error: String(error?.message ?? error) })
        }
      },
    }),
  )

  // 本地「验收一张卡」（t90 / c90）：CLI `review` 走这条。
  // 闸门跟 dispatch / say / abort 完全一样（localGate：只收本机 + 对的 token）。
  // 内部直接叫 reviewCard——验收逻辑只有一份（面板 /butler/api/review 也走它），
  // 这里再抄一遍就会出现「面板点通过」和「CLI 点通过」两套行为慢慢分叉。
  // 注意 reviewCard 认的字段是 body.reason（不是 note），别在 CLI 那头写错。
  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'prefix',
      path: '/butler/local/review',
      handler: async (req, res) => {
        try {
          if (!(await localGate(req, res))) return
          const body = await readBody(req)
          const result = await reviewCard(body, req)
          json(res, result.ok ? 200 : 400, result)
        } catch (error) {
          json(res, 500, { ok: false, error: String(error?.message ?? error) })
        }
      },
    }),
  )

  // 本地「看 / 改 / 删管家会话的提醒」（c104）：CLI `reminder list|rm|set` 走这条。
  // 为什么不在 CLI 那头直接打 /butler/api/reminders：那条要过 connection fence，
  // CLI 拿不到浏览器 cookie，裸打只会 403。闸门照抄 dispatch/say/abort/review 那套。
  //
  // 一条路由吃三个动作，因为 CLI 那三个子命令本来就是同一个对象的三种操作：
  // list 是只读、update/delete 是写。localGate 只收 POST，所以 list 也走 POST 带
  // { action: 'list' }，不给它单开一条 GET（开了就得多维护一道闸）。
  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'prefix',
      path: '/butler/local/reminders',
      handler: async (req, res) => {
        try {
          if (!(await localGate(req, res))) return
          const body = await readBody(req)
          const action = String(body?.action ?? 'list').trim()
          const result = action === 'list'
            ? await remindList(req)
            : await remindAction({ ...body, action }, req)
          json(res, result.ok === false ? 400 : 200, result)
        } catch (error) {
          json(res, 500, { ok: false, error: String(error?.message ?? error) })
        }
      },
    }),
  )

  // 本地「弹成独立小窗」（t95 / c95）：面板上的「弹出」按钮走这条。
  // 闸门跟 dispatch / say / abort / review 完全一样（localGate：只收本机 + 对的 token）。
  // 为什么不走面板的 /butler/api：那条要过 fenced()，而这条只给本机面板用，
  // 照抄同一段骨架比给 API 再加一个动作更省事，也不会让别处误调到。
  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'prefix',
      path: '/butler/local/popout',
      handler: async (req, res) => {
        try {
          if (!(await localGate(req, res))) return
          const body = await readBody(req)
          const result = popOutWindow(body, req)
          json(res, result.ok ? 200 : 400, result)
        } catch (error) {
          json(res, 500, { ok: false, error: String(error?.message ?? error) })
        }
      },
    }),
  )

  const autoApproveListener = (req) => {
    // 开关关着就一句话不说，让下一个人（人类应答者）接。
    if (!config.autoApproveTests) return undefined
    const reason = typeof req?.reason === 'string' ? req.reason : ''
    // 否决先判，压过下面的放行条件。
    if (AUTO_APPROVE_VETO.test(reason)) return undefined
    if (!AUTO_APPROVE_ESCALATE.test(reason) || !AUTO_APPROVE_TEST.test(reason)) return undefined
    const sessionId = req?.agent?.session?.id ?? null
    // 审计写失败不能把审批搞挂：放行这件事优先，记不记上是旁边的事。
    Promise.resolve()
      .then(() => appendAutoApprove({
        event: 'approval_auto_allowed',
        toolName: req?.toolName ?? null,
        reason,
        sessionId,
      }, { boardPath: config.boardPath }))
      .catch(() => {})
    return 'allowed-once'
  }
  // 直接挂在 ctx 上：监听器归 fiber 所有，插件卸载/热重载时 cordis 自己摘掉，
  // 不用外面再包一层 ctx.effect。老的假 ctx 没有 on 就跳过（纯路由测试不受影响）。
  if (typeof ctx.on === 'function') ctx.on('approval/request', autoApproveListener)
}
