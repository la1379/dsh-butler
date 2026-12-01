// 验收闸的离线测试：只在临时目录造 board，绝不碰真实 board.json。
// 验两件事：库里 setCardStatus 拦住「带会话的卡自己结账」，CLI move 真退出非 0。
import { createHash } from 'node:crypto'
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addCard, boardSummary, loadBoard, saveBoard, setCardStatus } from '../scripts/butler.mjs'

const failures = []
const check = (label, ok, extra = '') => {
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + (extra ? '  ' + extra : ''))
  if (!ok) failures.push(label)
}

// —— 真实 board 的指纹：跑完再比一次，证明没被写 ——
const REAL_BOARD = new URL('../board.json', import.meta.url)
const realHash = createHash('sha256').update(readFileSync(REAL_BOARD)).digest('hex')

const root = mkdtempSync(join(tmpdir(), 'butler-review-'))
const boardPath = join(root, 'board.json')
const makeBoard = () => ({
  project: '测试项目',
  mainline: '',
  butler: { sessionId: '', claimedAt: '' },
  cards: [
    // 派出去的活：带 sessionId
    { id: 'c1', title: '派出去的活', status: 'doing', sessionId: 'session-aaaa' },
    // 台账卡：没有 sessionId，随便结账
    { id: 'c2', title: '台账上的活', status: 'doing' },
  ],
  proposals: [],
})
writeFileSync(boardPath, JSON.stringify(makeBoard(), null, 2) + '\n', 'utf8')

// —— 1. STATUS 集合接受 review ——
const board = await loadBoard(boardPath)
const added = addCard(board, { title: '新卡', status: 'review' })
check('addCard 接受 review', added.status === 'review', added.status)
check('addCard 乱传状态抛错', (() => {
  try { addCard(board, { title: '怪的', status: 'nope' }); return false } catch { return true }
})())

// —— 2. 带 sessionId 的卡 move done 被拒（文案要点到「面板」）——
let doneErr = null
try {
  setCardStatus(board, 'c1', 'done')
} catch (error) {
  doneErr = error
}
check('带会话卡 move done 抛错', doneErr !== null)
check('错误文案含「面板」', String(doneErr?.message ?? '').includes('面板'), doneErr?.message ?? '')
check('错误文案点名卡号', String(doneErr?.message ?? '').includes('c1'), doneErr?.message ?? '')
check('被拒后状态没被改动', board.cards.find((c) => c.id === 'c1').status === 'doing', board.cards.find((c) => c.id === 'c1').status)

// —— 3. 带 sessionId 的卡 move review 成功 ——
const reviewed = setCardStatus(board, 'c1', 'review')
check('带会话卡 move review 成功', reviewed.status === 'review', reviewed.status)

// —— 4. 不带 sessionId 的卡 move done 成功 ——
const closed = setCardStatus(board, 'c2', 'done')
check('台账卡 move done 成功', closed.status === 'done', closed.status)

// —— 5. 乱传状态仍抛错 ——
check('move 乱传状态抛错', (() => {
  try { setCardStatus(board, 'c2', 'reviewing'); return false } catch { return true }
})())
check('没有这张卡也抛错', (() => {
  try { setCardStatus(board, 'c9', 'done'); return false } catch { return true }
})())

// 面板/摘要能认这个新状态
check('看板摘要显示「待验收」', boardSummary(board).includes('待验收'))
check('看板摘要把 review 卡标出来', boardSummary(board).includes('[待验收] 派出去的活'))

// —— 6. CLI move 照常把错误抛出去：进程 exit code 非 0 ——
// 把脚本拷到临时目录，ROOT 就跟着变成临时目录，读的是临时 board。
mkdirSync(join(root, 'scripts'), { recursive: true })
const scriptPath = join(root, 'scripts', 'butler.mjs')
writeFileSync(scriptPath, readFileSync(new URL('../scripts/butler.mjs', import.meta.url)), 'utf8')
writeFileSync(boardPath, JSON.stringify(makeBoard(), null, 2) + '\n', 'utf8')

// 子进程的 stdout/stderr 走临时文件而不是管道：Windows 沙箱禁管道 stdio（EPERM），
// 文件句柄这条路通，exit code 也照样能拿到。
let runSeq = 0
const runCli = (...args) => {
  runSeq += 1
  const outFile = join(root, 'cli-' + runSeq + '.out')
  const errFile = join(root, 'cli-' + runSeq + '.err')
  const fo = openSync(outFile, 'w')
  const fe = openSync(errFile, 'w')
  try {
    const result = spawnSync(process.execPath, [scriptPath, ...args], {
      cwd: root,
      stdio: ['ignore', fo, fe],
    })
    return {
      status: result.status,
      signal: result.signal,
      stdout: readFileSync(outFile, 'utf8'),
      stderr: readFileSync(errFile, 'utf8'),
    }
  } finally {
    closeSync(fo)
    closeSync(fe)
  }
}

const blockedMove = runCli('move', 'c1', 'done')
check('CLI move c1 done 退出码非 0', blockedMove.status !== 0, 'code=' + blockedMove.status)
check('CLI 错误打到 stderr 且含「面板」', String(blockedMove.stderr).includes('面板'), String(blockedMove.stderr).trim().split('\n').pop())
check('CLI 被拒时 board 没被写', JSON.parse(readFileSync(boardPath, 'utf8')).cards[0].status === 'doing')

const okReview = runCli('move', 'c1', 'review')
check('CLI move c1 review 退出码 0', okReview.status === 0, 'code=' + okReview.status)
check('CLI move c1 review 落盘', JSON.parse(readFileSync(boardPath, 'utf8')).cards[0].status === 'review')

const okLedger = runCli('move', 'c2', 'done')
check('CLI 台账卡 move done 退出码 0', okLedger.status === 0, 'code=' + okLedger.status)
check('CLI 台账卡 move done 落盘', JSON.parse(readFileSync(boardPath, 'utf8')).cards[1].status === 'done')

const badStatus = runCli('move', 'c1', 'nope')
check('CLI move 乱传状态退出码非 0', badStatus.status !== 0, 'code=' + badStatus.status)

// usage 里带 review
const usage = runCli('--help').stdout
check('usage 列出 review', usage.includes('status: todo | doing | review | done | blocked'), '')
check('usage 说明 move done 会被拒', usage.includes('带会话的卡 move done 会被拒'))

// —— 7. 收尾：真实 board 一个字节没动 ——
const realAfter = createHash('sha256').update(readFileSync(REAL_BOARD)).digest('hex')
check('真实 board.json 没被改', realAfter === realHash)

rmSync(root, { recursive: true, force: true })

console.log(failures.length ? `\n${failures.length} 项失败` : '\n全绿')
process.exit(failures.length ? 1 : 0)
