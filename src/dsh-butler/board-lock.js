/**
 * board.json 的跨进程写锁 + 写请求幂等账本。
 *
 * 为什么需要：writeJsonAtomic 是 tmp+rename，**原子但不互斥**。写入方至少五路
 * （面板轮询、CLI、宿主自动打标、结算定时器、派出去的会话），
 * 「A 读板 → B 读板 → A 写回 → B 写回」会把 A 的改动整段丢掉。
 * 光给写那一下加锁不够：读-改-写是**一个**序列，必须整段在锁里。
 *
 * 锁的实现：
 *   · 锁文件 = <目标文件>.lock，放在同目录（不进 git，见 .gitignore）。
 *   · 用 open(path,'wx') 抢独占创建（O_CREAT|O_EXCL，NTFS 上是原子的）。
 *   · 锁文件里记 { pid, token, host, startedAt }。
 *   · **PID 判活**：拿不到锁时读 pid，进程已死就视为陈旧锁，改名（rename）搬走后删掉再抢。
 *     改名是原子的，多个进程同时判活也只有一个能搬成功，另一个继续等。
 *     没有这步，进程崩一次就永久锁死。
 *   · 重试 + 死线：默认 10 秒，8~40ms 抖动退避，超时抛 E_BOARD_LOCK_TIMEOUT（不死等）。
 *   · 释放时校验 token：锁被别的进程接管过，就不再删别人的锁文件。
 *
 * 幂等：
 *   · 账本 = <目标文件>.idem.json，跟锁文件同目录。
 *   · 键 = action + ':' + requestId；值 = { fp, status, ok, error, result }。
 *   · fp 是**内容指纹**（payload 去掉 requestId/sentAt 后的 sha256 前 32 位）：
 *     同一个 requestId 换了内容 = 客户端的错，直接 409，不执行。
 *   · status=running 的条目 60 秒还挂着，当它没做完，允许重跑（进程中途崩了）。
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { dirname } from 'node:path'

/** 锁文件后缀。改这个要同步 scripts/butler.mjs 与 .gitignore。 */
export const LOCK_SUFFIX = '.lock'
/** 幂等账本后缀。 */
export const IDEM_SUFFIX = '.idem.json'

export const DEFAULT_LOCK_TIMEOUT_MS = 10_000
// 锁文件建好到写进 payload 之间有个几毫秒的空窗：这期间内容是空的。
// 解析不出来的锁文件按「还在写」处理，超过这个时间才敢当陈旧锁接管。
const LOCK_PARSE_GRACE_MS = 3_000
// running 状态的幂等条目多久算过期（进程崩了不写 done，别让它永久占位）。
const IDEM_RUNNING_TTL_MS = 60_000
// 账本最多留多少条：够覆盖重试窗口，又不会把目录塞满。
const IDEM_MAX_ENTRIES = 200
// running 条目里 result 超过这个长度就不存（board 整表不进账本）。
const IDEM_RESULT_MAX_BYTES = 400

const LOCK_POLL_MIN_MS = 8
const LOCK_POLL_MAX_MS = 40

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 某个文件对应的锁文件路径。 */
export function lockPathFor(filePath) {
  return String(filePath) + LOCK_SUFFIX
}

/** 某个文件对应的幂等账本路径。 */
export function idemPathFor(filePath) {
  return String(filePath) + IDEM_SUFFIX
}

/**
 * 进程还活着吗？
 * Windows 上 process.kill(pid, 0) 会走 OpenProcess：进程不存在 → ESRCH，
 * 存在但没权限（系统进程/别的用户）→ EPERM，都算活着。
 */
export function pidAlive(pid) {
  const value = Number(pid)
  if (!Number.isInteger(value) || value <= 0) return false
  if (value === process.pid) return true
  try {
    process.kill(value, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/** 抖后退避：固定 sleep 会让并发方每次都同时醒，撞成一把。 */
function jitter(attempt) {
  const span = LOCK_POLL_MAX_MS - LOCK_POLL_MIN_MS
  const backoff = Math.min(LOCK_POLL_MAX_MS, LOCK_POLL_MIN_MS + attempt * 2)
  return backoff + Math.floor(Math.random() * span)
}

/** 读锁文件；不存在返回 null。解析失败保留 mtime 供判新旧。 */
async function readLockFile(lockPath) {
  let text
  let info = null
  try {
    text = await readFile(lockPath, 'utf8')
  } catch {
    return null
  }
  try {
    info = JSON.parse(text)
    if (!info || typeof info !== 'object') info = null
  } catch {
    info = null
  }
  let ageMs = 0
  try {
    ageMs = Math.max(0, Date.now() - (await stat(lockPath)).mtimeMs)
  } catch {
    ageMs = 0
  }
  return { info, ageMs, text }
}

/**
 * 陈旧锁？只有两种情况算陈旧，别的都老实等着：
 *   1. 锁文件里写着 pid，且那个进程已经没了；
 *   2. 锁文件写了一半（解析不出来）且已经过了空窗期。
 * pid 是我们自己（同进程重入）不算陈旧——那是代码 bug，让它超时报错比互相接管强。
 */
function isStaleLock(lock) {
  if (!lock) return false
  const pid = lock.info?.pid
  if (Number.isInteger(pid) && pid > 0) {
    if (pid === process.pid) return false
    return !pidAlive(pid)
  }
  return lock.ageMs > LOCK_PARSE_GRACE_MS
}

/** 把陈旧锁搬走再删。改名原子，抢输的那个进程拿到 ENOENT，继续等下一轮。 */
async function takeOverStaleLock(lockPath) {
  // 多个等待者可能同时判定同一把陈旧锁：如果只做 rename(lockPath → tomb)，
  // 先手拿掉旧锁、建好新锁之后，后手仍会把这把新锁 rename 走，于是两个进程
  // 同时进临界区（CI 上 cards=7/8 就是这条路）。用一个独占的接管闸门把
  // 「判定陈旧 → 搬走」串行化，并在拿到闸门后重新读锁确认它仍然陈旧。
  const guardPath = lockPath + '.takeover'
  let guard = null
  try {
    guard = await open(guardPath, 'wx')
    try {
      await guard.writeFile(JSON.stringify({
        pid: process.pid,
        startedAt: new Date().toISOString(),
        file: lockPath,
      }), 'utf8')
    } finally {
      await guard.close()
    }
  } catch (error) {
    const code = error?.code
    // 闸门也被占了：正常竞争直接让路；只剩崩溃留下的老闸门时清掉，别永久堵死。
    if (code === 'EEXIST' || code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
      const holder = await readLockFile(guardPath)
      if (holder && isStaleLock(holder)) {
        const tomb = guardPath + '.stale-' + process.pid + '-' + randomUUID().slice(0, 8)
        try {
          await rename(guardPath, tomb)
          await unlink(tomb)
        } catch { /* 让别人清 */ }
      }
      return false
    }
    throw error
  }
  try {
    // 等待期间原来的陈旧锁可能已被别的进程接走并换成了活锁，必须重新判一次。
    const current = await readLockFile(lockPath)
    if (!current || !isStaleLock(current)) return false
    const tomb = lockPath + '.stale-' + process.pid + '-' + randomUUID().slice(0, 8)
    try {
      await rename(lockPath, tomb)
    } catch {
      return false
    }
    try {
      await unlink(tomb)
    } catch { /* 搬走就算接管成功，删不掉留个残渣也不影响判活 */ }
    return true
  } finally {
    try {
      await unlink(guardPath)
    } catch { /* 残留会在下次接管时按陈旧锁清掉 */ }
  }
}

function lockTimeoutError(lockPath, timeoutMs, attempts, holder) {
  const error = new Error(
    '等不到 board.json 的写锁（' + timeoutMs + 'ms，试了 ' + attempts + ' 次）'
    + (holder?.info?.pid ? '：当前持锁进程 pid=' + holder.info.pid + '（' + (holder.info.host ?? '?') + '，' + (holder.info.startedAt ?? '?') + ' 起的）' : '')
    + '。如果确定没人写，删掉 ' + lockPath + ' 再试。',
  )
  error.code = 'E_BOARD_LOCK_TIMEOUT'
  error.status = 503
  error.lockPath = lockPath
  error.holder = holder?.info ?? null
  return error
}

/**
 * 拿锁。成功返回 { lockPath, token, pid, attempts, tookOver, released }。
 * 超时抛 E_BOARD_LOCK_TIMEOUT，附持锁者信息（别抛一个光秃秃的 timeout）。
 */
export async function acquireFileLock(filePath, options = {}) {
  const lockPath = lockPathFor(filePath)
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_LOCK_TIMEOUT_MS
  const token = randomUUID()
  const payload = JSON.stringify({
    pid: process.pid,
    token,
    host: hostname(),
    startedAt: new Date().toISOString(),
    file: String(filePath),
  }, null, 2) + '\n'
  try {
    await mkdir(dirname(lockPath), { recursive: true })
  } catch { /* 目录没了就等 open 报错 */ }

  const deadline = Date.now() + timeoutMs
  let attempts = 0
  let tookOver = 0
  let holder = null

  for (;;) {
    attempts += 1
    try {
      const handle = await open(lockPath, 'wx')
      try {
        await handle.writeFile(payload, 'utf8')
      } finally {
        await handle.close()
      }
      return { lockPath, token, pid: process.pid, attempts, tookOver, released: false }
    } catch (error) {
      const code = error?.code
      // 已经有人占了：EEXIST 是正常的竞争结果；Windows 上并发删/建还会见到
      // EPERM / EACCES / EBUSY，一律当「被占」重试，别把这些噪音当致命错误抛出去。
      const contended = code === 'EEXIST' || code === 'EPERM' || code === 'EACCES' || code === 'EBUSY'
      if (!contended) throw error
    }

    holder = await readLockFile(lockPath)
    if (!holder) continue // 刚被释放，立刻重试（不 sleep，省一次轮转）
    if (isStaleLock(holder)) {
      if (await takeOverStaleLock(lockPath)) tookOver += 1
      continue
    }
    if (Date.now() >= deadline) throw lockTimeoutError(lockPath, timeoutMs, attempts, holder)
    await sleep(jitter(attempts))
  }
}

/** 释放：token 对得上才删，避免删掉已经接管给别人的锁。 */
export async function releaseFileLock(lock) {
  if (!lock || lock.released) return false
  lock.released = true
  const holder = await readLockFile(lock.lockPath)
  if (!holder) return false
  if (holder.info?.token && holder.info.token !== lock.token) return false
  try {
    await unlink(lock.lockPath)
    return true
  } catch {
    return false
  }
}

// 同进程分两种，必须分开处理，不然一定是 bug：
//
//   并发（两路各干各的）：该**排队**。锁文件是按文件走的，进程里两路同时抢会
//     一直等到超时——那是把「并发写不丢卡」变成「并发写就报错」，等于没解决问题。
//     面板连点两下、宿主轮询 state 撞上定时结算，都是这种。这里给每个文件排一条
//     进程内队列：前一个放锁了，后一个才去抢真正的锁文件。
//
//   嵌套（已经持锁的回调里再要一次同一个文件）：该**立刻抛错**。那是在自己等自己，
//     死等到超时，让人查半小时。用 AsyncLocalStorage 记「这条异步链上正握着谁」，
//     命中就直接抛 E_BOARD_LOCK_NESTED。
const heldInProcess = new Set()
const heldChain = new AsyncLocalStorage()
const queues = new Map()

/** 排到某个文件的队尾，等前面那单收尾。返回「轮到我了」的凭据。 */
async function enqueue(lockPath) {
  const prev = queues.get(lockPath) ?? Promise.resolve()
  let done
  const mine = new Promise((resolve) => { done = resolve })
  const tail = prev.then(() => mine)
  queues.set(lockPath, tail)
  await prev
  return () => {
    done()
    // 队尾就是我自己，删掉表项，别让 Map 无限长。
    if (queues.get(lockPath) === tail) queues.delete(lockPath)
  }
}

/**
 * 「排队 → 拿锁 → 干活 → 放锁」。fn 抛错也一定放锁、一定出队。
 * 同一进程内对同一个文件**嵌套**调用直接抛 E_BOARD_LOCK_NESTED；
 * 并发调用按先来后到排队，不互相抢。
 */
export async function withFileLock(filePath, options, fn) {
  const lockPath = lockPathFor(filePath)
  const held = heldChain.getStore()
  if (held?.has(lockPath)) {
    const error = new Error('同一进程里对 ' + lockPath + ' 嵌套加锁：读-改-写要整段放进去，别再套一层')
    error.code = 'E_BOARD_LOCK_NESTED'
    error.lockPath = lockPath
    throw error
  }
  const leave = await enqueue(lockPath)
  let lock = null
  try {
    lock = await acquireFileLock(filePath, options)
    heldInProcess.add(lockPath)
    const chain = new Set(held ?? [])
    chain.add(lockPath)
    return await heldChain.run(chain, () => fn(lock))
  } finally {
    if (lock) {
      heldInProcess.delete(lockPath)
      await releaseFileLock(lock)
    }
    leave()
  }
}

/** 当前进程是否正握着某个文件的锁（调用方判断要不要自己再上锁）。 */
export function holdsLock(filePath) {
  return heldInProcess.has(lockPathFor(filePath))
}

// —— 幂等账本 ——

/** 稳定序列化：键排序，同一个 payload 永远算出同一个指纹。 */
function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return '[' + value.map((item) => stableStringify(item)).join(',') + ']'
  const keys = Object.keys(value).sort()
  return '{' + keys.map((key) => JSON.stringify(key) + ':' + stableStringify(value[key])).join(',') + '}'
}

/**
 * 内容指纹：payload 去掉 requestId/sentAt 再哈希。
 * 同一个 requestId 换了内容 → 指纹对不上 → 不执行，回 409。
 */
export function payloadFingerprint(payload) {
  let clean = payload
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    clean = { ...payload }
    delete clean.requestId
    delete clean.sentAt
    delete clean.nonce
  }
  return createHash('sha256').update(stableStringify(clean ?? null)).digest('hex').slice(0, 32)
}

async function readIdemStore(storePath) {
  try {
    const parsed = JSON.parse(await readFile(storePath, 'utf8'))
    const entries = parsed?.entries
    if (entries && typeof entries === 'object' && !Array.isArray(entries)) {
      return { v: 1, entries: { ...entries } }
    }
  } catch { /* 没有/坏了都当空账本：幂等是加强项，不能因为它读不出来就写不了板 */ }
  return { v: 1, entries: {} }
}

async function writeIdemStore(storePath, store) {
  const entries = store.entries ?? {}
  const keys = Object.keys(entries)
  if (keys.length > IDEM_MAX_ENTRIES) {
    keys.sort((a, b) => String(entries[b]?.at ?? '').localeCompare(String(entries[a]?.at ?? '')))
    for (const key of keys.slice(IDEM_MAX_ENTRIES)) delete entries[key]
  }
  const text = JSON.stringify({ v: 1, entries }, null, 2) + '\n'
  try {
    await mkdir(dirname(storePath), { recursive: true })
    const tmp = storePath + '.tmp-' + process.pid
    await writeFile(tmp, text, 'utf8')
    await rename(tmp, storePath)
  } catch { /* 账本写不进去不该让这次业务失败 */ }
  return store
}

/**
 * 记一笔「这次请求要开始了」，返回决策：
 *   run      没见过的 requestId，照常执行
 *   replay   见过且已完成、指纹一致 → 不重复执行，把上次的结果还回去
 *   busy     同 id 的另一次还在跑（60 秒内）→ 别插队
 *   conflict 同 id 但指纹不同 → 客户端把 id 用错了
 */
export async function beginIdem(storePath, { action, requestId, fingerprint }) {
  const store = await readIdemStore(storePath)
  const key = String(action) + ':' + String(requestId)
  const entry = store.entries[key]
  const now = Date.now()
  if (entry) {
    const sameContent = String(entry.fp ?? '') === String(fingerprint ?? '')
    if (!sameContent) return { mode: 'conflict', key, entry }
    if (entry.status === 'running') {
      const age = now - Date.parse(String(entry.at ?? '')) 
      if (!Number.isFinite(age) || age < IDEM_RUNNING_TTL_MS) return { mode: 'busy', key, entry }
    } else {
      return { mode: 'replay', key, entry }
    }
  }
  store.entries[key] = {
    fp: String(fingerprint ?? ''),
    at: new Date(now).toISOString(),
    status: 'running',
    ok: null,
    error: null,
    result: null,
  }
  await writeIdemStore(storePath, store)
  return { mode: 'run', key, entry: store.entries[key] }
}

/** 收尾：把这次的结果写进账本，标记 done。result 只留小的字段（board 整表不进账本）。 */
export async function finishIdem(storePath, { action, requestId, ok, error, result }) {
  const store = await readIdemStore(storePath)
  const key = String(action) + ':' + String(requestId)
  const entry = store.entries[key]
  if (!entry || entry.status !== 'running') return null
  entry.status = 'done'
  entry.ok = ok !== false
  entry.error = error ? String(error).slice(0, 300) : null
  entry.at = new Date().toISOString()
  let compact = null
  if (result && typeof result === 'object') {
    compact = {}
    for (const [field, value] of Object.entries(result)) {
      // board / others / skipped 这种大字段不进账本：重放时从盘上现读，比存快照准。
      if (field === 'board' || field === 'others' || field === 'skipped' || field === 'failed') continue
      let text = ''
      try {
        text = JSON.stringify(value) ?? ''
      } catch {
        text = ''
      }
      if (text.length <= IDEM_RESULT_MAX_BYTES) compact[field] = value
    }
    if (!Object.keys(compact).length) compact = null
  }
  entry.result = compact
  await writeIdemStore(storePath, store)
  return entry
}

/** 查一条账本（测试和排查用，不参与决策）。 */
export async function readIdemEntry(storePath, action, requestId) {
  const store = await readIdemStore(storePath)
  return store.entries[String(action) + ':' + String(requestId)] ?? null
}
