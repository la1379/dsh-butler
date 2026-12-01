// 工人自留备注的离线测试：卡主能写自己那张卡，别人写不了，管家照旧通吃。
//
// 手法跟 test/review-gate.mjs 一样：把 scripts/butler.mjs 拷进临时目录，
// 模块常量 ROOT / AUDIT_DIR 就跟着指向临时目录，真 board.json / audit/ 一个字节都不碰。
// 全程只跑子进程 CLI（闸门和退出码本来就是调用方看到的东西，纯函数测不出来）。
import { createHash } from 'node:crypto'
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveDataDir } from '../src/dsh-butler/data-dir.js'

const failures = []
let checks = 0
const check = (label, ok, extra = '') => {
  checks += 1
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + (extra ? '  ' + extra : ''))
  if (!ok) failures.push(label)
}

// —— 真实 board / 当月审计的指纹：跑完再比一次，证明没被写 ——
const REAL_BOARD = new URL('../board.json', import.meta.url)
const realBoardHash = createHash('sha256').update(readFileSync(REAL_BOARD)).digest('hex')

const root = mkdtempSync(join(tmpdir(), 'butler-worker-note-'))
const boardPath = join(root, 'board.json')
// c49 之后 audit 落在「数据目录」：$DSH_HOME/butler/workspaces/<编码>/audit。
// 给真子进程一个临时 DSH_HOME（子进程继承 process.env），真实的 ~/.dsh 一个字节不碰。
const FAKE_HOME = join(root, 'dshhome')
process.env.DSH_HOME = FAKE_HOME
const auditDir = join(resolveDataDir(root), 'audit')
const YM = new Date().toISOString().slice(0, 7)
const auditPath = join(auditDir, YM + '.jsonl')

const BUTLER = 'session-00000000-0000-0000-0000-00000000aa01'
const OWNER_A = 'session-00000000-0000-0000-0000-00000000bb01'
const OWNER_B = 'session-00000000-0000-0000-0000-00000000bb02'
const STRANGER = 'session-00000000-0000-0000-0000-00000000cc01'

const makeBoard = () => ({
  project: '测试项目',
  mainline: 'M-工人备注',
  butler: { sessionId: BUTLER, claimedAt: '2026-01-01T00:00:00.000Z' },
  cards: [
    // 派出去的活，卡主 OWNER_A
    { id: 'c1', title: '工人的活 A', status: 'doing', sessionId: OWNER_A },
    // 派出去的活，卡主 OWNER_B
    { id: 'c2', title: '工人的活 B', status: 'doing', sessionId: OWNER_B },
    // 台账卡：没有 sessionId，谁都不是它的卡主
    { id: 'c3', title: '台账上的活', status: 'todo' },
  ],
  proposals: [],
})

const writeBoard = () => writeFileSync(boardPath, JSON.stringify(makeBoard(), null, 2) + '\n', 'utf8')
writeBoard()
mkdirSync(auditDir, { recursive: true })

// 脚本拷进临时根：ROOT 跟着变成临时根，读的是临时 board，写的是临时 audit。
mkdirSync(join(root, 'scripts'), { recursive: true })
const scriptPath = join(root, 'scripts', 'butler.mjs')
writeFileSync(scriptPath, readFileSync(new URL('../scripts/butler.mjs', import.meta.url)), 'utf8')

// 子进程 stdio 走临时文件而不是管道：Windows 沙箱禁管道 stdio（EPERM）。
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

const readTmp = () => JSON.parse(readFileSync(boardPath, 'utf8'))
const cardOf = (id) => readTmp().cards.find((c) => c.id === id)
const noteOf = (id) => cardOf(id)?.note

// 只看本次 runCli 新写进来的审计行：按行数切片，不靠时间戳猜。
let auditSeen = 0
const newAudit = () => {
  if (!auditPath || !readFileSync(auditPath, 'utf8').length) return []
  const lines = readFileSync(auditPath, 'utf8').split('\n').filter(Boolean)
  const fresh = lines.slice(auditSeen).map((line) => JSON.parse(line))
  auditSeen = lines.length
  return fresh
}
// 审计文件可能还不存在（一条都没写过）
try { readFileSync(auditPath, 'utf8') } catch { writeFileSync(auditPath, '', 'utf8') }

// ——————— 一、卡主写自己那张：放行 ———————
const ownerWrite = runCli('note', 'c1', '干到验收第 3 条，卡在 profile 哈希比对', '--as', OWNER_A)
check('卡主写自己那张 → 退出码 0', ownerWrite.status === 0, 'code=' + ownerWrite.status)
check('卡主写自己那张 → 备注落盘', noteOf('c1') === '干到验收第 3 条，卡在 profile 哈希比对', String(noteOf('c1')))
check('卡主写自己那张 → 打出「备注已替换」（默认整段替换，源仓库口径）', String(ownerWrite.stdout).includes('备注已替换'), String(ownerWrite.stdout).trim())
const ownerAudit = newAudit()
check('卡主写自己那张 → 记了 audit', ownerAudit.length === 1, 'rows=' + ownerAudit.length)
check('卡主写自己那张 → audit ok=true', ownerAudit[0]?.ok === true, String(ownerAudit[0]?.ok))
check('卡主写自己那张 → audit reason=card-owner', ownerAudit[0]?.reason === 'card-owner', String(ownerAudit[0]?.reason))

// ——————— 二、卡主写别人那张：拒 ———————
const crossWrite = runCli('note', 'c2', '我不该写到这里', '--as', OWNER_A)
check('卡主写别人那张 → 退出码 1', crossWrite.status === 1, 'code=' + crossWrite.status)
check('卡主写别人那张 → 别人卡上没字', noteOf('c2') === undefined, String(noteOf('c2')))
const crossAudit = newAudit()
check('卡主写别人那张 → audit ok=false', crossAudit[0]?.ok === false, String(crossAudit[0]?.ok))
check('卡主写别人那张 → audit reason=not_butler', crossAudit[0]?.reason === 'not_butler', String(crossAudit[0]?.reason))

// ——————— 三、管家照旧能写所有卡 ———————
const butlerWrite = runCli('note', 'c2', '管家留一句：这张卡我改过口径', '--as', BUTLER)
check('管家写 c2 → 退出码 0', butlerWrite.status === 0, 'code=' + butlerWrite.status)
check('管家写 c2 → 备注落盘', noteOf('c2') === '管家留一句：这张卡我改过口径', String(noteOf('c2')))
const butlerAudit = newAudit()
check('管家写 → audit ok=true', butlerAudit[0]?.ok === true, String(butlerAudit[0]?.ok))
check('管家写 → audit reason=butler', butlerAudit[0]?.reason === 'butler', String(butlerAudit[0]?.reason))

// 管家写「没有 sessionId 的台账卡」也得通：旧行为不许退化。
const butlerLedger = runCli('note', 'c3', '台账卡上写一句', '--as', BUTLER)
check('管家写台账卡 → 退出码 0', butlerLedger.status === 0, 'code=' + butlerLedger.status)
check('管家写台账卡 → 备注落盘', noteOf('c3') === '台账卡上写一句', String(noteOf('c3')))
// 把这条的审计行取走，免得下一步切片里混进来。
newAudit()

// ——————— 四、既不是卡主也不是管家：拒，退出码 1 ———————
const strangerWrite = runCli('note', 'c1', '路人甲来插一脚', '--as', STRANGER)
check('路人写 c1 → 退出码 1', strangerWrite.status === 1, 'code=' + strangerWrite.status)
check('路人写 c1 → 卡主原来的备注没被冲掉', noteOf('c1') === '干到验收第 3 条，卡在 profile 哈希比对', String(noteOf('c1')))
const strangerAudit = newAudit()
check('路人写 → audit ok=false', strangerAudit[0]?.ok === false, String(strangerAudit[0]?.ok))
check('路人写 → audit reason=not_butler', strangerAudit[0]?.reason === 'not_butler', String(strangerAudit[0]?.reason))

// 不给 --as：跟路人一样。
const noAs = runCli('note', 'c1', '不署名地写一句')
check('不给 --as → 退出码 1', noAs.status === 1, 'code=' + noAs.status)
check('不给 --as → 备注没动', noteOf('c1') === '干到验收第 3 条，卡在 profile 哈希比对', String(noteOf('c1')))

// 台账卡没有卡主：把空白 sessionId 当 --as 不能蒙过去。
const blankAs = runCli('note', 'c3', '空 id 冒充卡主', '--as', '')
check('--as 空串 → 退出码 1', blankAs.status === 1, 'code=' + blankAs.status)
check('--as 空串 → 台账卡没被动', noteOf('c3') === '台账卡上写一句', String(noteOf('c3')))

// ——————— 五、audit 里两种放行分得开 ———————
// 前四步各自切了段，这里重放一遍「卡主 / 管家」各一条，一次取两行对齐看。
newAudit()
runCli('note', 'c1', '卡主第二次留言', '--as', OWNER_A)
runCli('note', 'c2', '管家第二次留言', '--as', BUTLER)
const pair = newAudit()
check('两条放行都记了 audit', pair.length === 2, 'rows=' + pair.length)
const ownerRow = pair.find((r) => r.reason === 'card-owner')
const butlerRow = pair.find((r) => r.reason === 'butler')
check('audit 里能单独捞出 card-owner', Boolean(ownerRow), JSON.stringify(pair.map((r) => r.reason)))
check('audit 里能单独捞出 butler', Boolean(butlerRow), JSON.stringify(pair.map((r) => r.reason)))
check('两种放行不是同一条 reason', ownerRow?.reason !== butlerRow?.reason, ownerRow?.reason + ' vs ' + butlerRow?.reason)
check('两条放行 ok 都是 true', ownerRow?.ok === true && butlerRow?.ok === true)
check('卡主那条记在 note_written 事件上', ownerRow?.event === 'note_written', String(ownerRow?.event))
check('管家那条也记在 note_written 事件上', butlerRow?.event === 'note_written', String(butlerRow?.event))
check('被拒那条事件是 note_gate_block', strangerAudit[0]?.event === 'note_gate_block', String(strangerAudit[0]?.event))

// ——————— 六、没有这张卡：照旧报错，退出码非 0 ———————
const ghost = runCli('note', 'c999', '写哪儿', '--as', BUTLER)
check('没有这张卡 → 退出码非 0', ghost.status !== 0, 'code=' + ghost.status)
check('没有这张卡 → 错误点名卡号', String(ghost.stderr).includes('c999'), String(ghost.stderr).trim())

// ——————— 七、usage 说清了 note 的两张通行证 ———————
const usage = runCli('--help').stdout
check('usage 里 note 说明含「自己那张」', usage.includes('自己那张'), '')
check('usage 里 note 不再是纯统筹动作', !usage.includes('propose/accept/drop/note/handoff'), '')

// ——————— 八、收尾：真实 board 一个字节没动 ———————
const realAfter = createHash('sha256').update(readFileSync(REAL_BOARD)).digest('hex')
check('真实 board.json 没被改', realAfter === realBoardHash)

rmSync(root, { recursive: true, force: true })

console.log(failures.length
  ? `\n${failures.length} / ${checks} 项失败`
  : `\n全绿（${checks} 项）`)
// 只设 exitCode，不调 process.exit：Windows 上 exit 撞 libuv 会崩。
process.exitCode = failures.length ? 1 : 0
