// test/auto-approve.mjs —— 审批自动应答器。不启动 DSH，用假 ctx 造 waterfall。
//
// 验的是「替 agent 作答」这一层：监听器返回 'allowed-once' 才是放行，
// 返回 undefined 就是交给下一个人（人类应答者）。所以断言直接看返回值。
//
// 判定条件必须同时满足（与，不是或）：
//   1. reason 含 'escalate sandbox'（不区分大小写）
//   2. reason 含明确的测试命令路径：node test/all.mjs 或 node test/<名字>.mjs
// 外加一条**反向否决**，优先级最高：reason 里出现 sandbox setup / grantWrite /
// SetNamedSecurityInfoW 一律不批——那是沙箱环境没建起来，批了也没用。
// 默认配置 autoApproveTests = false：不许自动批。
//
// 历史 bug 回归：旧版用 /test/i 匹配，'escalate sandbox to delete latest backup'
// 里 latest 含 "test" 就被放行了，一条删除申请被自动批。

import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../src/dsh-butler/index.js'
import { createReporter } from './_lib/assert.mjs'

const { check, finish } = createReporter()

// 宿主认可的四个结果。返回值必须落在里面，否则服端会当 'unavailable' 吞掉。
const OUTCOMES = ['allowed-once', 'rejected', 'cancelled', 'unavailable']

const root = mkdtempSync(join(tmpdir(), 'butler-autoapprove-'))
const boardPath = join(root, 'board.json')

// 录音机：apply 里注册的 approval/request 监听器存这儿，测试自己调 waterfall。
function makeHost(config = {}) {
  const listeners = []
  const ctx = {
    connection: { requestRejection: () => undefined },
    effect: (fn) => {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    on: (name, listener) => {
      if (name === 'approval/request') listeners.push(listener)
      return () => {
        const at = listeners.indexOf(listener)
        if (at >= 0) listeners.splice(at, 1)
      }
    },
    webServer: { register: () => ({ dispose() {} }) },
  }
  apply(ctx, { boardPath, workspaceRoot: root, settleIntervalMs: 0, ...config })
  return listeners
}

// 模拟宿主那句 ctx.waterfall(...)：按顺序问监听器，第一个返回非 undefined 的算答案，
// 全都交给下一个就落到末尾的 'unavailable'。返回 undefined 表示「没人接」。
function waterfall(listeners, req) {
  for (const listener of listeners) {
    const answer = listener(req, () => Promise.resolve('unavailable'))
    if (answer !== undefined) return answer
  }
  return undefined
}

const req = (reason, extra = {}) => ({
  agent: { session: { id: 'session-worker1' } },
  toolName: 'shell',
  callId: 'call-1',
  reason,
  ...extra,
})

// 真实 escalate 申请的原文形态：工人跑测试时被 EPERM 挡住。
const ESCALATE_ALL = 'escalate sandbox to run node test/all.mjs'
const ESCALATE_SETTLE = 'escalate sandbox to run node test/settle.mjs'
const auditDir = join(root, 'audit')
const auditFiles = () => (existsSync(auditDir) ? readdirSync(auditDir).filter((n) => n.endsWith('.jsonl')) : [])
const auditLines = () => auditFiles().flatMap((name) =>
  readFileSync(join(auditDir, name), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)))
const clearAudit = () => {
  if (existsSync(auditDir)) rmSync(auditDir, { recursive: true, force: true })
}

// —— 一、默认关：不批，也不记 ——
{
  const listeners = makeHost()
  check('注册了 approval/request 监听器', listeners.length === 1, 'listeners=' + listeners.length)
  clearAudit()
  const answer = waterfall(listeners, req(ESCALATE_ALL))
  check('默认配置下不批准（返回 undefined）', answer === undefined, String(answer))
  await new Promise((r) => setTimeout(r, 30))
  check('默认配置下不写审计', auditLines().length === 0, 'lines=' + auditLines().length)
}

// —— 二、开关打开 + escalate + node test/all.mjs：放行 ——
{
  const listeners = makeHost({ autoApproveTests: true })
  clearAudit()
  const answer = waterfall(listeners, req(ESCALATE_ALL))
  check('开关打开 + escalate + node test/all.mjs → allowed-once', answer === 'allowed-once', String(answer))

  // 审计是 fire-and-forget 的，给一拍让它落盘。
  await new Promise((r) => setTimeout(r, 60))
  const lines = auditLines()
  check('批准时写了审计行', lines.length === 1, 'lines=' + lines.length)
  const row = lines[0] ?? {}
  check('审计 event 对得上', row.event === 'approval_auto_allowed', String(row.event))
  check('审计带 toolName', row.toolName === 'shell', String(row.toolName))
  check('审计带 sessionId', row.sessionId === 'session-worker1', String(row.sessionId))
  check('审计 reason 就是原话', row.reason === ESCALATE_ALL, String(row.reason))
  check('审计 ts 是 ISO 时间', typeof row.ts === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(row.ts), String(row.ts))
  const name = auditFiles()[0] ?? ''
  check('审计按年月分文件', /^\d{4}-\d{2}\.jsonl$/.test(name), name)
}

// —— 三、node test/<名字>.mjs 也认（不只 all.mjs），并且照样记审计 ——
{
  const listeners = makeHost({ autoApproveTests: true })
  clearAudit()
  const answer = waterfall(listeners, req(ESCALATE_SETTLE))
  check('node test/settle.mjs 也批准', answer === 'allowed-once', String(answer))
  await new Promise((r) => setTimeout(r, 60))
  check('settle.mjs 批准也写了审计', auditLines().length === 1, 'lines=' + auditLines().length)
}

// —— 四、反向否决（优先级最高）：沙箱环境没建起来，批了也没用 ——
{
  const listeners = makeHost({ autoApproveTests: true })
  clearAudit()
  const setup = waterfall(listeners, req('escalate sandbox: pwsh fails at sandbox setup (grantWrite on the workspace dir)'))
  check('sandbox setup + grantWrite → 不批准', setup === undefined, String(setup))
  const both = waterfall(listeners, req('escalate sandbox to run node test/all.mjs, grantWrite denied'))
  check('命令对但提到 grantWrite → 否决优先，不批准', both === undefined, String(both))
  const acl = waterfall(listeners, req('escalate sandbox to fix ACL: SetNamedSecurityInfoW failed on workspace'))
  check('SetNamedSecurityInfoW → 不批准', acl === undefined, String(acl))
  await new Promise((r) => setTimeout(r, 30))
  check('否决时也没写审计', auditLines().length === 0, 'lines=' + auditLines().length)
}

// —— 五、旧 bug 回归：/test/i 会误放 'latest backup' ——
{
  const listeners = makeHost({ autoApproveTests: true })
  clearAudit()
  const answer = waterfall(listeners, req('escalate sandbox to delete latest backup'))
  check("'delete latest backup' → 不批准（旧 /test/i 误匹配回归）", answer === undefined, String(answer))
}

// —— 六、条件是与不是或：缺一条都不批 ——
{
  const listeners = makeHost({ autoApproveTests: true })
  const onlyEscalate = waterfall(listeners, req('escalate sandbox to read C:\\secret'))
  check('只含 escalate、不提具体 test 命令 → 不批准', onlyEscalate === undefined, String(onlyEscalate))
  const vagueTest = waterfall(listeners, req('escalate sandbox to run the test suite'))
  check('只提 test suite、没有 node test/*.mjs → 不批准', vagueTest === undefined, String(vagueTest))
  const noEscalate = waterfall(listeners, req('run node test/all.mjs in the workspace'))
  check('有 node test/all.mjs 但没 escalate sandbox → 不批准', noEscalate === undefined, String(noEscalate))
  const npmTest = waterfall(listeners, req('escalate sandbox to run npm test'))
  check('npm test 不是 node test/*.mjs → 不批准', npmTest === undefined, String(npmTest))
}

// —— 七、escalate sandbox 不区分大小写；命令路径按卡上正则，区分大小写 ——
{
  const listeners = makeHost({ autoApproveTests: true })
  clearAudit()
  const answer = waterfall(listeners, req('Escalate Sandbox — please run node test/all.mjs'))
  check('escalate sandbox 不区分大小写', answer === 'allowed-once', String(answer))
  const upper = waterfall(listeners, req('escalate sandbox to run NODE TEST/all.mjs'))
  check('命令路径大写不批准（正则无 i 标志，照卡上写）', upper === undefined, String(upper))
}

// —— 八、reason 缺省/不是字符串：安全带，不批 ——
{
  const listeners = makeHost({ autoApproveTests: true })
  clearAudit()
  const missing = waterfall(listeners, { agent: { session: { id: 's' } }, toolName: 'shell' })
  check('reason 缺省 → 不批准', missing === undefined, String(missing))
  const notString = waterfall(listeners, { agent: { session: { id: 's' } }, toolName: 'shell', reason: 42 })
  check('reason 不是字符串 → 不批准', notString === undefined, String(notString))
}

// —— 九、返回值一定落在四个合法值里（或 undefined = 交给人）——
{
  const openListeners = makeHost({ autoApproveTests: true })
  const closedListeners = makeHost()
  const samples = [
    req(ESCALATE_ALL),
    req(ESCALATE_SETTLE),
    req('escalate sandbox to delete latest backup'),
    req('escalate sandbox: sandbox setup fails'),
    req(''),
  ]
  const answers = [
    ...samples.map((item) => waterfall(openListeners, item)),
    ...samples.map((item) => waterfall(closedListeners, item)),
  ]
  const bad = answers.filter((value) => value !== undefined && !OUTCOMES.includes(value))
  check('返回值一定是四个合法值之一（或 undefined）', bad.length === 0, JSON.stringify(bad))
  check(
    '只有 escalate + node test/*.mjs 才出现 allowed-once',
    answers.filter((value) => value === 'allowed-once').length === 2,
    JSON.stringify(answers),
  )
}

// —— 十、两个宿主各自带自己的开关，互不影响 ——
{
  const onHost = makeHost({ autoApproveTests: true })
  const offHost = makeHost()
  check('开与关两个宿主各注册一个监听器', onHost.length === 1 && offHost.length === 1, onHost.length + '/' + offHost.length)
  const onAnswer = waterfall(onHost, req(ESCALATE_ALL))
  const offAnswer = waterfall(offHost, req(ESCALATE_ALL))
  check('开关只看自己的 config', onAnswer === 'allowed-once' && offAnswer === undefined,
    String(onAnswer) + '/' + String(offAnswer))
}

rmSync(root, { recursive: true, force: true })
finish()
