// test/dispatch-preview.mjs —— 派卡前预览（POST /butler/api/preview）。
//
// 为什么要有这条路：以前面板上点「派出去」，后端立刻建会话、把
// 「卡正文 + 范围 + 工人守则」拼起来发过去，人在派之前一个字都看不到。
// 于是问题全在派出去之后才暴露（前提写错、scope 漏了临时目录、兜底正文太干），
// 只能 abort 重来。预览把要发出去的那段话原样摊开给人看、能改、点通过才真派。
//
// 这一套只验后端那一半，五件事：
//   1. 三段都进来：卡正文 + `## 范围` + 守则开头
//   2. segments 三段按同一个分隔符拼起来，**正好等于** text
//      （防止重构后 preview 和 dispatch 各拼一遍，拼出两种结果）
//   3. 卡上没写 prompt → fromCardPrompt=false，且 segments.card 是那句兜底原文
//   4. 卡上没写 scope → segments.scope 是空串，text 里没有 `## 范围`
//   5. 只读：调用前后 board.json 的 sha256 一模一样
//   6. 卡不存在 → ok:false，error 里带卡号
//   7. 只认 POST：GET /butler/api/preview 落 404
//   8. permission 跟 dispatch 同一套优先级（卡 > 派卡默认档）
//
// 全程只碰临时目录：板、工人守则两层都造在临时目录里，
// 不读真实 board.json、不读真实 src/dsh-butler/工人守则*.md、不写 ~/.dsh。
// （c97：守则分通用层 + 本仓库层，两层的板目录候选都要在这里占住，
//   否则第二层会退到插件自带那份，断言就不再确定了。）
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../src/dsh-butler/index.js'
import { createReporter } from './_lib/assert.mjs'

const { check, finish } = createReporter()

// dispatch 里那句兜底正文，一字不差抄在这儿当断言基准。
// 抄一份是有意的：它就是「工人真的会收到的字」，改了两边会同时红。
const fallbackBody = (card) =>
  `任务卡 ${card.id}：${card.title}\n\n目标是把这个活干完，干完写交接：干完什么、还剩什么、下一步是什么。`

const SEP = '\n\n---\n\n'
const RULES_HEAD = '# 工人守则（预览桩）'
const RULES_TEXT = RULES_HEAD + '\n\n> 派卡时随 prompt 一起下发，所有工人会话共用。\n\n## 只做卡上那件事\n\n做到就停。\n'
const LOCAL_HEAD = '# 工人守则·本仓库层（预览桩）'
const LOCAL_TEXT = LOCAL_HEAD + '\n\n只有这个仓库成立的规则。\n'

const root = mkdtempSync(join(tmpdir(), 'butler-preview-'))
const boardPath = join(root, 'board.json')
// 守则放在板目录里：readWorkerRules 的板目录候选优先于插件自带，
// 所以在临时目录各放一份就能把「读真实源码那两份」换成确定的字符串。
writeFileSync(join(root, '工人守则.md'), RULES_TEXT, 'utf8')
writeFileSync(join(root, '工人守则.local.md'), LOCAL_TEXT, 'utf8')

const CARDS = [
  // 三段齐全的卡：正文 + 范围 + 守则都该出现在 text 里。
  {
    id: 'c1', title: '三段齐全的活', status: 'todo',
    prompt: '先看一眼再派：卡正文第一句。',
    scope: ['src/dsh-butler/index.js', 'test/dispatch-preview.mjs'],
  },
  // 没写正文的卡：走兜底。
  { id: 'c2', title: '没写正文的活', status: 'todo', scope: ['src/a.js'] },
  // 没写范围的卡：text 里不该有 `## 范围`。
  { id: 'c3', title: '没写范围的活', status: 'todo', prompt: '只有正文，没有范围。' },
  // 卡上写了一个不在 PERMISSION_PRESETS 里的档：预览要如实回显，
  // 让人当场看出「这张卡的档写错了」，而不是替它改成一个合法值。
  { id: 'c4', title: '权限档写错的活', status: 'todo', prompt: '权限档写错了。', permission: 'accept-edits' },
]
const writeBoard = (cards = CARDS) =>
  writeFileSync(boardPath, JSON.stringify({ project: '预览测试', mainline: '派卡前先看一眼', cards }, null, 2) + '\n', 'utf8')
writeBoard()

const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex')

const routes = []
// create/prompt 都记下来：「预览不该建会话」这条靠它验，不靠读源码。
const calls = []
const ctx = {
  connection: { requestRejection: () => undefined },
  effect: (fn) => fn(),
  webServer: { register: (route) => { routes.push(route); return { dispose() {} } } },
  sessionController: {
    create: async () => { calls.push('create'); return { sessionId: 'session-preview1' } },
    prompt: async () => { calls.push('prompt') },
    rename: async (sessionId, label) => ({ title: label }),
    resolveAgent: async (id) => ({ agent: { session: { id } } }),
  },
  inject: (deps, callback) => { callback({}); return () => {} },
}
// 派卡默认档显式写进来：第 8 条断言要的就是「卡上没写时回这个档」。
apply(ctx, { boardPath, workspaceCwd: root, dispatchDefaultPermission: 'danger-full-access', settleIntervalMs: 0 })

const route = routes.find((item) => item.kind === 'prefix' && item.path === '/butler/api')

async function hit(action, init = {}) {
  let raw = ''
  let status = 0
  const res = {
    statusCode: 0,
    setHeader() {},
    end(text) { raw = String(text); status = this.statusCode },
  }
  const req = {
    method: init.method ?? 'GET',
    url: '/butler/api/' + action,
    on(event, fn) {
      if (init.body && event === 'data') fn(Buffer.from(JSON.stringify(init.body)))
      if (event === 'end') fn()
    },
  }
  await route.handler(req, res)
  let data = null
  try { data = JSON.parse(raw) } catch { /* 非 JSON 就留 null */ }
  return { status, data, raw }
}

const preview = (cardId) => hit('preview', { method: 'POST', body: { cardId } })
const cardOf = (id) => CARDS.find((card) => card.id === id)

// ————————————————————————————————————————————————
// 一、三段都进来 + 分隔符
// ————————————————————————————————————————————————
const before = sha256(boardPath)
calls.length = 0

let r = await preview('c1')
const pv1 = r.data ?? {}
check('preview 回 ok:true', pv1.ok === true, JSON.stringify(pv1).slice(0, 200))
check('HTTP 状态是 200', r.status === 200, String(r.status))
check('带回 cardId / title / status',
  pv1.cardId === 'c1' && pv1.title === cardOf('c1').title && pv1.status === 'todo',
  JSON.stringify({ cardId: pv1.cardId, title: pv1.title, status: pv1.status }))
check('text 里有卡正文第一句', String(pv1.text ?? '').includes('先看一眼再派：卡正文第一句。'),
  String(pv1.text ?? '').slice(0, 120))
check('text 里有 `## 范围`', String(pv1.text ?? '').includes('## 范围'), '')
check('text 里有守则开头那句', String(pv1.text ?? '').includes(RULES_HEAD + '\n\n> 派卡时随 prompt 一起下发'),
  String(pv1.text ?? '').slice(-120))
check('卡上写了 prompt → fromCardPrompt=true', pv1.fromCardPrompt === true, String(pv1.fromCardPrompt))
check('bytes 是 text 的 utf8 字节数', pv1.bytes === Buffer.byteLength(String(pv1.text ?? ''), 'utf8'),
  String(pv1.bytes))

// 第二件事：三段拼起来必须正好等于 text。
// 这条是防「重构后 preview 和 dispatch 各拼一遍」——两处拼法一旦飘开，
// 预览给人看的就不是工人真收到的那段话，整个功能就成了骗人的。
const seg = pv1.segments ?? {}
check('segments 三段齐全（都非空）',
  typeof seg.card === 'string' && seg.card.length > 0
  && typeof seg.scope === 'string' && seg.scope.length > 0
  && typeof seg.rules === 'string' && seg.rules.length > 0,
  JSON.stringify({ card: seg.card?.length, scope: seg.scope?.length, rules: seg.rules?.length }))
check('segments 用两个分隔符拼起来正好等于 text',
  [seg.card, seg.scope, seg.rules].filter(Boolean).join(SEP) === pv1.text,
  JSON.stringify(String(pv1.text ?? '').slice(0, 60)))
check('segments.card 就是卡上写的那句正文', seg.card === cardOf('c1').prompt, JSON.stringify(seg.card))
check('segments.scope 带上了卡上的路径',
  seg.scope.includes('- `src/dsh-butler/index.js`') && seg.scope.includes('- `test/dispatch-preview.mjs`'),
  JSON.stringify(String(seg.scope ?? '').slice(0, 120)))

// c97：守则两层的拼接顺序。通用层在前、本仓库层在后，中间一个空行。
// 顺序反了的话工人先读到「目录白名单」再读「只做卡上那件事」，规则就压不住跑偏。
check('segments.rules 里两层都在',
  String(seg.rules ?? '').includes(RULES_HEAD) && String(seg.rules ?? '').includes(LOCAL_HEAD),
  JSON.stringify(String(seg.rules ?? '').slice(0, 160)))
check('segments.rules 通用层在本仓库层前面（空行分隔）',
  String(seg.rules ?? '').startsWith(RULES_HEAD)
  && String(seg.rules ?? '').includes(RULES_TEXT.trim() + '\n\n' + LOCAL_TEXT.trim()),
  JSON.stringify(String(seg.rules ?? '').slice(-160)))

// ————————————————————————————————————————————————
// 二、兜底正文
// ————————————————————————————————————————————————
r = await preview('c2')
const pv2 = r.data ?? {}
check('没写正文的卡：fromCardPrompt=false', pv2.fromCardPrompt === false, String(pv2.fromCardPrompt))
check('没写正文的卡：segments.card 是那句兜底原文',
  pv2.segments?.card === fallbackBody(cardOf('c2')),
  JSON.stringify(String(pv2.segments?.card ?? '').slice(0, 80)))
check('没写正文的卡：text 里也能看到兜底原文',
  String(pv2.text ?? '').includes(fallbackBody(cardOf('c2'))), '')

// ————————————————————————————————————————————————
// 三、没范围就不该长出「## 范围」
// ————————————————————————————————————————————————
r = await preview('c3')
const pv3 = r.data ?? {}
check('没写范围的卡：segments.scope 是空串', pv3.segments?.scope === '', JSON.stringify(pv3.segments?.scope))
check('没写范围的卡：text 里没有 `## 范围`',
  !String(pv3.text ?? '').includes('## 范围'), String(pv3.text ?? '').slice(0, 60))
check('没写范围的卡：text 仍然由两段拼成', [pv3.segments?.card, pv3.segments?.rules].filter(Boolean).join(SEP) === pv3.text, '')

// ————————————————————————————————————————————————
// 四、只读：不写盘、不建会话
// ————————————————————————————————————————————————
const after = sha256(boardPath)
check('preview 调用前后 board.json 的 sha256 完全一致', before === after, before.slice(0, 16) + ' vs ' + after.slice(0, 16))
check('preview 没建会话、没发消息', calls.length === 0, JSON.stringify(calls))

// ————————————————————————————————————————————————
// 五、卡不存在 / 只认 POST
// ————————————————————————————————————————————————
r = await preview('nope-c99')
check('卡不存在 → ok:false', r.data?.ok === false, JSON.stringify(r.data))
check('卡不存在的 error 里带卡号', String(r.data?.error ?? '').includes('nope-c99'), String(r.data?.error))
check('卡不存在也是 200（业务失败不是服务器故障）', r.status === 200, String(r.status))

r = await hit('preview')
check('GET /butler/api/preview → 404', r.status === 404, String(r.status))
check('GET 的 404 里写明没有这个动作', String(r.data?.error ?? '').includes('preview'), String(r.data?.error))

// ————————————————————————————————————————————————
// 六、权限档跟 dispatch 同一套优先级
// ————————————————————————————————————————————————
r = await preview('c4')
check("卡上写 permission='accept-edits' → 预览照样回 'accept-edits'",
  r.data?.permission === 'accept-edits', String(r.data?.permission))
check('该卡的 fromCardPrompt 仍是 true', r.data?.fromCardPrompt === true, String(r.data?.fromCardPrompt))

r = await preview('c2')
check("卡上没写 → 回 config 的 dispatchDefaultPermission（'danger-full-access'）",
  r.data?.permission === 'danger-full-access', String(r.data?.permission))

// 卡上写了就盖掉默认档——跟 dispatch 的 `card || 默认` 是同一个顺序。
// 这里再断言一次「两个档不会糊在一起」：写了卡的就不再是默认档。
check('卡上的档压过默认档（不是两者拼起来的怪值）',
  (await preview('c1')).data?.permission === 'danger-full-access'
  && (await preview('c4')).data?.permission === 'accept-edits', '')

// 收尾：回到干净的板，别留半截状态给后面的用例（本套只有一套板，这只是保险）。
writeBoard()

finish()
rmSync(root, { recursive: true, force: true })
