// c102 —— writeJsonAtomic 的 rename 重试（「别人正占着 board.json」那条路）。
//
// 为什么单开一套：这是**进程外**的瞬时空窗，不是并发写。withFileLock 管得住两个写者
// 排队，管不住杀软/OneDrive/编辑器/索引服务在那一瞬间开着读句柄。实测 Windows 上先对
// 目标文件开一个读句柄，rename 连抛三次 EPERM —— 会话其实已经跑完了，卡的状态却停在旧值。
//
// 覆盖（卡上的验收项 + 两条顺手的反面）：
//   1. 正常写入：内容与 JSON.parse 回来一致、中文不转义、末尾恰好一个换行、不留 tmp
//   2. 可恢复错误重试：EPERM 两次后成功 → attempts 3；EACCES / EBUSY 各试一次即通
//   3. 不可恢复错误立刻抛：ENOSPC / EXDEV 只试 1 次，且原文件一个字节没动
//   4. 耗尽重试仍失败：6 次尝试、5 次重试，tmp 文件留在磁盘上，目标文件不动
//   5. 延迟序列是导出常量 [20, 40, 80, 160, 320]（冻结，改不动）
//
// 只碰临时目录，绝不碰真实 board.json。
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rename as realRename } from 'node:fs/promises'
import { createReporter } from './_lib/assert.mjs'
import {
  RENAME_RETRY_DELAYS,
  lastRenameAttempt,
  lastRenameFailure,
  setRenameImplForTest,
  writeJsonAtomic,
} from '../src/dsh-butler/index.js'

const { check, finish } = createReporter({ title: 'fs-atomic' })

const root = mkdtempSync(join(tmpdir(), 'butler-fs-atomic-'))
// tmp 名字由实现决定（path + '.tmp-' + pid），这里只管按同一个约定去找它。
const tmpNameOf = (path) => path + '.tmp-' + process.pid
const failWith = (code) => {
  const error = new Error(code + '（测试造出来的假错误）')
  error.code = code
  return error
}
// 读不到就返回 null（反向验证时 tmp 可能压根不存在，别让断言变成崩）。
const readJson = (path) => {
  if (!existsSync(path)) return null
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

// ————————————————————————————————————————————————
// 1. 正常写入
// ————————————————————————————————————————————————
{
  setRenameImplForTest(null)
  const target = join(root, 'normal.json')
  const value = { project: '中文项目', cards: [{ id: 'c1', title: '含中文的标题', status: 'todo' }], empty: [] }
  await writeJsonAtomic(target, value)

  const text = readFileSync(target, 'utf8')
  check('正常写入：JSON.parse 回来跟原值一致', JSON.stringify(readJson(target)) === JSON.stringify(value))
  check('正常写入：中文没被转义成 \\u', text.includes('中文项目') && text.includes('含中文的标题') && !text.includes('\\u4e2d'))
  check('正常写入：末尾恰好一个换行', text.endsWith('\n') && !text.endsWith('\n\n'), JSON.stringify(text.slice(-4)))
  check('正常写入：两个空格缩进', text.includes('\n  "project"'))
  check('正常写入：没留下 tmp 文件', !existsSync(tmpNameOf(target)))
  check('正常写入：lastRenameFailure() 是 null（上次没失败）', lastRenameFailure() === null)
  check('对外签名仍是 (path, value) 两个参数', writeJsonAtomic.length === 2, 'length=' + writeJsonAtomic.length)
}

// ————————————————————————————————————————————————
// 2. 可恢复错误要重试
// ————————————————————————————————————————————————
{
  const target = join(root, 'retry-eprem.json')
  let calls = 0
  setRenameImplForTest(async (from, to) => {
    calls += 1
    if (calls <= 2) throw failWith('EPERM')
    return realRename(from, to)
  })
  await writeJsonAtomic(target, { ok: true })

  const attempt = lastRenameAttempt()
  check('EPERM 两次后成功：文件写进去了', readJson(target)?.ok === true)
  check('EPERM 两次后成功：rename 一共试了 3 次', calls === 3, 'calls=' + calls)
  check('EPERM 两次后成功：attempts === 3 / retries === 2', attempt?.attempts === 3 && attempt?.retries === 2, JSON.stringify(attempt))
  check('EPERM 两次后成功：成功后 lastRenameFailure() 是 null', lastRenameFailure() === null)
  check('EPERM 两次后成功：tmp 已搬走', !existsSync(tmpNameOf(target)))
}

// EACCES / EBUSY 也是「别人占着句柄」，各试一次就该通。
for (const code of ['EACCES', 'EBUSY']) {
  const target = join(root, 'retry-' + code.toLowerCase() + '.json')
  let calls = 0
  setRenameImplForTest(async (from, to) => {
    calls += 1
    if (calls === 1) throw failWith(code)
    return realRename(from, to)
  })
  await writeJsonAtomic(target, { code })
  const attempt = lastRenameAttempt()
  check(code + ' 试一次后成功：写进去了且 attempts === 2', readJson(target)?.code === code && attempt?.attempts === 2, 'calls=' + calls)
}

// ————————————————————————————————————————————————
// 3. 不可恢复的错误立刻抛（重试只会把真问题多掩盖几遍）
// ————————————————————————————————————————————————
for (const code of ['ENOSPC', 'EXDEV']) {
  const target = join(root, 'fatal-' + code.toLowerCase() + '.json')
  writeFileSync(target, '旧内容\n', 'utf8')
  let calls = 0
  setRenameImplForTest(async () => {
    calls += 1
    throw failWith(code)
  })
  let thrown = null
  try {
    await writeJsonAtomic(target, { n: 1 })
  } catch (error) {
    thrown = error
  }
  const failure = lastRenameFailure()
  check(code + '：立刻抛出原错误码', thrown?.code === code)
  check(code + '：rename 只试了 1 次，没等 6 次', calls === 1 && failure?.attempts === 1, 'calls=' + calls + ' attempts=' + failure?.attempts)
  check(code + '：retries 记 0', failure?.retries === 0, 'retries=' + failure?.retries)
  check(code + '：原文件一个字节没动', readFileSync(target, 'utf8') === '旧内容\n')
}

// ————————————————————————————————————————————————
// 4. 重试耗尽：留现场，不自我销毁
// ————————————————————————————————————————————————
{
  const target = join(root, 'exhaust.json')
  writeFileSync(target, '旧内容\n', 'utf8')
  let calls = 0
  setRenameImplForTest(async () => {
    calls += 1
    throw failWith('EPERM')
  })
  const started = Date.now()
  let thrown = null
  try {
    await writeJsonAtomic(target, { n: 2, note: '中文也照样留在 tmp 里' })
  } catch (error) {
    thrown = error
  }
  const elapsed = Date.now() - started
  const failure = lastRenameFailure()

  check('耗尽：仍然抛 EPERM', thrown?.code === 'EPERM')
  check('耗尽：6 次尝试 / 5 次重试', failure?.attempts === 6 && failure?.retries === 5 && calls === 6, JSON.stringify({ calls, failure }))
  check('耗尽：failure 记下 code / from / to', failure?.code === 'EPERM' && failure?.from === tmpNameOf(target) && failure?.to === target, JSON.stringify(failure))
  check('耗尽：tmp 文件留在磁盘上（不自我销毁）', existsSync(tmpNameOf(target)))
  check('耗尽：tmp 里是一份完整可读的 JSON', readJson(tmpNameOf(target))?.n === 2)
  check('耗尽：目标文件没被改动', readFileSync(target, 'utf8') === '旧内容\n')
  check('耗尽：5 段延迟都等过（≥600ms）', elapsed >= 600, 'elapsed=' + elapsed + 'ms')
}

// ————————————————————————————————————————————————
// 5. 延迟序列是常量
// ————————————————————————————————————————————————
{
  const expected = [20, 40, 80, 160, 320]
  check('延迟序列等于 [20, 40, 80, 160, 320]', Array.isArray(RENAME_RETRY_DELAYS)
    && RENAME_RETRY_DELAYS.length === expected.length
    && expected.every((value, index) => RENAME_RETRY_DELAYS[index] === value), JSON.stringify(RENAME_RETRY_DELAYS))
  check('延迟序列冻结，改不动', Object.isFrozen(RENAME_RETRY_DELAYS))
  check('总尝试次数 = 延迟段数 + 1 = 6', RENAME_RETRY_DELAYS.length + 1 === 6)
}

// 收尾：把假 rename 撤掉，删临时目录。
setRenameImplForTest(null)
rmSync(root, { recursive: true, force: true })

finish()
