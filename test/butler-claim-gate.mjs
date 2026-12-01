// 管家认领闸的离线测试：造临时工作区 + 临时板，绝不碰真实 board.json。
//
// 为什么单独立一套：2026-11-10 本工区一个工人会话（session-74a30dcc，只活 10 分钟）
// 把 board.butler 无条件盖成了自己，之后所有 requireButler 校验都落到它头上，
// 真管家反而被报「非管家会话」。CLI 的 `butler` 命令当时零身份校验。
//
// 修法照 handoff 的 --caller root 套路：认领必须显式带 --caller root。
// 「打印当前管家」那条只读不写，**不能被闸拦**——否则连查看都要 --caller root 就太过分。
//
// 验六条：
//   1. 不带 --caller root 认领 → 退出码 1、报错说清要带什么、board.butler 一个字没动
//   2. 带 --caller root 认领 → 退出码 0、board.butler 真的换了
//   3. 无参查看管家 → 退出码 0，永远不被闸拦
//   4. 被拦时写审计（event=butler_claim_gate_block、reason=caller_not_root）
//   5. 传了 --caller 但值不是 root（比如 --caller user）→ 一样拒
//   6. 被拦的那次不刷新 claimedAt（不能只拦一半）
//
// 签名：node test/butler-claim-gate.mjs

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { encodeWorkspaceDir } from '../src/dsh-butler/data-dir.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLI = join(HERE, '..', 'scripts', 'butler.mjs')
const REAL_BOARD = join(HERE, '..', 'board.json')

const failures = []
function check(name, ok, detail) {
  if (ok) {
    console.log('PASS  ' + name + (detail ? '  ' + detail : ''))
  } else {
    failures.push(name)
    console.log('FAIL  ' + name + (detail ? '  ' + detail : ''))
  }
}

const realHash = createHash('sha256').update(readFileSync(REAL_BOARD)).digest('hex')

const OLD_BUTLER = 'session-claim-gate-old0-aaaa-bbbb-cccccccccccc'
const NEW_BUTLER = 'session-claim-gate-new0-dddd-eeee-ffffffffffff'

/**
 * 造一个临时工作区。返回目录和跑 CLI 的 helper。
 *
 * 为什么要临时目录：认领会写 board.json，拿真板子测等于拿真数据当试验田。
 */
function makeWs() {
  const root = mkdtempSync(join(tmpdir(), 'butler-claim-gate-'))
  const scriptsDir = join(root, 'scripts')
  mkdirSync(scriptsDir, { recursive: true })
  writeFileSync(join(scriptsDir, 'butler.mjs'), readFileSync(CLI), 'utf8')
  // c49 之后 audit 落在「数据目录」：$DSH_HOME/butler/workspaces/<编码>/audit。
  // 子进程继承 process.env，给它一个临时 DSH_HOME，真实的 ~/.dsh 一个字节不碰。
  const fakeHome = join(root, 'dshhome')
  process.env.DSH_HOME = fakeHome
  const boardPath = join(root, 'board.json')
  const claimedAt = '2026-11-01T00:00:00.000Z'
  writeFileSync(boardPath, JSON.stringify({
    project: 'claim-gate 测试',
    butler: { sessionId: OLD_BUTLER, claimedAt },
    cards: [{ id: 'c1', title: '占位卡', status: 'todo' }],
  }, null, 2) + '\n', 'utf8')

  // stdio 走临时文件：Windows 沙箱禁管道 stdio（EPERM）。
  const outFile = join(root, 'out.txt')
  const errFile = join(root, 'err.txt')
  const run = (...argv) => {
    const fo = openSync(outFile, 'w')
    const fe = openSync(errFile, 'w')
    let status
    try {
      const result = spawnSync(process.execPath, [join(scriptsDir, 'butler.mjs'), ...argv], {
        cwd: root,
        stdio: ['ignore', fo, fe],
        timeout: 30000,
      })
      status = result.status
    } finally {
      closeSync(fo)
      closeSync(fe)
    }
    return {
      status,
      stdout: readFileSync(outFile, 'utf8'),
      stderr: readFileSync(errFile, 'utf8'),
    }
  }
  const board = () => JSON.parse(readFileSync(boardPath, 'utf8'))
  // 审计按月落盘：<数据目录>/audit/YYYY-MM.jsonl，读全部再取最后一行。
  const auditLines = () => {
    const dir = join(root, 'dshhome', 'butler', 'workspaces', encodeWorkspaceDir(root), 'audit')
    let files = []
    try { files = readdirSync(dir).filter((n) => n.endsWith('.jsonl')).sort() } catch { return [] }
    const lines = []
    for (const f of files) {
      for (const line of readFileSync(join(dir, f), 'utf8').split('\n')) {
        if (line.trim()) {
          try { lines.push(JSON.parse(line)) } catch { /* 坏行跳过 */ }
        }
      }
    }
    return lines
  }
  return { root, boardPath, run, board, auditLines, claimedAt }
}

// ——————— 1. 不带 --caller root 认领 → 拒，板不动 ———————
{
  const ws = makeWs()
  try {
    const before = readFileSync(ws.boardPath, 'utf8')
    const r = ws.run('butler', NEW_BUTLER)
    check('不带 --caller root：退出码 1', r.status === 1, 'code=' + r.status)
    check('不带 --caller root：报错说清要带 --caller root',
      /--caller\s+root/.test(r.stdout + r.stderr), (r.stdout + r.stderr).trim().split('\n')[0] ?? '')
    check('不带 --caller root：board.butler 一个字没动',
      readFileSync(ws.boardPath, 'utf8') === before)
    check('不带 --caller root：管家还是老的',
      ws.board().butler?.sessionId === OLD_BUTLER, String(ws.board().butler?.sessionId))
  } finally {
    rmSync(ws.root, { recursive: true, force: true })
  }
}

// ——————— 2. 带 --caller root → 认领成功 ———————
{
  const ws = makeWs()
  try {
    const r = ws.run('butler', NEW_BUTLER, '--caller', 'root')
    check('带 --caller root：退出码 0', r.status === 0, 'code=' + r.status + ' ' + r.stderr.trim())
    check('带 --caller root：board.butler 真的换了',
      ws.board().butler?.sessionId === NEW_BUTLER, String(ws.board().butler?.sessionId))
    check('带 --caller root：claimedAt 刷新了',
      ws.board().butler?.claimedAt !== ws.claimedAt, String(ws.board().butler?.claimedAt))
    check('带 --caller root：成功时不写 gate_block 审计',
      !ws.auditLines().some((o) => o.event === 'butler_claim_gate_block'),
      JSON.stringify(ws.auditLines().map((o) => o.event)))
  } finally {
    rmSync(ws.root, { recursive: true, force: true })
  }
}

// ——————— 3. 无参查看 → 永远不被闸拦 ———————
// 查看是只读操作，谁都能看。要是连这也要 --caller root，人就没法知道当前管家是谁。
{
  const ws = makeWs()
  try {
    const r = ws.run('butler')
    check('无参查看：退出码 0（不被闸拦）', r.status === 0, 'code=' + r.status + ' ' + r.stderr.trim())
    check('无参查看：打印了当前管家', r.stdout.includes('管家会话'), JSON.stringify(r.stdout.trim()))
    check('无参查看：不写审计',
      !ws.auditLines().some((o) => o.event === 'butler_claim_gate_block'),
      JSON.stringify(ws.auditLines().map((o) => o.event)))
  } finally {
    rmSync(ws.root, { recursive: true, force: true })
  }
}

// ——————— 4. 被拦时写审计 ———————
{
  const ws = makeWs()
  try {
    ws.run('butler', NEW_BUTLER)
    const gate = ws.auditLines().filter((o) => o.event === 'butler_claim_gate_block')
    check('被拦：写了 1 条 butler_claim_gate_block', gate.length === 1, 'count=' + gate.length)
    check('被拦：audit ok=false', gate[0]?.ok === false, String(gate[0]?.ok))
    check('被拦：audit reason=caller_not_root',
      gate[0]?.reason === 'caller_not_root', String(gate[0]?.reason))
    check('被拦：audit 带 sourceSession',
      typeof gate[0]?.sourceSession === 'string' && gate[0].sourceSession.length > 0,
      String(gate[0]?.sourceSession))
  } finally {
    rmSync(ws.root, { recursive: true, force: true })
  }
}

// ——————— 5. --caller 值不是 root → 一样拒 ———————
// 只有字面 root 放行。写成 user/admin 都不该过——闸是「显式人对显式机器」，
// 不是「带了个参数就行」。
{
  const ws = makeWs()
  try {
    for (const bad of ['user', 'admin', 'ROOT', 'true']) {
      const r = ws.run('butler', NEW_BUTLER, '--caller', bad)
      check('--caller ' + bad + '：退出码 1', r.status === 1, 'code=' + r.status)
      check('--caller ' + bad + '：管家没被换',
        ws.board().butler?.sessionId === OLD_BUTLER, String(ws.board().butler?.sessionId))
    }
  } finally {
    rmSync(ws.root, { recursive: true, force: true })
  }
}

// ——————— 6. 被拦的那次不刷新 claimedAt ———————
// 只拦 sessionId 也算拦，但会被「claimedAt 变了」这个副作用露馅：
// 以后靠 claimedAt 判断认领时间的人会看错。所以整条写操作都得挡住。
{
  const ws = makeWs()
  try {
    ws.run('butler', NEW_BUTLER)
    check('被拦：claimedAt 一点没变',
      ws.board().butler?.claimedAt === ws.claimedAt, String(ws.board().butler?.claimedAt))
    check('被拦：整个 butler 对象还是原样',
      JSON.stringify(ws.board().butler) === JSON.stringify({ sessionId: OLD_BUTLER, claimedAt: ws.claimedAt }),
      JSON.stringify(ws.board().butler))
  } finally {
    rmSync(ws.root, { recursive: true, force: true })
  }
}

// ——————— 收尾：真实 board 一个字节没动 ———————
const realAfter = createHash('sha256').update(readFileSync(REAL_BOARD)).digest('hex')
check('真实 board.json 没被改', realAfter === realHash)

console.log(failures.length ? `\n${failures.length} 项失败` : '\n全绿（' + 0 + '）')
process.exitCode = failures.length ? 1 : 0
