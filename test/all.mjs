// test/all.mjs —— 一条命令跑完全部测试，给出可核对的总断言数。
//
//   node test/all.mjs
//
// 每套一行（断言数 + 成败），最后一行为总计「N 套全绿，共 M 条断言」；
// 有跳过时是「N 套全绿，共 M 条断言（跳过 K 条）」。
//
// 三个关键取舍：
//   1. 成败只看退出码。套里判失败是 process.exitCode = 1，不看 stdout 关键字。
//   2. 断言数只认 test/_lib/assert.mjs 打的机器行 `::butler-suite:: {...}`。
//      各套原有的收尾文字（「全绿（共 N 条断言）」「M 项失败」等）照旧打印，
//      但这里不用正则去猜它们——猜出来的数字不可复算。
//   3. 解析不到断言数的套明确报成 `未报数`，绝不当 0 混进总数；
//      这种情况退出码也是 1（总数此时不可信）。
//
// 跳过（skips）：没有真数据时有些断言没意义（见 test/_lib/real-board.mjs），
// 套会打 `SKIP  …` 并把条数写进标记行的 skips 字段。跳过**不算失败**：
// 退出码只看失败数，跳过数单独汇总。所以少了 board.json 也不会红。
//
// 每套都用 --import 预载 test/_lib/assert.mjs 并在环境里开 BUTLER_TEST_REPORT=1：
// 那个 hook 数每套自己打印的 PASS/FAIL/SKIP 行，收尾补一行统一格式。
// 所以 18 套不用改一行代码就有统一收尾，新写的套也可以直接 import createReporter。
//
// 子进程 stdio 走临时文件而不是管道：Windows 沙箱禁管道 stdio（spawn 会 EPERM）。
// 也绝不 process.exit()：只设 process.exitCode。

import { spawnSync } from 'node:child_process'
import {
  closeSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { MARK, parseSummary } from './_lib/assert.mjs'

const TEST_DIR = dirname(fileURLToPath(import.meta.url))
const LIB = join(TEST_DIR, '_lib', 'assert.mjs')
const LIB_URL = pathToFileURL(LIB).href
const SELF = 'all.mjs'

const out = (text) => writeSync(1, text)

const suites = readdirSync(TEST_DIR)
  .filter((name) => name.endsWith('.mjs') && name !== SELF)
  .sort()

if (!suites.length) {
  out('没找到任何测试套：' + TEST_DIR + '\n')
  process.exitCode = 1
} else {
  main()
}

function main() {
  const scratch = mkdtempSync(join(tmpdir(), 'butler-all-'))
  const env = { ...process.env, BUTLER_TEST_REPORT: '1' }

  const rows = []
  out(`test/all.mjs —— 顺序跑 ${suites.length} 套\n\n`)

  suites.forEach((name, index) => {
    const tag = `[${String(index + 1).padStart(2)}/${suites.length}]`
    const label = name.replace(/\.mjs$/, '')
    const outFile = join(scratch, label + '.out')
    const errFile = join(scratch, label + '.err')
    const fo = openSync(outFile, 'w')
    const fe = openSync(errFile, 'w')
    let result
    try {
      result = spawnSync(process.execPath, ['--import', LIB_URL, join(TEST_DIR, name)], {
        cwd: dirname(TEST_DIR),
        env,
        stdio: ['ignore', fo, fe],
      })
    } finally {
      closeSync(fo)
      closeSync(fe)
    }

    const stdout = readFileSync(outFile, 'utf8')
    const stderr = readFileSync(errFile, 'utf8')
    const code = typeof result.status === 'number' ? result.status : 1
    const signal = result.signal ?? ''
    const reported = parseSummary(stdout)

    const row = { name, label, tag, code, signal, reported, stdout, stderr, spawnError: result.error }
    rows.push(row)

    const status = code === 0 ? 'PASS' : 'FAIL'
    const count = reported
      ? (reported.failures ? `${reported.failures} 条失败 / 共 ${reported.checks} 条` : `${reported.checks} 条断言`)
      : '未报数'
    const skipped = reported?.skips ? `  跳过 ${reported.skips} 条` : ''
    out(`${tag} ${pad(label, 14)} ${status}  ${count}${skipped}\n`)
  })

  report(rows)
  rmSync(scratch, { recursive: true, force: true })
}

function report(rows) {
  const failed = rows.filter((row) => row.code !== 0)
  const unreported = rows.filter((row) => !row.reported)
  const bad = rows.filter((row) => row.code !== 0 || !row.reported)

  if (bad.length) {
    out('\n' + '-' .repeat(56) + '\n')
    for (const row of bad) {
      const reason = row.code !== 0
        ? `退出码 ${row.code}${row.signal ? ' 信号 ' + row.signal : ''}`
        : '没报断言数'
      out(`\n${row.name} —— ${reason}\n`)
      if (row.spawnError) out('  起不来：' + String(row.spawnError.message ?? row.spawnError) + '\n')
      // 套自己的 FAIL 行最有信息量，直接摊出来，不用回去手敲。
      const failLines = row.stdout.split('\n').filter((line) => line.startsWith('FAIL  '))
      for (const line of failLines.slice(0, 20)) out('  ' + line + '\n')
      if (failLines.length > 20) out(`  …另有 ${failLines.length - 20} 条 FAIL\n`)
      const errTail = row.stderr.trim().split('\n').filter(Boolean).slice(-12)
      if (errTail.length) {
        out('  stderr：\n')
        for (const line of errTail) out('    ' + line + '\n')
      }
      // 有标记却解析不出来 = 标记本身坏了，点名，别静默。
      if (!row.reported && row.stdout.includes(MARK)) {
        out('  它打了标记行，但内容解析不出 checks/failures（标记格式被改坏了？）\n')
      }
    }
    out('\n' + '-'.repeat(56) + '\n')
  }

  const green = rows.filter((row) => row.code === 0 && row.reported)
  const total = green.reduce((sum, row) => sum + row.reported.checks, 0)
  const totalAll = rows.reduce((sum, row) => sum + (row.reported?.checks ?? 0), 0)
  const skips = green.reduce((sum, row) => sum + (row.reported.skips ?? 0), 0)

  // 跳过要跳得响：不只在每套那一行标个数，收尾前把跳过的条目本身摊出来。
  // 悄悄吞掉的跳过等于把断言删了还没人知道。
  const skippedRows = green.filter((row) => row.reported.skips)
  if (skippedRows.length) {
    out('\n跳过的条目（不算失败）：\n')
    for (const row of skippedRows) {
      const skipLines = row.stdout.split('\n').filter((line) => line.startsWith('SKIP  '))
      for (const line of skipLines) out(`  ${row.label}：${line.slice(6)}\n`)
      // 有跳过数却没打出 SKIP 行 = 计数和输出对不上，点名，别猜。
      if (skipLines.length !== row.reported.skips) {
        out(`  （${row.label} 报了跳过 ${row.reported.skips} 条，但只打出 ${skipLines.length} 行 SKIP）\n`)
      }
    }
  }

  if (!failed.length && !unreported.length) {
    const tail = skips ? `（跳过 ${skips} 条）` : ''
    out(`\n${rows.length} 套全绿，共 ${total} 条断言${tail}\n`)
    process.exitCode = 0
    return
  }

  // 失败/未报数时，别把数字说圆：能核对的只有「全绿那几套」的断言数。
  const parts = [`${green.length} 套全绿 / 共 ${rows.length} 套`]
  if (failed.length) parts.push(`${failed.length} 套失败：${failed.map((row) => row.name).join('、')}`)
  if (unreported.length) {
    parts.push(`${unreported.length} 套没报断言数：${unreported.map((row) => row.name).join('、')}`)
  }
  out('\n' + parts.join('；') + '\n')
  out(`已知断言数 ${total} 条（全绿套）`)
  if (unreported.length) out(`；另有 ${unreported.length} 套的断言数未知，总数为下限`)
  else if (totalAll !== total) out(`；失败套另有 ${totalAll - total} 条`)
  if (skips) out(`；全绿套里跳过 ${skips} 条`)
  out('\n')
  process.exitCode = 1
}

function pad(text, width) {
  return text.length >= width ? text : text + ' '.repeat(width - text.length)
}
