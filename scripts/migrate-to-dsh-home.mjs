#!/usr/bin/env node
// migrate-to-dsh-home.mjs —— 一次性迁移：把一个工作区的管家数据搬进
// ~/.dsh/butler/workspaces/<编码目录>/
//
// 只写不跑。真迁移由人手动跑。
//
// 干什么（按顺序）：
//   1. --ws <绝对路径>，默认当前工作区；算出目标目录（data-dir.js 的 encodeWorkspaceDir）
//   2. 读 ws/board.json：没有 workspaceCwd 的卡补上 ws，已有的不覆盖；顶层补 wsPath
//   3. 需要改 board 时先备份成 board.json.bak-migrate-<时间戳>
//   4. 复制 board.json / handoff/ / audit/ 到目标目录（复制，不移动）
//
// 幂等：判断「要不要动」只看内容差异，不看跑过没有——
//   第二遍 board 已经是迁好的样子（不改），目标里的文件字节和源一致（不复制），
//   所以既不重复备份也不重复复制。
//
// 三块板（本工区 / dania / 旧的）各跑一次，各迁各的编码目录，不合并。

import fs from 'node:fs'
import path from 'node:path'
import { resolveDataDir, encodeWorkspaceDir } from '../src/dsh-butler/data-dir.js'

const USAGE = `用法: node scripts/migrate-to-dsh-home.mjs [--ws <工作区绝对路径>]

  --ws <路径>   要迁移的工作区，默认当前工作目录
  -h, --help    显示这段`

function parseArgs(argv) {
  let ws = ''
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '-h' || a === '--help') return { help: true }
    if (a === '--ws') {
      ws = argv[++i] ?? ''
      if (!ws) throw new Error('--ws 后面要跟一个路径')
      continue
    }
    if (a.startsWith('--ws=')) {
      ws = a.slice('--ws='.length)
      continue
    }
    throw new Error(`认不出的参数: ${a}`)
  }
  return { help: false, ws }
}

// 20261128-114326（本地时间）
function stamp() {
  const d = new Date()
  const p = (n, w = 2) => String(n).padStart(w, '0')
  return (
    d.getFullYear() +
    p(d.getMonth() + 1) +
    p(d.getDate()) +
    '-' +
    p(d.getHours()) +
    p(d.getMinutes()) +
    p(d.getSeconds())
  )
}

// 原文件用几格缩进，迁出来的还用它；缩进认不出就用 2 格
function detectIndent(raw) {
  const m = raw.match(/^\{\r?\n([ \t]+)"/)
  return m ? m[1] : '  '
}

// 逐个文件比字节。返回 { copied: [相对路径], same: [相对路径] }
function syncFile(srcFile, destFile, rel, report) {
  const src = fs.readFileSync(srcFile)
  let same = false
  try {
    const dest = fs.readFileSync(destFile)
    same = Buffer.compare(src, dest) === 0
  } catch {
    same = false
  }
  if (same) {
    report.same.push(rel)
    return
  }
  fs.mkdirSync(path.dirname(destFile), { recursive: true })
  fs.writeFileSync(destFile, src)
  report.copied.push(rel)
}

// 递归复制目录：建目录 + 逐文件比字节
function syncDir(srcDir, destDir, relPrefix, report) {
  fs.mkdirSync(destDir, { recursive: true })
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, ent.name)
    const dest = path.join(destDir, ent.name)
    const rel = relPrefix ? relPrefix + '/' + ent.name : ent.name
    if (ent.isDirectory()) syncDir(src, dest, rel, report)
    else if (ent.isFile()) syncFile(src, dest, rel, report)
    // 符号链接之类一律跳过，一次性迁移不值得为它冒风险
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log(USAGE)
    return
  }

  const wsInput = args.ws || process.cwd()
  const ws = path.resolve(wsInput)
  if (!fs.existsSync(ws) || !fs.statSync(ws).isDirectory()) {
    throw new Error(`工作区不存在或不是目录: ${ws}`)
  }

  const boardPath = path.join(ws, 'board.json')
  if (!fs.existsSync(boardPath)) {
    throw new Error(`找不到 ${boardPath}`)
  }

  const targetDir = resolveDataDir(ws)
  const encoded = encodeWorkspaceDir(ws)

  const raw = fs.readFileSync(boardPath, 'utf8')
  let board
  try {
    board = JSON.parse(raw)
  } catch (e) {
    throw new Error(`board.json 不是合法 JSON: ${e.message}`)
  }
  if (!board || typeof board !== 'object' || Array.isArray(board)) {
    throw new Error('board.json 顶层不是对象')
  }

  // ---- 补 workspaceCwd / wsPath（已有的不动） ----
  const cards = Array.isArray(board.cards) ? board.cards : []
  let filled = 0
  let alreadyHad = 0
  let foreign = 0
  for (const card of cards) {
    if (!card || typeof card !== 'object') continue
    const cur = card.workspaceCwd
    if (typeof cur === 'string' && cur.trim()) {
      alreadyHad++
      if (path.resolve(cur) !== ws) foreign++
      continue
    }
    card.workspaceCwd = ws
    filled++
  }

  const hadWsPath = typeof board.wsPath === 'string' && board.wsPath.trim()
  if (!hadWsPath) board.wsPath = ws

  const indent = detectIndent(raw)
  const nextRaw = JSON.stringify(board, null, indent) + '\n'
  const boardChanged = nextRaw !== raw

  // ---- 改 board 前先备份（只在真要改的那一遍备份） ----
  let backupPath = ''
  if (boardChanged) {
    let bak = path.join(ws, `board.json.bak-migrate-${stamp()}`)
    let n = 1
    while (fs.existsSync(bak)) {
      bak = path.join(ws, `board.json.bak-migrate-${stamp()}-${n++}`)
    }
    fs.writeFileSync(bak, raw)
    fs.writeFileSync(boardPath, nextRaw)
    backupPath = bak
  }

  // ---- 复制到目标目录 ----
  fs.mkdirSync(targetDir, { recursive: true })
  const report = { copied: [], same: [], missing: [] }

  // board.json 用落盘后的内容（复制而不是重写，保证两边字节一致）
  syncFile(boardPath, path.join(targetDir, 'board.json'), 'board.json', report)

  for (const name of ['handoff', 'audit']) {
    const srcDir = path.join(ws, name)
    if (!fs.existsSync(srcDir)) {
      report.missing.push(name + '/')
      continue
    }
    if (!fs.statSync(srcDir).isDirectory()) {
      report.missing.push(name + '/ (不是目录)')
      continue
    }
    syncDir(srcDir, path.join(targetDir, name), name, report)
  }

  // ---- 打印 ----
  const lines = []
  lines.push(`工作区:     ${ws}`)
  lines.push(`目标目录:   ${targetDir}`)
  lines.push(`编码目录名: ${encoded}`)
  lines.push(`卡总数:     ${cards.length}`)
  lines.push(`补 workspaceCwd: ${filled}`)
  lines.push(`已有 workspaceCwd（保留）: ${alreadyHad}`)
  if (foreign > 0) lines.push(`  其中指向别的工作区: ${foreign}（按卡上要求不覆盖）`)
  lines.push(`补 wsPath:  ${hadWsPath ? '否（已有）' : '是'}`)
  lines.push(`备份:       ${backupPath || '无（board 无需改动）'}`)
  lines.push(`复制文件:   ${report.copied.length} 个`)
  for (const f of report.copied) lines.push(`  + ${f}`)
  if (report.same.length) {
    lines.push(`已存在且一致（未复制）: ${report.same.length} 个`)
    for (const f of report.same) lines.push(`  = ${f}`)
  }
  if (report.missing.length) {
    lines.push(`源里没有（跳过）: ${report.missing.join(', ')}`)
  }
  lines.push(
    boardChanged || report.copied.length
      ? '结果: 已迁移。原文件仍在工作区，确认无误后由人手动删除。'
      : '结果: 无改动（已迁移过，或源与目标一致）。'
  )
  console.log(lines.join('\n'))
}

try {
  main()
} catch (e) {
  console.error('迁移失败: ' + (e && e.message ? e.message : String(e)))
  process.exitCode = 1
}
