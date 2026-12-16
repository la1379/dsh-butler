// note 在「审计写不进去」时不能连坐：审计流水只是旁路记录，
// workspace-write 沙箱会把 ~/.dsh/butler/workspaces/... 拦掉（EPERM/ENOTDIR），
// 这时写备注本身仍要成功，且要提示一句「这次审计缺一条」。
//
// 手法跟 test/worker-note.mjs 一样：把 scripts/butler.mjs 拷进临时目录跑子进程，
// 给它一个指向「普通文件」的 DSH_HOME，让审计目录 mkdir 必失败；真 board / 真 ~/.dsh 不碰。
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkRealBoardUnchanged, loadRealBoard } from './_lib/real-board.mjs'

const failures = []
let checks = 0
const check = (label, ok, extra = '') => {
  checks += 1
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + (extra ? '  ' + extra : ''))
  if (!ok) failures.push(label)
}

const REAL_BOARD = loadRealBoard()

const root = mkdtempSync(join(tmpdir(), 'butler-note-audit-fail-'))
const boardPath = join(root, 'board.json')
const FAKE_HOME = join(root, 'dshhome') // 普通文件，不是目录；mkdir 它下面的 audit 必败
const BUTLER = 'session-00000000-0000-0000-0000-00000000aa01'
const OWNER = 'session-00000000-0000-0000-0000-00000000bb01'

const makeBoard = () => ({
  project: '测试项目',
  mainline: '',
  butler: { sessionId: BUTLER, claimedAt: '2026-01-01T00:00:00.000Z' },
  cards: [
    { id: 'c1', title: '卡主自己的活', status: 'doing', sessionId: OWNER },
    { id: 'c2', title: '台账上的活', status: 'todo' },
  ],
  proposals: [],
})
writeFileSync(boardPath, JSON.stringify(makeBoard(), null, 2) + '\n', 'utf8')
writeFileSync(FAKE_HOME, '这只是个占位文件', 'utf8')

mkdirSync(join(root, 'scripts'), { recursive: true })
const scriptPath = join(root, 'scripts', 'butler.mjs')
writeFileSync(scriptPath, readFileSync(new URL('../scripts/butler.mjs', import.meta.url)), 'utf8')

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
      env: { ...process.env, DSH_HOME: FAKE_HOME },
    })
    return {
      status: result.status,
      stdout: readFileSync(outFile, 'utf8'),
      stderr: readFileSync(errFile, 'utf8'),
    }
  } finally {
    closeSync(fo)
    closeSync(fe)
  }
}

const readTmp = () => JSON.parse(readFileSync(boardPath, 'utf8'))
const noteOf = (id) => readTmp().cards.find((c) => c.id === id)?.note

// —— 一、审计写不进去：卡主照样能把备注写进去 ——
const okWrite = runCli('note', 'c1', '沙箱下留一句', '--as', OWNER)
check('审计失败：卡主 note 退出码 0', okWrite.status === 0, 'code=' + okWrite.status)
check('审计失败：备注真的落盘', noteOf('c1') === '沙箱下留一句', String(noteOf('c1')))
check('审计失败：stdout 有「备注已替换」', okWrite.stdout.includes('备注已替换'), okWrite.stdout.trim())
check('审计失败：提示了审计缺一条，不是静默', okWrite.stdout.includes('审计流水写不进去'), okWrite.stdout.trim())
check('审计失败：报错里带原始错误码', /ENOTDIR|EPERM|EACCES/.test(okWrite.stdout), okWrite.stdout.trim())

// —— 二、管家写台账卡：同样不能被审计拖住 ——
const butlerWrite = runCli('note', 'c2', '管家留一句', '--as', BUTLER)
check('审计失败：管家 note 退出码 0', butlerWrite.status === 0, 'code=' + butlerWrite.status)
check('审计失败：管家备注落盘', noteOf('c2') === '管家留一句', String(noteOf('c2')))

// —— 三、被闸拒的，仍然退出码 1（审计失败不能把拒绝吞成成功） ——
const rejected = runCli('note', 'c1', '路人来插一脚', '--as', 'session-00000000-0000-0000-0000-00000000cc01')
check('审计失败：路人被拒退出码 1', rejected.status === 1, 'code=' + rejected.status)
check('审计失败：被拒后备注没动', noteOf('c1') === '沙箱下留一句', String(noteOf('c1')))

// —— 四、真 board 一个字节没动 ——
checkRealBoardUnchanged(REAL_BOARD, check)

rmSync(root, { recursive: true, force: true })

console.log(failures.length
  ? `\n${failures.length} / ${checks} 项失败`
  : `\n全绿（${checks} 项）`)
process.exitCode = failures.length ? 1 : 0
