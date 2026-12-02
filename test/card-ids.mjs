// 发号器（card-ids.js）与两道闸（后端 assignIdsToFresh、CLI nextId）的行为对齐。
//
// 要防的病，来自本板真实长出来的样子：109 张卡里 67 张 c*、42 张 t*，
// c1..c35 之后突然插进 t4 t5 t1 t2 t3 t6..t43，然后又切回 c36。
// 根因是三份发号逻辑各数各的：CLI 只认 `^c(\d+)$`、面板又自己数了一遍、
// 后端 mergeCards 对新卡压根不验 id。三份都不认对方发的号，
// 于是同一张板上能同时存在 c5 和 t5 两个「5 号」，人一看就觉得乱。
//
// 这套测三件事：
//   一、纯函数 card-ids.js：认号不认前缀、只增不复用、边界（数字 id / 带后缀 / 描述型）
//   二、CLI 的 nextId 与 card-ids.js 行为一致（两份实现在两个文件里，必须对得上）
//   三、后端发号闸 assignIdsToFresh：真跑 POST /butler/api/board，
//       验「没 id 的新卡拿到号」「撞号的被换号并记 idWas」「旧卡的号绝不动」
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { duplicateNumbers, isGeneratedId, nextId, usedNumbers } from '../src/dsh-butler/card-ids.js'
import { createReporter } from './_lib/assert.mjs'

// 后端会起一个 60 秒的 settle 定时器，测试里不需要它跑。
globalThis.setInterval = () => 0
globalThis.clearInterval = () => {}

const { check, finish } = createReporter({ title: '发号器（card-ids）' })

// ————————————————————————————————————————————————
// 一、纯函数 card-ids.js
// ————————————————————————————————————————————————
const ids = (...list) => list.map((id) => ({ id }))

check('空板从 c1 开始', nextId([]) === 'c1', nextId([]))
check('c1..c3 之后是 c4', nextId(ids('c1', 'c2', 'c3')) === 'c4', nextId(ids('c1', 'c2', 'c3')))
// 这条是本板病根的直接回归：板上一批卡叫 t1 t2 t3，CLI 只认 c 前缀，
// 于是从 c1 重新数——新卡拿了 c1，而板上「1 号」已经有一张 t1 了。
check('全是 t 前缀时也认号（t1..t3 → c4，不再是 c1）',
  nextId(ids('t1', 't2', 't3')) === 'c4', nextId(ids('t1', 't2', 't3')))
check('混着 c 和 t：按所有前缀的最大号往上走（c1,t5,c3 → c6）',
  nextId(ids('c1', 't5', 'c3')) === 'c6', nextId(ids('c1', 't5', 'c3')))
// 只增不复用：删卡留下的洞不补。复用会让卡 note 里写的「见 c5」
// 指到后来那张新卡上，比留着洞更危险。
check('删卡留的洞不补（c1,c3 → c4，不去填 c2）',
  nextId(ids('c1', 'c3')) === 'c4', nextId(ids('c1', 'c3')))
check('手写成数字的 id 也算号（"id": 5 → c6）',
  nextId([{ id: 5 }]) === 'c6', nextId([{ id: 5 }]))
// c1-改 是「c1 的改名版」，不是 1 号占位；c1a 同理。只有纯数字算号。
check('带后缀的不算号（c1,c1-改 → c2）',
  nextId(ids('c1', 'c1-改')) === 'c2', nextId(ids('c1', 'c1-改')))
// 描述型 id 是另一套命名法（这次在「微机原理大作业」那板上见到 26 个
// s1-bridge / s3-pinmap 这种），不该参与数字号分配，也不该被当成 1 号。
check('描述型 id 不参与（s1-bridge,s5-doc → c1）',
  nextId(ids('s1-bridge', 's5-doc')) === 'c1', nextId(ids('s1-bridge', 's5-doc')))
check('有 c2 时描述型照样不干扰（c2 + s1-bridge → c3）',
  nextId(ids('c2', 's1-bridge')) === 'c3', nextId(ids('c2', 's1-bridge')))
check('两位数按数值比（c9,c10,c11 → c12）',
  nextId(ids('c9', 'c10', 'c11')) === 'c12', nextId(ids('c9', 'c10', 'c11')))
check('提议用 p 前缀单独发号（p1,p2 → p3）',
  nextId(ids('p1', 'p2'), 'p') === 'p3', nextId(ids('p1', 'p2'), 'p'))
// 提议是单独的列表，正常情况下里面只有 p*。但「认号不认前缀」这条规则
// 对任何列表都成立：列表里混进一张 c98，下一个号就得从 99 起，不能又发个 p5 去撞。
check('提议列表里混进 c98 时也认号（p1,p2,c98 → p99）',
  nextId(ids('p1', 'p2', 'c98'), 'p') === 'p99', nextId(ids('p1', 'p2', 'c98'), 'p'))
check('前缀传了非字母会被剔掉（5 → c）', nextId(ids('c1'), '5') === 'c2', nextId(ids('c1'), '5'))
check('undefined 当 c 前缀', nextId(ids('c1'), undefined) === 'c2', nextId(ids('c1'), undefined))

check('usedNumbers 跨前缀收号',
  [...usedNumbers(ids('c1', 't9', 'k3', 's1-bridge', 'c2-改'))].sort((a, b) => a - b).join(',') === '1,3,9',
  [...usedNumbers(ids('c1', 't9', 'k3', 's1-bridge', 'c2-改'))].join(','))
check('空列表 usedNumbers 是空集', usedNumbers([]).size === 0, String(usedNumbers([]).size))
check('usedNumbers 容忍缺 id / null 项',
  usedNumbers([{ id: 'c1' }, {}, null, { id: null }]).size === 1, String(usedNumbers([{ id: 'c1' }, {}, null]).size))

// 重号体检：只报不修（历史上同时发过号，该留哪个只有人知道）。
const dup = duplicateNumbers(ids('c5', 't5', 'c6'))
check('重号体检能报出 c5 与 t5 撞了 5 号',
  dup.length === 1 && dup[0].number === 5 && dup[0].ids.join(',') === 'c5,t5',
  JSON.stringify(dup))
check('没重号时体检结果为空', duplicateNumbers(ids('c5', 'c6')).length === 0,
  JSON.stringify(duplicateNumbers(ids('c5', 'c6'))))
check('纯数字 id 与 c 号撞也算重号',
  duplicateNumbers([{ id: 7 }, { id: 'c7' }]).length === 1,
  JSON.stringify(duplicateNumbers([{ id: 7 }, { id: 'c7' }])))

check('isGeneratedId 认 c1', isGeneratedId('c1') === true, String(isGeneratedId('c1')))
check('isGeneratedId 认数字 5', isGeneratedId(5) === true, String(isGeneratedId(5)))
check('isGeneratedId 不认描述型 s1-bridge', isGeneratedId('s1-bridge') === false, String(isGeneratedId('s1-bridge')))
check('isGeneratedId 不认空', isGeneratedId('') === false, String(isGeneratedId('')))

// ————————————————————————————————————————————————
// 二、CLI 的 nextId 与 card-ids.js 行为一致
// ————————————————————————————————————————————————
// 两份实现分别在 butler-cli.mjs 和 card-ids.js：CLI 那份不能 import（要能单独拷出去跑，
// 见 cli-portable.mjs「插件包那份与 scripts/butler.mjs 逐字相同」），所以只能靠这套比对。
const cliSource = readFileSync(new URL('../src/dsh-butler/butler-cli.mjs', import.meta.url), 'utf8')
const cliNextId = (() => {
  // 从源码里把 nextId 那段抠出来跑：不 import 整个 CLI（那会执行 main）。
  // 用正则而不是 indexOf('\n}\n')——文件是 CRLF，换行符硬编会抠不出来。
  const match = cliSource.match(/function nextId\([\s\S]*?\n\}/)
  if (!match) return null
  // eslint-disable-next-line no-new-func
  return new Function(match[0] + '\nreturn nextId')()
})()

check('CLI 里能找到 nextId 实现', typeof cliNextId === 'function', typeof cliNextId)
if (typeof cliNextId === 'function') {
  // 同一张用例表喂给两边，逐条比。这条断言是「两份实现不许漂」的看守。
  const cases = [
    [],
    ['c1'],
    ['c1', 'c2', 'c3'],
    ['t1', 't2', 't3'],
    ['c1', 't5', 'c3'],
    ['c1', 'c3'],
    ['c1', 'c1-改'],
    ['s1-bridge', 's5-doc'],
    ['c2', 's1-bridge'],
    ['c9', 'c10', 'c11'],
    ['c1', 't42'],
  ]
  let same = true
  const diffs = []
  for (const list of cases) {
    const a = nextId(ids(...list))
    const b = cliNextId(ids(...list), 'c')
    if (a !== b) {
      same = false
      diffs.push('[' + list.join(',') + '] card-ids=' + a + ' cli=' + b)
    }
  }
  check('CLI nextId 与 card-ids 在 11 组用例上完全一致', same, diffs.join('；') || '全一致')
  // 数字 id 这条 CLI 也要认（老板上手写过 `"id": 5` 这种）
  check('CLI nextId 也认手写数字 id', cliNextId([{ id: 5 }], 'c') === nextId([{ id: 5 }]),
    String(cliNextId([{ id: 5 }], 'c')))
  check('CLI nextId 也能发 p 前缀',
    cliNextId(ids('p1', 'p2'), 'p') === 'p3', String(cliNextId(ids('p1', 'p2'), 'p')))
}

// CLI 里还有一份 duplicateNumbers（board 输出时体检重号）。同样不能 import，
// 用正则抠出来跟 card-ids.js 的比。
const cliDuplicateNumbers = (() => {
  const match = cliSource.match(/function duplicateNumbers\([\s\S]*?\n\}/)
  if (!match) return null
  // eslint-disable-next-line no-new-func
  return new Function(match[0] + '\nreturn duplicateNumbers')()
})()

check('CLI 里能找到 duplicateNumbers 实现', typeof cliDuplicateNumbers === 'function', typeof cliDuplicateNumbers)
if (typeof cliDuplicateNumbers === 'function') {
  const dupCases = [
    ['c1', 't1'],
    ['c1', 't1', 'c2', 't2', 'c3'],
    ['c1', 'c2', 'c3'],
    ['c5', 't5', 'c6'],
    ['s1-bridge', 's1-other'],
    ['c1', 'c1-改'],
    ['c10', 't10', 'c9'],
  ]
  let dupSame = true
  const dupDiffs = []
  for (const list of dupCases) {
    const a = JSON.stringify(duplicateNumbers(ids(...list)).map((x) => [x.number, x.ids]))
    const b = JSON.stringify(cliDuplicateNumbers(ids(...list)).map((x) => [x.number, x.ids]))
    if (a !== b) {
      dupSame = false
      dupDiffs.push('[' + list.join(',') + '] card-ids=' + a + ' cli=' + b)
    }
  }
  check('CLI duplicateNumbers 与 card-ids 在 7 组用例上完全一致', dupSame, dupDiffs.join('；') || '全一致')
  // 结果要按号升序，不然 board 输出的提示会乱跳
  check('CLI duplicateNumbers 按号升序',
    JSON.stringify(cliDuplicateNumbers(ids('c9', 't9', 'c2', 't2')).map((x) => x.number)) === '[2,9]',
    JSON.stringify(cliDuplicateNumbers(ids('c9', 't9', 'c2', 't2')).map((x) => x.number)))
}

// ————————————————————————————————————————————————
// 二·五、board 的撞号提示按前缀分组（只改展示，不改判重）
// ————————————————————————————————————————————————
// 为什么单拎出来测：判重（duplicateNumbers）的语义是「按数字判」，必须保持不变；
// 但看板上「两个 c5」和「c25 + t25」的处置完全不同——前者是真撞号，后者是历史遗留。
// 展示层要分开、且真问题排前面，否则几十组历史遗留会把唯一的真撞号挤进「还有 N 组」。
const { boardSummary } = await import('../scripts/butler.mjs')
const dupBoard = {
  project: '撞号展示',
  mainline: '',
  butler: { sessionId: 'session-x' },
  cards: [
    { id: 'c25', title: '本工区卡住的' },
    { id: 't25', title: '早期手工批 25 号' },
    { id: 'c7', title: '真撞号甲' },
    { id: 'c07', title: '真撞号乙' },
  ],
  proposals: [],
}
const dupText = boardSummary(dupBoard)
check('撞号提示分开统计组数（1 组同前缀、1 组跨前缀）',
  dupText.includes('1 组同前缀、1 组跨前缀'), dupText.split('\n').filter((l) => l.includes('组卡撞号')).join(''))
check('同前缀撞号被标出「同前缀」',
  /7 号：c7、c07\s+← 同前缀/.test(dupText), dupText.split('\n').find((l) => l.includes('7 号')) ?? '')
check('跨前缀撞号被标出「跨前缀」',
  /25 号：c25、t25\s+← 跨前缀/.test(dupText), dupText.split('\n').find((l) => l.includes('25 号')) ?? '')
// 排序：同前缀（真问题）必须排在跨前缀前面，不受号大小影响
const line7 = dupText.split('\n').findIndex((l) => l.includes('7 号：'))
const line25 = dupText.split('\n').findIndex((l) => l.includes('25 号：'))
check('同前缀排前面（7 号在 25 号之前）', line7 >= 0 && line25 >= 0 && line7 < line25, line7 + ' / ' + line25)
// 判重语义没被展示层带走：c7/c07 仍是两组 id 原样，不合并、不改写
check('展示不改写 id 原文（c07 原样保留）', dupText.includes('c7、c07'), dupText.split('\n').find((l) => l.includes('7 号')) ?? '')

// ————————————————————————————————————————————————
// 三、后端发号闸：真跑 POST /butler/api/board
// ————————————————————————————————————————————————
const { apply } = await import('../src/dsh-butler/index.js')
const tmpRoot = mkdtempSync(join(tmpdir(), 'butler-card-ids-'))
// 这个套会往数据目录写 audit，别落到真实 ~/.dsh 里。
process.env.DSH_HOME = join(tmpRoot, 'dshhome')
const boardPath = join(tmpRoot, 'board.json')

const routes = []
const hostCtx = {
  connection: { requestRejection: () => undefined },
  effect: (fn) => fn(),
  webServer: { register: (route) => { routes.push(route); return { dispose() {} } } },
}
apply(hostCtx, { boardPath, workspaceCwd: tmpRoot })

const handler = (() => {
  const found = routes.find((r) => r.path === '/butler/api')
  return found?.handler ?? null
})()

const writeBoard = (cards) => {
  writeFileSync(boardPath, JSON.stringify({
    project: '发号测试',
    mainline: '',
    cards,
    proposals: [],
    updated: '2026-11-29T00:00:00.000Z',
  }, null, 2), 'utf8')
}

const postBoard = async (body) => {
  const req = Readable.from([Buffer.from(JSON.stringify(body), 'utf8')])
  req.method = 'POST'
  req.url = '/butler/api/board'
  req.headers = { 'content-type': 'application/json' }
  // isLoopback 读的是 req.socket.remoteAddress，宿主没有 connection 时走放行分支，
  // 但保险起见还是补上一个本机地址。
  req.socket = { remoteAddress: '127.0.0.1' }
  let payload = null
  const res = {
    statusCode: 200,
    headers: {},
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = value },
    end(text) { payload = JSON.parse(String(text)) },
  }
  await handler(req, res)
  return payload
}

const readBoard = () => JSON.parse(readFileSync(boardPath, 'utf8'))

check('路由注册成功（能找到 /butler/api）', typeof handler === 'function', typeof handler)

if (typeof handler === 'function') {
  // —— 3a. 没 id 的新卡：后端发号 ——
  writeBoard([{ id: 'c1', title: '老卡一' }, { id: 't9', title: '老卡九（t 前缀）' }])
  let res = await postBoard({ cards: [{ id: 'c1', title: '老卡一' }, { title: '新卡没给号' }] })
  let after = readBoard()
  const added = after.cards.find((c) => c.title === '新卡没给号')
  check('没 id 的新卡拿到了号', Boolean(added?.id), JSON.stringify(added))
  // 板上最大号是 t9（9 号），所以新卡该是 c10，不是 c2 也不是 c1
  check('发出来的号认所有前缀（t9 在板上 → 新卡 c10）', added?.id === 'c10', String(added?.id))
  check('没 id 被换号时不记 idWas（本来就没号，没什么可记）',
    added?.idWas === undefined, String(added?.idWas))
  check('旧卡的号一个没动', after.cards[0].id === 'c1' && after.cards[1].id === 't9',
    after.cards.map((c) => c.id).join(','))
  check('renumbered 为空表示这次没有换号', Array.isArray(res?.renumbered) && res.renumbered.length === 0,
    JSON.stringify(res?.renumbered))

  // —— 3b. 一次加两张没 id 的卡：号必须连着发，不能两张一个号 ——
  writeBoard([{ id: 'c3', title: '老卡三' }])
  await postBoard({ cards: [{ id: 'c3', title: '老卡三' }, { title: '新甲' }, { title: '新乙' }] })
  after = readBoard()
  const a1 = after.cards.find((c) => c.title === '新甲')
  const a2 = after.cards.find((c) => c.title === '新乙')
  check('同批两张新卡号不同', a1?.id !== a2?.id, String(a1?.id) + ' vs ' + String(a2?.id))
  check('同批两张新卡号连号（c4、c5）', a1?.id === 'c4' && a2?.id === 'c5',
    String(a1?.id) + ',' + String(a2?.id))

  // —— 3c. 带了号但和别的前缀撞了同一个号：换号并记 idWas ——
  // 这是本板真实的病根形状：板上已有一张 t5，脚本又发了一张 c5。
  // 两者 id 字符串不同（老逻辑只比 id，认为没撞），可「5 号」被用了两遍。
  writeBoard([{ id: 'c1', title: '老卡一' }, { id: 't5', title: '老卡五（t 前缀）' }])
  res = await postBoard({
    cards: [
      { id: 'c1', title: '老卡一' },
      { id: 't5', title: '老卡五（t 前缀）' },
      { id: 'c5', title: '想抢 5 号的新卡' },
    ],
  })
  after = readBoard()
  const stolen = after.cards.find((c) => c.title === '想抢 5 号的新卡')
  check('撞了别的前缀的同一个号会被换掉', stolen?.id !== 'c5', String(stolen?.id))
  // 板上已用号 1 和 5 → 下一个号是 c6
  check('换号后不撞（新卡拿到 c6）', stolen?.id === 'c6', String(stolen?.id))
  check('被换号的卡记下原号 idWas', stolen?.idWas === 'c5', String(stolen?.idWas))
  check('响应里 renumbered 报出这次换号',
    Array.isArray(res?.renumbered) && res.renumbered.some((x) => x.from === 'c5' && x.to === 'c6'),
    JSON.stringify(res?.renumbered))
  check('老卡 t5 的号没被抢走', after.cards.find((c) => c.title === '老卡五（t 前缀）')?.id === 't5',
    String(after.cards.find((c) => c.title === '老卡五（t 前缀）')?.id))
  // 换号不该让请求失败：用户点了加卡，卡必须落地。
  check('换号不算错误（ok 仍是 true）', res?.ok === true, String(res?.ok))

  // —— 3d. 人工起的描述型 id 原样保留，不参与数字号 ——
  writeBoard([{ id: 'c1', title: '老卡一' }])
  await postBoard({
    cards: [
      { id: 'c1', title: '老卡一' },
      { id: 's9-design', title: '人工编号的卡' },
    ],
  })
  after = readBoard()
  const manual = after.cards.find((c) => c.title === '人工编号的卡')
  check('描述型 id 原样保留（s9-design 不被改）', manual?.id === 's9-design', String(manual?.id))
  check('描述型 id 不算号，不记 idWas', manual?.idWas === undefined, String(manual?.idWas))

  // —— 3e. 改旧卡的其它字段：号一律不动 ——
  writeBoard([{ id: 'c7', title: '要改标题的卡', status: 'todo' }])
  await postBoard({ cards: [{ id: 'c7', title: '改过的主线标题', status: 'review' }] })
  after = readBoard()
  check('改字段不影响卡号', after.cards[0].id === 'c7', String(after.cards[0].id))
  check('改字段本身生效了', after.cards[0].title === '改过的主线标题' && after.cards[0].status === 'review',
    after.cards[0].title + '/' + after.cards[0].status)

  // —— 3f. 本板真实形状的回归：c* 与 t* 混着 ——
  // 老卡号一律不动（哪怕板上本来就重号，该由人决定留哪个），
  // 但**新卡不许再撞出第三个同号**。
  writeBoard([
    { id: 'c1', title: 'a' }, { id: 'c2', title: 'b' }, { id: 't4', title: 'c' },
    { id: 't1', title: 'd' }, { id: 't2', title: 'e' }, { id: 't3', title: 'f' },
    { id: 'c5', title: 'g' },
  ])
  await postBoard({
    cards: [
      { id: 'c1', title: 'a' }, { id: 'c2', title: 'b' }, { id: 't4', title: 'c' },
      { id: 't1', title: 'd' }, { id: 't2', title: 'e' }, { id: 't3', title: 'f' },
      { id: 'c5', title: 'g' },
      { title: '本板形状下的新卡' },
    ],
  })
  after = readBoard()
  const real = after.cards.find((c) => c.title === '本板形状下的新卡')
  // 板上已用号 1,2,3,4,5，最大 5 → 新卡 c6
  check('本板真实形状（c/t 混排）下新卡是 c6', real?.id === 'c6', String(real?.id))
  // 老卡的历史重号（c1/t1、c2/t2）保留不动，这是有意的选择：
  // 一次普通写板不该悄悄改人的历史编号。这里只验「没多出新的重号」。
  const dups = duplicateNumbers(after.cards)
  const numbers = dups.map((d) => d.number).sort((a, b) => a - b).join(',')
  check('没多出新的重号（历史 c1/t1、c2/t2 保留，6 号干净）',
    numbers === '1,2', numbers || '无重号')
  check('新卡号 6 没有被任何旧卡占用',
    !after.cards.some((c) => c !== real && c.id === 'c6'),
    after.cards.map((c) => c.id).join(','))
}

try {
  rmSync(tmpRoot, { recursive: true, force: true })
} catch {
  // 删不掉不算失败（Windows 偶尔被锁）
}

finish()
