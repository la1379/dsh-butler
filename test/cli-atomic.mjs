// c118 之后补：CLI 侧原子写的 rename 重试（2026-12-13 CI 上真红过）。
//
// 为什么单开一套：宿主那条路径（index.js 的 writeJsonAtomic）从 c102 起就有重试，
// test/fs-atomic.mjs 也守着；但 CLI 自己的 saveBoard / mutateBoard 一次重试都没有。
// 2026-12-13 的 CI（run 49105557330，提交 32eb6da）上 6 个进程并发 `add` 撞出：
//   EPERM: operation not permitted, rename '...\cli\board.json.tmp-4964' -> '...\cli\board.json'
// 一条命令整条失败，那张卡静默丢掉（5/6、cards=5/6）。
//
// 覆盖：
//   1. 正常写入：内容对、末尾一个换行、不留 tmp、lastCliRename().code 是 null
//   2. saveBoard 遇到 EPERM 两次后成功：rename 试 3 次，板子内容真的落盘
//   3. mutateBoard 遇到 EPERM 两次后成功：同上，且改动能读到
//   4. 不可恢复的码（ENOSPC）立刻抛，只试 1 次，原文件不动
//   5. 耗尽重试：6 次尝试 / 5 次重试，tmp 留现场，目标文件不动
//   6. 两份 CLI 内容一致（这条是 cli-portable 的复述，但这里失败时更靠近原因）
//
// 只碰临时目录，绝不碰真实 board.json。
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { rename as realRename } from 'node:fs/promises'
import { createReporter } from './_lib/assert.mjs'
import {
  lastCliRename,
  loadBoard,
  mutateBoard,
  saveBoard,
  setRenameImplForCliTest,
} from '../scripts/butler.mjs'

const { check, finish } = createReporter({ title: 'cli-atomic' })

const here = dirname(fileURLToPath(import.meta.url))
const root = mkdtempSync(join(tmpdir(), 'butler-cli-atomic-'))
const tmpNameOf = (path) => path + '.tmp-' + process.pid
const failWith = (code) => {
  const error = new Error(code + '（测试造出来的假错误）')
  error.code = code
  return error
}
const readJson = (path) => {
  if (!existsSync(path)) return null
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}
const baseBoard = () => ({ project: '临时板', cards: [{ id: 'c1', title: '原本就有的卡', status: 'todo' }] })

// ————————————————————————————————————————————————
// 1. 正常写入
// ————————————————————————————————————————————————
{
  setRenameImplForCliTest(null)
  const path = join(root, 'normal', 'board.json')
  const board = baseBoard()
  await saveBoard(board, path)

  const text = readFileSync(path, 'utf8')
  check('正常写入：JSON.parse 回来跟原值一致（除 updated 外）', JSON.stringify(readJson(path)?.cards) === JSON.stringify(board.cards))
  check('正常写入：末尾恰好一个换行', text.endsWith('\n') && !text.endsWith('\n\n'), JSON.stringify(text.slice(-4)))
  check('正常写入：中文没被转义成 \\u', text.includes('原本就有的卡') && !text.includes('\\u'))
  check('正常写入：没留下 tmp 文件', !existsSync(tmpNameOf(path)))
  const record = lastCliRename()
  check('正常写入：lastCliRename() 记 attempts=1 / code=null', record?.attempts === 1 && record?.code === null, JSON.stringify(record))
}

// ————————————————————————————————————————————————
// 2. saveBoard：EPERM 两次后成功
// ————————————————————————————————————————————————
{
  const path = join(root, 'saveboard-eprem', 'board.json')
  const board = baseBoard()
  let calls = 0
  setRenameImplForCliTest(async (from, to) => {
    calls += 1
    if (calls <= 2) throw failWith('EPERM')
    return realRename(from, to)
  })
  await saveBoard(board, path)

  const record = lastCliRename()
  check('saveBoard：EPERM 两次后还是把板子写进去了', readJson(path)?.cards?.[0]?.id === 'c1')
  check('saveBoard：rename 一共试了 3 次（不重试的话这里就是 1）', calls === 3, 'calls=' + calls)
  check('saveBoard：attempts === 3 / retries === 2', record?.attempts === 3 && record?.retries === 2, JSON.stringify(record))
  check('saveBoard：成功后 code 清成 null', record?.code === null)
  check('saveBoard：tmp 已搬走', !existsSync(tmpNameOf(path)))
}

// ————————————————————————————————————————————————
// 3. mutateBoard：EPERM 两次后成功，改动真的落盘
// ————————————————————————————————————————————————
{
  const path = join(root, 'mutate-eprem', 'board.json')
  setRenameImplForCliTest(null)
  await saveBoard(baseBoard(), path)

  let calls = 0
  setRenameImplForCliTest(async (from, to) => {
    calls += 1
    if (calls <= 2) throw failWith('EPERM')
    return realRename(from, to)
  })
  const result = await mutateBoard(path, (board) => {
    board.cards.push({ id: 'c9', title: '并发时加的那张', status: 'todo' })
    return { result: 'added' }
  })

  const after = await loadBoard(path)
  check('mutateBoard：返回 fn 的 result', result === 'added', String(result))
  check('mutateBoard：EPERM 两次后卡还是加进去了', after.cards.some((card) => card.id === 'c9'), JSON.stringify(after.cards.map((card) => card.id)))
  check('mutateBoard：两张卡都在（一张没丢）', after.cards.length === 2, 'cards=' + after.cards.length)
  check('mutateBoard：rename 试了 3 次', calls === 3, 'calls=' + calls)
  check('mutateBoard：tmp 已搬走', !existsSync(tmpNameOf(path)))
}

// ————————————————————————————————————————————————
// 4. 不可恢复的错误立刻抛
// ————————————————————————————————————————————————
{
  const path = join(root, 'fatal', 'board.json')
  setRenameImplForCliTest(null)
  await saveBoard(baseBoard(), path)
  const before = readFileSync(path, 'utf8')

  let calls = 0
  setRenameImplForCliTest(async () => {
    calls += 1
    throw failWith('ENOSPC')
  })
  let thrown = null
  try {
    await saveBoard(baseBoard(), path)
  } catch (error) {
    thrown = error
  }
  check('ENOSPC：立刻抛出原错误码', thrown?.code === 'ENOSPC', String(thrown?.code))
  check('ENOSPC：rename 只试了 1 次，没等 6 次', calls === 1, 'calls=' + calls)
  check('ENOSPC：原板子一个字节没动', readFileSync(path, 'utf8') === before)
}

// ————————————————————————————————————————————————
// 5. 重试耗尽：留现场，不自我销毁
// ————————————————————————————————————————————————
{
  const path = join(root, 'exhaust', 'board.json')
  setRenameImplForCliTest(null)
  await saveBoard(baseBoard(), path)
  const before = readFileSync(path, 'utf8')

  let calls = 0
  setRenameImplForCliTest(async () => {
    calls += 1
    throw failWith('EPERM')
  })
  const started = Date.now()
  let thrown = null
  try {
    await saveBoard({ ...baseBoard(), cards: [] }, path)
  } catch (error) {
    thrown = error
  }
  const elapsed = Date.now() - started
  const record = lastCliRename()

  check('耗尽：仍然抛 EPERM', thrown?.code === 'EPERM')
  check('耗尽：6 次尝试 / 5 次重试', record?.attempts === 6 && record?.retries === 5 && calls === 6, JSON.stringify({ calls, record }))
  check('耗尽：tmp 文件留在磁盘上（不自我销毁）', existsSync(tmpNameOf(path)))
  check('耗尽：tmp 里是一份完整可读的 JSON', readJson(tmpNameOf(path))?.cards?.length === 0)
  check('耗尽：目标文件没被改动', readFileSync(path, 'utf8') === before)
  check('耗尽：5 段延迟都等过（≥600ms）', elapsed >= 600, 'elapsed=' + elapsed + 'ms')
}

// ————————————————————————————————————————————————
// 6. 两份 CLI 逐字节一致
// ————————————————————————————————————————————————
{
  const a = readFileSync(join(here, '..', 'scripts', 'butler.mjs'))
  const b = readFileSync(join(here, '..', 'src', 'dsh-butler', 'butler-cli.mjs'))
  check('两份 CLI 逐字节一致', a.equals(b), a.length + ' vs ' + b.length)
}

setRenameImplForCliTest(null)
rmSync(root, { recursive: true, force: true })

finish()
