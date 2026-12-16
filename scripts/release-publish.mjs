#!/usr/bin/env node
// release-publish.mjs —— 计算 tgz 的 SHA256，并建 GitHub Release 上传附件（c131）。
//
// 用法：
//   node scripts/release-publish.mjs --tag v0.1.2 [--tgz dist/la1379-dsh-butler-0.1.2.tgz] [--dry-run]
//
// 依赖 GitHub runner 自带的 gh CLI 和它的 GH_TOKEN 环境变量；不联网校验之外的逻辑
// 全走 node: 内建。只设 process.exitCode，绝不用 process.exit()。
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const PACKAGE_FILE = join(ROOT, 'src', 'dsh-butler', 'package.json')

function parseArgs(argv) {
  const out = { tag: '', tgz: '', dryRun: false }
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index]
    if (item === '--dry-run') out.dryRun = true
    else if (item === '--tag') out.tag = argv[++index] ?? ''
    else if (item === '--tgz') out.tgz = argv[++index] ?? ''
    else if (!item.startsWith('--') && !out.tag) out.tag = item
  }
  return out
}

export function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

/** 默认 tgz 路径：<仓库根>/dist/<npm pack 产物名>（scoped 包去 @、/ 换 -）。 */
export function defaultTgzPath(pkg, root = ROOT) {
  const name = String(pkg?.name ?? '').replace(/^@/, '').replace(/\//g, '-')
  return join(root, 'dist', name + '-' + String(pkg?.version ?? '') + '.tgz')
}

function main(argv) {
  const args = parseArgs(argv)
  if (!args.tag) {
    console.error('用法：node scripts/release-publish.mjs --tag <tag> [--tgz <path>] [--dry-run]')
    process.exitCode = 2
    return
  }
  const pkg = JSON.parse(readFileSync(PACKAGE_FILE, 'utf8'))
  const tgz = args.tgz
    ? resolve(process.cwd(), args.tgz)
    : defaultTgzPath(pkg)
  if (!existsSync(tgz)) {
    console.error('找不到 tgz：' + tgz)
    process.exitCode = 1
    return
  }

  const fileName = basename(tgz)
  const digest = sha256File(tgz)
  console.log('SHA256 ' + digest + '  ' + fileName)

  if (args.dryRun) {
    console.log('[dry-run] 不创建 GitHub Release')
    return
  }

  const ghArgs = [
    'release', 'create', args.tag, tgz,
    '--title', args.tag,
    '--generate-notes',
  ]
  const result = spawnSync('gh', ghArgs, { stdio: 'inherit', windowsHide: true })
  if (result.error) {
    console.error('调用 gh 失败：' + result.error.message)
    process.exitCode = 1
    return
  }
  if (result.status !== 0) {
    console.error('gh release create 退出码 ' + String(result.status))
    process.exitCode = 1
    return
  }
  console.log('已创建 GitHub Release ' + args.tag + '，附件 ' + fileName)
  console.log('SHA256 ' + digest + '  ' + fileName)
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2))
}
