// note --file 的离线测试：造临时工作区 + 临时板，绝不碰真实 board.json。
//
// 为什么单独立一套：2026-11-10 用户在两万 token 之外的实际使用中撞到
// 「note --file 把备注写成空串」，而当时 24 套测试全绿——**没有一条覆盖它**。
// 这个 bug 的伤害是静默的：命令报「备注已替换」，实际拿空串覆盖了原有内容。
//
// 验四条：
//   1. --file 指的文件有内容 → 备注变成文件内容（不是空串）
//   2. 不给 --file、直接命令行传 → 照旧生效（不能因为改了这条把老用法弄坏）
//   3. --file 指的文件不存在 → 退出码 1，且**原备注一个字都没动**
//   4. --file 指的文件是空的 → 允许写成空（人明确要清空就该清空），但要能区分于第 3 条
//
// 签名：node test/note-file.mjs

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLI = join(HERE, '..', 'scripts', 'butler.mjs')
const REAL_BOARD = join(HERE, '..', 'board.json')

const failures = []
function check(name, ok, detail) {
  if (ok) {
    console.log('PASS  ' + name + (detail ? '  ' + detail : ''))
  } else {
    failures.push(name)
    console.log('FAIL  ' + name + (detail ? '  ' + detail : ''))
  }
}

const realHash = createHash('sha256').update(readFileSync(REAL_BOARD)).digest('hex')

const BUTLER_ID = 'session-note-file-0001-aaaa-bbbb-cccccccccccc'

/**
 * 造一个临时工作区。返回目录和跑 CLI 的 helper。
 *
 * 为什么要临时目录：note 会写 board.json。拿真板子测等于拿真数据当试验田。
 */
function makeWs() {
  const root = mkdtempSync(join(tmpdir(), 'butler-note-file-'))
  const scriptsDir = join(root, 'scripts')
  mkdirSync(scriptsDir, { recursive: true })
  // 把真 CLI 复制过去：--ws 指到临时目录，但它自己要在那儿才认自己的工作区。
  writeFileSync(join(scriptsDir, 'butler.mjs'), readFileSync(CLI), 'utf8')
  // c49 之后 audit 落在「数据目录」：$DSH_HOME/butler/workspaces/<编码>/audit。
  // 子进程继承 process.env，给它一个临时 DSH_HOME，真实的 ~/.dsh 一个字节不碰。
  process.env.DSH_HOME = join(root, 'dshhome')
  const boardPath = join(root, 'board.json')
  writeFileSync(boardPath, JSON.stringify({
    project: 'note-file 测试',
    butler: { sessionId: BUTLER_ID, claimedAt: new Date().toISOString() },
    cards: [{ id: 'c1', title: '有备注的卡', status: 'todo', note: '原备注' }],
  }, null, 2) + '\n', 'utf8')

  // stdio 走临时文件：Windows 沙箱禁管道 stdio（EPERM）。
  const outFile = join(root, 'out.txt')
  const errFile = join(root, 'err.txt')
  const run = (...argv) => {
    const fo = openSync(outFile, 'w')
    const fe = openSync(errFile, 'w')
    let status
    try {
      const result = spawnSync(process.execPath, [join(scriptsDir, 'butler.mjs'), ...argv], {
        cwd: root,
        stdio: ['ignore', fo, fe],
        timeout: 30000,
      })
      status = result.status
    } finally {
      closeSync(fo)
      closeSync(fe)
    }
    return {
      status,
      stdout: readFileSync(outFile, 'utf8'),
      stderr: readFileSync(errFile, 'utf8'),
    }
  }
  const noteOf = (id) => {
    const b = JSON.parse(readFileSync(boardPath, 'utf8'))
    return (b.cards ?? []).find((card) => card.id === id)?.note
  }
  return { root, boardPath, run, noteOf }
}

// ——————— 1. --file 有内容 → 备注变成文件内容 ———————
{
  const ws = makeWs()
  try {
    const file = join(ws.root, 'payload.txt')
    writeFileSync(file, '来自文件的长备注\n第二行也在', 'utf8')
    const r = ws.run('note', 'c1', '--file', file, '--as', BUTLER_ID)
    check('note --file：退出码 0', r.status === 0, 'code=' + r.status + ' ' + r.stderr.trim())
    check('note --file：备注是文件内容而不是空串',
      ws.noteOf('c1') === '来自文件的长备注\n第二行也在', JSON.stringify(ws.noteOf('c1')))
  } finally {
    rmSync(ws.root, { recursive: true, force: true })
  }
}

// ——————— 2. 不给 --file → 命令行传的照旧生效 ———————
{
  const ws = makeWs()
  try {
    const r = ws.run('note', 'c1', '直接传的备注', '--as', BUTLER_ID)
    check('note 不带 --file：退出码 0', r.status === 0, 'code=' + r.status)
    check('note 不带 --file：备注是命令行那段',
      ws.noteOf('c1') === '直接传的备注', JSON.stringify(ws.noteOf('c1')))
  } finally {
    rmSync(ws.root, { recursive: true, force: true })
  }
}

// ——————— 3. --file 指的文件不存在 → 报错，且原备注不动 ———————
// 这是 2026-11-10 那个 bug 的核心：以前会静默写空，把备注清掉。
{
  const ws = makeWs()
  try {
    const before = ws.noteOf('c1')
    const r = ws.run('note', 'c1', '--file', join(ws.root, '根本没有这个文件.txt'), '--as', BUTLER_ID)
    check('note --file 文件不存在：退出码非 0', r.status !== 0, 'code=' + r.status)
    check('note --file 文件不存在：报错说清读不到文件',
      /读不到.*文件|ENOENT/.test(r.stderr), r.stderr.trim().split('\n')[0] ?? '')
    check('note --file 文件不存在：原备注一个字没动',
      ws.noteOf('c1') === before, JSON.stringify(ws.noteOf('c1')))
  } finally {
    rmSync(ws.root, { recursive: true, force: true })
  }
}

// ——————— 4. --file 指的文件是空的 → 允许清空（人明确要清就清） ———————
{
  const ws = makeWs()
  try {
    const file = join(ws.root, 'empty.txt')
    writeFileSync(file, '', 'utf8')
    const r = ws.run('note', 'c1', '--file', file, '--as', BUTLER_ID)
    check('note --file 空文件：退出码 0（不是错误）', r.status === 0, 'code=' + r.status)
    check('note --file 空文件：备注被清空',
      ws.noteOf('c1') === '', JSON.stringify(ws.noteOf('c1')))
  } finally {
    rmSync(ws.root, { recursive: true, force: true })
  }
}

// ——————— 收尾：真实 board 一个字节没动 ———————
const realAfter = createHash('sha256').update(readFileSync(REAL_BOARD)).digest('hex')
check('真实 board.json 没被改', realAfter === realHash)

console.log(failures.length ? `\n${failures.length} 项失败` : '\n全绿（' + 0 + '）')
process.exitCode = failures.length ? 1 : 0
