// test/dispatch-preview.mjs —— 派卡前预览（POST /butler/api/preview）。
//
// 为什么要有这条路：以前面板上点「派出去」，后端立刻建会话、把
// 「卡正文 + 范围 + 工人守则」拼起来发过去，人在派之前一个字都看不到。
// 于是问题全在派出去之后才暴露（前提写错、scope 漏了临时目录、兜底正文太干），
// 只能 abort 重来。预览把要发出去的那段话原样摊开给人看、能改、点通过才真派。
//
// 这一套只验后端那一半，八件事：
//   1. 三段都进来：卡正文 + `## 范围` + 守则开头
//   2. segments 三段按同一个分隔符拼起来，**正好等于** text
//      （防止重构后 preview 和 dispatch 各拼一遍，拼出两种结果）
//   3. 卡上没写 prompt → fromCardPrompt=false、canDispatch=false，预览里走兜底
//      给人看空态，但 dispatch 必须 ok:false 且一个会话都不建（硬闸门）
//   4. 没写 scope 也不写 readScope → segments.scope 是空串，text 里没有 `## 范围`
//   4b. scope / readScope 四种组合（只有可改 / 只有只读 / 两段都有 / 都空）的渲染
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
const SKILLS_HEAD = '## 这张卡点名的 skill'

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
  // 没写正文的卡：2026-12-12 起**不许派**（硬闸门）。预览仍然要能打开——
  // 人要看见「你现在什么都没写」，所以这段继续走兜底，但 canDispatch 是 false。
  { id: 'c2', title: '没写正文的活', status: 'todo', scope: ['src/a.js'] },
  // 没写范围的卡：text 里不该有 `## 范围`。
  { id: 'c3', title: '没写范围的活', status: 'todo', prompt: '只有正文，没有范围。' },
  // 卡上写了一个不在 PERMISSION_PRESETS 里的档：预览要如实回显，
  // 让人当场看出「这张卡的档写错了」，而不是替它改成一个合法值。
  { id: 'c4', title: '权限档写错的活', status: 'todo', prompt: '权限档写错了。', permission: 'accept-edits' },
  // —— 只读参考（readScope）四种组合，都要能看出差别 ——
  // c5：只有 scope（老样子）。
  { id: 'c5', title: '只有可改范围', status: 'todo', prompt: '只有 scope。', scope: ['src/a.js'] },
  // c6：只有 readScope：第二段单独出现，第一段（只允许改动）一个都不出现。
  { id: 'c6', title: '只有只读参考', status: 'todo', prompt: '只有 readScope。', readScope: ['docs/spec.md'] },
  // c7：两段都有，顺序必须是「可改」在前、「只读」在后。
  {
    id: 'c7', title: '两段都有', status: 'todo', prompt: '两段都有。',
    scope: ['src/b.js'], readScope: ['project.md', 'docs/'],
  },
  // c8：两段都空：一个字都不该长出来。
  { id: 'c8', title: '两段都空', status: 'todo', prompt: '两段都空。' },
  // c9：卡上点名了 skill：工人正文里要多一段「这张卡点名的 skill」。
  {
    id: 'c9', title: '点名 skill 的活', status: 'todo', prompt: '先读 skill 再动手。',
    skills: ['coding-skill', 'docx'],
  },
  // c10：skills 是空数组：等于没点名，一个字都不该长出来（老卡行为不变）。
  { id: 'c10', title: 'skills 空数组', status: 'todo', prompt: '没有点名任何 skill。', skills: [] },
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
// skills 键一定在（c1 没点名 skill，所以是空串）：老卡多一个空键不算变化，少一个键才是。
check('c1 没点名 skill：segments.skills 键在，值是空串', seg.skills === '', JSON.stringify(seg.skills))
check('segments 按顺序拼起来正好等于 text',
  [seg.card, seg.scope, seg.skills, seg.rules].filter(Boolean).join(SEP) === pv1.text,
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
// 二、没写正文：预览照样能打开，但**它不许派**（2026-12-12 硬闸门）
// ————————————————————————————————————————————————
// 兜底正文留着只为一件事：让人在审阅区看见「你现在什么都没写」。
// 真派卡那条路不许拿它兜——以前工人收到「任务卡 c12：标题 / 目标是把这个活干完」，
// 拿不到输入就跑到外面翻目录，最后照着一张同名的图干完了。
r = await preview('c2')
const pv2 = r.data ?? {}
check('没写正文的卡：fromCardPrompt=false', pv2.fromCardPrompt === false, String(pv2.fromCardPrompt))
check('没写正文的卡：canDispatch=false（预览里明确说这张卡派不出去）',
  pv2.canDispatch === false, String(pv2.canDispatch))
check('没写正文的卡：segments.card 是那句兜底原文（只给预览看）',
  pv2.segments?.card === fallbackBody(cardOf('c2')),
  JSON.stringify(String(pv2.segments?.card ?? '').slice(0, 80)))
check('没写正文的卡：text 里也能看到兜底原文',
  String(pv2.text ?? '').includes(fallbackBody(cardOf('c2'))), '')

// 真派：直接打 dispatch，必须被拒，而且**一个会话都不许建**。
calls.length = 0
const badDispatch = await hit('dispatch', { method: 'POST', body: { cardId: 'c2' } })
check('没写正文的卡：dispatch 返回 ok:false', badDispatch.data?.ok === false, JSON.stringify(badDispatch.data).slice(0, 200))
check('没写正文的卡：报错是那句人话（说清怎么办，不是只说「不能派」）',
  String(badDispatch.data?.error ?? '').includes('这张卡没写正文，工人收到的只有一行标题'),
  String(badDispatch.data?.error))
check('没写正文的卡：报错里说了「先把要做的事写进卡里再派」',
  String(badDispatch.data?.error ?? '').includes('先把要做的事写进卡里再派'), String(badDispatch.data?.error))
check('没写正文的卡：sessionController.create 一次都没调', calls.length === 0, JSON.stringify(calls))
check('没写正文的卡：HTTP 还是 200（业务失败不是服务器故障）', badDispatch.status === 200, String(badDispatch.status))

// 对照：写了正文的同一张板，dispatch 照常成立——证明上面那条拒的不是「所有派卡都拒了」。
calls.length = 0
const goodDispatch = await hit('dispatch', { method: 'POST', body: { cardId: 'c3' } })
check('对照：写了正文的卡 dispatch 成功', goodDispatch.data?.ok === true, JSON.stringify(goodDispatch.data).slice(0, 200))
check('对照：写了正文的卡确实建了会话', calls.includes('create'), JSON.stringify(calls))
// 卡 c3 被推成 doing 了，后面的断言还要读它，先把它改回去。
writeBoard()
calls.length = 0

// ————————————————————————————————————————————————
// 三、没范围就不该长出「## 范围」
// ————————————————————————————————————————————————
r = await preview('c3')
const pv3 = r.data ?? {}
check('没写范围的卡：segments.scope 是空串', pv3.segments?.scope === '', JSON.stringify(pv3.segments?.scope))
check('没写范围的卡：text 里没有 `## 范围`',
  !String(pv3.text ?? '').includes('## 范围'), String(pv3.text ?? '').slice(0, 60))
check('没写范围的卡：text 仍然由两段拼成',
  [pv3.segments?.card, pv3.segments?.scope, pv3.segments?.skills, pv3.segments?.rules].filter(Boolean).join(SEP) === pv3.text, '')

// ————————————————————————————————————————————————
// 三之二、scope / readScope 四种组合的渲染
// ————————————————————————————————————————————————
// 这一段是 `scopeBlockOf` 的正面规格：可改段、只读段、两段的顺序、都空时的空串。
// 四种组合都断一遍，因为最容易错的是「只有只读段时把可改段也渲染成一个空标题」。
const WRITE_HEAD = '这张卡**只允许改动**下面这些路径：'
const READ_HEAD = '下面这些是**只读参考**，可以读，但一个字节都不许改：'

// ① 只有 scope
const onlyWrite = (await preview('c5')).data?.segments?.scope ?? ''
check('只有 scope：段落里只有「只允许改动」那一段',
  onlyWrite.includes(WRITE_HEAD) && !onlyWrite.includes(READ_HEAD), JSON.stringify(onlyWrite.slice(0, 160)))
check('只有 scope：带上了 `## 范围` 标题', onlyWrite.startsWith('## 范围'), JSON.stringify(onlyWrite.slice(0, 40)))
check('只有 scope：路径渲染成反引号子弹', onlyWrite.includes('- `src/a.js`'), JSON.stringify(onlyWrite.slice(0, 160)))

// ② 只有 readScope：第二段单独出现，第一段一个字都不该有
const onlyRead = (await preview('c6')).data?.segments?.scope ?? ''
check('只有 readScope：段落里有「只读参考」那一段',
  onlyRead.includes(READ_HEAD), JSON.stringify(onlyRead.slice(0, 160)))
check('只有 readScope：**没有**「只允许改动」那一段（不长空标题）',
  !onlyRead.includes(WRITE_HEAD), JSON.stringify(onlyRead.slice(0, 160)))
check('只有 readScope：照样带 `## 范围` 标题', onlyRead.startsWith('## 范围'), JSON.stringify(onlyRead.slice(0, 40)))
check('只有 readScope：路径渲染成反引号子弹', onlyRead.includes('- `docs/spec.md`'), JSON.stringify(onlyRead.slice(0, 160)))
// 只有只读段时那句「别的文件可以读…回到上面这些路径继续」不该出现：
// 「上面这些路径」指的是不许改的那批，拼上去自相矛盾。
check('只有 readScope：不拼「回到上面这些路径继续」那句（它属于可改段）',
  !onlyRead.includes('回到上面这些路径继续'), JSON.stringify(onlyRead.slice(-160)))

// ③ 两段都有：顺序「可改」在前、「只读」在后
const both = (await preview('c7')).data?.segments?.scope ?? ''
check('两段都有：可改段和只读段都在',
  both.includes(WRITE_HEAD) && both.includes(READ_HEAD), JSON.stringify(both.slice(0, 200)))
check('两段都有：可改段在只读段**前面**（顺序不能反）',
  both.indexOf(WRITE_HEAD) >= 0 && both.indexOf(WRITE_HEAD) < both.indexOf(READ_HEAD),
  String(both.indexOf(WRITE_HEAD)) + ' vs ' + String(both.indexOf(READ_HEAD)))
check('两段都有：两边的路径都在', both.includes('- `src/b.js`') && both.includes('- `project.md`') && both.includes('- `docs/`'),
  JSON.stringify(both.slice(0, 240)))
check('两段都有：`## 范围` 只出现一次', both.split('## 范围').length === 2, String(both.split('## 范围').length))
check('两段都有：两个小标题各只出现一次',
  both.split(WRITE_HEAD).length === 2 && both.split(READ_HEAD).length === 2, '')

// ④ 两段都空：一个字节都不长（不能凭空长出 `## 范围`）
const neither = (await preview('c8')).data?.segments?.scope ?? ''
check('两段都空：segments.scope 是空串', neither === '', JSON.stringify(neither))
check('两段都空：text 里没有 `## 范围`',
  !String((await preview('c8')).data?.text ?? '').includes('## 范围'), '')

// 兜底口径：拼出来的就是完整的——segments 用同一个分隔符拼回去必须正好等于 text。
// 这条对 c7（两段都在）也断一次，防止「scope 段拼进 text 时被再包一层」。
const pv7 = (await preview('c7')).data ?? {}
check('两段都有时：segments 拼回去还是正好等于 text',
  [pv7.segments?.card, pv7.segments?.scope, pv7.segments?.skills, pv7.segments?.rules].filter(Boolean).join(SEP) === pv7.text, '')
check('两段都有时：bytes 是 text 的 utf8 字节数',
  pv7.bytes === Buffer.byteLength(String(pv7.text ?? ''), 'utf8'), String(pv7.bytes))

// ————————————————————————————————————————————————
// 三之三、卡上点名的 skill（skills）：多一段，顺序在范围之后、守则之前
// ————————————————————————————————————————————————
// 起因：工人会话里有 skill 清单也有 skill 工具，但卡上不点名它就不主动去读（c107：135 帧 0 次 skill 调用）。
// 卡上写了 skills 就在正文里点名，并明说「不会自己加载」；没写就一个字都不长。
const pv9 = (await preview('c9')).data ?? {}
check('点名 skill 的卡：segments.skills 非空', typeof pv9.segments?.skills === 'string' && pv9.segments.skills.length > 0, '')
check('点名 skill 的卡：段落带标题', String(pv9.segments?.skills ?? '').startsWith(SKILLS_HEAD),
  JSON.stringify(String(pv9.segments?.skills ?? '').slice(0, 60)))
check('点名 skill 的卡：两个名字都在',
  ['- `coding-skill`', '- `docx`'].every((item) => String(pv9.segments?.skills ?? '').includes(item)), '')
check('点名 skill 的卡：段落里说了「不会自己加载」', String(pv9.segments?.skills ?? '').includes('不会自己加载'), '')
check('点名 skill 的卡：text 里有这一段', String(pv9.text ?? '').includes(SKILLS_HEAD), '')
check('点名 skill 的卡：顺序是 范围 → skill → 守则（skill 段紧挨守则）',
  (() => {
    const text = String(pv9.text ?? '')
    return text.indexOf(SKILLS_HEAD) < text.indexOf('## 只做卡上那件事')
  })(), '')
check('点名 skill 的卡：segments 拼回去正好等于 text',
  [pv9.segments?.card, pv9.segments?.skills, pv9.segments?.rules].filter(Boolean).join(SEP) === pv9.text, '')

const pv10 = (await preview('c10')).data ?? {}
check('skills 空数组的卡：segments.skills 是空串', pv10.segments?.skills === '', JSON.stringify(pv10.segments?.skills))
check('skills 空数组的卡：text 里没有 skill 段',
  !String(pv10.text ?? '').includes(SKILLS_HEAD), String(pv10.text ?? '').slice(0, 80))
check('skills 空数组的卡：segments 拼回去正好等于 text',
  [pv10.segments?.card, pv10.segments?.rules].filter(Boolean).join(SEP) === pv10.text, '')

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
