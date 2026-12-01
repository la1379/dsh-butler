// test/_lib/assert.mjs —— 全部测试套共用的「收尾格式」。
//
// 为什么要有它：18 套各写各的 check()，收尾一行有三种写法——
//   「全绿（共 10 条断言）」「全绿（37 项）」「全绿」（连数字都没有）。
// 格式不统一，test/all.mjs 就没法可靠地数出总断言数（正则硬抓会漏）。
// 所以把「数数」和「收尾一行」收进这里，输出固定两种：
//   全绿（N 条断言）
//   M 条失败 / 共 N 条
// 有跳过时在后面补「（跳过 K 条）」，没有跳过时一个字节都不变。
// 再跟一行机器读的标记（各套的旧收尾行照旧打印，解析只认带前缀的行，不冲突）：
//   ::butler-suite:: {"checks":37,"failures":0}
//   ::butler-suite:: {"checks":35,"failures":0,"skips":2}
//
// 跳过（skip）：某些断言只在本机真数据上才有意义（比如「板上真有 c1 这张卡」，
// 分享出去的仓库里只有 board.example.json）。这种断言**该跳就跳，但要跳得响**：
// 一行 `SKIP  <跳了什么>  <为什么>` 打出来，计进标记行的 skips，不算失败、不影响退出码。
//
// 用法一（all.mjs 用的，不需要改各套）：
//   BUTLER_TEST_REPORT=1 node --import ./test/_lib/assert.mjs test/smoke.mjs
//   --import 在套的代码之前跑，这里 hook 住 stdout，按行数 PASS/FAIL/SKIP，
//   进程收尾时补一行统一格式。数据来源是套自己打印的每条结果行，不猜。
//
// 用法二（新写的套直接调用，不用预载）：
//   import { createReporter } from './_lib/assert.mjs'
//   const { check, skip, finish } = createReporter()
//   check('标题对得上', title === 'x')
//   skip('真卡内容', '本机没有 board.json')
//   finish()            // 打印统一收尾 + 设 process.exitCode，不 process.exit
//
// 判定成败只看退出码：本模块只设 process.exitCode，绝不调 process.exit
// （Windows 上 exit 撞 libuv 会崩成 -1073740791）。
//
// 旧套不 import 这个文件也能用 skip()：import 一句就生效，跳过照样进标记行。

import { writeSync } from 'node:fs'

// 机器读的标记：唯一前缀，all.mjs 只认这一行。
export const MARK = '::butler-suite::'

// 全绿一行。有跳过时补一句，没有跳过时跟以前一字不差。
export const summaryPass = (checks, skips = 0) =>
  skips ? `全绿（${checks} 条断言，跳过 ${skips} 条）` : `全绿（${checks} 条断言）`

// 有失败一行。
export const summaryFail = (failures, checks, skips = 0) => (skips
  ? `${failures} 条失败 / 共 ${checks} 条（跳过 ${skips} 条）`
  : `${failures} 条失败 / 共 ${checks} 条`)

// 收尾用的人读那一行（只这一处拼格式，别在别处手写）。
export function formatSummary(checks, failures, skips = 0) {
  if (!Number.isInteger(checks) || checks < 0) {
    throw new TypeError('断言条数必须是 >= 0 的整数，收到：' + String(checks))
  }
  if (!Number.isInteger(failures) || failures < 0) {
    throw new TypeError('失败条数必须是 >= 0 的整数，收到：' + String(failures))
  }
  if (!Number.isInteger(skips) || skips < 0) {
    throw new TypeError('跳过条数必须是 >= 0 的整数，收到：' + String(skips))
  }
  return failures ? summaryFail(failures, checks, skips) : summaryPass(checks, skips)
}

// 机器读那一行（带换行）。跳过数只在非 0 时写进去：
// 没有跳过的套，标记行跟改动前一个字节都不差。
export function formatMarker(checks, failures, skips = 0) {
  const data = { checks, failures }
  if (skips) data.skips = skips
  return MARK + ' ' + JSON.stringify(data) + '\n'
}

// —— 跳过 ——
// 「跳过了什么」必须打出来，不许悄悄吞掉。行格式固定 `SKIP  <label>  <why>`：
// 预载的 autoReporter 按这一行数跳过数，reporter 自己用下面的计数器，两条路一致。
const skipState = { count: 0, labels: [] }

/** 记一条跳过。label 要说清跳了什么，why 要说清为什么。跳过不算失败。 */
export function skip(label, why = '') {
  if (!label) throw new TypeError('跳过必须说清跳的是什么（label 不能为空）')
  skipState.count += 1
  skipState.labels.push(String(label))
  const line = 'SKIP  ' + String(label) + (why ? '  ' + why : '') + '\n'
  // 走 process.stdout.write（不是 writeSync 直写 fd）：预载的 autoReporter 要按行数它，
  // 直写 fd 就绕过去了。跳过发生在跑的过程中，不是收尾，异步写不会丢。
  try {
    process.stdout.write(line)
  } catch {
    try {
      writeSync(1, line)
    } catch {
      // 连 stdout 都写不出去也不能让测试崩。
    }
  }
  return true
}

/** 本进程到目前为止跳过了几条（reporter / 标记行用）。 */
export const skipCount = () => skipState.count

const markerRe = /::butler-suite:: (\{[^\n]*\})/g
const passLineRe = /^PASS {2}/
const failLineRe = /^FAIL {2}/
const skipLineRe = /^SKIP {2}/

// 从一套的 stdout 里取出它报的断言数。取最后一条标记（多次打印时以最后一次为准）。
// 取不到就返回 null —— 调用方必须显式报出来，绝不许当成 0。
// 返回 { checks, failures, skips }，skips 缺省 0（老格式的标记行没有这个字段）。
export function parseSummary(stdout) {
  const text = typeof stdout === 'string' ? stdout : ''
  let found = null
  for (const match of text.matchAll(markerRe)) {
    let data
    try {
      data = JSON.parse(match[1])
    } catch {
      continue
    }
    if (!Number.isInteger(data?.checks) || !Number.isInteger(data?.failures)) continue
    if (data.checks < 0 || data.failures < 0 || data.failures > data.checks) continue
    const skips = Number.isInteger(data.skips) && data.skips > 0 ? data.skips : 0
    found = { checks: data.checks, failures: data.failures, skips }
  }
  return found
}

// 新套直接用的 reporter：自己维护计数、自己打印两种结果行。
export function createReporter({ stream = process.stdout, title = '' } = {}) {
  const failures = []
  let checks = 0
  let skips = 0
  let finished = false

  const check = (label, ok, extra = '') => {
    checks += 1
    stream.write((ok ? 'PASS  ' : 'FAIL  ') + label + (extra ? '  ' + extra : '') + '\n')
    if (!ok) failures.push(String(label))
    return Boolean(ok)
  }

  // 跳过的走这里：只打一行 SKIP，不算断言、不算失败。
  const skip = (label, why = '') => {
    skips += 1
    const line = 'SKIP  ' + String(label) + (why ? '  ' + why : '') + '\n'
    try {
      stream.write(line)
    } catch {
      // 写不出去也不能把退出搞崩；计数已经加上，收尾行照样报得出来。
    }
    return true
  }

  const finish = () => {
    if (finished) return { checks, failures: failures.slice(), skips }
    finished = true
    if (failures.length) {
      stream.write(failures.length + ' 条失败：\n')
      for (const item of failures) stream.write('- ' + item + '\n')
    }
    stream.write(formatSummary(checks, failures.length, skips) + '\n')
    stream.write(formatMarker(checks, failures.length, skips))
    process.exitCode = failures.length ? 1 : 0
    return { checks, failures: failures.slice(), skips }
  }

  return {
    title,
    check,
    skip,
    finish,
    failures,
    get checks() {
      return checks
    },
    get skips() {
      return skips
    },
  }
}

// —— 下面是「预载模式」：把现有各套的 PASS/FAIL 行数出来，收尾补一行统一格式 ——

export function installAutoReporter() {
  let checks = 0
  let failures = 0
  let skips = 0
  let tail = ''
  let done = false

  const realWrite = process.stdout.write.bind(process.stdout)

  const countLine = (line) => {
    if (passLineRe.test(line)) {
      checks += 1
      return
    }
    if (failLineRe.test(line)) {
      checks += 1
      failures += 1
      return
    }
    if (skipLineRe.test(line)) skips += 1
  }

  process.stdout.write = function patchedWrite(chunk, encoding, callback) {
    let text = ''
    if (typeof chunk === 'string') text = chunk
    else if (chunk instanceof Uint8Array) text = Buffer.from(chunk).toString('utf8')
    if (text) {
      const lines = (tail + text).split('\n')
      tail = lines.pop() ?? ''
      for (const line of lines) countLine(line)
    }
    return realWrite(chunk, encoding, callback)
  }

  const emit = () => {
    if (done) return
    done = true
    if (tail) countLine(tail) // 收尾没换行的最后一条也算上
    tail = ''
    // 套自己直接调了 skip() 的，计数器比它打的行更准（行可能被重定向或截断）。
    if (skipState.count > skips) skips = skipState.count
    const out = formatSummary(checks, failures, skips) + '\n' + formatMarker(checks, failures, skips)
    // 收尾一律同步写 fd 1：process.exit 之后异步写会丢，这个坑吃过。
    try {
      writeSync(1, out)
    } catch {
      // 写不出去也不能把退出搞崩：至少退出码还是对的。
    }
  }

  // 有些套收尾调 process.exit()。'exit' 事件在 process.exit() 和自然结束两种情况下
  // 都会同步触发，所以不需要（也不该）在这里包 process.exit。
  process.on('exit', emit)
}

if (process.env.BUTLER_TEST_REPORT === '1') installAutoReporter()
