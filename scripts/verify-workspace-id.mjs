// 重启后验证：派一张轻卡，看它有没有进 workspace.json 的 sessionIds。
// 用法：node scripts/verify-workspace-id.mjs [卡id] [工作区绝对路径]
//   工作区路径不给就读 BUTLER_WORKSPACE 环境变量；脚本根目录取自 BUTLER_ROOT，缺省用当前目录。
// 不给卡 id 就自己加一张一次性验证卡，验完删不掉就留着当历史。
//
// 判据（2026-11-01 交接的根因）：
//   dispatch 若走 workspaceId 分支，新会话 id 会出现在对应工作区记录的 sessionIds 里；
//   走 cwd 分支则不会。所以只看这一条就够。
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const ROOT = process.env.BUTLER_ROOT || process.cwd()
const WORKSPACE_PATH = process.argv[3] || process.env.BUTLER_WORKSPACE || ''

if (!WORKSPACE_PATH) {
  console.error('用法：node scripts/verify-workspace-id.mjs <卡id> <工作区绝对路径>')
  console.error('（工作区路径也可以放 BUTLER_WORKSPACE 环境变量里）')
  process.exitCode = 1
} else {
  function workspaceStatePath() {
    return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'storages', 'workspace.json')
  }

  function readState() {
    return JSON.parse(readFileSync(workspaceStatePath(), 'utf8'))
  }

  /** 找 path 匹配的工作区记录，返回 { id, sessionIds } */
  function findWorkspace(state, wantPath) {
    const norm = (p) => String(p ?? '').replace(/[\\/]+$/, '').toLowerCase()
    const want = norm(wantPath)
    const table = state?.tables?.workspaces ?? {}
    for (const [id, record] of Object.entries(table)) {
      if (norm(record?.path) === want) return { id, sessionIds: record?.sessionIds ?? [] }
    }
    return null
  }

  const before = readState()
  const wsBefore = findWorkspace(before, WORKSPACE_PATH)
  if (!wsBefore) {
    console.error('没找到工作区：' + WORKSPACE_PATH)
    process.exit(1)
  }
  console.log('工作区 ' + wsBefore.id + ' 当前 sessionIds：' + wsBefore.sessionIds.length + ' 条')

  // 派卡
  const cardId = process.argv[2]
  if (!cardId) {
    console.error('用法：node scripts/verify-workspace-id.mjs <卡id> <工作区绝对路径>')
    console.error('（先跑 node scripts/butler.mjs add "验证" --status todo 建一张）')
    process.exit(1)
  }

  const { execFileSync } = await import('node:child_process')
  let out = ''
  try {
    out = execFileSync('node', [join(ROOT, 'scripts', 'butler.mjs'), 'dispatch', cardId, '--ws', WORKSPACE_PATH], {
      cwd: ROOT,
      encoding: 'utf8',
    })
  } catch (error) {
    console.error('派卡失败：')
    console.error(String(error.stdout ?? '') + String(error.stderr ?? ''))
    process.exit(1)
  }
  console.log(out.trim())

  const m = /"sessionId"\s*:\s*"([^"]+)"/.exec(out) || /session-([0-9a-f-]{36})/.exec(out)
  const newId = m?.[1] ?? ''

  // 给宿主一点时间落盘
  await new Promise((r) => setTimeout(r, 1500))

  const after = readState()
  const wsAfter = findWorkspace(after, WORKSPACE_PATH)
  const added = wsAfter.sessionIds.filter((id) => !wsBefore.sessionIds.includes(id))

  console.log('')
  console.log('派出去的会话：' + (newId || '(没解析到)'))
  console.log('sessionIds：' + wsBefore.sessionIds.length + ' → ' + wsAfter.sessionIds.length)
  console.log('新增：' + (added.length ? added.join(', ') : '无'))

  const normalized = added.map((id) => String(id).replace(/^session-/, ''))
  const target = String(newId).replace(/^session-/, '')
  if (target && normalized.includes(target)) {
    console.log('')
    console.log('通过：新会话进了索引，面板应该看得见')
    process.exit(0)
  }
  console.log('')
  console.log('没过：新会话没进 sessionIds，仍是 cwd 分支（或 workspaceId 没查到）')
  process.exit(1)
}
