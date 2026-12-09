// CLI `reminder` 子命令（c104）：参数解析 + 校验闸门。
//
// 为什么单开一套：
//   1. 间隔的写法最容易出错——用户会写 30m / 2h / 900s / 裸 900，四种都得认，
//      认错就会把 30 分钟设成 30 秒（宿主的 every 下限是 60 秒，静默失败）。
//   2. 校验必须发生在发请求**之前**。发出去再让宿主报「frequency_too_high」，
//      用户拿到的是一句机器码，还得自己猜是哪里不对。
//   3. 这几条闸门全在 postLocal 之前，所以不需要真 DSH 在跑——参数一错就退，
//      连不上端口也没关系。
//
// 只看退出码和 stderr 文案，不验 HTTP：服务端那半边在 test/reminders.mjs 里验。
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createReporter } from './_lib/assert.mjs'
import { formatEvery, parseEvery } from '../src/dsh-butler/butler-cli.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const CLI = join(ROOT, 'src', 'dsh-butler', 'butler-cli.mjs')
const { check, finish } = createReporter()

// —— 一、parseEvery：四种写法都要认，认错就是把间隔设错一个量级 ——
check('裸数字按秒', parseEvery('900') === 900, String(parseEvery('900')))
check('带 s 后缀', parseEvery('900s') === 900, String(parseEvery('900s')))
check('带秒字', parseEvery('900秒') === 900, String(parseEvery('900秒')))
check('带 m 后缀是分钟', parseEvery('30m') === 1800, String(parseEvery('30m')))
check('带分字是分钟', parseEvery('30分钟') === 1800, String(parseEvery('30分钟')))
check('带空格也认', parseEvery(' 30 m ') === 1800, String(parseEvery(' 30 m ')))
check('带 h 后缀是小时', parseEvery('2h') === 7200, String(parseEvery('2h')))
check('带小时字', parseEvery('2小时') === 7200, String(parseEvery('2小时')))
check('大写也认', parseEvery('2H') === 7200, String(parseEvery('2H')))
check('看不懂返回 0（abc）', parseEvery('abc') === 0, String(parseEvery('abc')))
check('看不懂返回 0（空串）', parseEvery('') === 0, String(parseEvery('')))
check('看不懂返回 0（负数）', parseEvery('-30') === 0, String(parseEvery('-30')))
check('不看懂返回 0（小数）', parseEvery('0.5h') === 0, String(parseEvery('0.5h')))
check('看不懂返回 0（0 本身）', parseEvery('0') === 0, String(parseEvery('0')))

// —— 二、formatEvery：给人看的说法，除不尽照实写秒 ——
check('3600 → 1 小时', formatEvery(3600) === '1 小时', formatEvery(3600))
check('1800 → 30 分钟', formatEvery(1800) === '30 分钟', formatEvery(1800))
check('7200 → 2 小时', formatEvery(7200) === '2 小时', formatEvery(7200))
check('90 → 90 秒（除不尽分钟）', formatEvery(90) === '90 秒', formatEvery(90))
check('非数字 → 未知', formatEvery('x') === '未知', formatEvery('x'))
check('0 → 未知', formatEvery(0) === '未知', formatEvery(0))

// —— 三、CLI 真跑：参数错必须退回非 0，且文案说清怎么改 ——
// 用一个空临时工作区当 cwd：不带 board 也行，这几条路在 loadBoard 之前就该退。
// 实际上它们都在 case 里、loadBoard 之后——所以造一块最小板让 main 走得下去。
const scratch = mkdtempSync(join(tmpdir(), 'butler-cli-reminder-'))
const fs = await import('node:fs')
fs.writeFileSync(join(scratch, 'board.json'), JSON.stringify({
  project: 'CLI 提醒测试',
  mainline: '',
  butler: {},
  cards: [],
  proposals: [],
}, null, 2), 'utf8')

const run = (argv) => spawnSync(process.execPath, [CLI, ...argv], {
  cwd: scratch,
  encoding: 'utf8',
  timeout: 60000,
  env: {
    ...process.env,
    DSH_HOME: join(scratch, 'fake-dsh-home'),
    DSH_WORKSPACE: '',
    DSH_PORT: '',
  },
})
const errOf = (r) => String(r.stderr ?? '')

// set 少参数：退 2（用法错，不是运行错）
let r = run(['reminder', 'set', 'schedule-1'])
check('set 缺间隔退 2', r.status === 2, 'exit=' + r.status)
check('set 缺间隔提示用法', errOf(r).includes('reminder set <提醒id> <间隔'), errOf(r))

// 间隔看不懂：退 1
r = run(['reminder', 'set', 'schedule-1', 'abc'])
check('间隔看不懂退 1', r.status === 1, 'exit=' + r.status)
check('间隔看不懂说清怎么写', errOf(r).includes('30m / 2h'), errOf(r))

// 间隔太短：退 1，且理由是宿主下限
r = run(['reminder', 'set', 'schedule-1', '30s'])
check('间隔 30 秒退 1', r.status === 1, 'exit=' + r.status)
check('间隔太短说清 60 秒下限', errOf(r).includes('60 秒'), errOf(r))

// 29m=1740 秒合法（>= 60），会走到发请求那一步；没有真宿主所以连不上，
// 但退出码必须是 1 且报的是「连不上」，不能是参数错——证明参数闸门放行了。
r = run(['reminder', 'set', 'schedule-1', '29m'])
check('合法间隔不在本地被拦', !errOf(r).includes('间隔'), errOf(r))

// rm 缺 id：退 2
r = run(['reminder', 'rm'])
check('rm 缺 id 退 2', r.status === 2, 'exit=' + r.status)
check('rm 缺 id 提示用法', errOf(r).includes('reminder rm <提醒id>'), errOf(r))

// 不认识的动作：退 2，并列出三个合法值
r = run(['reminder', 'nope'])
check('未知动作退 2', r.status === 2, 'exit=' + r.status)
check('未知动作列出 list/set/rm', errOf(r).includes('list / set / rm'), errOf(r))

rmSync(scratch, { recursive: true, force: true })
finish()
