// scripts/check-install.mjs —— 安装一致性只读检查：包名 / 安装目录名 / patch 的 insert.name。
//
//   node scripts/check-install.mjs [--profile desktop]
//
// 为什么要有这条：宿主解析插件模块时，按 cordis.patch.yml 里 `insert.name`（**包名**）
// 去 profile 的 node_modules 目录里找同名目录。v0.1.0 把包名从 dsh-butler 改成了
// dsh-butler-board，可老 profile 里留下的安装目录还叫 dsh-butler（`file:` 安装不会
// 自动改名），新 patch 就解析不到，启动直接 `web boot: 1 entry did not activate`，
// 界面上只弹一句「应用无法启动或已意外停止」。这条命令把四处的名字摊开比对，
// 对不上时直接给出「删旧目录重装」的命令。
//
// 读四处（只读，不改任何文件、不碰 node_modules 内容）：
//   ① profile 的 package.json：dsh.profile.bundles 里有没有本插件条目、条目名是什么
//   ② profile 的 node_modules/：实际存在哪些本插件目录
//   ③ 本仓库 src/dsh-butler/cordis.patch.yml：insert 的 name（宿主认的包名）
//   ④ 本仓库 src/dsh-butler/package.json：name（patch 必须和它逐字一致）
//
// 判定：③ 与 ④ 必须相等；① 的每个条目、② 的每个目录都必须等于包名，且两处都不能为空。
// 退出码：一致 0，不一致 1。用法/读文件出错是 2（不是「不一致」，别混为一谈）。
// 全程只设 process.exitCode，不用 process.exit()：Windows 上 exit 撞 libuv 会崩。
//
// $DSH_HOME 优先（手机端指到 payload/dshhome），否则 ~/.dsh。测试靠它指到假 home。

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const REPO_PKG_FILE = join(REPO, 'src', 'dsh-butler', 'package.json')
const REPO_PATCH_FILE = join(REPO, 'src', 'dsh-butler', 'cordis.patch.yml')
const REPO_PLUGIN_DIR = join(REPO, 'src', 'dsh-butler')

// 本插件的已知包名/目录名：@la1379/dsh-butler（现状，2026-12-16 起）、
// dsh-butler（旧名）和 dsh-butler-board（2026-12-03~12-07 的过渡名，已废弃）。
// 只认这几个，不写 /^dsh-butler/：别的插件叫 dsh-butler-xxx 不该被当成本插件。
const PLUGIN_NAME_RE = /^(?:@la1379\/dsh-butler|dsh-butler(-board)?)$/i

const out = (line = '') => process.stdout.write(line + '\n')

function usage() {
  out('用法：node scripts/check-install.mjs [--profile <名字>]')
  out('  默认 profile 是 desktop。只读检查，不改任何文件。')
}

function parseArgs(argv) {
  const args = { profile: 'desktop', help: false, unknown: [] }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      args.help = true
    } else if (arg === '--profile') {
      const value = argv[i + 1]
      if (!value || value.startsWith('-')) throw new Error('--profile 后面要跟 profile 名字')
      args.profile = value
      i += 1
    } else if (arg.startsWith('--profile=')) {
      const value = arg.slice('--profile='.length)
      if (!value) throw new Error('--profile= 后面要跟 profile 名字')
      args.profile = value
    } else {
      args.unknown.push(arg)
    }
  }
  return args
}

const readText = (file) => readFileSync(file, 'utf8')

function readJsonIf(file) {
  if (!existsSync(file)) return { value: null, error: null }
  try {
    return { value: JSON.parse(readText(file)), error: null }
  } catch (error) {
    return { value: null, error: String(error?.message ?? error) }
  }
}

// YAML 标量去掉成对引号：`name: '@scope/pkg'` 与 `name: @scope/pkg` 不是一回事——
// @ 开头的裸标量在 YAML 里非法（安装时实测报「bad indentation of a mapping entry (19:13)」），
// 所以 patch 里必须带引号；这里解析时把引号剥掉再和 package.json 的 name 比。
function unquoteYamlScalar(value) {
  const text = String(value).trim()
  const quote = text[0]
  if ((quote === '\'' || quote === '"') && text.length >= 2 && text[text.length - 1] === quote) {
    return text.slice(1, -1)
  }
  return text
}

// 行级解析 cordis.patch.yml 的 insert 段，不引 yaml 依赖（插件零依赖）。
// 只看 `- insert:` 之后、缩进结束之前的部分，取 `id:` 和 `name:` 各第一条。
function insertMeta(patchText) {
  const lines = String(patchText).split('\n')
  const meta = { id: '', name: '' }
  const start = lines.findIndex((line) => /^\s*-\s*insert:\s*$/.test(line))
  if (start < 0) return meta
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (line.trim() && !/^\s/.test(line)) break // 回到顶层，insert 段结束
    const idMatch = line.match(/^\s*-\s*id:\s*(.+?)\s*$/)
    if (idMatch && !meta.id) meta.id = unquoteYamlScalar(idMatch[1])
    const nameMatch = line.match(/^\s*name:\s*(.+?)\s*$/)
    if (nameMatch && !meta.name) meta.name = unquoteYamlScalar(nameMatch[1])
  }
  return meta
}

// node_modules 下的包/目录名（跟随链接/联接：`file:` 和 pnpm 都可能建链接）。
// scoped 包是两层目录（node_modules/@scope/name），展开成 `@scope/name` 返回，
// 这样它和普通包名（`dsh-butler`）走同一条比较逻辑。
function listDirNames(dir) {
  if (!existsSync(dir)) return []
  const names = []
  for (const entry of readdirSync(dir)) {
    const abs = join(dir, entry)
    try {
      if (!statSync(abs).isDirectory()) continue
      if (entry.startsWith('@')) {
        for (const child of readdirSync(abs)) {
          try {
            if (statSync(join(abs, child)).isDirectory()) names.push(entry + '/' + child)
          } catch {
            // 读不到的条目跳过：检查脚本不能因为一个坏链接就整体失败。
          }
        }
      } else {
        names.push(entry)
      }
    } catch {
      // 读不到的条目跳过：检查脚本不能因为一个坏链接就整体失败。
    }
  }
  return names.sort()
}

function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (error) {
    out('参数不对：' + String(error?.message ?? error))
    usage()
    process.exitCode = 2
    return
  }
  if (args.help) {
    usage()
    process.exitCode = 0
    return
  }
  if (args.unknown.length) {
    out('不认识的参数：' + args.unknown.join(' '))
    usage()
    process.exitCode = 2
    return
  }

  // ④ 本仓库包名：一致性判定的基准。
  const repoPkgRead = readJsonIf(REPO_PKG_FILE)
  const repoPkg = repoPkgRead.value
  if (!repoPkg || typeof repoPkg !== 'object' || typeof repoPkg.name !== 'string') {
    out('读不到本仓库 src/dsh-butler/package.json 的 name：' + (repoPkgRead.error ?? '文件不在'))
    process.exitCode = 2
    return
  }
  const targetName = repoPkg.name.trim()

  // ③ 本仓库 patch 的 insert.name / insert.id。
  let patchMeta = { id: '', name: '' }
  if (!existsSync(REPO_PATCH_FILE)) {
    out('读不到本仓库 src/dsh-butler/cordis.patch.yml')
    process.exitCode = 2
    return
  }
  try {
    patchMeta = insertMeta(readText(REPO_PATCH_FILE))
  } catch (error) {
    out('读 cordis.patch.yml 失败：' + String(error?.message ?? error))
    process.exitCode = 2
    return
  }

  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  const profileDir = join(dshHome, 'profiles', args.profile)
  const profilePkgFile = join(profileDir, 'package.json')
  const nodeModulesDir = join(profileDir, 'node_modules')

  const profilePkgRead = readJsonIf(profilePkgFile)
  const profilePkg = profilePkgRead.value

  const rawBundles = Array.isArray(profilePkg?.dsh?.profile?.bundles)
    ? profilePkg.dsh.profile.bundles
    : []
  const pluginBundles = rawBundles
    .filter((entry) => typeof entry === 'string')
    .filter((entry) => PLUGIN_NAME_RE.test(entry))

  // ② node_modules 里实际存在的本插件目录（scoped 包按 @scope/name 展开）。
  const pluginDirs = listDirNames(nodeModulesDir).filter((entry) => PLUGIN_NAME_RE.test(entry))

  out('dsh home：' + dshHome)
  out('profile ：' + profileDir)
  out('')
  out('① dsh.profile.bundles 里的本插件条目：'
    + (pluginBundles.length ? pluginBundles.join(', ') : '（没有）'))
  out('   注：bundles 共 ' + rawBundles.length + ' 条'
    + (profilePkg ? '' : '（profile 的 package.json 读不到：' + (profilePkgRead.error ?? '文件不在') + '）'))
  out('② node_modules 下的本插件目录：'
    + (pluginDirs.length ? pluginDirs.join(', ') : '（没有）')
    + '   [在 ' + nodeModulesDir + ']')
  out('③ 仓库 cordis.patch.yml 的 insert.name：' + (patchMeta.name || '（没抠到 name 行）')
    + '   [insert.id: ' + (patchMeta.id || '（没抠到 id 行）') + ']')
  out('④ 仓库 src/dsh-butler/package.json 的 name：' + targetName)
  out('')

  const problems = []
  if (patchMeta.name !== targetName) {
    problems.push('patch 的 insert.name 是 ' + (patchMeta.name || '（空）')
      + '，跟包名 ' + targetName + ' 不一致——宿主会按 patch 的名字去找模块')
  }
  if (!pluginBundles.length) {
    problems.push('profile 的 dsh.profile.bundles 里没有本插件条目（' + targetName + '）')
  }
  for (const entry of pluginBundles) {
    if (entry !== targetName) {
      problems.push('bundles 条目名是 ' + entry + '，包名是 ' + targetName)
    }
  }
  if (!pluginDirs.length) {
    problems.push('profile 的 node_modules 下没有本插件目录（' + targetName + '）')
  }
  for (const entry of pluginDirs) {
    if (entry !== targetName) {
      problems.push('node_modules 目录名是 ' + entry + '，包名是 ' + targetName
        + '（文件名不等于包名，宿主按 ' + targetName + ' 去找，找不到）')
    }
  }

  if (!problems.length) {
    out('结论：一致')
    out('  包名、安装目录名、patch 的 insert.name 三处对得上，宿主能解析到模块。')
    process.exitCode = 0
    return
  }

  out('结论：不一致')
  for (const problem of problems) out('  ✗ ' + problem)

  // 给出「删旧目录重装」的具体命令。旧目录 = 名字不等于包名的那些。
  const staleDirs = pluginDirs.filter((entry) => entry !== targetName)
  out('')
  out('怎么办：删掉旧安装目录，再用新包名重新安装（Windows PowerShell）')
  if (staleDirs.length) {
    for (const entry of staleDirs) {
      out('  Remove-Item \'' + join(nodeModulesDir, entry) + '\' -Recurse -Force')
    }
  } else {
    out('  （node_modules 下没有旧的同名目录，不需要删；直接重新 add 一遍）')
  }
  out('  dsh plugin --profile ' + args.profile + ' add file:' + REPO_PLUGIN_DIR)
  out('装完重启 DSH。')
  process.exitCode = 1
}

main()
