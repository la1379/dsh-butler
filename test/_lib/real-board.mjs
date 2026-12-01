// test/_lib/real-board.mjs —— 「真板从哪来」收在一处。
//
// 为什么要有它：各套测试跑前跑后要比一次「用户的板没被改」，这件事以前每套都写
// `new URL('../board.json', ...)`。但分享出去的仓库里**没有** board.json（那是本机
// 私有数据，.gitignore 挡着），只有 board.example.json。写死读 board.json 的套会
// 在别人的机器上直接崩掉。
//
// 所以「去哪找一份可以当真实板用的 json」只在这里决定，顺序是：
//   1. <repo>/board.json           —— 本机开发时就是它（source: 'real'）
//   2. <repo>/board.example.json   —— 分享出去以后只有这个（source: 'example'）
//   3. 两个都没有                  —— source: 'none'，返回空快照，**不抛异常**
//
// 用法（大多数套只要这两行）：
//   import { checkRealBoardUnchanged, loadRealBoard } from './_lib/real-board.mjs'
//   const REAL_BOARD = loadRealBoard()              // 跑测试前量一次
//   ...
//   checkRealBoardUnchanged(REAL_BOARD, check)      // 收尾：一个字节没动
//
// 依赖真板**内容**的断言（比如「板上真有 c1 这张卡」）要自己看 snapshot.source：
// 不是 'real' 就别硬跑，用 assert.mjs 的 skip() 打一行出去，别悄悄吞掉。

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { skip } from './assert.mjs'

const LIB_DIR = dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = join(LIB_DIR, '..', '..')

// 认的顺序就是优先级：本机真板 > 示例板。
const CANDIDATES = [
  { source: 'real', file: 'board.json', label: '真实 board.json' },
  { source: 'example', file: 'board.example.json', label: 'board.example.json' },
]

const sha256Of = (buffer) => createHash('sha256').update(buffer).digest('hex')

function snapshotOf(candidate, path) {
  const buffer = readFileSync(path)
  const text = buffer.toString('utf8')
  let board = null
  try {
    board = JSON.parse(text)
  } catch {
    // 板坏了也不在这里抛：调用方只拿它当「一份内容」比指纹，真要看内容自己看 board。
    board = null
  }
  return { source: candidate.source, label: candidate.label, path, buffer, text, board, sha256: sha256Of(buffer) }
}

const EMPTY = {
  source: 'none',
  label: '没有板（board.json 和 board.example.json 都不在）',
  path: null,
  buffer: null,
  text: null,
  board: null,
  sha256: null,
}

/**
 * 量一次「本次跑测试当成真实板的那份文件」。
 * @param {{ root?: string }} [options] root 默认是仓库根（本文件的上两级）。
 * @returns {{ source: 'real'|'example'|'none', label: string, path: string|null,
 *             buffer: Buffer|null, text: string|null, board: object|null, sha256: string|null }}
 */
export function loadRealBoard({ root = REPO_ROOT } = {}) {
  for (const candidate of CANDIDATES) {
    const path = join(root, candidate.file)
    if (!existsSync(path)) continue
    try {
      return snapshotOf(candidate, path)
    } catch {
      // 读不动（权限/半截文件）就当没有，退下一个候选；绝不抛。
      continue
    }
  }
  return { ...EMPTY }
}

/** 按快照里那条路径再读一次（收尾用）。没有文件就是两个 null。 */
export function reread(snapshot) {
  if (!snapshot?.path) return { buffer: null, sha256: null }
  try {
    const buffer = readFileSync(snapshot.path)
    return { buffer, sha256: sha256Of(buffer) }
  } catch {
    return { buffer: null, sha256: null }
  }
}

/**
 * 收尾那条「板没被改」的断言。source 是 'none' 时没东西可比，打一行跳过。
 * @param {ReturnType<typeof loadRealBoard>} snapshot
 * @param {(label: string, ok: boolean, extra?: string) => boolean} check 套里那个 check
 */
export function checkRealBoardUnchanged(snapshot, check) {
  if (!snapshot || snapshot.source === 'none') {
    skip('真实 board.json 没被改', '仓库里 board.json 和 board.example.json 都不在，没有板可比')
    return
  }
  const after = reread(snapshot)
  check(snapshot.label + ' 没被改', after.sha256 === snapshot.sha256)
}
