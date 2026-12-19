#!/usr/bin/env node
// 管家 CLI：任何会话都能用它写卡、改状态、生成交接档。
// 用法：node <插件目录>/butler-cli.mjs <命令> [...]
import { appendFile, readFile, writeFile, rename, mkdir, open, readdir, stat, unlink } from 'node:fs/promises'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { homedir, hostname } from 'node:os'
import { dirname, join, resolve, isAbsolute, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'
import { randomBytes, createHash } from 'node:crypto'

/**
 * 拿写锁实现（t-lock）。宿主那边是 src/dsh-butler/index.js 静态 import 同一个模块，
 * 锁文件、锁格式、判活规则全一样——CLI 和宿主必须抢**同一把**锁，各写一套就没意义了。
 *
 * 为什么这里要「找」而不是直接 import：
 * 这份 CLI 常被单独拷进某个工作区的 scripts/ 里跑（老习惯，也是 5 套测试的做法），
 * 那时候插件目录不在旁边，`../src/dsh-butler/board-lock.js` 根本不存在。
 * 硬 import 会让这些老副本一启动就 ERR_MODULE_NOT_FOUND——等于为了修并发丢卡，
 * 把所有老工作区的 CLI 一起弄死。所以按顺序找，找到就用。
 *
 * 三级兜底：
 *   1. ../src/dsh-butler/board-lock.js   插件目录布局（正常情形）
 *   2. ./board-lock.js                   拷脚本时一起拷了（新工作区的推荐布局）
 *   3. 下面的 inlineLock                 ？？都找不到：用同协议的最小实现
 * 第 3 级是不得已：宁可多一份实现，也不能让老工作区在「没有锁」的情况下静默跑下去
 * ——那正是这次要修的 bug。改锁协议时**两处必须一起改**。
 */
async function loadLockModule() {
  const candidates = [
    // 插件包布局（c67 之后的正路）：CLI 和 board-lock.js 是邻居。
    new URL('./board-lock.js', import.meta.url),
    // 拷到工作区 scripts/ 里的老副本：插件目录在上一层之外的 src/ 下。
    new URL('../src/dsh-butler/board-lock.js', import.meta.url),
  ]
  for (const url of candidates) {
    try {
      return await import(url.href)
    } catch (error) {
      if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error
    }
  }
  return { withFileLock: inlineLock.withFileLock }
}

/**
 * 兜底锁：跟 board-lock.js 同一套协议（<目标>.lock、JSON 里记 pid/token、死进程可接管）。
 * 只在旁边找不到 board-lock.js 时用。**协议要跟它保持一致**，不然两边会互相看不见对方的锁。
 */
const inlineLock = (() => {
  const LOCK_SUFFIX = '.lock'
  const DEFAULT_TIMEOUT_MS = 10_000
  const PARSE_GRACE_MS = 3_000
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const lockPathFor = (filePath) => String(filePath) + LOCK_SUFFIX
  const pidAlive = (pid) => {
    const value = Number(pid)
    if (!Number.isInteger(value) || value <= 0) return false
    if (value === process.pid) return true
    try { process.kill(value, 0); return true } catch (error) { return error?.code === 'EPERM' }
  }
  const readLock = async (lockPath) => {
    let text = null
    try { text = await readFile(lockPath, 'utf8') } catch { return null }
    let info = null
    try { info = JSON.parse(text) } catch { info = null }
    let ageMs = 0
    try { ageMs = Math.max(0, Date.now() - (await stat(lockPath)).mtimeMs) } catch { ageMs = 0 }
    return { info, ageMs }
  }
  const isStale = (lock) => {
    if (!lock) return false
    const pid = lock.info?.pid
    if (Number.isInteger(pid) && pid > 0) {
      if (pid === process.pid) return false
      return !pidAlive(pid)
    }
    return lock.ageMs > PARSE_GRACE_MS
  }
  const takeOver = async (lockPath) => {
    const tomb = lockPath + '.stale-' + process.pid + '-' + randomBytes(4).toString('hex')
    try { await rename(lockPath, tomb) } catch { return false }
    try { await unlink(tomb) } catch { /* 搬走就算接管成功 */ }
    return true
  }
  const acquire = async (filePath, options = {}) => {
    const lockPath = lockPathFor(filePath)
    const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS
    const token = randomBytes(16).toString('hex')
    const payload = JSON.stringify({
      pid: process.pid, token, host: hostname(), startedAt: new Date().toISOString(), file: String(filePath),
    }, null, 2) + '\n'
    try { await mkdir(dirname(lockPath), { recursive: true }) } catch { /* 目录没了让 open 报错 */ }
    const deadline = Date.now() + timeoutMs
    let attempts = 0
    let holder = null
    for (;;) {
      attempts += 1
      try {
        const handle = await open(lockPath, 'wx')
        try { await handle.writeFile(payload, 'utf8') } finally { await handle.close() }
        return { lockPath, token, pid: process.pid, attempts, released: false }
      } catch (error) {
        const code = error?.code
        const contended = code === 'EEXIST' || code === 'EPERM' || code === 'EACCES' || code === 'EBUSY'
        if (!contended) throw error
      }
      holder = await readLock(lockPath)
      if (!holder) continue
      if (isStale(holder)) { await takeOver(lockPath); continue }
      if (Date.now() >= deadline) {
        const error = new Error('等不到 ' + lockPath + ' 的写锁（' + timeoutMs + 'ms，试了 ' + attempts + ' 次）'
          + (holder?.info?.pid ? '：当前持锁进程 pid=' + holder.info.pid : ''))
        error.code = 'E_BOARD_LOCK_TIMEOUT'
        error.lockPath = lockPath
        error.holder = holder?.info ?? null
        throw error
      }
      await sleep(8 + Math.floor(Math.random() * 32))
    }
  }
  const release = async (lock) => {
    if (!lock || lock.released) return false
    lock.released = true
    const holder = await readLock(lock.lockPath)
    if (!holder) return false
    if (holder.info?.token && holder.info.token !== lock.token) return false
    try { await unlink(lock.lockPath); return true } catch { return false }
  }
  const held = new Set()
  const queues = new Map()
  const withFileLock = async (filePath, options, fn) => {
    const lockPath = lockPathFor(filePath)
    if (held.has(lockPath)) {
      const error = new Error('同一进程里对 ' + lockPath + ' 嵌套加锁：读-改-写要整段放进去，别再套一层')
      error.code = 'E_BOARD_LOCK_NESTED'
      error.lockPath = lockPath
      throw error
    }
    // 同进程并发排队（不能直接抛：面板连点两下就是并发，不是嵌套）。
    const prev = queues.get(lockPath) ?? Promise.resolve()
    let done
    const mine = new Promise((resolve) => { done = resolve })
    const tail = prev.then(() => mine)
    queues.set(lockPath, tail)
    await prev
    let lock = null
    try {
      lock = await acquire(filePath, options)
      held.add(lockPath)
      return await fn(lock)
    } finally {
      if (lock) { held.delete(lockPath); await release(lock) }
      done()
      if (queues.get(lockPath) === tail) queues.delete(lockPath)
    }
  }
  return { withFileLock }
})()

const { withFileLock } = await loadLockModule()

/**
 * 数据目录的算法（c49）。跟 loadLockModule 一个道理：这份 CLI 常被单独拷进某个工作区的
 * scripts/ 里跑，那时 ../src/dsh-butler/data-dir.js 不存在。找不到就用同算法的内联实现
 * （编码规则必须跟 data-dir.js 一致，改一处要两边一起改）。
 */
async function loadDataDirModule() {
  const candidates = [
    // 插件包布局（c67 之后的正路）：CLI 和 data-dir.js 是邻居。
    new URL('./data-dir.js', import.meta.url),
    // 拷到工作区 scripts/ 里的老副本。
    new URL('../src/dsh-butler/data-dir.js', import.meta.url),
  ]
  for (const url of candidates) {
    try {
      return await import(url.href)
    } catch (error) {
      if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error
    }
  }
  return { resolveDataDir: inlineResolveDataDir }
}

/** 内联兜底：跟 data-dir.js 的 resolveDataDir 逐字同一套（DSH_HOME > ~/.dsh，hash + 可读后缀）。 */
function inlineResolveDataDir(wsPath, config = {}) {
  const explicit = config?.dataDir
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim()
  const raw = String(wsPath ?? '').trim()
  const norm = raw.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  const hash = createHash('sha256').update(norm).digest('hex').slice(0, 8)
  const base = basename(raw.replace(/\\/g, '/').replace(/\/+$/, '')) || 'root'
  const safe = (base
    .replace(/[<>:"/\\|?*]/g, '-')
    .replace(/[\u0000-\u001f]/g, '')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 30)) || 'root'
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(dshHome, 'butler', 'workspaces', hash + '-' + safe)
}

const { resolveDataDir } = await loadDataDirModule()

export const HERE = dirname(fileURLToPath(import.meta.url))

/**
 * 本 CLI 自己所在的目录（c67）。插件包布局下就是 `src/dsh-butler/`。
 * 它**不再是工作区**：CLI 搬进插件包之后，脚本位置和工作区彻底分开了。
 */
export const PLUGIN_DIR = HERE

/**
 * 这个脚本自己的绝对路径（c67）。
 *
 * 所有「用法」文案都拿它拼，而不是写 `node scripts/butler.mjs`——搬进插件包之后
 * 那个相对路径在新工区根本不存在，照抄的命令会直接报「找不到文件」，
 * 而报错的人往往是刚装完插件、最不知道该用什么路径的时候。
 */
export const CLI_PATH = fileURLToPath(import.meta.url)

/**
 * 推工作区（c67 的核心改动）。
 *
 * 搬进插件包之前，ROOT 是「脚本所在目录的上一级」，因为脚本就躺在工作区的 scripts/ 里。
 * 现在脚本在插件包里，那个推导会把插件目录当成工作区——板、交接档、审计全写错地方。
 * 所以改成推，顺序（跟 --ws 一起看，见 resolveWorkspaceRoot）：
 *   1. 当前目录里有 board.json      —— 在工区里跑就是它，最不容易错
 *   2. DSH_WORKSPACE               —— 在别处跑、管那个工区
 *   3. 脚本所在目录的上一级有 board.json —— 老布局兼容：<工区>/scripts/butler.mjs
 * 三条都不成 → 返回空串，由 resolveWorkspaceRoot() 抛错说清怎么给。
 *
 * 为什么每条都要 stat：环境变量写错、cwd 是个被删掉的目录都可能发生。
 * 直接拿字符串拼路径，会把 board.json 写到不存在的地方，报「读不到板」而不是「路径不对」。
 */
export function deriveWorkspaceRoot(env = process.env, cwd = process.cwd()) {
  const usable = (raw) => {
    const candidate = typeof raw === 'string' ? raw.trim() : ''
    if (!candidate || !existsSync(candidate)) return ''
    try {
      if (!statSync(candidate).isDirectory()) return ''
    } catch {
      return ''
    }
    return resolve(candidate)
  }
  // ① cwd 里真有 board.json 才算——只看「目录存在」会把插件目录、家目录都认成工区。
  const fromCwd = usable(cwd)
  if (fromCwd && existsSync(join(fromCwd, 'board.json'))) return fromCwd
  // ② 环境变量显式指定：认目录本身（工作区可能是空的，开张时才有板）。
  const fromEnv = usable(env.DSH_WORKSPACE)
  if (fromEnv) return fromEnv
  // ③ 老布局兼容：脚本在 <工区>/scripts/ 下时，上一级就是工区。
  const fromScript = usable(dirname(PLUGIN_DIR))
  if (fromScript && fromScript !== PLUGIN_DIR && existsSync(join(fromScript, 'board.json'))) return fromScript
  return ''
}

export const ROOT = deriveWorkspaceRoot()
// 板的读路径不变：board.json 还在工作区里（真迁移是 c50 那张脚本的事，由人手动跑）。
export const BOARD_PATH = ROOT ? join(ROOT, 'board.json') : ''
// 数据目录：跟着插件走（~/.dsh/butler/workspaces/<编码>/），不跟 board.json 的位置走。
export const DATA_DIR = resolveDataDir(ROOT || PLUGIN_DIR)
export const HANDOFF_DIR = join(DATA_DIR, 'handoff')
export const AUDIT_DIR = join(DATA_DIR, 'audit')
// project.md 是用户要自己改的文件，留在工作区里。
export const PROJECT_PATH = ROOT ? join(ROOT, 'project.md') : ''


/**
 * 目标工作区（2026-11-04 加 --ws，c67 扩成三条优先级）。
 *
 * 为什么要有这个：以前这份 CLI 的 ROOT 是**写死的**（`resolve(HERE,'..')`），
 * 于是每个工作区都得各存一份 scripts/butler.mjs 副本，而副本一旦存下就再也不会更新
 * ——插件升级了，老工作区还在跑几个月前的版本。实测三份副本：
 *   本工作区 55020 字节（有 abort/say/archive）
 *   另一个工区 32160 字节（16 个命令，连 abort 都没有）
 *   还有一个 40463 字节
 * 结果就是「同一个插件，在不同工作区能做的事不一样」，而且没人知道自己那份是旧的。
 *
 * 现在：插件包里这一份就能管全部工作区，不必再往每个工区拷副本。
 *
 * 优先级（c67）：
 *   1. `--ws <绝对路径>`   显式指定，永远最优先，也永远报错而不是兜底
 *   2. 当前目录有 board.json 的   —— 在工区里 `node <插件>/butler-cli.mjs board` 直接就对
 *   3. DSH_WORKSPACE        —— 给「在别处跑、管那个工区」留口
 *   4. 脚本上一级有 board.json —— 老布局（<工区>/scripts/butler.mjs）兼容
 *
 * 只认绝对路径且目录真实存在：写错一个字就静默写到别处去，比报错坏得多。
 * 一条都给不出来时抛错，把三种给法写进错误里——排障时差这一句。
 */
export function resolveWorkspaceRoot(flags = {}) {
  const raw = flags.ws && flags.ws !== true ? String(flags.ws).trim() : ''
  if (!raw) {
    const derived = deriveWorkspaceRoot()
    if (!derived) {
      throw new Error(
        '找不到工作区，没法确定 board.json 在哪。三种给法任选一个：\n'
        + '  1. 加 --ws "D:\\你的工作区"（绝对路径）\n'
        + '  2. cd 到有 board.json 的目录再跑\n'
        + '  3. 设环境变量 DSH_WORKSPACE "D:\\你的工作区"\n'
        + '现在就这几处候选：当前目录 ' + process.cwd() + '；DSH_WORKSPACE ' + (process.env.DSH_WORKSPACE || '（没设）') + '。',
      )
    }
    return { root: derived, explicit: false }
  }
  if (!isAbsolute(raw)) throw new Error('--ws 要给绝对路径：' + raw)
  if (!existsSync(raw)) throw new Error('--ws 指的目录不存在：' + raw)
  return { root: resolve(raw), explicit: true }
}

/** 目标工作区里的某个文件（board.json / handoff / audit / project.md 都按它算）。 */
export function pathIn(root, ...parts) {
  return join(root, ...parts)
}

// —— 交接档红线：整行命中任一正则 ⇒ 替换成遮蔽行。会话原文不自动筛（依赖写档人不粘贴）。
const CRED_RE = /(api[_-]?key|token|secret|password|passwd|Authorization)\s*[:=]\s*\S+/i
const PRIVATE_IP_RE = /\b(?:10|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d+\.\d+\b/
const PRIVACY_RE = /\b(?:手机号|手机|电话|微信|QQ)\s*[:：]\s*\d+/
const MASK_LINE = '[已按禁写规则遮蔽]'
const HANDOFF_SANITIZE_BANNED = /[【】<>\/\\:*?"|]/g

// 控制字符：交接档里只允许换行和制表符。C0/C1 里冒出来的东西（比如 \x82）
// 通常是上游把 `\202` 这种转义当真解析掉了，一个反斜杠被吃掉、连带少了几位数字。
// 这种字节一旦原样写进档里，路径看着像对的、复制出去是错的，比明着报错更坏。
// 所以统一换成可见的 [U+00XX] 标记：修不回原值，但至少不会再骗人。
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g

// 撤回标记：blocked 卡里「这条路不要了」的那一类，写卡人会在 note/标题里说明。
// 只认写出来的字面词，不靠状态猜——普通 blocked（等接口、等回复）照样要进 §5 让人去推。
const WITHDRAWN_RE = /撤回|作废|方向错|不要了|不做了|砍掉/

/** 单行化：交接档里每处引用都要压成一行，别让换行把 markdown 结构冲散。 */
const oneLine = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()

/** 把控制字符换成可见标记，返回 { text, fixed }；fixed 是替换掉的个数。 */
export function visibleControls(text) {
  let fixed = 0
  const out = String(text ?? '').replace(CONTROL_CHAR_RE, (ch) => {
    fixed += 1
    return '[U+' + ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0') + ']'
  })
  return { text: out, fixed }
}

/** 这张 blocked 卡是不是「已撤回」：note 或标题里明写了撤回类字样才算。 */
export function isWithdrawnCard(card) {
  if (!card || card.status !== 'blocked') return false
  return WITHDRAWN_RE.test(String(card.note ?? '') + ' ' + String(card.title ?? ''))
}

/**
 * 最近一次提交的主题，给 §2 用。不是 git 仓库 / 没装 git / 超时都返回空串——
 * 一句话现状少半句没关系，交接档不能因此写不出来。
 */
export function latestCommitSubject(cwd = ROOT) {
  try {
    const out = execFileSync('git', ['log', '-1', '--pretty=%s'], {
      cwd,
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return oneLine(out)
  } catch {
    return ''
  }
}

/**
 * §2「一句话现状」：以前是硬编码占位符，永远没人填。
 * 现在按「doing 卡 → 最近提交 → 都没有」自动拼，实在拼不出来才说「没有在做的卡」。
 * title 显式传了就用 title：那是写档人自己写的一句话，优先级最高。
 */
export function oneLineStatus(board, title = '', { commit = undefined } = {}) {
  if (oneLine(title)) return oneLine(title)
  const cards = board.cards ?? []
  const doing = cards.filter((c) => c.status === 'doing')
  const head = doing.length
    ? '正在做 ' + doing.slice(0, 3).map((c) => c.id + '（' + oneLine(c.title) + '）').join('、')
      + (doing.length > 3 ? ' 等 ' + doing.length + ' 张' : '')
    : '没有在做的卡'
  // commit 允许调用方注入，省得测试和纯函数里反复 spawn git。
  const subject = commit === undefined ? latestCommitSubject() : oneLine(commit)
  return subject ? head + '；最近提交：' + subject : head
}

// 禁写四类的尾段固定提示，写档人在档尾能看到。
const REDLINE_FOOTER = '· 本档禁写：凭据值 / 内网地址 / 他人隐私 / 会话原文，只写结论+出处。'

// review = 待验收：派出去的活只能推到这一步，done 要在面板上由人点。
const STATUS = new Set(['todo', 'doing', 'done', 'blocked', 'review'])
const STATUS_TEXT = '状态只能是 todo/doing/review/done/blocked'

// 修复前 boardSourceSession 兜底返回的这个常量是假的，进过老账本的 reason 里。
// 只用来在老审计记录里认出来并跳过，不参与任何新逻辑。
const LEGACY_SOURCE_SESSION = '未填'

const SESSIONS_ROOT = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'sessions')
// 会话是按 **cwd** 编码存进 sessions/ 的，而 cwd 就是工作区本身。
// c67 之前 ROOT 是「工作区的 scripts 目录的上一级」的上一级推导，WORKSPACE 得再取一层；
// 现在 ROOT 就是工作区，两者相等。留这个名字是因为它在旧调用点上到处都在用。
export const WORKSPACE = ROOT

/** 会话目录按 cwd 编码，和宿主那边同一套规则 */
export function encodeCwd(cwd) {
  const norm = String(cwd).replace(/[\\/]+$/, '')
  let out = ''
  for (const ch of norm) {
    if (ch === '\\' || ch === '/') out += '-'
    else if (ch === ':') continue
    else if (/[A-Za-z0-9._-]/.test(ch)) out += ch
    else out += '~' + ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')
  }
  return '--' + out + '--'
}

// 会话日志是多帧 zstd 拼接（Node 一次只解第一帧），按魔数切开逐帧解；只读文件头。
function decodeFrames(buf, maxFrames = 60) {
  const starts = []
  for (let i = 0; i + 4 <= buf.length; i += 1) {
    if (buf[i] === 0x28 && buf[i + 1] === 0xb5 && buf[i + 2] === 0x2f && buf[i + 3] === 0xfd) starts.push(i)
  }
  let text = ''
  for (let i = 0; i < Math.min(starts.length, maxFrames); i += 1) {
    const from = starts[i]
    const to = i + 1 < starts.length ? starts[i + 1] : buf.length
    try {
      text += zlib.zstdDecompressSync(buf.subarray(from, to)).toString('utf8')
    } catch { /* 切歪了，跳过这一帧 */ }
  }
  return text
}

async function readHead(file, maxBytes = 262144) {
  const handle = await open(file, 'r')
  try {
    const buf = Buffer.alloc(maxBytes)
    const { bytesRead } = await handle.read(buf, 0, maxBytes, 0)
    return buf.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

function summarize(text) {
  let label = ''
  let title = ''
  let firstUser = ''
  for (const line of text.split('\n')) {
    if (!line) continue
    let record
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    if (record.type === 'subagent/descriptor') label = record.data?.label ?? label
    else if (record.type === 'session/title') title = record.data?.title ?? title
    else if (record.type === 'user/message' && !firstUser) {
      const joined = (record.data?.content ?? []).map((part) => part?.text ?? '').join(' ').trim()
      if (joined && !joined.startsWith('<system-reminder>')) firstUser = joined
    }
  }
  const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()
  return clean(label || title || firstUser).slice(0, 60)
}

/** 把每个会话的标题从日志里挖出来写进 titles.json（老宿主每次请求都会读它） */
export async function syncTitles() {
  const dir = join(SESSIONS_ROOT, encodeCwd(WORKSPACE))
  const titles = {}
  let count = 0
  let entries = []
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return { titles, count, dir, error: '找不到会话目录：' + dir }
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const file = join(dir, entry.name, 'session.v4.jsonl.zstd')
    try {
      const info = await stat(file)
      if (!info.size) continue
      const title = summarize(decodeFrames(await readHead(file)))
      if (title) {
        titles[entry.name] = title
        count += 1
      }
    } catch { /* 文件正在写，跳过 */ }
  }
  await writeFile(join(ROOT, 'titles.json'), JSON.stringify(titles, null, 2) + '\n', 'utf8')
  return { titles, count, dir }
}

export async function loadBoard(boardPath = BOARD_PATH) {
  const board = JSON.parse(await readFile(boardPath, 'utf8'))
  // 跟宿主 normalizeBoard 同一条规矩：旧板（没有 schemaVersion）读出来按当前版本补上，
  // 下一次正常写板自然落盘；版本比当前高就拒绝，不静默降级丢字段。
  // 这里只做版本这一层，结构容错（坏卡跳过等）仍归宿主。
  if (board !== null && typeof board === 'object' && !Array.isArray(board)) {
    const version = board.schemaVersion
    if (version === undefined) {
      board.schemaVersion = CLI_BOARD_SCHEMA_VERSION
    } else if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
      throw new Error('board.json 的 schemaVersion 不合法（' + JSON.stringify(version) + '），只认正整数')
    } else if (version > CLI_BOARD_SCHEMA_VERSION) {
      throw new Error('board.json 的 schemaVersion ' + version + ' 比当前支持的版本 '
        + CLI_BOARD_SCHEMA_VERSION + ' 高，版本不兼容')
    }
  }
  return board
}

/** 当前 board.json schema 版本（跟 src/dsh-butler/index.js 的 BOARD_SCHEMA_VERSION 一致）。 */
export const CLI_BOARD_SCHEMA_VERSION = 1

/**
 * 存板。默认存脚本自己那个工作区，`--ws` 时存目标工作区。
 *
 * boardPath 由调用方传（main 里按 --ws 算好），这里不读全局常量——
 * 一旦某条命令忘了传，就会静默写回脚本所在的工作区，那是比报错更坏的事。
 *
 * t-lock：CLI 这条写入路径跟宿主（src/dsh-butler/index.js）共用**同一把锁文件**
 * （<board.json>.lock，实现见 src/dsh-butler/board-lock.js）。光加锁不够：
 * 「读板 → 改 → 写回」是一个序列，所以这里用 mutateBoard 把整段包进锁里。
 * 直接用 saveBoard 存一份**锁外读来的** board 仍然会丢卡——那是给
 * writeHandoff 这类「改的是别人的东西、跟板无关」的场景留的，
 * 改卡的命令一律走 mutateBoard。
 */
// —— 原子写的 rename 重试（同宿主那一套，见 src/dsh-butler/index.js 的 writeJsonAtomic）——
// 锁管得住两个**写者**排队，管不住**读者**：杀软扫描 / 同步盘 / 索引服务在那一瞬间开着
// board.json，Windows 上 rename 直接返回 EPERM。宿主那边早就重试了（c102），CLI 这两处
// 一次都没有——CI 上 6 个进程并发 add 就撞上了：一条命令整条失败，那张卡静默丢掉。
//
// 只重试这三种：都是「别人占着句柄，过一会儿就好」。写死成白名单，不做「其余都重试」，
// 那会把磁盘满、跨卷这种真问题多掩盖五遍然后照样失败。
// 延迟跟宿主取同一个序列，两边行为对得上，排查时不用记两套。
const CLI_RENAME_RETRYABLE_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
const CLI_RENAME_RETRY_DELAYS = Object.freeze([20, 40, 80, 160, 320])

const sleepMs = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))

// 抽成模块级引用，只为让测试塞一个「前 N 次必抛 EPERM」的假实现。
// 生产路径上它就是 node:fs/promises 的 rename。
let renameImpl = rename

/** 测试专用：传 null 恢复真的 rename。生产代码不该调。 */
export function setRenameImplForCliTest(impl) {
  renameImpl = impl ?? rename
}

/** 最近一次 CLI 原子写的重试情况：{attempts, retries, code}；成功时 code 是 null。 */
let lastCliRenameState = null

export function lastCliRename() {
  return lastCliRenameState
}

async function renameWithRetry(from, to) {
  const record = { attempts: 0, retries: 0, code: null }
  for (let attempts = 1; ; attempts += 1) {
    try {
      await renameImpl(from, to)
      record.attempts = attempts
      record.retries = attempts - 1
      record.code = null
      lastCliRenameState = record
      return record
    } catch (error) {
      const code = error?.code ?? ''
      record.attempts = attempts
      record.retries = attempts - 1
      record.code = code
      lastCliRenameState = record
      // 不可恢复的码 / 延迟用完 —— 抛给调用方，且**不删 tmp**：留给人看现场。
      if (!CLI_RENAME_RETRYABLE_CODES.has(code) || record.retries >= CLI_RENAME_RETRY_DELAYS.length) throw error
      await sleepMs(CLI_RENAME_RETRY_DELAYS[record.retries])
    }
  }
}

export async function saveBoard(board, boardPath = BOARD_PATH) {
  if (!boardPath) throw new Error('saveBoard 缺 boardPath')
  return withFileLock(boardPath, {}, async () => {
    if (board !== null && typeof board === 'object' && board.schemaVersion === undefined) {
      board.schemaVersion = CLI_BOARD_SCHEMA_VERSION
    }
    board.updated = new Date().toISOString()
    const tmp = boardPath + '.tmp-' + process.pid
    await writeFile(tmp, JSON.stringify(board, null, 2) + '\n', 'utf8')
    await renameWithRetry(tmp, boardPath)
    return board
  })
}

/**
 * 「锁内读板 → 交给 fn 改 → 写回」。改卡的命令都走这条。
 *
 * fn(board) 拿到的是**锁内刚读的**板，改完由这里落盘。返回形状：
 *   { result }            落盘 fn 改过的 board，返回 result
 *   { result, write:false } 只算结果、**不落盘**（幂等分支：早就归档了之类，
 *                          重写一遍会刷新时间戳，把当初那个时间点弄丢）
 *   { board, result }     落盘指定的 board
 * fn 抛错就一个字节都不写（校验不过的卡不能因为「反正要写」而被写脏）。
 */
export async function mutateBoard(boardPath, fn, options = {}) {
  if (!boardPath) throw new Error('mutateBoard 缺 boardPath')
  return withFileLock(boardPath, options, async () => {
    const board = await loadBoard(boardPath)
    const outcome = await fn(board)
    const box = outcome && typeof outcome === 'object' ? outcome : {}
    if (box.write === false) return box.result
    const next = box.board ?? board
    if (next !== null && typeof next === 'object' && next.schemaVersion === undefined) {
      next.schemaVersion = CLI_BOARD_SCHEMA_VERSION
    }
    next.updated = new Date().toISOString()
    const tmp = boardPath + '.tmp-' + process.pid
    await writeFile(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8')
    await renameWithRetry(tmp, boardPath)
    return 'result' in box ? box.result : next
  })
}

/** 管家身份：board.butler 是权威源（顶层字段，不在任何卡上）。 */
export function boardButler(board) {
  const butler = board.butler ?? {}
  return { sessionId: String(butler.sessionId ?? ''), claimedAt: String(butler.claimedAt ?? '') }
}

/**
 * 会话 id 的显示代号。**只用于显示**，存进板里的、`--as` 比对的、
 * isButlerCall 认的一律还是完整 id。
 *
 * 为什么不能直接 slice(0, 8)：会话 id 形如 `session-<uuid>`，`session-` 前缀本身
 * 正好 8 个字符，截 8 位的结果永远是裸的「session-」，后面 uuid 一个字都不剩——
 * 屏幕上认不出这是哪个会话，人就没法核对身份（实测 butler 命令一直打「session-」）。
 * 所以抹掉前缀再截 8 位：`session-272aa4ce-4f76-…` → `session-272aa4ce`。
 *
 * 不是 `session-` 开头的老格式（或压根不是 id）退回老行为，不猜。
 */
export function shortSessionId(id) {
  const s = String(id ?? '')
  if (!s) return ''
  const m = s.match(/^session-(.{0,8})/)
  return m ? 'session-' + m[1] : s.slice(0, 8)
}

/**
 * 专职分工闸：管家动作（propose/accept/drop/handoff）必须先认领管家，
 * 且调用方显式传的 --as 会话 id 必须等于当前管家，才放行。
 * 返回 true=放行；false=非管家，调用方负责打印 + 记 handoff_gate_block(not_butler)。
 * note 不在此列：它除了管家还认卡主（见 requireNoteAccess）。
 */
export function isButlerCall(board, as) {
  const butler = boardButler(board)
  return Boolean(butler.sessionId && as && as === butler.sessionId)
}

/**
 * 发新号：已用最大号 + 1。
 *
 * 这份逻辑在 `card-ids.js` 里也有一份（后端发号闸用），两份必须行为一致，
 * `test/card-ids.mjs` 拿同一张用例表同时喂给两边比对。为什么不直接 import：
 * 这个文件要能**单独拎出去跑**——老工作区把它拷到 `<工区>/scripts/butler.mjs`
 * 就是一份裸脚本，旁边没有 card-ids.js，import 会直接失败（cli-portable.mjs 盯着这条）。
 *
 * 规则两条，都是为了「以后不会乱」：
 *  1. **认号不认前缀**：c9、t9、k9 都算「9 号已用」。原来只认 `^{prefix}\d+$`，
 *     一批手工建的 t* 卡它看不见，于是从 c1 重新数，板上就长出 c5 和 t5 两个 5 号。
 *  2. **只增不复用**：删卡留的洞不补。复用会让卡 note 里写的「见 c5」指到另一张卡上。
 */
function nextId(list, prefix) {
  const letter = String(prefix ?? 'c').replace(/[^A-Za-z]/g, '') || 'c'
  let max = 0
  for (const item of list ?? []) {
    const raw = item?.id
    if (raw == null) continue
    const text = String(raw)
    // 手写成数字的 id（`"id": 5`）也算一个号
    if (/^\d+$/.test(text)) {
      max = Math.max(max, Number(text))
      continue
    }
    // 字母前缀 + 纯数字，不能有后缀：c1 算，c1-改 / c1a / s1-bridge 都不算
    const match = text.match(/^[A-Za-z]+(\d+)$/)
    if (match) max = Math.max(max, Number(match[1]))
  }
  return letter + (max + 1)
}

/**
 * 重号体检：找出「两张卡占着同一个号」的情况，只报不修。
 *
 * 只报不修的理由：改号会让卡备注里写的「见 c5」指到另一张卡上，
 * 哪个 c5 该留只有人知道。board 输出时顺手把这份名单打出来。
 *
 * 跟 card-ids.js 的 duplicateNumbers 是同一套规则（这里不能 import：
 * 本文件要能单独拎出去跑），`test/card-ids.mjs` 第二节逐条比对两份不许漂。
 */
function duplicateNumbers(list) {
  const seen = new Map()
  for (const item of list ?? []) {
    const raw = item?.id
    if (raw == null) continue
    const text = String(raw)
    const match = text.match(/^[A-Za-z]*(\d+)$/)
    if (!match) continue
    const number = Number(match[1])
    if (!seen.has(number)) seen.set(number, [])
    seen.get(number).push(text)
  }
  const out = []
  for (const [number, ids] of seen) {
    if (ids.length > 1) out.push({ number, ids })
  }
  return out.sort((a, b) => a.number - b.number)
}

export function addCard(board, { title, prompt = '', note = '', status = 'todo', agentPreset = '', scope = [], readScope = [], skills = [], permission = '' }) {
  if (!title) throw new Error('卡要有标题')
  if (!STATUS.has(status)) throw new Error(STATUS_TEXT)
  const card = { id: nextId(board.cards ?? [], 'c'), title, status }
  if (prompt) card.prompt = prompt
  if (note) card.note = note
  // 只读参考（readScope）：跟 scope 同构的数组，语义是「能读、不许改」。
  // 空数组不写字段——没有这个键就是「没有只读参考」，写个 [] 会在 scopeBlockOf
  // 里被当成「给了但空着」，跟没给长得一样，不如让字段缺省。
  const readList = (Array.isArray(readScope) ? readScope : [])
    .map((item) => String(item ?? '').trim())
    .filter(Boolean)
  if (readList.length) card.readScope = readList
  // 卡上点名的 skill：非空才写字段，空数组不写（跟 readScope 同一个道理）。
  const skillList = (Array.isArray(skills) ? skills : [])
    .map((item) => String(item ?? '').trim())
    .filter(Boolean)
  if (skillList.length) card.skills = skillList
  // 范围白名单（scope）：跟 readScope 同构的数组，语义是「只允许改这些路径」。
  const scopeList = (Array.isArray(scope) ? scope : [])
    .map((item) => String(item ?? '').trim())
    .filter(Boolean)
  if (scopeList.length) card.scope = scopeList
  // 权限档：合法值由调用方校验（PERMISSION_PRESETS），这里只记非空值。
  const perm = String(permission ?? '').trim()
  if (perm) card.permission = perm
  // 预设不在这里校验：合法清单在宿主手里（agentPresets.list()），CLI 只负责记下来，
  // 真派卡时由插件对清单核一次。空值不写字段——没有这个键就是「用宿主默认预设」，
  // 写个空串反而让人以为卡上指定了点什么。
  const preset = String(agentPreset ?? '').trim()
  if (preset) card.agentPreset = preset
  board.cards = [...(board.cards ?? []), card]
  return card
}

export function setCardStatus(board, id, status) {  if (!STATUS.has(status)) throw new Error(STATUS_TEXT)
  const card = (board.cards ?? []).find((item) => item.id === id)
  if (!card) throw new Error('没有这张卡：' + id)
  // 验收闸：带会话的卡是「派出去干的活」，执行会话不能自己结账。
  // 只能先推 review，等人在面板点通过才算 done；台账卡（没 sessionId）不受这条限制。
  if (status === 'done' && card.sessionId) {
    throw new Error(id + ' 是派出去的活，不能自己结账。先 move ' + id + ' review，等人在面板点通过')
  }
  card.status = status
  card.updatedAt = new Date().toISOString()
  return card
}

export function updateCard(board, id, patch = {}) {
  const card = (board.cards ?? []).find((item) => item.id === id)
  if (!card) throw new Error('没有这张卡：' + id)
  // 只改传进来的字段：patch 里是 undefined 的一律不动（「不传的字段不动」）。
  if (patch.prompt !== undefined) {
    const prompt = String(patch.prompt ?? '').trim()
    if (prompt) card.prompt = prompt
    else delete card.prompt
  }
  const listField = (key, value) => {
    const list = (Array.isArray(value) ? value : [])
      .map((item) => String(item ?? '').trim())
      .filter(Boolean)
    if (list.length) card[key] = list
    else delete card[key]
  }
  if (patch.scope !== undefined) listField('scope', patch.scope)
  if (patch.skills !== undefined) listField('skills', patch.skills)
  if (patch.permission !== undefined) {
    const perm = String(patch.permission ?? '').trim()
    if (perm) card.permission = perm
    else delete card.permission
  }
  card.updatedAt = new Date().toISOString()
  return card
}

export function addProposal(board, { title, why = '' }) {
  if (!title) throw new Error('提议要有标题')
  const proposal = { id: nextId(board.proposals ?? [], 'p'), title, why, status: 'pending' }
  board.proposals = [...(board.proposals ?? []), proposal]
  return proposal
}

export function acceptProposal(board, pid) {
  const proposal = (board.proposals ?? []).find((item) => item.id === pid)
  if (!proposal) throw new Error('没有这个提议：' + pid)
  proposal.status = 'accepted'
  proposal.acceptedAt = new Date().toISOString()
  const card = addCard(board, { title: proposal.title, prompt: proposal.prompt ?? '', note: '来自提议 ' + pid })
  proposal.cardId = card.id
  return { proposal, card }
}

export function dropProposal(board, pid) {
  const proposal = (board.proposals ?? []).find((item) => item.id === pid)
  if (!proposal) throw new Error('没有这个提议：' + pid)
  proposal.status = 'dropped'
  return proposal
}

const STATUS_LABEL = { done: '已收', doing: '在做', todo: '未开', blocked: '卡住', review: '待验收' }

// —— 归档：卡上加一个 archivedAt（ISO 字符串，跟 dispatchedAt/approvedAt 一个风格），
//    缺失=在板上。卡**不离开 board.json**，note / prompt / sessionId 一个都不丢。
//    这就是归档跟删除的分工：归档可恢复，删除走面板的 replaceCards 真删。
// 能归档的状态白名单：跟面板 ARCHIVABLE_STATUSES 同一套口径，只有干完的卡。
// blocked 是报警、review 还没结账，都不该藏起来——没干完就归档等于把活藏起来。
export const ARCHIVABLE_STATUSES = ['done']

/** 这张卡归档了没有：archivedAt 有值就算归档（跟面板 isArchived 同一判据）。 */
export function isCardArchived(card) {
  return Boolean(card?.archivedAt)
}

/**
 * 归档 / 恢复一张卡。只改内存里的 board，落盘由调用方 saveBoard。
 * 校验跟面板 POST /butler/api/archive 完全对齐：
 *   卡存在 / 只有 done 能归档 / 已归档再归档幂等且**不刷新 archivedAt**
 *   （刷了会让人以为「刚刚才归档」，也把当初归档的时间点弄丢了）/ 没归档的再恢复也幂等。
 * 返回 { card, already }：already=true 表示这次什么都没改，调用方别落盘。
 */
export function setCardArchived(board, id, archived) {
  const card = (board.cards ?? []).find((item) => item.id === id)
  if (!card) throw new Error('没有这张卡：' + id)
  const now = new Date().toISOString()
  if (archived) {
    if (card.archivedAt) return { card, already: true }
    if (!ARCHIVABLE_STATUSES.includes(String(card.status ?? ''))) {
      const label = STATUS_LABEL[card.status] ?? String(card.status ?? '未开')
      throw new Error(id + ' 现在是「' + label + '」，只有干完的卡能归档（没干完就归档，等于把活藏起来）')
    }
    card.archivedAt = now
    card.updatedAt = now
    return { card, already: false }
  }
  if (card.archivedAt) {
    delete card.archivedAt
    card.updatedAt = now
    return { card, already: false }
  }
  return { card, already: true }
}

/**
 * 盯梢角标：把 card.watch 里的结论放上主视图（board 输出），不用再翻 board.json。
 *
 * 谁写 watch：插件每轮 settle 顺手看一眼在跑的卡（检测和处置分开，那里只写 watch）。
 * 这里只读、只显示，一个字段都不改——board 跑一百遍，板子一个字节都不该被写。
 *
 * 四档，跟 buildCardWatch 一个口径：
 *   out-of-scope → 「[越界] + 文件名」（碰了 scope 外的文件，人得知道是哪个）
 *   dead         → 「[可能已死] + 静默分钟」（日志和派出都静了 2 小时以上，会话多半没了）
 *   stalled      → 「[空转] + 静默分钟」（距最后一次写盘超过 15 分钟，但还活着）
 *   ok           → 不显示（不报平安；正常干活不该刷版面）
 *
 * dead 和 stalled 的处置完全不同，所以文案不能长得一样：stalled 是「它还在等，可能只是慢」，
 * dead 是「这个会话可能已经没了」。dead 的判据就是日志静默，所以分钟数取 idleMin。
 *
 * 三道盾，都是为了 board 不许崩——它是最常跑的那条命令：
 *   - 卡上没有 watch 字段（老卡，t44 之前派出去的）→ 空串
 *   - watch 是旧格式乱值（字符串之类）→ 空串，不猜它想说什么
 *   - 不是 doing 的卡 → 空串：watch 是「这一次跑」的读数，卡结算之后它就过期了，
 *     还挂在 review/done 的卡上会变成假警报。
 */
export function watchBadge(card) {
  if (!card || card.status !== 'doing') return ''
  const watch = card.watch
  if (!watch || typeof watch !== 'object' || Array.isArray(watch)) return ''
  const level = String(watch.level ?? '')
  if (level === 'out-of-scope') {
    const files = Array.isArray(watch.outOfScope)
      ? watch.outOfScope.filter((item) => typeof item === 'string' && item.trim())
      : []
    return files.length ? '  [越界] ' + files.join(' ') : '  [越界]'
  }
  if (level === 'dead') {
    // 分钟数取 idleMin（日志静默），dead 的判据就是它。拿不到就只说结论，别写一个假的 0。
    const minutes = watch.idleMin === null || watch.idleMin === undefined
      ? NaN
      : Number(watch.idleMin)
    return Number.isFinite(minutes) && minutes >= 0
      ? '  [可能已死] 静默 ' + Math.round(minutes) + ' 分钟'
      : '  [可能已死]'
  }
  if (level === 'stalled') {
    const minutes = Number(watch.idleMin)
    return Number.isFinite(minutes) && minutes >= 0
      ? '  [空转] 静默 ' + Math.round(minutes) + ' 分钟'
      : '  [空转]'
  }
  return ''
}

/**
 * 看板摘要。
 * archived 三档：
 *   'hide'（默认）只列在板上的卡——跟面板一致：归档＝干完了想留记录，不占版面；
 *   'only' 只列归档卡（board --archived）；
 *   'all'  全列，归档卡带「已归档」标记（board --all）。
 * 默认档下若有归档卡，末尾补一行提示，免得「一条清完的线读成这里什么都没有」。
 */
export function boardSummary(board, { archived = 'hide' } = {}) {
  const lines = []
  lines.push('# ' + (board.project ?? '未命名项目'))
  const butler = boardButler(board)
  lines.push('管家：' + (butler.sessionId ? shortSessionId(butler.sessionId) : '未指定'))
  lines.push('主线：' + (board.mainline ?? '（空）'))
  lines.push('')
  const allCards = board.cards ?? []
  const archivedCards = allCards.filter(isCardArchived)
  const liveCards = allCards.filter((card) => !isCardArchived(card))
  const shown = archived === 'only' ? archivedCards : archived === 'all' ? allCards : liveCards
  lines.push('卡：')
  for (const card of shown) {
    lines.push(
      '  ' + card.id + ' [' + (STATUS_LABEL[card.status] ?? card.status) + '] ' + card.title +
      watchBadge(card) +
      (card.sessionId ? '  会话 ' + shortSessionId(card.sessionId) : '') +
      (isCardArchived(card) ? '  已归档 ' + String(card.archivedAt).slice(0, 10) : ''),
    )
  }
  if (archived === 'only' && archivedCards.length === 0) lines.push('  （没有已归档的卡）')
  // 默认档：归档卡不占版面，但得让人知道它们在，怎么捞回来。
  if (archived === 'hide' && archivedCards.length) {
    lines.push('已归档 ' + archivedCards.length + ' 张（node ' + CLI_PATH + ' board --archived 看，--all 连在板的一起看）')
  }
  // 重号体检：板上有两张卡占着同一个号（c5 和 t5）时点名指出来。
  // 这种板是历史遗留——三套发号逻辑各数各的年代长出来的。现在发号统一走后端，
  // 但旧号不会自动改（改号会让卡备注里「见 c5」指错人）。所以只报，让人自己决定。
  // 撞号可能几十组，全铺出来会把卡片列表淹掉，所以只列前 5 组 + 一句总数。
  const repeated = duplicateNumbers(shown)
  if (repeated.length) {
    // 撞号分两种，处置完全不同，所以展示时分开：
    //   同前缀（两个 c5）是真撞号——同一批号被写了两遍，得人决定留哪个；
    //   跨前缀（c25 + t25）是历史遗留——老发号「只认 c 前缀」时 t 批把号位占了，
    //   不算错，也不用改号（改号会让卡备注里「见 c25」指错人）。
    // 真问题排前面：全板几十组历史遗留，别把唯一的真撞号挤到「还有 N 组」里去。
    // 判重本身仍走 duplicateNumbers（按数字判，不认前缀），这里只做展示层分组。
    const tagged = repeated.map((item) => ({
      ...item,
      samePrefix: new Set(item.ids.map((id) => String(id).replace(/\d+$/, ''))).size === 1,
    }))
    const sameGroups = tagged.filter((item) => item.samePrefix)
    const crossGroups = tagged.filter((item) => !item.samePrefix)
    const ordered = [...sameGroups, ...crossGroups]
    lines.push('')
    lines.push('⚠ 有 ' + repeated.length + ' 组卡撞号（' + sameGroups.length + ' 组同前缀、' + crossGroups.length + ' 组跨前缀；老发号不统一留下的，改不改由你定）：')
    for (const item of ordered.slice(0, 5)) {
      lines.push('  ' + item.number + ' 号：' + item.ids.join('、') +
        (item.samePrefix ? '   ← 同前缀（真撞号，得处理）' : '   ← 跨前缀（历史遗留，不算错）'))
    }
    if (repeated.length > 5) lines.push('  ……还有 ' + (repeated.length - 5) + ' 组')
    lines.push('  （同前缀才是真撞号；跨前缀是早期手工批或工区自定前缀留下的。新卡的号不会再撞：发号走后端，认号不认前缀）')
  }
  const pending = (board.proposals ?? []).filter((p) => p.status === 'pending')
  if (pending.length) {
    lines.push('待点头的提议：')
    for (const proposal of pending) lines.push('  ' + proposal.id + ' ' + proposal.title + (proposal.why ? ' —— ' + proposal.why : ''))
  }
  return lines.join('\n')
}

// —— 主线名归一化：只走这一处。去首尾空白、全角/半角冒号归一（：→:），大小写不折叠。
export function normalizeMainline(mainline) {
  return String(mainline ?? '')
    .replace(/[：]/g, ':')
    .trim()
}

// —— 文件名用主线名净化：去掉【】<>/\:*?"| 和首尾空白，压成单段，超 40 字截断。
export function sanitizeMainline(mainline) {
  let out = String(mainline ?? '').replace(HANDOFF_SANITIZE_BANNED, '').trim()
  out = out.replace(/\s+/g, ' ')
  if (out.length > 40) out = out.slice(0, 40)
  return out
}

// —— 禁写粗筛：把命中红线的整行替换成遮蔽行。返回 { text, masked }。
function redactLines(text) {
  let masked = 0
  const out = text
    .split('\n')
    .map((line) => {
      if (CRED_RE.test(line) || PRIVATE_IP_RE.test(line) || PRIVACY_RE.test(line)) {
        masked += 1
        return MASK_LINE
      }
      return line
    })
    .join('\n')
  return { text: out, masked }
}

// —— 审计流水：只追加 <dataDir>/audit/<YYYY-MM>.jsonl，每行一个 JSON。
//
// 审计是「板子的账」，属于插件的运行数据：跟着插件走（~/.dsh/butler/workspaces/<编码>/），
// 不跟 board.json 的位置走。传进来的 root 仍是「哪个工作区」，这里自己换成它的数据目录。
// 写盘失败只提示、不抛：数据目录在 ~/.dsh 下，工作区的 workspace-write 沙箱会把它拦掉；
// 审计是旁路记录，不能反过来挡住写备注、认领、交接这些主操作。
export function dataDirFor(root = ROOT) {
  return resolveDataDir(root, {})
}

export function auditPath(date = new Date(), root = ROOT) {
  const ym = date.toISOString().slice(0, 7)
  return join(dataDirFor(root), 'audit', ym + '.jsonl')
}

export async function appendAudit(record, root = ROOT) {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    event: record.event,
    relayId: record.relayId ?? null,
    mainline: record.mainline ?? null,
    sourceSession: record.sourceSession ?? null,
    ok: record.ok ?? null,
    reason: record.reason ?? null,
  })
  try {
    await mkdir(join(dataDirFor(root), 'audit'), { recursive: true })
    await appendFile(auditPath(new Date(), root), line + '\n', 'utf8')
    return line
  } catch (error) {
    // 走 stdout 不走 stderr：PowerShell 会把 stderr 当成错误输出。
    console.log('（审计流水写不进去：' + (error?.message ?? error) + '；本次操作照常执行，这次审计缺一条）')
    return null
  }
}

/** 读审计：给一个年月串（YYYY-MM）读当月；不传则合并当月+上月。返回数组。 */
export async function readAudit(yearMonth = null, root = ROOT) {
  const now = new Date()
  const targetMonth = yearMonth || now.toISOString().slice(0, 7)
  const monthIndex = targetMonth.indexOf('-')
  const thisYm = targetMonth
  const prev = yearMonth
    ? new Date(new Date(targetMonth + '-01T00:00:00Z').getTime() - 1).toISOString().slice(0, 7)
    : new Date(new Date(now.getTime() - 31 * 24 * 3600 * 1000)).toISOString().slice(0, 7)
  const months = yearMonth ? [thisYm, prev] : [thisYm, prev]
  const records = []
  for (const ym of new Set(months)) {
    try {
      const text = await readFile(join(dataDirFor(root), 'audit', ym + '.jsonl'), 'utf8')
      for (const line of text.split('\n')) {
        if (!line.trim()) continue
        try {
          records.push(JSON.parse(line))
        } catch { /* 坏行跳过 */ }
      }
    } catch { /* 月份文件不存在跳过 */ }
  }
  return records
}

// —— 交接档里的单行化 ——
// 卡片的 prompt / note 是自由文本，真实板里动辄上千字、几十个换行，还带「## 要做的」这种标题和列表。
// 原样拼进「- c29 标题」那一行之后，后面的内容就顶格成了独立段落，整个 §3/§4 的列表结构被冲散，
// 接手会话读到的层次是错的。所以凡是要塞进一行位置的自由文本，先压成单行（复用上面的 oneLine）。
// prompt 另外截断：交接档是给人快速接手看的，不是文档归档，完整内容回 board.json 取。
const PROMPT_MAX = 100

/** 交接档里 prompt 的摘要：压平 + 截到 PROMPT_MAX 字，超长补省略号。空串返回空串。 */
export function promptBrief(prompt, max = PROMPT_MAX) {
  const flat = oneLine(prompt)
  if (!flat) return ''
  if (flat.length <= max) return flat
  let cut = flat.slice(0, max)
  // 别把 emoji 的代理对劈成半个（劈开会写出乱码字节）
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1)
  return cut + '…'
}

/** 指令行：缩进两格挂在上面的列表项里，不许另起段落。没 prompt 的卡一行都不出。 */
function pushPromptLine(out, card) {
  const flat = oneLine(card.prompt)
  if (!flat) return
  const brief = promptBrief(flat)
  const truncated = flat.length > PROMPT_MAX
  out.push('  指令：' + brief + (truncated ? '（完整见 board.json 的 ' + card.id + '.prompt）' : ''))
}

// 交接档：下一个会话读这一份就能接着干，不用从头问。七段结构契约。
export function handoffMarkdown(board, { title = '', note = '', relayId = '' } = {}) {
  // §3 只列「还在板上」的已收卡：归档（archivedAt 有值）的卡是「干完了但想留记录、不占版面」，
  // 几十张归档卡堆进来，§3 会被历史压满——那正是 t33 想解决的问题在交接档上重演。
  // 归档卡的 status 恒为 done（ARCHIVABLE_STATUSES 只放 done），所以它只会从 §3 消失；
  // §4/§5 按 doing/todo/blocked/review 筛，天然收不到它，不必另加过滤。
  const doneCards = (board.cards ?? []).filter((c) => c.status === 'done')
  const done = doneCards.filter((c) => !isCardArchived(c))
  // 归档的张数单独记一笔：§3 空了要能分清「真的一张没收」和「收的都归档了」。
  const archivedDoneCount = doneCards.length - done.length
  const doing = (board.cards ?? []).filter((c) => c.status === 'doing')
  const todo = (board.cards ?? []).filter((c) => c.status === 'todo')
  const blocked = (board.cards ?? []).filter((c) => c.status === 'blocked')
  // 待验收的卡：活已经干完，只差人在面板上点通过。它不是「下一步」的执行项，
  // 但接手会话必须知道它在，否则会当成没干完的活重做一遍。
  const review = (board.cards ?? []).filter((c) => c.status === 'review')
  // 已撤回的卡（方向错了、不做了）：§4 照样列出来，让人知道「有这么回事、已经否掉」；
  // §5「下一步」绝对不能收——接手会话照着做就是把废活重做一遍。
  // 普通 blocked（等外部接口、等回复）不是撤回，仍然要进 §5 催人。
  const withdrawn = new Set(blocked.filter(isWithdrawnCard))
  const stuck = blocked.filter((c) => !withdrawn.has(c))
  // §5 排序：待验收排最前（等人点通过）、再 stuck、doing、todo；撤回的一张都不进。
  const nextSteps = review.map((c) => '等人点通过：' + c.id + ' ' + c.title)
    .concat(stuck.map((c) => c.id + ' ' + c.title))
    .concat(doing.map((c) => c.id + ' ' + c.title))
    .concat(todo.map((c) => c.id + ' ' + c.title))
  const out = []
  out.push('# 交接 ' + (title || board.project || ''))
  out.push('')
  out.push('## 1. 头部')
  out.push('mainline: ' + (board.mainline ?? '（未填）'))
  out.push('source-session: ' + boardSourceSession(board))
  out.push('generated-by: butler.mjs')
  out.push('relay-id: ' + (relayId || '(未生成)'))
  out.push('')
  out.push('## 2. 一句话现状')
  // 以前这里硬编码「（写一行当前进行到哪）」，等于交了一份没人填的模板。
  // 现在自动生成：doing 卡 + 最近一次提交主题；--title 显式传了就照用（写档人的话最准）。
  out.push(oneLineStatus(board, title))
  out.push('')
  out.push('## 3. 已完成（带证据路径）')
  // 空态要分清两种空：一张没收 vs 收的都归档了。后者写「还没有收的卡」是假话，
  // 接手的人会以为这活没干过。归档张数照实报，但正文里只给一句，不把归档卡展开。
  if (done.length === 0) {
    out.push(archivedDoneCount > 0
      ? '（在板的都归档了，另有 ' + archivedDoneCount + ' 张已归档）'
      : '（还没有收的卡）')
  }
  for (const card of done) out.push('- ' + card.id + ' ' + card.title + (card.note ? '——' + oneLine(card.note) : ''))
  out.push('')
  out.push('## 4. 在途 / 待验收')
  if (doing.length === 0 && blocked.length === 0 && review.length === 0) out.push('（没有）')
  for (const card of doing) {
    out.push('- ' + card.id + ' ' + card.title + (card.sessionId ? '（会话 ' + card.sessionId + '）' : ''))
    pushPromptLine(out, card)
  }
  for (const card of review) {
    out.push('- ' + card.id + ' ' + card.title + '（待验收，等人点通过' + (card.sessionId ? '；会话 ' + card.sessionId : '') + '）')
    pushPromptLine(out, card)
  }
  // blocked 一张不落：撤回的也留在这儿，但标出来，别让接手的人以为它还活着。
  for (const card of blocked) {
    out.push(
      '- [!] ' + card.id + ' ' + card.title +
      (card.note ? '（' + oneLine(card.note) + '）' : '') +
      (withdrawn.has(card) ? '（已撤回，不进下一步）' : ''),
    )
  }
  out.push('')
  out.push('## 5. 下一步')
  if (nextSteps.length === 0) {
    out.push('（待补：还没有下一步）')
  } else {
    nextSteps.forEach((step, i) => out.push((i + 1) + '. ' + step))
  }
  out.push('')
  out.push('## 6. 待所有者拍板')
  const pending = (board.proposals ?? []).filter((p) => p.status === 'pending')
  if (pending.length === 0) out.push('（没有）')
  for (const p of pending) out.push('- ' + p.id + ' ' + p.title + (p.why ? ' —— ' + p.why : ''))
  out.push('')
  out.push('## 7. 路径速查 + 红线')
  out.push(REDLINE_FOOTER)
  out.push('')
  out.push('---')
  out.push('（这份档由 scripts/butler.mjs handoff 生成；改状态用 same 脚本，不要手改 JSON）')
  return out.join('\n')
}

/** 第 5 段是否有非空有序项：把档文本里落在 §5 范围内的编号行抠出来做判据。 */
export function hasNextStep(markdownText) {
  const lines = markdownText.split('\n')
  let section = ''
  for (const line of lines) {
    const m = line.match(/^##\s*(\d+)\./)
    if (m) { section = m[1]; continue }
    if (section === '5' && /^\s*\d+\.[ \t]+\S/.test(line)) return true
  }
  return false
}

/** 生成 relay-id：relay- + 8 位随机 hex。 */
export function newRelayId() {
  return 'relay-' + randomBytes(4).toString('hex')
}

/**
 * 源会话取哪：按 ①board.butler.sessionId → ②doing 卡 → ③review 卡 → ④空串 的顺序取。
 * 交接档是管家写的，「源会话」就是管家自己——所以管家优先。
 * 以前把 doing/review 排在最前，只要有人在干活，§1 的 source-session 就被顶成工人会话，
 * 交接档记错了人；去重键也跟着算成工人的，同一管家连交两次反而拦不住。
 * 板里没有管家（butler.sessionId 为空）时才退到 doing/review 兜底。
 * 绝不能返回 '未填' 这种常量：那个值会成为去重键 source-session:未填，
 * 让所有主线共用一把锁，交接一次之后永久被闸①挡住。
 * 注意 board 顶层没有 sessionId 字段，管家会话在 board.butler 里。
 */
export function boardSourceSession(board) {
  const butler = boardButler(board).sessionId
  if (butler) return String(butler)
  const cards = board.cards ?? []
  const doing = cards.find((c) => c.status === 'doing' && c.sessionId)?.sessionId
  if (doing) return String(doing)
  const review = cards.find((c) => c.status === 'review' && c.sessionId)?.sessionId
  if (review) return String(review)
  return ''
}

/**
 * 交接档目标路径：同一天同主线交两次不能互相覆盖。
 * 先试 safe-日期.md，被占了就依次试 -2.md、-3.md……取第一个不存在的。
 * 旧档一个字节都不动（不删不改名）。
 */
export async function pickHandoffPath(safe, today, dir = HANDOFF_DIR) {
  const base = join(dir, safe + '-' + today)
  const first = base + '.md'
  if (!existsSync(first)) return first
  for (let n = 2; n < 1000; n += 1) {
    const candidate = base + '-' + n + '.md'
    if (!existsSync(candidate)) return candidate
  }
  throw new Error('交接档同名已经堆到 999 份，先清理 handoff/ 再写')
}

/**
 * 完整交接流程：三道闸 + 写档 + 审计。
 * 闸①去重：同主线、同源会话已成功交接过 ⇒ 拒。
 * 闸②速率：同主线、当月+上月内、距最近一次成功 < 20 分钟 ⇒ 拒。
 * 闸③无下一步：§5 无非空有序项 ⇒ 只写档、不触发开新会话逻辑（预留位，写 'oppy' 审计）。
 * 主线缺失 ⇒ fail-closed 拒绝接力。
 * books：authorized 由命令层先验传进来（--caller root），这里写 'oppy' 由闸③专用。
 */
export async function writeHandoff(board, options = {}) {
  // root：交接档和审计都写到哪个工作区。默认脚本自己那个，--ws 时由调用方传。
  const root = options.root || ROOT
  const mainline = normalizeMainline(board.mainline ?? '')
  const safe = sanitizeMainline(mainline)
  if (!safe) {
    console.log('无主线名，拒绝接力')
    await appendAudit({ event: 'handoff_failed', mainline: null, sourceSession: boardSourceSession(board), ok: false, reason: 'no_mainline' }, root)
    return { ok: false, path: null, reason: 'no_mainline' }
  }

  const relayId = options.relayId || newRelayId()
  const sourceSession = boardSourceSession(board)
  const now = new Date()

  // —— 源会话缺失：fail-closed。没有源会话就没法算去重键，写出去也会被自己挡。
  if (!sourceSession) {
    console.log('取不到源会话（管家会话和 doing/review 卡都没有 sessionId），拒绝接力')
    await appendAudit({ event: 'handoff_failed', relayId, mainline, sourceSession: null, ok: false, reason: 'no_source_session' }, root)
    return { ok: false, path: null, reason: 'no_source_session', relayId }
  }

  // —— 闸①去重
  const all = await readAudit()
  const dedupHit = all.some((r) => {
    if (r.event !== 'handoff_written' || r.mainline !== mainline) return false
    // 老账本兼容：修复前的记录里 sourceSession/ reason 是「未填」这个假值，
    // 它不该参与去重（否则改完还是被历史污染挡住），直接跳过。
    if (r.sourceSession === LEGACY_SOURCE_SESSION) return false
    if (r.reason === 'source-session:' + LEGACY_SOURCE_SESSION) return false
    return r.reason === 'source-session:' + sourceSession
  })
  if (dedupHit) {
    console.log('这个源会话已交接过 ')
    await appendAudit({ event: 'handoff_gate_block', relayId, mainline, sourceSession, ok: false, reason: 'dedup_source_session' }, root)
    return { ok: false, path: null, reason: 'dedup_source_session', relayId }
  }

  // —— 闸②速率
  const recent = all
    .filter((r) => r.event === 'handoff_written' && r.mainline === mainline)
    .filter((r) => r.ts)
    .map((r) => new Date(r.ts).getTime())
    .filter((t) => !Number.isNaN(t))
    .sort((a, b) => b - a)
  if (recent.length > 0 && now.getTime() - recent[0] < 20 * 60 * 1000) {
    console.log('同主线短时间内已交接（速率闸拦截）')
    await appendAudit({ event: 'handoff_gate_block', relayId, mainline, sourceSession, ok: false, reason: 'rate_20min' }, root)
    return { ok: false, path: null, reason: 'rate_20min', relayId }
  }

  // —— 生成并校验内容，写档
  const handoffDir = join(dataDirFor(root), 'handoff')
  await mkdir(handoffDir, { recursive: true })
  const today = now.toISOString().slice(0, 10)
  const path = await pickHandoffPath(safe, today, handoffDir)
  const content = handoffMarkdown(board, { ...options, relayId })
  // 顺序有讲究：先把控制字符换成可见标记，再脱敏。
  // 反过来的话，遮蔽行自己会被换成标记，看着像脱敏失败。
  const { text: visibleContent, fixed } = visibleControls(content)
  if (fixed > 0) console.log('已标出 ' + fixed + ' 个不可见控制字符（多半是上游转义把路径吃掉了一截）')
  const { text: redactedContent, masked } = redactLines(visibleContent)
  await writeFile(path, redactedContent, 'utf8')
  if (masked > 0) console.log('已遮蔽 ' + masked + ' 行')

  // —— 闸③无下一步：只写档，不开新会话，'oppy' 审计失败
  let skippedOpen = false
  if (!hasNextStep(redactedContent)) {
    skippedOpen = true
    await appendAudit({ event: 'handoff_written', relayId, mainline, sourceSession, ok: false, reason: 'oppy_no_next_step' }, root)
  } else {
    await appendAudit({ event: 'handoff_written', relayId, mainline, sourceSession, ok: true, reason: 'source-session:' + sourceSession }, root)
  }
  return { ok: !skippedOpen, path, masked, skippedOpen, relayId }
}

export async function appendLog(line, projectPath = PROJECT_PATH) {
  const stamp = new Date().toISOString().slice(0, 10)
  const text = '- ' + stamp + '：' + line
  await writeFile(projectPath, (await readFile(projectPath, 'utf8')).replace(/\s*$/, '') + '\n' + text + '\n', 'utf8')
  return text
}

// 可重复的选项：给过的每个值都收进数组（--read-scope a --read-scope b 等于 a,b）。
// 别的选项重复了就是后者覆盖前者，只有这一类是「多值」，所以单列一张表，
// 不把 parseArgs 改成全员数组——那会让几十处 flags.xxx 全变成数组。
const REPEATABLE_FLAGS = new Set(['scope', 'read-scope', 'skill'])

function parseArgs(argv) {
  const positional = []
  const flags = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token.startsWith('--')) {
      const key = token.slice(2)
      const next = argv[i + 1]
      const value = (next === undefined || next.startsWith('--')) ? true : next
      if (value !== true) i += 1
      if (REPEATABLE_FLAGS.has(key)) {
        if (!Array.isArray(flags[key])) flags[key] = []
        flags[key].push(value)
      } else {
        flags[key] = value
      }
    } else {
      positional.push(token)
    }
  }
  return { positional, flags }
}

/**
 * 把 --read-scope 收成一个路径数组：可重复给，也可以一次给一串逗号分隔的。
 * 空的（`--read-scope` 后面没值、或只写了逗号）当没给，不往卡里塞空字符串——
 * 空串会渲染成一行 `- ` 的空子弹，比不写更糟。
 */
export function readScopeFromFlags(raw) { return listFromFlags(raw) }

/** 把 --skill 收成名字数组：规则同 --read-scope（可重复、可逗号分隔）。 */
export function skillsFromFlags(raw) { return listFromFlags(raw) }

/** 把 --scope 收成范围白名单数组：规则同 --read-scope（可重复、可逗号分隔）。 */
export function scopeFromFlags(raw) { return listFromFlags(raw) }

function listFromFlags(raw) {
  if (raw === undefined) return []
  const items = Array.isArray(raw) ? raw : [raw]
  return items
    .flatMap((item) => (item === true ? [] : String(item ?? '').split(',')))
    .map((item) => item.trim())
    .filter(Boolean)
}

/**
 * 专职分工闸（共用）：propose/accept/drop/handoff 的 --as 必须等于当前管家才放行。
 * 非管家 ⇒ 打印 + 记 handoff_gate_block(not_butler)，返回 false。
 * note **不走这条**：它另有 requireNoteAccess（管家 + 卡主两张通行证）。
 */
async function requireButler(board, flags) {
  if (isButlerCall(board, flags.as)) return true
  await appendAudit({
    event: 'handoff_gate_block',
    relayId: null,
    mainline: normalizeMainline(board.mainline ?? '') || null,
    sourceSession: boardSourceSession(board),
    ok: false,
    reason: 'not_butler',
  })
  console.log('非管家会话，禁止统筹')
  return false
}

/**
 * 卡的备注闸：**两张通行证**，别并成一条。
 *   ① 管家  —— 当前管家会话，能写所有卡（跟以前一样，不许退化）
 *   ② 卡主  —— --as 等于**这张卡自己的** card.sessionId，只能写自己那张
 *
 * 为什么不再只认管家：工人干完活想在自己那张卡上留一句「干到哪、卡在哪」，
 * 旧闸一律回「非管家会话，禁止统筹」，于是只能靠结算把卡推到 review——
 * 那顶多说明「会话跑完了」，说不出它做到哪一步。这不是放松要求，
 * 是给「谁有资格留话」开了第二条明确的口子。
 *
 * 为什么不能放宽成「谁都能写」：那样 audit 里只剩「有人写了备注」，
 * 说不出这句话是统筹留的还是工人自己留的。所以两条都记审计，
 * 但 reason 分开写（butler / card-owner），不混成一条。
 *
 * 两边都不沾 ⇒ 拒，reason 沿用旧值 not_butler（老流水里的键别变义）。
 * 返回 { ok, reason }；被拒由调用方补退出码，不在这里 exit。
 */
async function requireNoteAccess(board, flags, card, root = ROOT) {
  const as = typeof flags.as === 'string' ? flags.as : ''
  const audit = (ok, reason) => appendAudit({
    event: ok ? 'note_written' : 'note_gate_block',
    relayId: null,
    mainline: normalizeMainline(board.mainline ?? '') || null,
    sourceSession: boardSourceSession(board),
    ok,
    reason,
  }, root)

  if (isButlerCall(board, as)) {
    await audit(true, 'butler')
    return { ok: true, reason: 'butler' }
  }
  // 卡主：只认这张卡自己的会话 id。空 sessionId（台账卡）永远不算卡主。
  const owner = String(card?.sessionId ?? '')
  if (owner && as && as === owner) {
    await audit(true, 'card-owner')
    return { ok: true, reason: 'card-owner' }
  }
  await audit(false, 'not_butler')
  console.log('只允许管家、或这张卡自己的会话写备注（--as 两个都不是）')
  return { ok: false, reason: 'not_butler' }
}

/** 本地派卡 token 的落盘位置：跟 board.json 同目录，已进 .gitignore。 */
export const TOKEN_PATH = join(ROOT, '.butler-token')

/**
 * 某个工作区的 token 路径。
 *
 * 为什么不能只用模块顶部的 TOKEN_PATH：token 是**每个工作区各一份**的。
 * 宿主校验时读的是「板所在目录」的 .butler-token（见 index.js 的
 * tokenDirs = [boardDir(boardPath)]），而 TOKEN_PATH 是按脚本自身位置算的。
 * 用 --ws 去管别的工区时，脚本位置和目标板目录不是一回事：
 * 拿本工区的 token 去敲别的工区的宿主一律 403，而报错文案是
 * 「token 不对或未初始化」，会把人往「token 没生成」上带，白查很久。
 *
 * 所以凡是「要跟宿主说话」的地方（dispatch / say / abort / token），
 * token 都按目标工作区算，别用 TOKEN_PATH。
 */
export function tokenPathIn(root) {
  return join(root || ROOT, '.butler-token')
}

/** 读 token；没有就返回空串（不生成，生成归 token 命令）。root 默认脚本自己那个工区。 */
function readToken(root = ROOT) {
  try {
    return (readFileSync(tokenPathIn(root), 'utf8') || '').trim()
  } catch {
    return ''
  }
}

/**
 * 自动找 DSH 的 HTTP 端口，省得每次问用户要 --port。
 * 思路：~/.dsh/dsh-boot-state.json 里有主进程 pid → 查这个 pid 监听哪些端口
 * → 逐个打 /butler/panel-data，谁返回 200 且带 board 就是 butler 那个。
 * 任何一步失败返回 null，由调用方报错让人手动传 --port。
 */
async function findButlerPort() {
  let pid
  try {
    const bootFile = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'dsh-boot-state.json')
    pid = JSON.parse(readFileSync(bootFile, 'utf8')).pid
  } catch {
    return null
  }
  if (!pid) return null

  let ports = []
  try {
    // 注意：PowerShell 里 $pid 是只读内置变量，所以只把数字拼进去，不建同名变量。
    const out = execFileSync(
      'powershell',
      ['-NoProfile', '-Command', `(Get-NetTCPConnection -State Listen -OwningProcess ${pid} -ErrorAction SilentlyContinue | Select-Object -ExpandProperty LocalPort -Unique)`],
      { encoding: 'utf8', timeout: 8000 },
    )
    ports = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  } catch {
    return null
  }

  for (const port of ports) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/butler/panel-data`, {
        signal: AbortSignal.timeout(1500),
      })
      if (!res.ok) continue
      const text = await res.text()
      if (text.includes('board')) return port
    } catch { /* 这个端口不是 HTTP 或不是 DSH，试下一个 */ }
  }
  return null
}

/**
 * 自检（c67）：打印「我在哪 / 读哪个板 / 数据目录 / token / 宿主端口」五行。
 *
 * 为什么需要它：CLI 搬进插件包之后，「板在哪」不再由脚本位置推出来了，而是由 --ws /
 * cwd / DSH_WORKSPACE 三条决定。装错一步（比如在插件目录里跑），症状是「读到一个空板」
 * 而不是报错——那种错查起来最费时间。五行打出来，看一眼就知道是不是对的。
 *
 * 只读，不写任何文件、不发任何请求以外的东西：任何工区、任何机器上跑都安全。
 */
async function selfCheck(flags = {}) {
  const lines = []
  // ① 脚本自己
  lines.push('脚本：' + fileURLToPath(import.meta.url))
  // ② 工作区和板
  let wsRoot = ''
  try {
    wsRoot = resolveWorkspaceRoot(flags).root
  } catch (error) {
    lines.push('工作区：找不到（' + (error?.message || error) + '）')
  }
  if (wsRoot) {
    const boardPath = join(wsRoot, 'board.json')
    const hasBoard = existsSync(boardPath)
    lines.push('工作区：' + wsRoot + (hasBoard ? '' : '（这里没有 board.json）'))
    lines.push('读的板：' + boardPath)
    // ③ 数据目录
    lines.push('数据目录：' + dataDirFor(wsRoot))
    // ④ token
    const token = readToken(wsRoot)
    lines.push('token：' + (token ? tokenPathIn(wsRoot) + '（已初始化）' : tokenPathIn(wsRoot) + '（没有，先跑 token 命令）'))
  }
  // ⑤ 宿主端口：发现失败不算错，说清给了哪几种手动办法就行。
  let port = flags.port && flags.port !== true ? String(flags.port) : (process.env.DSH_PORT || '')
  if (!port) port = await findButlerPort()
  lines.push('宿主端口：' + (port ? String(port) : '没发现（用 --port 或设 DSH_PORT，或确认 DSH 正开着）'))
  return lines.join('\n')
}

/**
 * 打一条本地路由（/butler/local/*），把端口/token/连接收尾都收在一处。
 *
 * 为什么单独抽出来：dispatch / say / abort 三条路的闸门是同一套（只收本机 + token），
 * 端口发现也一样。抄三遍的话，以后改一处漏两处。
 *
 * 返回 { ok, status, data, error }；error 是「连不上 / 没 token」这类本地原因，
 * data.error 是宿主那头说的话——两处要分开报，不然用户分不清该去改哪。
 */
async function postLocal(action, body, flags, timeoutMs = 60000) {
  // 目标工作区：--ws 优先，没给就是脚本自己所在的工作区。
  // 必须跟 main 里的 wsRoot 同源，否则「改哪块板」和「派活给哪个工区」会错位。
  const ws = resolveWorkspaceRoot(flags).root
  // token 按目标工作区算：--ws 指向别的工区时，要用那个工区的 token，
  // 宿主校验的是「板所在目录」的 .butler-token，拿本工区的会被判 403。
  const token = readToken(ws)
  if (!token) {
    return {
      ok: false,
      status: 0,
      data: null,
      error: '目标工作区没有 token（' + tokenPathIn(ws) + '），先在那个工区跑: node ' + fileURLToPath(import.meta.url) + ' token --ws "' + ws + '"',
    }
  }
  // 端口优先级：--port > DSH_PORT > 自动发现。
  let port = flags.port && flags.port !== true ? String(flags.port) : (process.env.DSH_PORT || '')
  if (!port) {
    port = await findButlerPort()
    if (!port) return { ok: false, status: 0, data: null, error: '不知道 DSH 端口，用 --port <端口> 指定（或设 DSH_PORT）' }
  }
  const url = `http://127.0.0.1:${port}/butler/local/${action}?ws=${encodeURIComponent(ws)}`
  let res
  try {
    res = await fetch(url, {
      method: 'POST',
      // connection: close 顺手收掉 keep-alive 连接，否则 Windows 上
      // process.exit 撞上 undici 还在关句柄会报 libuv assertion 崩掉。
      headers: { 'content-type': 'application/json', 'x-butler-token': token, connection: 'close' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    return { ok: false, status: 0, data: null, error: '连不上 DSH（' + port + '）：' + (error?.message ?? error) }
  }
  const data = await res.json().catch(() => ({}))
  return { ok: res.ok && data.ok === true, status: res.status, data, error: '' }
}

/**
 * 把宿主的 everySeconds 说成人话：3600 → 「1 小时」。
 *
 * 为什么不直接打秒数：提醒的间隔都是「半小时」「两小时」这种量级，
 * 900 秒得在脑子里除一次才知道是 15 分钟。除不尽的照实写秒。
 */
export function formatEvery(seconds) {
  const n = Number(seconds)
  if (!Number.isFinite(n) || n <= 0) return '未知'
  if (n % 3600 === 0) return (n / 3600) + ' 小时'
  if (n % 60 === 0) return (n / 60) + ' 分钟'
  return n + ' 秒'
}

/**
 * 解析人给的间隔：`900` / `900s` / `30m` / `2h` → 秒数；看不懂返回 0。
 *
 * 允许裸数字按秒算，因为宿主的口径就是秒；带单位的写法是人惯用的。
 * 不认小数（0.5h）：宿主只要整数秒，让人写成 30m 比四舍五入更清楚。
 */
export function parseEvery(raw) {
  const text = String(raw ?? '').trim().toLowerCase()
  const m = text.match(/^(\d+)\s*(s|sec|秒|m|min|分|分钟|h|hour|小时)?$/)
  if (!m) return 0
  const n = Number(m[1])
  const unit = m[2] ?? ''
  if (!n) return 0
  if (unit === 'h' || unit === 'hour' || unit === '小时') return n * 3600
  if (unit === 'm' || unit === 'min' || unit === '分' || unit === '分钟') return n * 60
  return n
}

/**
 * say/abort 的文本来源：位置参数拼起来优先，其次 --file（读文件）。
 *
 * 为什么要 --file：Windows 命令行传长中文会被 GBK 掐断（cmd.exe 的代码页不是 UTF-8，
 * 参数一长就乱码甚至截断）。所以真要说一长段话，把话写进文件再 --file 指过去。
 * 文件按 UTF-8 读；读不到就是明确错误，别悄悄退化成空字符串去发一条空消息。
 */
function resolveSayText(rest, flags) {
  const inline = rest.join(' ').trim()
  const file = flags.file && flags.file !== true ? String(flags.file) : ''
  if (!file) return { ok: true, text: inline }
  try {
    return { ok: true, text: readFileSync(file, 'utf8').trim() }
  } catch (error) {
    return { ok: false, error: '读不到 --file 指的文件（' + file + '）：' + (error?.message ?? error) }
  }
}

// 权限档：跟宿主那边同一份合法值（index.js 的 PERMISSION_PRESETS）。
// CLI 只做校验和转发，不在这里解释每个档是什么意思——那是宿主的事。
const PERMISSION_PRESETS = ['read-only', 'workspace-write', 'danger-full-access']

// --prompt-file <文件>：长中文别塞命令行（GBK 会掐断），写进 UTF-8 文件再指过来。
// 读不到文件就明确报错，绝不静默当空串（空 prompt 的卡派不出去）。
function readPromptFileFlag(value) {
  const file = value && value !== true ? String(value) : ''
  if (!file) return { ok: false, error: '--prompt-file 要给文件路径' }
  try {
    return { ok: true, text: readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim() }
  } catch (error) {
    return { ok: false, error: '读不到 --prompt-file 指的文件（' + file + '）：' + (error?.message ?? error) }
  }
}

// add / update 的 --permission：给了就校验（三值之一），不给返回 undefined（＝不动）。
function pickPermissionFlag(flags) {
  if (flags.permission === undefined) return { ok: true, value: undefined }
  const raw = typeof flags.permission === 'string' ? flags.permission.trim() : ''
  if (!raw) return { ok: false, error: '--permission 要给值。合法值只有三个：' + PERMISSION_PRESETS.join(' / ') }
  if (!PERMISSION_PRESETS.includes(raw)) {
    return { ok: false, error: '--permission 的值不合法：' + raw + '。合法值只有三个：' + PERMISSION_PRESETS.join(' / ') }
  }
  return { ok: true, value: raw }
}

// add / update 的 prompt 来源：--prompt-file 与 --prompt 二选一，都给了就报错，
// 两个都没给返回 undefined（add 当空，update 当不动）。
function pickPromptFlag(flags) {
  const hasFile = flags['prompt-file'] !== undefined
  const hasPrompt = flags.prompt !== undefined
  if (hasFile && hasPrompt) return { ok: false, error: '--prompt 和 --prompt-file 只能给一个' }
  if (hasFile) {
    const read = readPromptFileFlag(flags['prompt-file'])
    if (!read.ok) return read
    return { ok: true, value: read.text }
  }
  if (hasPrompt) {
    if (flags.prompt === true) return { ok: false, error: '--prompt 要给值（或用 --prompt-file <文件>）' }
    return { ok: true, value: String(flags.prompt) }
  }
  return { ok: true, value: undefined }
}

const USAGE = [
  '管家 CLI',
  '  ⚠ 全局选项 --ws <绝对路径>：管别的工区。不带就按当前目录 / DSH_WORKSPACE 推。',
  '    有了它，插件包里这一份就能管所有工区，不必每个工区各存一份副本',
  '    （以前每份副本存下就再不更新，实测三份分别是 55020 / 40463 / 32160 字节，',
  '     旧的那份连 abort 命令都没有）。',
  '  --self-check                                       自检：脚本在哪 / 读哪个板 / 数据目录 / token / 端口（只读）',
  '  node {{CLI}} board                     看当前看板（顶部含管家；归档卡默认不列）',
  '  node {{CLI}} board --archived           只看已归档的卡',
  '  node {{CLI}} board --all                在板的 + 已归档的一起看（归档卡带标记）',
  '  node {{CLI}} butler [<会话id>]         认领/查看管家会话（无参=查看）',
  '         认领必须带 --caller root（只有人能认领，防工人会话盖掉管家身份）',
  '  node {{CLI}} mainline <一句话>           改主线',
  '  node {{CLI}} add <标题> [--prompt X | --prompt-file <文件>] [--note X] [--status doing] [--preset <预设id>]',
  '                                            [--read-scope 路径] [--scope 路径] [--permission 档] [--skill 名字] 加卡（默认 todo）',
  '                                                     --prompt-file 把 prompt 写进 UTF-8 文件再指过来（命令行传长中文会 GBK 炸）；',
  '                                                       跟 --prompt 二选一',
  '                                                     --permission 这张卡的权限档：read-only / workspace-write / danger-full-access',
  '                                                     --scope 范围白名单（只允许改这些路径），可重复给，也可一次给逗号分隔的（--scope a,b）',
  '                                                     --skill 卡上点名的 skill，工人动手前会先用 skill 工具读一遍。',
  '                                                       可重复给，也可一次给逗号分隔的（--skill a,b）',
  '                                                     --preset 记下这张卡该用哪个 agent 预设建会话（不写就是宿主默认预设）',
  '                                                     --read-scope 只读参考路径：工人可以读、一个字节都不许改。',
  '                                                       可重复给（--read-scope a --read-scope b），也可一次给逗号分隔的',
  '                                                       （--read-scope a,b）。跟 --prompt 里写的「范围」是两回事：',
  '                                                       范围（scope）是只许改、它是只许读。',
  '  node {{CLI}} update <卡id> [--prompt X | --prompt-file <文件>] [--scope 路径] [--permission 档] [--skill 名字]',
  '                                                     改一张卡的字段；不传的字段不动（只改给了的）',
  '                                                     --scope / --skill 可重复给，也可一次给逗号分隔的；给空值会清掉该字段',
  '                                                     --permission 合法值：read-only / workspace-write / danger-full-access',
  '  node {{CLI}} move <卡id> <status>        改卡状态（带会话的卡 move done 会被拒，只能 move review）',
  '  node {{CLI}} review <卡id> approve|reject [原因]  验收待验收的卡（approve → done；reject → 退回 todo + 记原因）',
  '  node {{CLI}} archive <卡id>              归档一张卡（只有 done 能归档；卡留在 board.json 里）',
  '  node {{CLI}} unarchive <卡id>            恢复一张归档卡（删掉 archivedAt，回到板上）',
  '  node {{CLI}} note <卡id> <备注> [--as 会话id] [--append]',
  '                                                     默认**整段替换**（人想重写就重写）；',
  '                                                     --append 才追加，带 [时间] 标记（留给系统留痕用）',
  '  node {{CLI}} propose <标题> [--why X] [--as 会话id]  提一张卡（等人点头）',
  '  node {{CLI}} accept <提议id>            [--as 会话id] 提议转成卡',
  '  node {{CLI}} drop <提议id>              [--as 会话id]',
  '  node {{CLI}} handoff [--title X] [--note X] --as <源会话id>  写交接档（管家发起）',
  '  node {{CLI}} log <一句话>               往 project.md 更新记录追加',
  '  node {{CLI}} token                     生成/打印本地派卡 token（写 .butler-token）',
  '  node {{CLI}} dispatch <卡id> [--port N] [--ws 路径] [--permission 档] [--preset 预设id]  派卡 → 建真实会话并下发任务',
  '                                                      --permission 临时指定权限档（优先于卡上的 permission），',
  '                                                      合法值只有三个：read-only / workspace-write / danger-full-access',
  '                                                      --preset 临时指定 agent 预设（优先于卡上的 agentPreset），',
  '                                                      合法值由宿主定（dsh-butler 会拿宿主的清单校验），不写回卡',
  '  node {{CLI}} say <卡id> <文本> [--queue]   给派出去的会话补一句话（默认插话，--queue 排队）',
  '  node {{CLI}} say --session <会话id> <文本>   直接指定会话，不经卡',
  '  node {{CLI}} say <卡id> --file <文件>       长文本走文件（命令行传长中文会 GBK 炸）',
  '  node {{CLI}} abort <卡id> | --session <会话id>   叫停会话（卡等下一轮结算退回「未开」）',
  '  node {{CLI}} reminder [list]             看管家会话名下的提醒（巡卡提醒就是它建的）',
  '  node {{CLI}} reminder set <提醒id> <间隔>  改间隔，如 30m / 900s / 2h（下限 60 秒）',
  '  node {{CLI}} reminder rm <提醒id>        删掉一条提醒（有卡还在做，下一轮会再建）',
  '',
  '统筹动作（propose/accept/drop/handoff）需 --as <管家会话id>；add/move/claim/archive 不用。',
  'note 例外：管家能写所有卡；工人 --as 这张卡的 sessionId 也能写，但只能写自己那张。',
  '验收闸：派出去的活（带 sessionId 的卡）到不了 done，推 review 后等人在面板点通过。',
  '归档：只有 done 能归档；归档卡不进 board 默认输出；要摆回板面用 unarchive。',
  'dispatch / say / abort / review 第一次用先跑 token；端口默认自动发现，失败再手动 --port。',
  '派出去的是真实会话，不是子代理：send_message 到不了它，用 say 才递得进去。',
  'status: todo | doing | review | done | blocked',
].join('\n').replaceAll('{{CLI}}', CLI_PATH)

// 一命令一 handler：main() 只做参数解析 + 查表派发。
// ctx 里是 main 头部算出来的那些局部量，handler 只解构自己用到的那几个；
// 每个 handler 的函数体就是原来 switch 里那段 case 体，一字未改（只去了一层缩进）。
async function cmdSyncTitles() {
  const { count, dir, error } = await syncTitles()
  console.log(error ? error : '标题已写 titles.json：' + count + ' 个会话（' + dir + '）')
  return
}

async function cmdBoard({ flags, board }) {
  // 归档卡默认不列（跟面板一致），--archived 只看归档，--all 一起看。
  // 两个都传时 --all 赢：那是最宽的视角，不该被更窄的盖住。
  const mode = flags.all ? 'all' : flags.archived ? 'only' : 'hide'
  console.log(boardSummary(board, { archived: mode }))
  return
}

async function cmdArchive({ rest, command, boardPath }) {
  // 直接改 board.json，不走 HTTP：面板那条 POST /butler/api/archive 是给浏览器用的（有 fence），
  // 归档只是改一个字段，CLI 自己读写文件更简单，也跟 add/move 一个风格。
  // 校验口径跟面板完全一致（见 setCardArchived）。
  // t-lock：走 mutateBoard，读板在锁内——锁外读的那份拿回来写，等于把期间别人改的卡冲掉。
  const [id] = rest
  if (!id) throw new Error('用法：' + command + ' <卡id>')
  const archived = command === 'archive'
  const { card, already } = await mutateBoard(boardPath, (fresh) => {
    const { card: got, already: dup } = setCardArchived(fresh, id, archived)
    // 幂等分支：一个字都不写盘（重写会刷新 archivedAt，把当初归档的时间点弄丢）。
    return { result: { card: got, already: dup }, write: !dup }
  })
  if (already) {
    console.log(archived
      ? card.id + ' 早就归档了（' + String(card.archivedAt).slice(0, 10) + '），没动它'
      : card.id + ' 本来就在板上，不用恢复')
    return
  }
  console.log(archived
    ? card.id + ' 已归档（' + String(card.archivedAt).slice(0, 10) + '，卡还在 board.json 里，随时能 unarchive）'
    : card.id + ' 已恢复，回到板上')
  return
}

async function cmdMainline({ rest, boardPath }) {
  // t-lock：改板一律走 mutateBoard（锁内读），下同。
  const next = await mutateBoard(boardPath, (fresh) => {
    fresh.mainline = rest.join(' ')
    return { result: fresh.mainline }
  })
  console.log('主线 → ' + next)
  return
}

async function cmdButler({ rest, flags, board, boardPath }) {
  // node {{CLI}} butler <会话id> --caller root  → 认领/更换管家
  // node {{CLI}} butler                        → 打印当前管家
  if (!rest[0]) {
    const current = boardButler(board)
    console.log(current.sessionId
      ? '管家会话 → ' + shortSessionId(current.sessionId) + '（认领于 ' + current.claimedAt + '）'
      : '还没指定管家')
    return
  }
  // 认领闸：只有人能认领，照 handoff 的 --caller root 套路。
  // 起因 2026-11-10：本工区一个工人会话（session-74a30dcc，只活 10 分钟）把 board.butler
  // 无条件盖成了自己，之后所有 requireButler 校验全落到它头上，真管家反而「非管家会话」。
  // 闸只拦写入；「打印当前管家」那条只读不写，谁都能看，所以放在闸前面。
  if (flags.caller !== 'root') {
    await appendAudit({
      event: 'butler_claim_gate_block',
      relayId: null,
      mainline: normalizeMainline(board.mainline ?? '') || null,
      sourceSession: boardSourceSession(board),
      ok: false,
      reason: 'caller_not_root',
    })
    console.log('管家认领只能由人发起：请带 --caller root')
    process.exitCode = 1
    return
  }
  await mutateBoard(boardPath, (fresh) => {
    fresh.butler = { sessionId: rest[0], claimedAt: new Date().toISOString() }
    // 新会话启动认领管家：若 board 上还挂着本次交班的 relayPending（源会话已记），
    // 就把自己记为接手会话，让宿主自动补标【续】；没挂 pend事就不写，符合「人开新会话认领」流程。
    if (fresh.relayPending && typeof fresh.relayPending === 'object' && fresh.relayPending.sourceSession) {
      fresh.relayPending.nextSession = rest[0]
    }
    return {}
  })
  console.log('管家会话 → ' + shortSessionId(rest[0]))
  return
}

async function cmdAdd({ flags, rest, boardPath }) {
  // --preset 只做「有没有给值」的检查，不查合法清单：清单在宿主那边，
  // 由派卡时那一步核。这里核不了反而会把一个合法预设拦在门外。
  const addPreset = flags.preset === undefined
    ? ''
    : (typeof flags.preset === 'string' ? flags.preset.trim() : '')
  if (flags.preset !== undefined && !addPreset) {
    console.error('--preset 要给值（某个预设 id，比如 standard / ptc / minimal）')
    process.exitCode = 1
    return
  }
  const promptPick = pickPromptFlag(flags)
  if (!promptPick.ok) {
    console.error(promptPick.error)
    process.exitCode = 1
    return
  }
  const permPick = pickPermissionFlag(flags)
  if (!permPick.ok) {
    console.error(permPick.error)
    process.exitCode = 1
    return
  }
  const card = await mutateBoard(boardPath, (fresh) => ({
    result: addCard(fresh, {
      title: rest.join(' '),
      prompt: promptPick.value ?? '',
      note: flags.note ?? '',
      status: flags.status ?? 'todo',
      agentPreset: addPreset,
      scope: scopeFromFlags(flags.scope),
      readScope: readScopeFromFlags(flags['read-scope']),
      skills: skillsFromFlags(flags.skill),
      permission: permPick.value ?? '',
    }),
  }))
  console.log('加了 ' + card.id + '：' + card.title)
  return
}

async function cmdUpdate({ rest, flags, boardPath }) {
  const id = rest[0]
  if (!id) {
    console.error('用法: butler-cli.mjs update <卡id> [--prompt X | --prompt-file <文件>] [--scope 路径] [--permission 档] [--skill 名字]')
    process.exitCode = 2
    return
  }
  const promptPick = pickPromptFlag(flags)
  if (!promptPick.ok) {
    console.error(promptPick.error)
    process.exitCode = 1
    return
  }
  const permPick = pickPermissionFlag(flags)
  if (!permPick.ok) {
    console.error(permPick.error)
    process.exitCode = 1
    return
  }
  // 只把「给了的」字段放进 patch：没给的键不进 patch，updateCard 里 undefined 一律不动。
  const patch = {}
  if (promptPick.value !== undefined) patch.prompt = promptPick.value
  if (flags.scope !== undefined) patch.scope = scopeFromFlags(flags.scope)
  if (permPick.value !== undefined) patch.permission = permPick.value
  if (flags.skill !== undefined) patch.skills = skillsFromFlags(flags.skill)
  if (!Object.keys(patch).length) {
    console.error('update ' + id + ' 没给任何要改的字段（--prompt / --prompt-file / --scope / --permission / --skill）')
    process.exitCode = 2
    return
  }
  const card = await mutateBoard(boardPath, (fresh) => ({ result: updateCard(fresh, id, patch) }))
  console.log('改了 ' + card.id + '：' + card.title)
  return
}

async function cmdMove({ rest, boardPath }) {
  const [id, status] = rest
  const card = await mutateBoard(boardPath, (fresh) => ({ result: setCardStatus(fresh, id, status) }))
  console.log(card.id + ' → ' + status)
  // 归档卡也能改状态（archivedAt 跟 status 是两根轴，面板同样允许）。
  // 但改完它照样是归档的、照样不在 board 默认输出里——不提醒的话很容易
  // 以为「改个状态就回到板上了」，然后对着看板找不着这张卡。
  if (isCardArchived(card)) {
    console.log('（这张卡还归档着，不在默认看板上；要摆回板面跑 unarchive ' + card.id + '）')
  }
  return
}

async function cmdReview({ rest, flags }) {
  // 验收一张待验收的卡（c90）：approve → done，reject → 退回 todo + 记打回原因。
  // 走 /butler/local/review，不是 /butler/api/review——后者有 connection fence，
  // CLI 手里没有浏览器登录态，裸打只会 403（跟 dispatch/say/abort 同一个理由）。
  //
  // 校验放在发请求之前：verdict 写错了直接退 1，别让宿主原话替我们做输入校验。
  // 原因字段名是 reason（reviewCard 读的就是它），不是 note——写 note 会被静默忽略，
  // 打回变成「原因空的打回」，卡退回去了却没有理由。
  const id = rest[0] ?? ''
  const verdict = rest[1] ?? ''
  if (!id || !verdict) {
    console.error('用法: butler-cli.mjs review <卡id> approve|reject [原因] [--note X] [--file <文件>]')
    console.error('  approve：卡落「已收」；reject：卡退回「未开」+ 原因写进备注（必填）')
    process.exitCode = 2
    return
  }
  if (verdict !== 'approve' && verdict !== 'reject') {
    console.error('verdict 只能是 approve 或 reject，收到：' + verdict)
    process.exitCode = 1
    return
  }
  // 原因来源：--note 优先，其次位置参数（rest[2..]），--file 走文件（长中文别内联）。
  const noteFlag = flags.note && flags.note !== true ? String(flags.note).trim() : ''
  const picked = noteFlag ? { ok: true, text: noteFlag } : resolveSayText(rest.slice(2), flags)
  if (!picked.ok) {
    console.error(picked.error)
    process.exitCode = 2
    return
  }
  const reason = String(picked.text ?? '').trim()
  if (verdict === 'reject' && !reason) {
    // 宿主也会拒（「打回要写一句原因」），但提前拦一句能省一次往返，也说清怎么给。
    console.error('打回要写一句原因：review ' + id + ' reject <原因>（或用 --note / --file）')
    process.exitCode = 2
    return
  }
  const body = { cardId: id, verdict }
  if (reason) body.reason = reason
  const r = await postLocal('review', body, flags)
  if (r.ok) {
    console.log(verdict === 'approve' ? `${id} → done` : `${id} → 打回：${reason}`)
  } else {
    console.error('验收失败：' + (r.error || r.data?.error || r.status))
    process.exitCode = 1
  }
  return
}

async function cmdClaim({ rest, boardPath }) {
  const [id, sessionId] = rest
  const card = await mutateBoard(boardPath, (fresh) => {
    const got = (fresh.cards ?? []).find((item) => item.id === id)
    if (!got) throw new Error('没有这张卡：' + id)
    if (!sessionId) throw new Error('还要给会话 id：claim <卡id> <会话id>')
    got.sessionId = sessionId
    got.status = 'doing'
    got.claimedAt = new Date().toISOString()
    return { result: got }
  })
  console.log(card.id + ' ← 会话 ' + shortSessionId(sessionId))
  return
}

async function cmdUnclaim({ rest, boardPath }) {
  const card = await mutateBoard(boardPath, (fresh) => {
    const got = (fresh.cards ?? []).find((item) => item.id === rest[0])
    if (!got) throw new Error('没有这张卡：' + rest[0])
    delete got.sessionId
    return { result: got }
  })
  console.log(card.id + ' 已解绑会话')
  return
}

async function cmdNote({ rest, flags, boardPath, wsRoot }) {
  const [id, ...text] = rest
  // --file：长中文塞不进命令行（GBK 会掐断），所以允许写文件再指过去。
  // 复用 resolveSayText——它已经把「读不到文件就明确报错」这件事处理对了。
  //
  // 2026-11-10 修：以前这里只有 text.join(' ')，**完全不看 flags.file**。
  // 于是 `note c56 --file x.txt` 会把备注写成空串，命令还报「备注已替换」——
  // 静默把原有备注清掉。文件读不到时更糟：一样写空，看不出是失败。
  const resolved = resolveSayText(text, flags)
  if (!resolved.ok) {
    console.error(resolved.error)
    process.exitCode = 1
    return
  }
  const card = await mutateBoard(boardPath, async (fresh) => {
    // 先认卡，再判身份：卡主是靠 card.sessionId 认的，没卡就无从谈起。
    const got = (fresh.cards ?? []).find((item) => item.id === id)
    if (!got) throw new Error('没有这张卡：' + id)
    const access = await requireNoteAccess(fresh, flags, got, wsRoot)
    if (!access.ok) return { result: null, write: false }
    const line = resolved.text
    // 默认**整段替换**（源仓库口径：人工编辑 description 就是 update，传什么是什么）。
    // 追加要用 --append，而且带时间戳和标记——因为「追加」的语义是留痕：
    // 打回原因、验收记录这类东西不能被后续编辑悄悄冲掉。
    //
    // 2026-11-08 我一度把默认改成追加，理由是「覆盖会丢东西」。查了源仓库
    // （host-ledger.ts:509-552）才看清：它把两种场景分开了——
    //   人工写备注 = 整段替换（人想重写就重写）
    //   系统打回   = 追加 `${旧}\n\n[打回 ${时间}] ${原因}`（留痕，冲不掉）
    // 一刀切追加是错的：人改三次备注就会堆出三份互相矛盾的说明。
    const old = String(got.note ?? '').trim()
    if (flags.append === true) {
      const stamp = new Date().toLocaleString('zh-CN')
      got.note = old ? old + '\n\n[' + stamp + '] ' + line : line
    } else {
      got.note = line
    }
    return { result: got, replaced: old }
  })
  if (!card) {
    // 被闸挡住：不落盘，但调用方要拿到信号（以前这里静默 exit 0，拒了也报成功）。
    process.exitCode = 1
    return
  }
  console.log(card.id + ' 备注已' + (flags.append === true ? '追加' : '替换'))
  // 替换时把旧内容打出来：万一丢了什么，用户当场看得见。
  if (flags.append !== true && card.replaced) {
    const oldText = String(card.replaced).replace(/\s+/g, ' ')
    console.log('（原来的备注已被替换，旧内容：' + (oldText.length > 120 ? oldText.slice(0, 120) + '…' : oldText) + '）')
  }
  return
}

async function cmdPropose({ rest, flags, boardPath }) {
  const proposal = await mutateBoard(boardPath, async (fresh) => {
    if (!(await requireButler(fresh, flags))) return { result: null, write: false }
    return { result: addProposal(fresh, { title: rest.join(' '), why: flags.why ?? '' }) }
  })
  if (!proposal) return
  console.log('提议 ' + proposal.id + '：' + proposal.title)
  return
}

async function cmdAccept({ rest, flags, boardPath }) {
  const got = await mutateBoard(boardPath, async (fresh) => {
    if (!(await requireButler(fresh, flags))) return { result: null, write: false }
    return { result: acceptProposal(fresh, rest[0]) }
  })
  if (!got) return
  console.log('提议 ' + got.proposal.id + ' → 卡 ' + got.card.id)
  return
}

async function cmdDrop({ rest, flags, boardPath }) {
  const proposal = await mutateBoard(boardPath, async (fresh) => {
    if (!(await requireButler(fresh, flags))) return { result: null, write: false }
    return { result: dropProposal(fresh, rest[0]) }
  })
  if (!proposal) return
  console.log('提议 ' + proposal.id + ' 划掉')
  return
}

async function cmdHandoff({ flags, board, boardPath, wsRoot }) {
  // §6.3 子代理禁发起：默认拒绝，只有显式 --caller root 才放行。
  // 专职管家：还得多一层 --as 校验——必须是当前管家会话亲自发起（handoff 归入统筹动作）。
  // 三条拒绝路径都要给非 0 退出码：c31 只修了最后那条（!result.ok），
  // 前面两条提前 return 的还在把「拒绝」报成成功，调用方/子代理拿不到信号。
  // 统一用 process.exitCode，不用 process.exit：Windows 上 exit 撞 libuv 会崩。
  if (flags.caller !== 'root') {
    const mainline = normalizeMainline(board.mainline ?? '')
    await appendAudit({ event: 'handoff_gate_block', relayId: null, mainline: mainline || null, sourceSession: boardSourceSession(board), ok: false, reason: 'caller_not_root' })
    console.log('子代理/非主会话禁止发起交接')
    process.exitCode = 1
    return
  }
  if (!(await requireButler(board, flags))) {
    // requireButler 已经打了「非管家会话，禁止统筹」并记了审计，这里只补退出码。
    process.exitCode = 1
    return
  }
  const result = await writeHandoff(board, { title: flags.title ?? '', note: flags.note ?? '', relayId: flags.relay, root: wsRoot })
  // 交接档已生成才记 relayPending：把「本次源会话」落到 board 顶层，供宿主自动打标读。
  // t-lock：走 mutateBoard，锁内重读——交接档生成期间面板可能刚改过板。
  if (result.path && flags.as) {
    await mutateBoard(boardPath, (fresh) => {
      fresh.relayPending = { seenAt: new Date().toISOString(), sourceSession: flags.as }
      return {}
    })
  }
  if (!result.ok && result.path) {
    const [m, r] = [result.reason, result.relayId]
    console.log('交接档 → ' + result.path + '（已写档，但缺下一步，未触发开新会话；relay ' + r + '；reason ' + m + '）')
  } else if (result.ok && result.path) {
    console.log('交接档 → ' + result.path + '（relay ' + result.relayId + '）')
  } else {
    console.log('交接被拒：' + result.reason)
  }
  // 被拒就得让调用方拿到非 0 退出码，别把失败报成成功。
  // 用 process.exitCode 而不是 process.exit：Windows 上 exit 撞 libuv 会崩（同 dispatch 那段）。
  if (!result.ok) process.exitCode = 1
  return
}

async function cmdLog({ rest, projectPath }) {
  console.log(await appendLog(rest.join(' '), projectPath))
  return
}

async function cmdToken({ wsRoot }) {
  // 生成本地 dispatch 用的 token（没有就生成，有就只打印）。
  // 服务端 /butler/local/dispatch 拿它当唯一凭据，别提交进 git。
  // token 按目标工作区存：--ws 时写到那个工区，否则写本工区。
  const tokenFile = tokenPathIn(wsRoot)
  let token = readToken(wsRoot)
  if (!token) {
    token = randomBytes(24).toString('hex')
    writeFileSync(tokenFile, token, { mode: 0o600 })
    console.log('已生成 token 并写入 ' + tokenFile)
  } else {
    console.log('token 已存在：' + tokenFile)
  }
  console.log(token)
  return
}

async function cmdDispatch({ rest, flags, wsRoot }) {
  // 派卡：让宿主建一个真实会话并把这卡的任务发过去（不是子代理）。
  // 走 /butler/local/dispatch，不是 /butler/api/dispatch——后者有 fence，CLI 过不去。
  const cardId = rest[0]
  if (!cardId) {
    console.error('用法: butler-cli.mjs dispatch <cardId> [--port <端口>] [--ws <工作区路径>] [--permission <权限档>] [--preset <预设id>] [--model <provider/model>]')
    // 只设 exitCode 不调 process.exit：Windows 上 exit 撞 libuv 会崩（-1073740791）。
    process.exitCode = 2
    return
  }
  // 临时的权限档（这张卡派这一次用，不写回 board.json）。
  // 校验在发请求之前：非法值直接退 1 并点名三个合法值——静默发出去等于
  // 让人以为权限设上了，实际走的是宿主默认档。不给 --permission 就一个字段都不带，
  // 行为跟以前完全一样（宿主退回卡上的 permission 或默认档）。
  const body = { cardId }
  if (flags.permission !== undefined) {
    const raw = typeof flags.permission === 'string' ? flags.permission.trim() : ''
    if (!raw) {
      console.error('--permission 要给值。合法值只有三个：' + PERMISSION_PRESETS.join(' / '))
      process.exitCode = 1
      return
    }
    if (!PERMISSION_PRESETS.includes(raw)) {
      console.error('--permission 的值不合法：' + raw + '。合法值只有三个：' + PERMISSION_PRESETS.join(' / '))
      process.exitCode = 1
      return
    }
    body.permission = raw
  }
  // 临时的 agent 预设（CLI --preset）：跟 --permission 一个规矩，优先于卡上的、
  // 不写回卡。合法清单在宿主手里，这里**只查有没有给值**——把清单一字不差抄进
  // CLI 就等于「宿主加了预设，CLI 得跟着改一版」，而 CLI 那份还是逐字同步的副本。
  // 值写错了由宿主在建会话之前拦下，报错里带可用清单。
  if (flags.preset !== undefined) {
    const rawPreset = typeof flags.preset === 'string' ? flags.preset.trim() : ''
    if (!rawPreset) {
      console.error('--preset 要给值（某个预设 id，比如 standard / ptc / minimal）')
      process.exitCode = 1
      return
    }
    body.agentPreset = rawPreset
  }
  // 临时的模型（CLI --model provider/model）：只对这一次派卡生效，**不写回卡**。
  //
  // 为什么只查「有个斜杠、两头都不空」而**不查清单**：可用模型清单在宿主手里
  // （ctx.llm.listProviders / listModels），把清单一字不差抄进 CLI 就等于
  // 「宿主装个 provider，CLI 得跟着改一版」，而 CLI 那份还是逐字同步的副本。
  // 真正在不在清单里由插件在**建会话之前**拦（那边拿得到清单），报错里带可用清单。
  // 这里只挡明显写错的形状，省一趟网络请求。
  if (flags.model !== undefined) {
    const rawModel = typeof flags.model === 'string' ? flags.model.trim() : ''
    if (!rawModel) {
      console.error('--model 要给值，写法是 provider/model，例如 buddy/glm-5.4')
      process.exitCode = 1
      return
    }
    const cut = rawModel.indexOf('/')
    if (cut <= 0 || cut === rawModel.length - 1) {
      console.error('--model 的写法不对：' + rawModel + '。应该是 provider/model，例如 buddy/glm-5.4')
      process.exitCode = 1
      return
    }
    body.model = rawModel
  }
  const r = await postLocal('dispatch', body, flags)
  if (r.ok) {
    // 把目标工作区一起打出来（2026-11 加）。理由：这张卡派到哪个工作区去干活，
    // 决定它拿到的是哪块板、哪份代码——用 --ws 时读者很容易以为还是本工区。
    // 优先用宿主写进卡上的 card.workspaceCwd（那是真正建会话用的 cwd），
    // 拿不到就退回 CLI 自己算出来的目标工作区——两者本来就该是同一个值。
    const target = r.data?.workspaceCwd || wsRoot
    console.log(`已派卡 ${cardId} → 会话 ${r.data.sessionId}`)
    console.log(`  工作区：${target}`)
    // 预设回执：这次真用了哪个预设（空 = 没指定，宿主用它配置的默认预设）。
    // 打出来是为了「派完当场能核对」——不显示的话，预设没生效只能靠翻会话才知道。
    const presetBack = r.data?.agentPreset
    if (presetBack) console.log(`  预设：${presetBack}`)
    // 宿主没有 agentPresets 服务时插件不拦派卡，但要说一句，免得以为预设生效了。
    if (r.data?.agentPresetNote) console.log(`  预设没生效：${r.data.agentPresetNote}`)
    // 模型回执：这次真换成了哪个模型（空 = 没指定，工人跑的是宿主默认模型）。
    // 跟预设回执一个道理——不显示的话，「--model 生没生效」只能靠翻会话才知道。
    const modelBack = r.data?.model
    if (modelBack) console.log(`  模型：${modelBack}（派完已把全局默认模型还原）`)
    if (r.data?.modelNote) console.log(`  模型没指定上：${r.data.modelNote}`)
  } else {
    console.error('派卡失败：' + (r.error || r.data?.error || r.status))
    process.exitCode = 1
  }
  return
}

async function cmdSay({ rest, flags }) {
  // 给已经派出去的会话补一句话（t42）。派出去的是**真实会话**，不是子代理——
  // send_message 到不了它；改卡的 note 又要等它下次读卡。这条命令直接把话递进去。
  //
  // 用法一：say <卡id> <文本>        → 通过卡反查 sessionId
  // 用法二：say --session <会话id> <文本> → 直接指定会话（卡可能已经不在了）
  // 用法三：say <卡id> --file 路径     → 文本从文件读（长中文别走命令行，会 GBK 炸）
  //
  // 默认 mode=steer（插到下一步边界，当前这一步跑完就带上），要排队加 --queue。
  const sessionFlag = flags.session && flags.session !== true ? String(flags.session) : ''
  const target = rest[0] ?? ''
  const cardId = sessionFlag ? '' : target
  if (!sessionFlag && !cardId) {
    console.error('用法: butler-cli.mjs say <卡id> <文本> [--queue] [--port N] [--ws 路径]')
    console.error('  或: butler-cli.mjs say --session <会话id> <文本>')
    console.error('  长文本用 --file <文件路径>（Windows 命令行长中文会 GBK 炸）')
    process.exitCode = 2
    return
  }
  const textRest = sessionFlag ? rest : rest.slice(1)
  const picked = resolveSayText(textRest, flags)
  if (!picked.ok) {
    console.error(picked.error)
    process.exitCode = 2
    return
  }
  if (!picked.text) {
    console.error('文本不能空：说清楚要它干什么')
    process.exitCode = 2
    return
  }
  const body = { text: picked.text }
  if (sessionFlag) body.sessionId = sessionFlag
  else body.cardId = cardId
  if (flags.queue) body.mode = 'queue'
  const r = await postLocal('say', body, flags)
  if (r.ok) {
    const to = sessionFlag ? shortSessionId(sessionFlag) : cardId
    console.log(`已发给会话 ${to}（${r.data.mode === 'queue' ? '排队，这轮跑完才看' : '插话，下一步就看'}）`)
  } else {
    console.error('发消息失败：' + (r.error || r.data?.error || r.status))
    process.exitCode = 1
  }
  return
}

async function cmdReminder({ rest, flags }) {
  // 管家会话名下的提醒（c104）：list / set / rm。
  //
  // 为什么 CLI 也得有：提醒是结算轮自动建的，出事时（间隔太密、想临时关掉）
  // 只让人开浏览器点面板，等于「这条功能只对开着页面的人可用」。
  //
  // 走 /butler/local/reminders（localGate），不是 /butler/api/reminders——
  // 后者过 connection fence，CLI 手里没有浏览器登录态，裸打只会 403。
  // 服务端把 list 也做成 POST + { action:'list' }，这里就统一一个 postLocal。
  const sub = String(rest[0] ?? '').trim()
  if (!sub || sub === 'list') {
    const r = await postLocal('reminders', { action: 'list' }, flags)
    if (!r.ok) {
      console.error('列提醒失败：' + (r.error || r.data?.error || r.status))
      process.exitCode = 1
      return
    }
    if (r.data?.available === false) {
      console.log('这台宿主没有提醒服务，所以没有提醒可列（插件照常能用）。')
      return
    }
    const list = Array.isArray(r.data?.reminders) ? r.data.reminders : []
    if (r.data?.why) console.log(r.data.why)
    if (!list.length) {
      console.log('管家会话名下没有提醒。（有卡在做时，结算轮会自己建一条巡卡提醒）')
      return
    }
    console.log('管家会话名下的提醒（' + list.length + ' 条）：')
    for (const item of list) {
      const every = item.everySeconds ? formatEvery(item.everySeconds) : '一次性'
      const next = item.nextAt ? String(item.nextAt).replace('T', ' ').slice(0, 16) : '未定'
      const owner = item.cardId
        ? ' → ' + item.cardId + (item.cardTitle ? ' ' + item.cardTitle : '')
        : item.patrol ? '（巡卡，但认不出是哪张卡）' : ''
      console.log('  ' + item.id + '  ' + item.title + owner)
      console.log('    间隔 ' + every + '，下次 ' + next)
    }
    console.log('')
    console.log('改间隔：node ' + CLI_PATH + ' reminder set <提醒id> <间隔，如 30m / 900s>')
    console.log('删掉：  node ' + CLI_PATH + ' reminder rm <提醒id>')
    return
  }
  if (sub === 'set' || sub === 'update') {
    const id = String(rest[1] ?? '').trim()
    const raw = String(rest[2] ?? '').trim()
    if (!id || !raw) {
      console.error('用法: butler-cli.mjs reminder set <提醒id> <间隔，如 30m / 900s>')
      process.exitCode = 2
      return
    }
    const seconds = parseEvery(raw)
    if (!seconds) {
      console.error('间隔看不懂：' + raw + '。给整数秒（900s）或分钟/小时（30m / 2h），下限 60 秒。')
      process.exitCode = 1
      return
    }
    // 宿主 every 的下限是 60 秒，服务端也会拦一道。这里先说清楚，
    // 省得发一趟请求拿一句机器码回来。
    if (seconds < 60) {
      console.error('间隔不能小于 60 秒（宿主的 every 下限，再短会被拒）。')
      process.exitCode = 1
      return
    }
    const r = await postLocal('reminders', { action: 'update', id, everySeconds: seconds }, flags)
    if (r.ok) {
      const back = r.data?.reminder
      console.log(id + ' 间隔已改成 ' + formatEvery(seconds) + (back?.title ? '（' + back.title + '）' : ''))
    } else {
      console.error('改提醒失败：' + (r.error || r.data?.error || r.status))
      process.exitCode = 1
    }
    return
  }
  if (sub === 'rm' || sub === 'delete' || sub === 'del') {
    const id = String(rest[1] ?? '').trim()
    if (!id) {
      console.error('用法: butler-cli.mjs reminder rm <提醒id>')
      process.exitCode = 2
      return
    }
    const r = await postLocal('reminders', { action: 'delete', id }, flags)
    if (r.ok) {
      console.log(id + ' 已删掉。（有卡还在做的话，下一轮结算会再建一条）')
    } else {
      console.error('删提醒失败：' + (r.error || r.data?.error || r.status))
      process.exitCode = 1
    }
    return
  }
  console.error('不认识的动作：' + sub + '。只有 list / set / rm。')
  process.exitCode = 2
  return
}

async function cmdAbort({ rest, flags }) {
  // 叫停一张卡认领的会话（t42）。走 sessionController.cancel，不是 abort。
  // 叫停后会话会写 turn/end（reason.kind=aborted），下一轮结算把卡退回「未开」。
  const sessionFlag = flags.session && flags.session !== true ? String(flags.session) : ''
  const cardId = sessionFlag ? '' : (rest[0] ?? '')
  if (!sessionFlag && !cardId) {
    console.error('用法: butler-cli.mjs abort <卡id> [--port N] [--ws 路径]')
    console.error('  或: butler-cli.mjs abort --session <会话id>')
    process.exitCode = 2
    return
  }
  const body = sessionFlag ? { sessionId: sessionFlag } : { cardId }
  const r = await postLocal('abort', body, flags)
  if (r.ok) {
    console.log(`已叫停会话 ${shortSessionId(r.data.sessionId ?? sessionFlag)}（卡的状态等下一轮结算退回「未开」）`)
  } else {
    console.error('叫停失败：' + (r.error || r.data?.error || r.status))
    process.exitCode = 1
  }
  return
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2))
  const [command, ...rest] = positional
  // --help 在哪个位置都认：不加载 board，直接打用法。
  if (flags.help || command === 'help') {
    console.log(USAGE)
    return
  }
  // 自检（c67）：装错、板找错、token 没初始化，都在这一步就能看出来，
  // 不用等某条命令报一句「读不到板」再猜。它只读不写，任何工区跑都安全。
  if (flags['self-check']) {
    console.log(await selfCheck(flags))
    return
  }
  // 目标工作区：默认是脚本自己所在的那个（老行为），--ws 指向别处。
  // 下面所有跟板/交接档/审计有关的路径都从 wsRoot 算，不再用模块顶部的常量。
  const { root: wsRoot, explicit: wsExplicit } = resolveWorkspaceRoot(flags)
  const boardPath = join(wsRoot, 'board.json')
  // handoff 是数据（跟审计一样跟着插件走）；project.md 是用户的文件，留在工作区。
  const handoffDir = join(dataDirFor(wsRoot), 'handoff')
  const projectPath = join(wsRoot, 'project.md')
  // 打给用户看的一句话，让人知道这次动的是哪块板（不给的话很容易以为动了本工区）。
  // 走 stdout 不走 stderr：PowerShell 会把 stderr 当错误，连带把退出码弄成 1。
  if (wsExplicit) console.log('（目标工作区：' + wsRoot + '）')
  const board = await loadBoard(boardPath)

  switch (command) {
    case 'sync-titles':
      await cmdSyncTitles({ flags, rest, board, boardPath, wsRoot, projectPath, command })
      return
    case 'board':
      await cmdBoard({ flags, rest, board, boardPath, wsRoot, projectPath, command })
      return
    case 'archive':
    case 'unarchive':
      await cmdArchive({ flags, rest, board, boardPath, wsRoot, projectPath, command })
      return
    case 'mainline':
      await cmdMainline({ flags, rest, board, boardPath, wsRoot, projectPath, command })
      return
    case 'butler':
      await cmdButler({ flags, rest, board, boardPath, wsRoot, projectPath, command })
      return
    case 'add':
      await cmdAdd({ flags, rest, board, boardPath, wsRoot, projectPath, command })
      return
    case 'update':
      await cmdUpdate({ flags, rest, board, boardPath, wsRoot, projectPath, command })
      return
    case 'move':
      await cmdMove({ flags, rest, board, boardPath, wsRoot, projectPath, command })
      return
    case 'review':
      await cmdReview({ flags, rest, board, boardPath, wsRoot, projectPath, command })
      return
    case 'claim':
      await cmdClaim({ flags, rest, board, boardPath, wsRoot, projectPath, command })
      return
    case 'unclaim':
      await cmdUnclaim({ flags, rest, board, boardPath, wsRoot, projectPath, command })
      return
    case 'note':
      await cmdNote({ flags, rest, board, boardPath, wsRoot, projectPath, command })
      return
    case 'propose':
      await cmdPropose({ flags, rest, board, boardPath, wsRoot, projectPath, command })
      return
    case 'accept':
      await cmdAccept({ flags, rest, board, boardPath, wsRoot, projectPath, command })
      return
    case 'drop':
      await cmdDrop({ flags, rest, board, boardPath, wsRoot, projectPath, command })
      return
    case 'handoff':
      await cmdHandoff({ flags, rest, board, boardPath, wsRoot, projectPath, command })
      return
    case 'log':
      await cmdLog({ flags, rest, board, boardPath, wsRoot, projectPath, command })
      return
    case 'token':
      await cmdToken({ flags, rest, board, boardPath, wsRoot, projectPath, command })
      return
    case 'dispatch':
      await cmdDispatch({ flags, rest, board, boardPath, wsRoot, projectPath, command })
      return
    case 'say':
      await cmdSay({ flags, rest, board, boardPath, wsRoot, projectPath, command })
      return
    case 'reminder':
      await cmdReminder({ flags, rest, board, boardPath, wsRoot, projectPath, command })
      return
    case 'abort':
      await cmdAbort({ flags, rest, board, boardPath, wsRoot, projectPath, command })
      return
    default:
      console.log(USAGE)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error('出错：' + (error?.message ?? error))
    // 只设 exitCode：process.exit 在 Windows 上撞 libuv 会崩（-1073740791）。
    process.exitCode = 1
  })
}
