// data-dir.js —— 工作区绝对路径 → 安全目录名的纯函数模块。
//
// 需求的来由：每个工作区在 ~/.dsh/butler/workspaces/ 下要有一个自己的数据目录。
// 目录名不能直接用路径（Windows 路径里的 : \ / 都是非法文件名字符，层级也没法平铺），
// 所以用「8 位 sha256 前缀 + 可读的项目目录名后缀」。
//
// 为什么是这个结构：
//   - 哈希前缀负责识别：同一个路径算出来的前缀永远一样，不看大小写、不管斜杠方向。
//     8 位十六进制 = 32 bit，按工作区那个量级碰撞概率低到可以忽略；真撞了后缀也不同。
//   - 后缀负责给人看：`ls` 的时候一眼能认出这是哪个项目，不参与任何识别逻辑。
//     后缀被截断、被替换字符都不影响哈希，改了也不会换目录。
//
// 归一化只用于算哈希，不用于拼路径。四种等价写法必须落到同一个目录：
//   D:\a\b   D:/a/b   D:/a/b/   d:/a/b
// 因为 Windows 路径不分大小写，D 盘和 d 盘是同一个目录，
// 不统一小写就会给同一个工作区生成两个目录，数据一半在左边一半在右边。

import crypto from 'node:crypto'
import os from 'node:os'
import path from 'node:path'

export function encodeWorkspaceDir(wsPath) {
  const raw = String(wsPath ?? '').trim()
  if (!raw) return ''
  // 归一化只用于算哈希：统一正斜杠、去尾斜杠、小写
  // （Windows 路径不分大小写，D 盘和 d 盘是同一个目录，不能生成两个目录）
  const norm = raw.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  const hash = crypto.createHash('sha256').update(norm).digest('hex').slice(0, 8)
  // 后缀只是给人看的，不参与识别
  const base = path.basename(raw.replace(/\\/g, '/').replace(/\/+$/, '')) || 'root'
  const safe = base
    .replace(/[<>:"/\\|?*]/g, '-')
    .replace(/[\u0000-\u001f]/g, '')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 30) || 'root'
  return hash + '-' + safe
}

// resolveDataDir —— 决定某个工作区的数据目录到底落在哪。
//
// 两级优先，第二级是默认：
//   1. config.dataDir 显式指定就照用（调用方自己负责它合不合法）；
//   2. 否则 <dshHome>/butler/workspaces/<编码>。
// dshHome 的口径跟 scripts/butler.mjs 一致：
//   process.env.DSH_HOME 优先，否则 ~/.dsh。
// 这样手机端（DSH_HOME 指到 payload/dshhome）和桌面端不用各写一套。
export function resolveDataDir(wsPath, config = {}) {
  const explicit = config?.dataDir
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim()
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(dshHome, 'butler', 'workspaces', encodeWorkspaceDir(wsPath))
}
