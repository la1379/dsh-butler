// 离线验交接：源会话解析 / 三道闸 / 交接档内容 / 文件名不覆盖。
// 关键手法：把 scripts/butler.mjs 拷进临时根目录再 import——
// 模块级常量 ROOT / AUDIT_DIR / HANDOFF_DIR 都是 import 那一刻算定的，
// 拷一份进去，它们就全指向临时目录，真实的 board.json / audit/ / handoff/ 一个字节都不碰
//（所以 c31 正在改真板、真 audit 的时候这套照样能跑）。
// 不联网、不动 src/、不改 scripts/butler.mjs 原文。
import {
  closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL, fileURLToPath } from 'node:url'

const failures = []
const check = (label, ok, extra = '') => {
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + (extra ? '  ' + extra : ''))
  if (!ok) failures.push(label)
}

const TODAY = new Date().toISOString().slice(0, 10)
const YM = new Date().toISOString().slice(0, 7)

// —— 造临时根：tmp/scripts/butler.mjs ——
const tmpRoot = mkdtempSync(join(tmpdir(), 'butler-handoff-test-'))
mkdirSync(join(tmpRoot, 'scripts'), { recursive: true })
cpSync(fileURLToPath(new URL('../scripts/butler.mjs', import.meta.url)), join(tmpRoot, 'scripts', 'butler.mjs'))

// c49 之后，audit / handoff 落到「数据目录」：$DSH_HOME/butler/workspaces/<编码>/。
// 把假 DSH_HOME 指到临时根下（必须在 import 之前设，模块常量是 import 那一刻算定的），
// 于是 AUDIT_DIR / HANDOFF_DIR 仍然全在 tmp 里，真实的 ~/.dsh 一个字节不碰。
process.env.DSH_HOME = join(tmpRoot, 'dshhome')
// 还要钉死「模块眼里的工作区根」，否则它跟着仓库有没有 board.json 飘：
//   scripts/butler.mjs 的 ROOT = deriveWorkspaceRoot()，① cwd 里有 board.json ② DSH_WORKSPACE ③ script 上一级有板。
//   仓库里有板时 ① 命中（cwd 就是仓库根），ROOT 和 DATA_DIR 同源，闸门和 seedAudit 读写同一个目录，测试绿。
//   仓库里没板（clone 下来就是这种）时三条全不成立，ROOT=''；而 DATA_DIR 走 `ROOT || PLUGIN_DIR`
//   退回脚本目录，writeHandoff 却仍用 ROOT='' —— 于是 seedAudit 写 <...>-scripts、闸门读 <...>-root，
//   去重闸和速率闸永远读不到造出来的记录，3 条断言假红。
// 显式给 DSH_WORKSPACE，两个分支就都同源了；有板时 ① 优先，行为与改动前完全一致。
process.env.DSH_WORKSPACE = tmpRoot

const butler = await import(pathToFileURL(join(tmpRoot, 'scripts', 'butler.mjs')).href)
const {
  AUDIT_DIR, HANDOFF_DIR, boardSourceSession, writeHandoff, handoffMarkdown, hasNextStep, sanitizeMainline,
  isWithdrawnCard, oneLineStatus, visibleControls, promptBrief, isCardArchived,
} = butler

check('临时根生效：审计和交接目录都在 tmp 下', AUDIT_DIR.startsWith(tmpRoot) && HANDOFF_DIR.startsWith(tmpRoot), AUDIT_DIR)

// 每个用例前清空 audit/ handoff/：模块常量指向的正是这两处，清掉即隔离。
function reset() {
  rmSync(AUDIT_DIR, { recursive: true, force: true })
  rmSync(HANDOFF_DIR, { recursive: true, force: true })
  mkdirSync(AUDIT_DIR, { recursive: true })
}

// 往当月审计里塞记录：不用等真实 20 分钟，闸门行为可以按键位造。
function seedAudit(records) {
  const lines = records.map((r) => JSON.stringify({
    ts: null, event: null, relayId: null, mainline: null, sourceSession: null, ok: null, reason: null, ...r,
  }))
  writeFileSync(join(AUDIT_DIR, YM + '.jsonl'), lines.join('\n') + '\n', 'utf8')
}

const minutesAgo = (n) => new Date(Date.now() - n * 60 * 1000).toISOString()

// 内存里造板，绝不读真 board.json。
const boardOf = ({ mainline, butlerSession, cards = [] }) => {
  const board = { project: '临时板', mainline, cards, proposals: [], updated: null }
  if (butlerSession !== undefined) board.butler = { sessionId: butlerSession }
  return board
}

// 抠某一节正文，用来断言卡落在哪一段。
function section(md, no) {
  const lines = md.split('\n')
  const from = lines.findIndex((line) => line.startsWith('## ' + no + '.'))
  if (from < 0) return ''
  const to = lines.findIndex((line, i) => i > from && /^##\s*\d+\./.test(line))
  return lines.slice(from + 1, to < 0 ? lines.length : to).join('\n')
}

try {
  // ——————— 一、源会话解析（纯函数，直接喂板） ———————
  // 管家优先：交接档是管家写的，源会话就是管家自己。有人在干活时不许被工人顶掉。
  check(
    '有管家 + 有 doing/review 卡 → 取管家（工人不占这个字段）',
    boardSourceSession(boardOf({
      butlerSession: 's-butler',
      cards: [{ id: 'c1', status: 'doing', title: '在途', sessionId: 's-doing' }, { id: 'c2', status: 'review', title: '待验收', sessionId: 's-review' }],
    })) === 's-butler',
  )
  check(
    '没有管家、有 doing 卡 → 退到 doing 兜底',
    boardSourceSession(boardOf({
      cards: [{ id: 'c1', status: 'doing', title: '在途', sessionId: 's-doing' }, { id: 'c2', status: 'review', title: '待验收', sessionId: 's-review' }],
    })) === 's-doing',
  )
  check(
    '没有管家、没有 doing、有 review 卡 → 取 review 那张',
    boardSourceSession(boardOf({
      cards: [{ id: 'c2', status: 'review', title: '待验收', sessionId: 's-review' }],
    })) === 's-review',
  )
  check(
    '有管家、doing 卡没 sessionId → 仍取管家（不看卡的状态脸色）',
    boardSourceSession(boardOf({
      butlerSession: 's-butler',
      cards: [{ id: 'c3', status: 'todo', title: '还没开始' }],
    })) === 's-butler',
  )
  check(
    '连 butler 都没有 → 空串（不是「未填」）',
    boardSourceSession(boardOf({ cards: [{ id: 'c4', status: 'todo', title: '还没开始' }] })) === '',
    JSON.stringify(boardSourceSession(boardOf({ cards: [] }))),
  )

  // ——————— 二、去重闸 ———————
  // 造一条 40 分钟前的成功交接：速率闸放行，去重闸照样能命中。
  reset()
  seedAudit([{ ts: minutesAgo(40), event: 'handoff_written', mainline: 'M-去重', reason: 'source-session:s-old', ok: true }])
  const dedupRes = await writeHandoff(boardOf({
    mainline: 'M-去重',
    butlerSession: 's-old',
    cards: [{ id: 'c10', status: 'doing', title: '在途', sessionId: 's-old' }],
  }))
  check('同源会话再交一次 → 被拒', dedupRes.ok === false && dedupRes.reason === 'dedup_source_session', String(dedupRes.reason))

  // 管家优先之后，去重键按管家会话算：
  // ① 账本里记的是工人会话、管家换了一个 → 不该被拦（旧键对不上新键）。
  reset()
  seedAudit([{ ts: minutesAgo(40), event: 'handoff_written', mainline: 'M-管家键', reason: 'source-session:s-worker', ok: true }])
  const butlerKeyPass = await writeHandoff(boardOf({
    mainline: 'M-管家键',
    butlerSession: 's-butler-new',
    cards: [{ id: 'c16', status: 'doing', title: '在途', sessionId: 's-worker' }],
  }))
  check('去重闸按管家算：账本记工人、管家不同 → 放行', butlerKeyPass.ok === true && typeof butlerKeyPass.path === 'string', String(butlerKeyPass.reason))
  check(
    '放行那份档的 source-session 是管家',
    typeof butlerKeyPass.path === 'string' && new RegExp('^source-session: s-butler-new$', 'm').test(readFileSync(butlerKeyPass.path, 'utf8')),
    typeof butlerKeyPass.path === 'string' ? section(readFileSync(butlerKeyPass.path, 'utf8'), 1).replace(/\n/g, ' | ') : '',
  )

  // ② 账本里记的已是管家会话 → 同一管家再交一次必须被拦（以前键算成工人时拦不住）。
  reset()
  seedAudit([{ ts: minutesAgo(40), event: 'handoff_written', mainline: 'M-管家键2', reason: 'source-session:s-butler-same', ok: true }])
  const butlerKeyBlock = await writeHandoff(boardOf({
    mainline: 'M-管家键2',
    butlerSession: 's-butler-same',
    cards: [{ id: 'c17', status: 'doing', title: '在途', sessionId: 's-worker-2' }],
  }))
  check(
    '去重闸按管家算：同一管家连交两次 → 被拒',
    butlerKeyBlock.ok === false && butlerKeyBlock.reason === 'dedup_source_session',
    String(butlerKeyBlock.reason),
  )

  // bug① 回归：换源会话必须能写出第二份；老历史里的 source-session:未填 不能参与去重。
  reset()
  seedAudit([
    { ts: minutesAgo(40), event: 'handoff_written', mainline: 'M-换源', reason: 'source-session:未填', ok: true },
    { ts: minutesAgo(90), event: 'handoff_written', mainline: 'M-换源', reason: 'source-session:s-old', ok: true },
  ])
  const switchRes = await writeHandoff(boardOf({
    mainline: 'M-换源',
    butlerSession: 's-new',
    cards: [{ id: 'c11', status: 'todo', title: '下一步的活' }],
  }))
  check('换源会话 → 能写第二份（bug① 回归）', switchRes.ok === true && typeof switchRes.path === 'string', switchRes.path ? 'ok' : String(switchRes.reason))
  check('换源写出的档确实落了盘', typeof switchRes.path === 'string' && existsSync(switchRes.path), String(switchRes.path))

  // 源会话为空：按 no_source_session 失败，且不能拿空串/「未填」当键写出档。
  reset()
  const noSourceRes = await writeHandoff(boardOf({
    mainline: 'M-无源',
    cards: [{ id: 'c12', status: 'todo', title: '下一步的活' }],
  }))
  check('源会话为空 → no_source_session', noSourceRes.ok === false && noSourceRes.reason === 'no_source_session', String(noSourceRes.reason))
  check('源会话为空 → 不留档', noSourceRes.path === null && (!existsSync(HANDOFF_DIR) || readdirSync(HANDOFF_DIR).length === 0), String(noSourceRes.path))
  const noSourceAudit = await butler.readAudit()
  check(
    '源会话为空 → 审计记 no_source_session',
    noSourceAudit.some((r) => r.reason === 'no_source_session'),
  )

  // ——————— 三、速率闸 ———————
  reset()
  seedAudit([{ ts: minutesAgo(5), event: 'handoff_written', mainline: 'M-速率', reason: 'source-session:s-back', ok: true }])
  const rateRes = await writeHandoff(boardOf({
    mainline: 'M-速率',
    butlerSession: 's-rate',
    cards: [{ id: 'c13', status: 'doing', title: '在途', sessionId: 's-rate' }],
  }))
  check('同主线 20 分钟内第二次 → rate_20min', rateRes.ok === false && rateRes.reason === 'rate_20min', String(rateRes.reason))

  // 主线缺失：fail-closed，拒绝接力。
  reset()
  const noMainline = await writeHandoff(boardOf({
    mainline: '',
    butlerSession: 's-nomain',
    cards: [{ id: 'c14', status: 'todo', title: '下一步的活' }],
  }))
  check('主线缺失 → no_mainline', noMainline.ok === false && noMainline.reason === 'no_mainline', String(noMainline.reason))

  // ——————— 四、无下一步闸 ———————
  reset()
  const noNext = await writeHandoff(boardOf({
    mainline: 'M-无下一步',
    butlerSession: 's-nostep',
    cards: [{ id: 'c15', status: 'done', title: '已经收的卡' }],
  }))
  check('§5 没非空有序项 → ok=false 且 skippedOpen', noNext.ok === false && noNext.skippedOpen === true, 'skippedOpen=' + String(noNext.skippedOpen))
  check('无下一步也把档写出来了', typeof noNext.path === 'string' && existsSync(noNext.path), String(noNext.path))
  check('档里 hasNextStep 判 false', typeof noNext.path === 'string' && hasNextStep(readFileSync(noNext.path, 'utf8')) === false)
  check(
    '无下一步 → 审计 reason=oppy_no_next_step',
    (await butler.readAudit()).some((r) => r.reason === 'oppy_no_next_step'),
  )

  // ——————— 五、交接档内容 ———————
  const reviewBoard = boardOf({
    mainline: 'M-内容',
    butlerSession: 's-doc',
    cards: [
      { id: 'c21', status: 'review', title: '验收闸·面板通过打回', sessionId: 's-rv' },
      { id: 'c22', status: 'doing', title: '在途的活' },
      { id: 'c23', status: 'todo', title: '还没开始的活' },
    ],
  })
  const md = handoffMarkdown(reviewBoard, { title: '一句话现状', relayId: 'relay-test' })
  const sec4 = section(md, 4)
  const sec5 = section(md, 5)
  check('§4 收 review 卡（bug③ 回归）', sec4.includes('c21'), sec4.replace(/\n/g, ' | '))
  check('§4 review 卡带「待验收」字样', sec4.includes('待验收'), sec4.replace(/\n/g, ' | '))
  check('§4 review 卡带 sessionId', sec4.includes('s-rv'), sec4.replace(/\n/g, ' | '))
  check('§4 doing 照旧在', sec4.includes('c22'))
  check('§5 收 review 卡', sec5.includes('c21'), sec5.replace(/\n/g, ' | '))
  check('§5 review 排在 doing 前', sec5.includes('c21') && sec5.includes('c22') && sec5.indexOf('c21') < sec5.indexOf('c22'))
  check('§5 有非空有序项（这份档能触发开新会话）', hasNextStep(md) === true)

  // 无主线：头段写（未填），七段都在，不崩。
  const emptyBoard = { project: '临时板', cards: [], proposals: [] }
  const emptyMd = handoffMarkdown(emptyBoard, {})
  check('无主线 → mainline 写（未填）', /^mainline: （未填）$/m.test(emptyMd))
  check('无主线 → 七段都在、不崩', ['## 1. 头部', '## 4. 在途 / 待验收', '## 5. 下一步', '## 7. 路径速查 + 红线'].every((h) => emptyMd.includes(h)))
  check('无主线 → §5 是「待补」占位', section(emptyMd, 5).includes('待补'))

  // ——————— 六、文件名：同名不覆盖 ———————
  // 两次真写会因为速率闸（<20 分钟）被拦住，所以第一次改成「先把同名档摆在 handoff/ 里」，
  // 效果等价：写到同名路径时两份档必须并存，旧档一个字都不能改。
  reset()
  mkdirSync(HANDOFF_DIR, { recursive: true })
  const safe = sanitizeMainline('M-重名')
  const firstPath = join(HANDOFF_DIR, safe + '-' + TODAY + '.md')
  const FIRST_CONTENT = '旧档内容-不许覆盖'
  writeFileSync(firstPath, FIRST_CONTENT, 'utf8')
  const dupRes = await writeHandoff(boardOf({
    mainline: 'M-重名',
    butlerSession: 's-dup',
    cards: [{ id: 'c24', status: 'doing', title: '在途', sessionId: 's-dup' }],
  }))
  check('同名档不覆盖：第二份换了文件名（bug④ 回归）', typeof dupRes.path === 'string' && dupRes.path !== firstPath, String(dupRes.path))
  check('同名档不覆盖：第二份写成 -2', typeof dupRes.path === 'string' && /-2\.md$/.test(dupRes.path), String(dupRes.path))
  check('同名档不覆盖：第一份内容没被改', readFileSync(firstPath, 'utf8') === FIRST_CONTENT)
  check('handoff/ 下两份都在', existsSync(firstPath) && typeof dupRes.path === 'string' && existsSync(dupRes.path), readdirSync(HANDOFF_DIR).join('|'))

  // sanitizeMainline：禁写符号全去掉，空白压成单空格。
  check('sanitizeMainline 去掉【】<>/\\:*?"|', sanitizeMainline('【A】<B>/\\C:*?"|D') === 'ABCD', sanitizeMainline('【A】<B>/\\C:*?"|D'))
  check('sanitizeMainline 首尾空白去掉、内部压单空格', sanitizeMainline('  M  主线  ') === 'M 主线', JSON.stringify(sanitizeMainline('  M  主线  ')))
  check('sanitizeMainline 超 40 字截断', sanitizeMainline('主线名'.repeat(30)).length === 40)

  // hasNextStep 自身判据（正反两面）。
  check('hasNextStep 认编号有序项', hasNextStep('## 5. 下一步\n1. c1 干活\n') === true)
  check('hasNextStep 拒「待补」占位行', hasNextStep('## 5. 下一步\n（待补：还没有下一步）\n') === false)

  // ——————— 七、t18：§2 一句话现状不能是占位符 ———————
  const PLACEHOLDER = '（写一行当前进行到哪）'
  const t18Board = boardOf({
    mainline: 'M-现状',
    butlerSession: 's-now',
    cards: [
      { id: 'c40', status: 'doing', title: '在途的活', sessionId: 's-now' },
      { id: 'c41', status: 'todo', title: '还没开始的活' },
    ],
  })
  // 注入 commit 主题，避免测试去 spawn 真 git（纯函数部分要能脱机跑）。
  const t18Md = handoffMarkdown(t18Board, {}, {})
  const sec2 = section(t18Md, 2).trim()
  check('t18 §2 不是占位符原文', sec2 !== PLACEHOLDER, JSON.stringify(sec2.slice(0, 60)))
  check('t18 §2 提到在做的那张卡', sec2.includes('c40'), JSON.stringify(sec2.slice(0, 80)))
  check(
    't18 §2 自动带上最近提交（注入 commit 时）',
    oneLineStatus(t18Board, '', { commit: '修交接四个 bug' }).includes('最近提交：修交接四个 bug'),
    oneLineStatus(t18Board, '', { commit: '修交接四个 bug' }),
  )
  check(
    't18 没有 doing 卡 → 写「没有在做的卡」',
    oneLineStatus(boardOf({ mainline: 'M', cards: [{ id: 'c1', status: 'todo', title: 'x' }] }), '', { commit: '' }) === '没有在做的卡',
    oneLineStatus(boardOf({ mainline: 'M', cards: [] }), '', { commit: '' }),
  )
  check(
    't18 显式 --title 优先于自动生成',
    oneLineStatus(t18Board, '  主人要的一句话  ', { commit: '不该出现' }) === '主人要的一句话',
    oneLineStatus(t18Board, '  主人要的一句话  ', { commit: '不该出现' }),
  )
  check('t18 git 取不到时 latestCommitSubject 返回空串、不抛', butler.latestCommitSubject(join(tmpRoot, '没有这个目录')) === '')

  // ——————— 八、t19：已撤回的卡不进 §5，但 §4 仍要显示 ———————
  const t19Board = boardOf({
    mainline: 'M-撤回',
    butlerSession: 's-wd',
    cards: [
      { id: 'c50', status: 'blocked', title: '贪吃蛇 · 核心逻辑', note: '方向错了：此卡撤回。' },
      { id: 'c51', status: 'blocked', title: '等外部接口', note: '等对方回消息' },
      { id: 'c52', status: 'doing', title: '在途的活', sessionId: 's-wd' },
    ],
  })
  const t19Md = handoffMarkdown(t19Board, { title: '现状' })
  const t19s4 = section(t19Md, 4)
  const t19s5 = section(t19Md, 5)
  check('t19 已撤回的卡不在 §5', !t19s5.includes('c50'), t19s5.replace(/\n/g, ' | '))
  check('t19 已撤回的卡仍在 §4（让人知道有这么回事）', t19s4.includes('c50'), t19s4.replace(/\n/g, ' | '))
  check('t19 §4 把撤回标出来', t19s4.includes('已撤回'), t19s4.replace(/\n/g, ' | '))
  check('t19 普通 blocked 仍进 §5（不是一刀切）', t19s5.includes('c51'), t19s5.replace(/\n/g, ' | '))
  check('t19 doing 照旧进 §5', t19s5.includes('c52'))
  check(
    't19 isWithdrawnCard 只认 blocked + 撤回字样',
    isWithdrawnCard({ status: 'blocked', note: '方向错了，撤回' }) === true
      && isWithdrawnCard({ status: 'blocked', note: '等接口' }) === false
      && isWithdrawnCard({ status: 'doing', note: '撤回' }) === false,
  )
  check(
    't19 标题里写撤回也算（不只认 note）',
    isWithdrawnCard({ status: 'blocked', title: '贪吃蛇（作废）', note: '' }) === true,
  )

  // ——————— 九、t20：反斜杠路径完整保留，脱敏不放松 ———————
  // 真实形状：Windows 绝对路径里一串反斜杠，一个都不能丢。
  const WIN_PATH = 'C:\\a\\b\\c'
  const DEEP_PATH = 'C:\\Users\\demo\\Documents\\some-workspace\\20261029_demo-project'
  reset()
  const t20Res = await writeHandoff(boardOf({
    mainline: 'M-路径',
    butlerSession: 's-path',
    cards: [
      { id: 'c60', status: 'done', title: '已收路径卡', note: '产物在 ' + WIN_PATH + ' 和 ' + DEEP_PATH },
      { id: 'c61', status: 'blocked', title: '卡在某个目录', note: '卡在 ' + WIN_PATH },
    ],
  }))
  const t20Text = typeof t20Res.path === 'string' ? readFileSync(t20Res.path, 'utf8') : ''
  check('t20 普通 Windows 路径 C:\\a\\b\\c 完整保留', t20Text.includes(WIN_PATH), t20Text.split('\n').find((l) => l.includes('c60')) ?? '')
  check('t20 深层路径一个反斜杠都不少', t20Text.includes(DEEP_PATH))
  check('t20 路径没被压成连写（some-workspace20261029 那种）', !t20Text.includes('some-workspace20261029'))

  // 脱敏是本职，不能为了保路径把它关了：同一份档里敏感行照样要被遮蔽。
  reset()
  const t20MaskRes = await writeHandoff(boardOf({
    mainline: 'M-脱敏',
    butlerSession: 's-mask',
    cards: [
      { id: 'c62', status: 'done', title: '带凭据的卡', note: 'token: abc123def456 放在 ' + WIN_PATH },
      { id: 'c63', status: 'done', title: '带内网地址的卡', note: '服务在 192.168.1.20:8080' },
    ],
  }))
  const t20MaskText = typeof t20MaskRes.path === 'string' ? readFileSync(t20MaskRes.path, 'utf8') : ''
  check('t20 形似 token 的内容仍被脱敏', !t20MaskText.includes('abc123def456'), '')
  check('t20 内网地址仍被脱敏', !t20MaskText.includes('192.168.1.20'))
  check('t20 遮蔽行确实落进档里', t20MaskText.includes('[已按禁写规则遮蔽]'), String(t20MaskRes.masked))

  // 上游转义把反斜杠吃成控制字符时：不静默、换成可见标记（不能假装路径是好的）。
  const ctrl = visibleControls('源：default-workspace\u008261029_dsh-butler')
  check('t20 控制字符换成可见标记', ctrl.text.includes('[U+0082]') && ctrl.fixed === 1, ctrl.text)
  check('t20 正常文本不被改动', visibleControls('C:\\a\\b\\c').text === 'C:\\a\\b\\c' && visibleControls('C:\\a\\b\\c').fixed === 0)

  // ——————— 十、t21：交接被拒必须给非 0 退出码（跑真 CLI） ———————
  // 这两条走子进程，验的是「调用方能不能拿到信号」——纯函数测不出来。
  reset()
  const BUTLER_ID = 'session-00000000-0000-0000-0000-0000000000aa'
  const OTHER_ID = 'session-00000000-0000-0000-0000-0000000000bb'
  writeFileSync(join(tmpRoot, 'board.json'), JSON.stringify({
    project: '临时板',
    mainline: 'M-退出码',
    butler: { sessionId: BUTLER_ID, claimedAt: '2026-01-01T00:00:00.000Z' },
    cards: [{ id: 'c70', status: 'doing', title: '在途', sessionId: BUTLER_ID }],
    proposals: [],
  }, null, 2), 'utf8')
  const cliScript = join(tmpRoot, 'scripts', 'butler.mjs')
  // 子进程 stdio 走临时文件而不是管道（同 test/all.mjs:19）：Windows 沙箱禁管道 stdio，
  // spawn 会 EPERM。跑完照旧从文件里把 stdout 读回来，断言写法不用变。
  let cliSeq = 0
  const runCli = (...argv) => {
    cliSeq += 1
    const outFile = join(tmpRoot, 'cli-' + cliSeq + '.out')
    const errFile = join(tmpRoot, 'cli-' + cliSeq + '.err')
    const fo = openSync(outFile, 'w')
    const fe = openSync(errFile, 'w')
    let result
    try {
      result = spawnSync(process.execPath, [cliScript, 'handoff', ...argv], {
        cwd: tmpRoot,
        stdio: ['ignore', fo, fe],
        timeout: 30000,
      })
    } finally {
      closeSync(fo)
      closeSync(fe)
    }
    return {
      status: typeof result.status === 'number' ? result.status : 1,
      signal: result.signal ?? '',
      stdout: readFileSync(outFile, 'utf8'),
      stderr: readFileSync(errFile, 'utf8'),
      error: result.error,
    }
  }

  const notRoot = runCli('--as', BUTLER_ID)
  check('t21 不带 --caller root → 退出码非 0', notRoot.status !== 0, 'code=' + notRoot.status)
  check('t21 不带 --caller root → 打出禁止字样', String(notRoot.stdout).includes('禁止发起交接'), String(notRoot.stdout).trim())

  const notButler = runCli('--caller', 'root', '--as', OTHER_ID)
  check('t21 非管家会话发起 → 退出码非 0', notButler.status !== 0, 'code=' + notButler.status)
  check('t21 非管家会话发起 → 打出禁止统筹', String(notButler.stdout).includes('禁止统筹'), String(notButler.stdout).trim())

  // 反面对照：管家自己发起能过闸（否则上面两条可能只是「什么都跑不通」）。
  const okRun = runCli('--caller', 'root', '--as', BUTLER_ID)
  check('t21 管家发起 → 退出码 0（对照组）', okRun.status === 0, 'code=' + okRun.status + ' ' + String(okRun.stdout).trim())

  // ——————— 十一、t23：多行 prompt / note 不能把 §3/§4 的列表冲散 ———————
  // 真实板里 c29~c32 的 prompt 都是 1000~1800 字、几十个换行，还带「## 要做的」和编号列表。
  // 原样拼在「- c29 标题」后面，后面的内容就顶格成独立段落，整节层次全散。
  const MULTI_PROMPT = [
    '任务卡 t99：给管家 CLI 加验收闸 — 指令：只改 scripts/butler.mjs 和测试',
    '',
    '## 要做的',
    '1. STATUS 集合加 review',
    '2. 派出去的卡不许自己 done',
    '- 注意：不要动 src/dsh-butler/',
  ].join('\n')
  const MULTI_NOTE = '第一行备注\n\n## 小标题\n- 列表项甲\n- 列表项乙'
  const t23Board = boardOf({
    mainline: 'M-多行',
    butlerSession: 's-multi',
    cards: [
      { id: 'c80', status: 'done', title: '已收的多行备注卡', note: MULTI_NOTE },
      { id: 'c81', status: 'doing', title: '在途的多行指令卡', sessionId: 's-multi', prompt: MULTI_PROMPT },
      { id: 'c82', status: 'review', title: '待验收的多行指令卡', prompt: MULTI_PROMPT },
      { id: 'c83', status: 'doing', title: '没有指令的卡' },
      { id: 'c84', status: 'blocked', title: '卡住的多行备注卡', note: MULTI_NOTE },
    ],
  })
  const t23Md = handoffMarkdown(t23Board, { title: '现状' })
  const t23s3 = section(t23Md, 3)
  const t23s4 = section(t23Md, 4)
  const t23s4Lines = t23s4.split('\n').filter((line) => line.trim())

  // 结构：§3/§4 里不许再冒出顶格的标题行或游离的编号行。
  check('t23 §3 没有被多行 note 冲散（没有顶格标题）', !/^##\s/m.test(t23s3), t23s3.replace(/\n/g, ' | '))
  check('t23 §4 没有被多行 prompt 冲散（没有顶格标题）', !/^##\s/m.test(t23s4), t23s4.split('\n').slice(0, 4).join(' | '))
  check('t23 §4 没有游离的编号行（prompt 里的「1.」没独立成段）', !t23s4Lines.some((line) => /^\d+\.[ \t]/.test(line)), t23s4Lines.find((line) => /^\d+\.[ \t]/.test(line)) ?? '')
  check(
    't23 §4 每一行要么是卡项「- 」要么是挂在卡项下的「  指令：」',
    t23s4Lines.every((line) => line.startsWith('- ') || line.startsWith('  指令：')),
    t23s4Lines.filter((line) => !line.startsWith('- ') && !line.startsWith('  指令：')).join(' | '),
  )
  check(
    't23 §3 每张已收的卡都还是「- 」开头的一行',
    t23s3.split('\n').filter((line) => line.trim()).every((line) => line.startsWith('- ')),
    t23s3.replace(/\n/g, ' | '),
  )
  check('t23 §4 卡项数没被拆多（5 张卡 = 4 行卡项 + 2 行指令）', t23s4Lines.length === 6, 'lines=' + t23s4Lines.length)

  // 内容：prompt 压平、截断、带省略号，并指回 board.json。
  const flatPrompt = MULTI_PROMPT.replace(/\s+/g, ' ').trim()
  const brief = promptBrief(MULTI_PROMPT)
  check('t23 promptBrief 压成单行（换行变空格）', !brief.includes('\n') && brief.startsWith('任务卡 t99：'), JSON.stringify(brief.slice(0, 40)))
  check('t23 promptBrief 截到 100 字并补省略号', brief.length === 101 && brief.endsWith('…'), 'len=' + brief.length)
  check('t23 promptBrief 是原文的真前缀', flatPrompt.startsWith(brief.slice(0, -1)))
  check('t23 §4 指令行带省略号', t23s4.includes('…'))
  check('t23 §4 指回 board.json 的完整 prompt', t23s4.includes('完整见 board.json 的 c81.prompt'), t23s4Lines.find((line) => line.includes('完整见')) ?? '')
  check('t23 短 prompt 不截断、不加省略号', promptBrief('只回一句话：你的会话 id。') === '只回一句话：你的会话 id。', promptBrief('只回一句话：你的会话 id。'))
  check('t23 prompt 为空 → 空串（不是空串加省略号）', promptBrief('') === '' && promptBrief('   \n  ') === '')

  // 没有 prompt 的卡：一行「指令：」都不许出。
  // 只数行首带缩进的指令行——prompt 正文自己也可能含「指令：」三个字，整节 count 会误判。
  const directiveLines = t23s4Lines.filter((line) => /^\s+指令：/.test(line))
  check('t23 只有 2 张有 prompt 的卡出指令行', directiveLines.length === 2, 'count=' + directiveLines.length)
  check('t23 c83（无 prompt）后面不跟指令行', !/c83[^\n]*\n\s+指令：/.test(t23s4), t23s4Lines.find((line) => line.includes('c83')) ?? '')
  // 空 prompt 字段（不是 undefined）也不能冒出「指令：」。
  const t23Blank = handoffMarkdown(boardOf({
    mainline: 'M-空指令',
    butlerSession: 's-blank',
    cards: [{ id: 'c85', status: 'doing', title: '空 prompt 的卡', prompt: '   ' }],
  }), { title: '现状' })
  check('t23 prompt 只有空白 → 也不出「指令：」', !/^\s+指令：/m.test(section(t23Blank, 4)), section(t23Blank, 4).replace(/\n/g, ' | '))

  // ——————— 十二、t36：归档卡不进 §3，§4/§5 天然也进不去 ———————
  // 归档 = 干完了但想留记录、不占版面（t33）。交接档 §3 要是把归档卡也列出来，
  // 几十张历史卡就把这一节压满——同一个问题换个地方重演。
  const t36Board = boardOf({
    mainline: 'M-归档',
    butlerSession: 's-arch',
    cards: [
      { id: 'c90', status: 'done', title: '在板的已收卡', note: '证据在 handoff/' },
      { id: 'c91', status: 'done', title: '已归档的已收卡', archivedAt: '2026-11-01T00:00:00.000Z' },
      { id: 'c92', status: 'doing', title: '在途的活', sessionId: 's-arch' },
    ],
  })
  const t36Md = handoffMarkdown(t36Board, { title: '现状' })
  // 不带 --title 的那一份：§2 走自动生成路径（t18 的逻辑），单独留一份来验。
  const t36MdNoTitle = handoffMarkdown(t36Board, {})
  const t36s3 = section(t36Md, 3)
  const t36s4 = section(t36Md, 4)
  const t36s5 = section(t36Md, 5)
  check('t36 已归档的 done 卡不出现在 §3', !t36s3.includes('c91'), t36s3.replace(/\n/g, ' | '))
  check('t36 未归档的 done 卡仍在 §3', t36s3.includes('c90'), t36s3.replace(/\n/g, ' | '))
  check('t36 未归档 done 卡的 note 照旧带上', t36s3.includes('证据在 handoff/'), t36s3.replace(/\n/g, ' | '))
  check('t36 归档卡不进 §4', !t36s4.includes('c91'), t36s4.replace(/\n/g, ' | '))
  check('t36 归档卡不进 §5', !t36s5.includes('c91'), t36s5.replace(/\n/g, ' | '))
  check('t36 在板的卡照旧进 §4/§5', t36s4.includes('c92') && t36s5.includes('c92'))

  // 全归档：§3 空态必须说「归档了」，不能是「还没有收的卡」（那是假话，会让人以为活没干过）。
  const t36AllArchived = handoffMarkdown(boardOf({
    mainline: 'M-全归档',
    butlerSession: 's-allarch',
    cards: [
      { id: 'c93', status: 'done', title: '已归档甲', archivedAt: '2026-11-01T00:00:00.000Z' },
      { id: 'c94', status: 'done', title: '已归档乙', archivedAt: '2026-11-02T00:00:00.000Z' },
    ],
  }), { title: '现状' })
  const t36s3All = section(t36AllArchived, 3)
  check('t36 全归档 → §3 不写「还没有收的卡」', !t36s3All.includes('还没有收的卡'), t36s3All.replace(/\n/g, ' | '))
  check('t36 全归档 → §3 说明是归档了', t36s3All.includes('归档'), t36s3All.replace(/\n/g, ' | '))
  check('t36 全归档 → §3 报出归档张数 2', t36s3All.includes('2 张'), t36s3All.replace(/\n/g, ' | '))
  check('t36 全归档 → 归档卡本身不在 §3', !t36s3All.includes('c93') && !t36s3All.includes('c94'), t36s3All.replace(/\n/g, ' | '))

  // 一张 done 都没有（也没归档）：还是原来那句，不许被上面的文案改掉。
  const t36None = handoffMarkdown(boardOf({
    mainline: 'M-无done',
    butlerSession: 's-none',
    cards: [{ id: 'c95', status: 'doing', title: '在途', sessionId: 's-none' }],
  }), { title: '现状' })
  check('t36 一张 done 都没有 → §3 仍是「还没有收的卡」', section(t36None, 3).includes('还没有收的卡'), section(t36None, 3).replace(/\n/g, ' | '))

  // 归档判据只有 archivedAt 一根轴：空串/false 不算归档（否则手改数据能把卡凭空藏掉）。
  check(
    't36 isCardArchived 只认有值的 archivedAt',
    isCardArchived({ status: 'done', archivedAt: '2026-11-01' }) === true
      && isCardArchived({ status: 'done' }) === false
      && isCardArchived({ status: 'done', archivedAt: '' }) === false
      && isCardArchived({ status: 'done', archivedAt: null }) === false,
  )

  // t18-t23 回归总闸：上面那堆改动一个字都不能碰到它们的结论。
  check('t36 回归 §2 仍自动生成（不是占位符）', section(t36MdNoTitle, 2).trim() !== PLACEHOLDER && section(t36MdNoTitle, 2).includes('c92'), section(t36MdNoTitle, 2).trim())
  check('t36 回归 §5 仍排除撤回卡', !section(t19Md, 5).includes('c50'))
  check('t36 回归 多行 prompt 仍被压平（§4 无顶格标题）', !/^##\s/m.test(section(t23Md, 4)))
} finally {
  // 临时目录整个端掉，真实目录从未被写。
  rmSync(tmpRoot, { recursive: true, force: true })
}

console.log(failures.length ? `\n${failures.length} 项失败\n- ` + failures.join('\n- ') : '\n全绿')
process.exit(failures.length ? 1 : 0)
