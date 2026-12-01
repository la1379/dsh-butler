// test/_lib/assert.mjs —— 全部测试套共用的「收尾格式」。
//
// 为什么要有它：18 套各写各的 check()，收尾一行有三种写法——
//   「全绿（共 10 条断言）」「全绿（37 项）」「全绿」（连数字都没有）。
// 格式不统一，test/all.mjs 就没法可靠地数出总断言数（正则硬抓会漏）。
// 所以把「数数」和「收尾一行」收进这里，输出固定两种：
//   全绿（N 条断言）
//   M 条失败 / 共 N 条
// 再跟一行机器读的标记（各套的旧收尾行照旧打印，解析只认带前缀的行，不冲突）：
//   ::butler-suite:: {"checks":37,"failures":0}
//
// 用法一（all.mjs 用的，不需要改各套）：
//   BUTLER_TEST_REPORT=1 node --import ./test/_lib/assert.mjs test/smoke.mjs
//   --import 在套的代码之前跑，这里 hook 住 stdout，按行数 PASS/FAIL，
//   进程收尾时补一行统一格式。数据来源是套自己打印的每条断言结果，不猜。
//
// 用法二（新写的套直接调用，不用预载）：
//   import { createReporter } from './_lib/assert.mjs'
//   const { check, finish } = createReporter()
//   check('标题对得上', title === 'x')
//   finish()            // 打印统一收尾 + 设 process.exitCode，不 process.exit
//
// 判定成败只看退出码：本模块只设 process.exitCode，绝不调 process.exit
// （Windows 上 exit 撞 libuv 会崩成 -1073740791）。

import { writeSync } from 'node:fs'

// 机器读的标记：唯一前缀，all.mjs 只认这一行。
export const MARK = '::butler-suite::'

// 全绿一行。
export const summaryPass = (checks) => `全绿（${checks} 条断言）`

// 有失败一行。
export const summaryFail = (failures, checks) => `${failures} 条失败 / 共 ${checks} 条`

// 收尾用的人读那一行（只这一处拼格式，别在别处手写）。
export function formatSummary(checks, failures) {
  if (!Number.isInteger(checks) || checks < 0) {
    throw new TypeError('断言条数必须是 >= 0 的整数，收到：' + String(checks))
  }
  if (!Number.isInteger(failures) || failures < 0) {
    throw new TypeError('失败条数必须是 >= 0 的整数，收到：' + String(failures))
  }
  return failures ? summaryFail(failures, checks) : summaryPass(checks)
}

// 机器读那一行（带换行）。
export function formatMarker(checks, failures) {
  return MARK + ' ' + JSON.stringify({ checks, failures }) + '\n'
}

const markerRe = /::butler-suite:: (\{[^\n]*\})/g
const passLineRe = /^PASS {2}/
const failLineRe = /^FAIL {2}/

// 从一套的 stdout 里取出它报的断言数。取最后一条标记（多次打印时以最后一次为准）。
// 取不到就返回 null —— 调用方必须显式报出来，绝不许当成 0。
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
    found = { checks: data.checks, failures: data.failures }
  }
  return found
}

// 新套直接用的 reporter：自己维护计数、自己打印两种结果行。
export function createReporter({ stream = process.stdout, title = '' } = {}) {
  const failures = []
  let checks = 0
  let finished = false

  const check = (label, ok, extra = '') => {
    checks += 1
    stream.write((ok ? 'PASS  ' : 'FAIL  ') + label + (extra ? '  ' + extra : '') + '\n')
    if (!ok) failures.push(String(label))
    return Boolean(ok)
  }

  const finish = () => {
    if (finished) return { checks, failures: failures.slice() }
    finished = true
    if (failures.length) {
      stream.write(failures.length + ' 条失败：\n')
      for (const item of failures) stream.write('- ' + item + '\n')
    }
    stream.write(formatSummary(checks, failures.length) + '\n')
    stream.write(formatMarker(checks, failures.length))
    process.exitCode = failures.length ? 1 : 0
    return { checks, failures: failures.slice() }
  }

  return {
    title,
    check,
    finish,
    failures,
    get checks() {
      return checks
    },
  }
}

// —— 下面是「预载模式」：把现有各套的 PASS/FAIL 行数出来，收尾补一行统一格式 ——

export function installAutoReporter() {
  let checks = 0
  let failures = 0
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
    }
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
    const out = formatSummary(checks, failures) + '\n' + formatMarker(checks, failures)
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
