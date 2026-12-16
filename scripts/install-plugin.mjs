// scripts/install-plugin.mjs —— 一条命令把 dsh-butler 装进 DSH profile。
//
//   node scripts/install-plugin.mjs [--profile desktop] [--source <目录|tgz|npm 包名>]
//                                   [--dsh-home <目录>] [--dsh <dsh 命令路径>]
//                                   [--dry-run] [--no-clean] [--help]
//
// 干什么（按顺序）：
//   1. 校验源：读源里的 package.json（name 必须是本插件）和 cordis.patch.yml
//      （insert.name 必须等于包名，@ 开头的裸标量会报错——那个 YAML 解析不过，装了也起不来）。
//   2. 清理旧安装：旧名（dsh-butler / dsh-butler-board）的依赖键、bundles 条目、
//      node_modules 目录全部删掉，并逐条打印。`--no-clean` 只警告不动手。
//      （老 profile 里这几个旧名和新名同时存在就是隐性双装，宿主只认名字对的那一个，
//      另一个留着只会让 check-install 一直报「不一致」。）
//   3. 装：
//      - 本地目录 / 本地 tgz：脚本自己整目录拷贝 / 解包到 node_modules/<包名>。
//        不走 pnpm，因为 pnpm 只拷 package.json 的 files 白名单，会漏掉本地文件
//        （如 工人守则.local.md），验收要求目录内容和 src/dsh-butler 一致。
//      - npm 包名（发布后）：清完旧东西后委托 `dsh plugin --profile <p> add <包名>`，
//        由 DSH/pnpm 从 registry 装（要本机先 npm login 且插件已发布）。
//   4. 写 profile 的 package.json：用 Node 写（PowerShell 5.1 会加 BOM，DSH 起不来），
//      写前备份成 package.json.bak-install-<时间>；dependencies 写入 `file:<源绝对路径>`，
//      dsh.profile.bundles 去重后追加包名。
//   5. 打印「重启 DSH 才生效」——脚本**不会**重启 DSH，也不要求重启权限。
//
// 退出码：0 成功；1 安装动作失败（dsh 命令失败等）；2 参数/输入不对或 profile 不存在。
// 全程只设 process.exitCode，不用 process.exit()（Windows 上 exit 撞 libuv 会崩）。
// $DSH_HOME 优先于 ~/.dsh，`--dsh-home` 又优先于两者。测试靠它指到假 home。

import { spawnSync } from 'node:child_process'
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync,
  rmdirSync, rmSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const DEFAULT_SOURCE = join(REPO, 'src', 'dsh-butler')

// 本插件的已知包名（与 scripts/check-install.mjs 的 PLUGIN_NAME_RE 一致）。
const PLUGIN_NAME_RE = /^(?:@la1379\/dsh-butler|dsh-butler(-board)?)$/i
// npm 包名（可带 @版本）。
const NPM_SPEC_RE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@[A-Za-z0-9._-]+)?$/
// profile 名字：只允许安全字符，防路径穿越。
const PROFILE_RE = /^[A-Za-z0-9._-]+$/

const out = (line = '') => process.stdout.write(line + '\n')
const err = (line = '') => process.stderr.write(line + '\n')

function usage() {
  out('用法：node scripts/install-plugin.mjs [选项]')
  out('')
  out('  --profile <名字>    装进哪个 profile，默认 desktop（在 <dsh home>/profiles/ 下）')
  out('  --source <源>       装什么：本地目录 / 本地 .tgz / npm 包名')
  out('                      默认是仓库的 src/dsh-butler')
  out('  --dsh-home <目录>   DSH 数据目录，默认 $DSH_HOME，再退到 ~/.dsh')
  out('  --dsh <路径>        npm 包名装法要用的 dsh 命令（.cmd/.bat 也行），默认 PATH 里的 dsh')
  out('  --no-clean          不删旧目录/旧 bundles 条目，只警告（默认会清掉，避免隐性双装）')
  out('  --dry-run           只打印要做什么，不动任何文件')
  out('  --help, -h          看这段')
  out('')
  out('例子：')
  out('  node scripts/install-plugin.mjs --profile desktop')
  out('  node scripts/install-plugin.mjs --profile test --source D:/x/dsh-butler-0.1.3.tgz')
  out('  node scripts/install-plugin.mjs --profile desktop --source @la1379/dsh-butler \\')
  out('       --dsh "<DSH 安装目录>/resources/runtime/cli/bin/dsh.cmd"')
}

function parseArgs(argv) {
  const args = {
    profile: 'desktop', source: null, dshHome: null, dsh: null,
    dryRun: false, noClean: false, help: false, unknown: [],
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      args.help = true
    } else if (arg === '--dry-run') {
      args.dryRun = true
    } else if (arg === '--no-clean') {
      args.noClean = true
    } else if (arg === '--profile' || arg === '--source' || arg === '--dsh-home' || arg === '--dsh') {
      const value = argv[i + 1]
      if (!value || value.startsWith('-')) throw new Error(arg + ' 后面要跟值')
      i += 1
      if (arg === '--profile') args.profile = value
      else if (arg === '--source') args.source = value
      else if (arg === '--dsh-home') args.dshHome = value
      else args.dsh = value
    } else if (/^--(profile|source|dsh-home|dsh)=/.test(arg)) {
      const eq = arg.indexOf('=')
      const key = arg.slice(2, eq)
      const value = arg.slice(eq + 1)
      if (!value) throw new Error('--' + key + '= 后面要跟值')
      if (key === 'profile') args.profile = value
      else if (key === 'source') args.source = value
      else if (key === 'dsh-home') args.dshHome = value
      else args.dsh = value
    } else {
      args.unknown.push(arg)
    }
  }
  return args
}

const readText = (file) => readFileSync(file, 'utf8')

// 读 JSON 文件，剥掉开头的 UTF-8 BOM（老 profile 可能是 PowerShell 写出来的）。
function readJson(file) {
  const raw = readFileSync(file, 'utf8')
  return JSON.parse(raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw)
}

function readPatchMeta(patchText) {
  const lines = String(patchText).split('\n')
  const meta = { id: '', name: '', rawName: '' }
  const start = lines.findIndex((line) => /^\s*-\s*insert:\s*$/.test(line))
  if (start < 0) return meta
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (line.trim() && !/^\s/.test(line)) break
    const idMatch = line.match(/^\s*-\s*id:\s*(.+?)\s*$/)
    if (idMatch && !meta.id) meta.id = unquoteYamlScalar(idMatch[1])
    const nameMatch = line.match(/^\s*name:\s*(.+?)\s*$/)
    if (nameMatch && !meta.name) {
      meta.rawName = nameMatch[1].trim()
      meta.name = unquoteYamlScalar(meta.rawName)
    }
  }
  return meta
}

function unquoteYamlScalar(value) {
  const text = String(value).trim()
  const quote = text[0]
  if ((quote === '\'' || quote === '"') && text.length >= 2 && text[text.length - 1] === quote) {
    return text.slice(1, -1)
  }
  return text
}

const toPosix = (p) => String(p).replace(/\\/g, '/')

// —— 纯 Node tar 解包（npm pack 的 .tgz） ——
// 支持普通文件 '0'/'\0'、目录 '5'、PAX 扩展头 'x'/'g'（path= 长名/中文名）、长名 'L'。
// 拒绝绝对路径、'..'、符号/硬链接条目。
function parseTar(buffer) {
  const entries = []
  let offset = 0
  let paxPath = ''
  let longName = ''
  while (offset + 512 <= buffer.length) {
    const head = buffer.subarray(offset, offset + 512)
    if (head.every((b) => b === 0)) break
    const rawName = head.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
    const sizeText = head.subarray(124, 136).toString('utf8').replace(/\0/g, '').trim()
    const size = sizeText ? parseInt(sizeText, 8) : 0
    if (!Number.isFinite(size) || size < 0) throw new Error('tgz 里的 tar 头坏了（size 解析不出来）')
    const modeText = head.subarray(100, 108).toString('utf8').replace(/\0/g, '').trim()
    const type = String.fromCharCode(head[156] || 48)
    const dataStart = offset + 512
    const dataEnd = dataStart + size
    if (dataEnd > buffer.length) throw new Error('tgz 被截断了（条目内容不够长）')
    const data = buffer.subarray(dataStart, dataEnd)
    if (type === 'x' || type === 'g') {
      let p = 0
      while (p < data.length) {
        let sp = p
        while (sp < data.length && data[sp] !== 0x20) sp += 1
        if (sp >= data.length) break
        const len = parseInt(data.subarray(p, sp).toString('ascii'), 10)
        if (!Number.isFinite(len) || len <= 0 || p + len > data.length) break
        const rec = data.subarray(sp + 1, p + len - 1)
        const eq = rec.indexOf(0x3d)
        if (eq > 0 && rec.subarray(0, eq).toString('utf8') === 'path') {
          paxPath = rec.subarray(eq + 1).toString('utf8')
        }
        p += len
      }
    } else if (type === 'L') {
      longName = data.toString('utf8').replace(/\0.*$/, '')
    } else {
      const name = paxPath || longName || rawName
      entries.push({ name, type, data: Buffer.from(data), mode: parseInt(modeText, 8) || 0o644 })
      paxPath = ''
      longName = ''
    }
    offset = dataStart + Math.ceil(size / 512) * 512
  }
  return entries
}

// 校验并归一化 tar 条目路径：要求统一在 package/ 下，去掉前缀后逐段检查。
function normalizeTarPath(raw) {
  const name = String(raw).replace(/^\.\//, '')
  if (!name.startsWith('package/')) {
    throw new Error('tgz 条目没有 package/ 前缀：' + raw)
  }
  const rel = name.slice('package/'.length)
  if (!rel) return ''
  const parts = rel.split('/')
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || part.includes('\\') || /^[A-Za-z]:/.test(part)) {
      throw new Error('tgz 条目路径不安全：' + raw)
    }
  }
  return parts.join('/')
}

function readTgzEntries(tgzPath) {
  let buffer
  try {
    buffer = gunzipSync(readFileSync(tgzPath))
  } catch (error) {
    throw new Error('解不开 tgz：' + String(error?.message ?? error))
  }
  const entries = parseTar(buffer)
  if (!entries.length) throw new Error('tgz 里没有任何条目')
  for (const entry of entries) {
    if (entry.type === '5') continue
    if (entry.type !== '0' && entry.type !== '\0') {
      throw new Error('tgz 里有不支持的条目类型（只收普通文件和目录，不收链接等）：' + entry.name + ' type=' + JSON.stringify(entry.type))
    }
  }
  return entries
}

function readTgzPackageInfo(tgzPath) {
  const entries = readTgzEntries(tgzPath)
  const files = new Map()
  for (const entry of entries) {
    if (entry.type === '5') continue
    const rel = normalizeTarPath(entry.name)
    if (rel) files.set(rel, entry)
  }
  const pkgEntry = files.get('package.json')
  const patchEntry = files.get('cordis.patch.yml')
  if (!pkgEntry) throw new Error('tgz 里没有 package/package.json')
  if (!patchEntry) throw new Error('tgz 里没有 package/cordis.patch.yml（装上也不会激活）')
  let pkg
  try {
    pkg = JSON.parse(pkgEntry.data.toString('utf8').replace(/^\uFEFF/, ''))
  } catch (error) {
    throw new Error('tgz 里的 package.json 不是合法 JSON：' + String(error?.message ?? error))
  }
  return { pkg, patchText: patchEntry.data.toString('utf8'), entries, files }
}

// 把 tar 条目写到 destDir 下（每个普通文件都重写；目录自动建）。
function extractTgzEntries(entries, destDir) {
  let count = 0
  for (const entry of entries) {
    const rel = normalizeTarPath(entry.name)
    if (!rel) continue
    const target = join(destDir, ...rel.split('/'))
    if (entry.type === '5') {
      mkdirSync(target, { recursive: true })
      continue
    }
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, entry.data)
    count += 1
  }
  return count
}

// 本地目录递归拷贝：目录、文件按字节原样拷；链接跟随实体内容（防打包链接）。
function copySourceDir(srcDir, destDir) {
  let count = 0
  const walk = (from, to) => {
    const st = lstatSync(from)
    if (st.isSymbolicLink()) {
      const real = realpathSync(from)
      if (statSync(real).isDirectory()) {
        mkdirSync(to, { recursive: true })
        for (const name of readdirSync(real)) walk(join(real, name), join(to, name))
      } else {
        mkdirSync(dirname(to), { recursive: true })
        copyFileSync(real, to)
        count += 1
      }
      return
    }
    if (st.isDirectory()) {
      mkdirSync(to, { recursive: true })
      for (const name of readdirSync(from)) walk(join(from, name), join(to, name))
      return
    }
    if (st.isFile()) {
      mkdirSync(dirname(to), { recursive: true })
      copyFileSync(from, to)
      count += 1
    }
  }
  walk(srcDir, destDir)
  return count
}

// 校验一个待装包：name 必须是本插件；patch 的 insert.name 必须等于包名且不能是裸 @ 标量。
function validatePackage(pkg, patchText, label) {
  const name = typeof pkg?.name === 'string' ? pkg.name.trim() : ''
  if (!name) throw new Error(label + ' 的 package.json 里没有 name')
  if (!PLUGIN_NAME_RE.test(name)) {
    throw new Error(label + ' 的包名是 "' + name + '"，不是 dsh-butler（认 @la1379/dsh-butler / dsh-butler / dsh-butler-board）')
  }
  const bundlePatch = pkg?.dsh?.bundle?.patch
  if (typeof bundlePatch !== 'string' || !bundlePatch) {
    throw new Error(label + ' 的 package.json 没有 dsh.bundle.patch——宿主不会把它当 bundle 加载')
  }
  const meta = readPatchMeta(patchText)
  if (!meta.name) throw new Error(label + ' 的 cordis.patch.yml 里没抠到 insert.name')
  if (meta.rawName.startsWith('@')) {
    throw new Error(label + ' 的 cordis.patch.yml 里 insert.name 是裸 @ 开头、没加引号（YAML 解析会失败）：' + meta.rawName)
  }
  if (meta.name !== name) {
    throw new Error(label + ' 的 cordis.patch.yml 的 insert.name 是 "' + meta.name + '"，跟包名 "' + name + '" 不一致')
  }
  return { name, version: typeof pkg.version === 'string' ? pkg.version : '' }
}

function classifySource(raw) {
  const text = String(raw)
  if (text.startsWith('file:')) {
    return { kind: 'path', path: resolve(text.slice('file:'.length)) }
  }
  const asPath = resolve(text)
  if (existsSync(asPath)) {
    const st = statSync(asPath)
    if (st.isDirectory()) return { kind: 'dir', path: asPath }
    if (st.isFile() && /\.tgz$/i.test(text)) return { kind: 'tgz', path: asPath }
    return { kind: 'badpath', path: asPath, why: '既不是目录也不是 .tgz 文件' }
  }
  const looksLikePath = text.endsWith('.tgz') || text.includes('\\') || text.startsWith('.')
    || text.startsWith('/') || /^[A-Za-z]:/.test(text)
  if (looksLikePath) return { kind: 'badpath', path: asPath, why: '路径不存在' }
  if (NPM_SPEC_RE.test(text)) {
    const at = text.indexOf('@', 1)
    const name = at > 0 ? text.slice(0, at) : text
    return { kind: 'npm', spec: text, name }
  }
  return { kind: 'badpath', path: asPath, why: '既不是存在的本地路径，也不是合法的 npm 包名' }
}

function removeEntry(absPath) {
  if (!existsSync(absPath)) return false
  const st = lstatSync(absPath)
  if (st.isSymbolicLink()) {
    try { unlinkSync(absPath) } catch { try { rmdirSync(absPath) } catch { rmSync(absPath, { recursive: false, force: true }) } }
    return true
  }
  if (st.isDirectory()) { rmSync(absPath, { recursive: true, force: true }); return true }
  unlinkSync(absPath)
  return true
}

// node_modules 下的本插件旧目录（只认 PLUGIN_NAME_RE 里的那几个名字，别的插件不碰）。
function listPluginDirs(nodeModulesDir) {
  if (!existsSync(nodeModulesDir)) return []
  const names = []
  for (const entry of readdirSync(nodeModulesDir)) {
    const abs = join(nodeModulesDir, entry)
    let isDir = false
    try { isDir = statSync(abs).isDirectory() } catch { continue }
    if (!isDir) continue
    if (entry.startsWith('@')) {
      for (const child of readdirSync(abs)) {
        const full = entry + '/' + child
        if (!PLUGIN_NAME_RE.test(full)) continue
        try {
          if (statSync(join(abs, child)).isDirectory()) names.push(full)
        } catch { /* 读不到的条目跳过 */ }
      }
    } else if (PLUGIN_NAME_RE.test(entry)) {
      names.push(entry)
    }
  }
  return names.sort()
}

function stamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function makeBackup(profileDir, rawText) {
  const base = 'package.json.bak-install-' + stamp()
  let file = join(profileDir, base)
  let n = 1
  while (existsSync(file)) { n += 1; file = join(profileDir, base + '-' + n) }
  writeFileSync(file, rawText, 'utf8')
  return file
}

function quoteCmdArg(arg) {
  return /^[A-Za-z0-9_@.\/:+=,-]+$/.test(arg) ? arg : '"' + String(arg).replace(/"/g, '""') + '"'
}

function runDshCommand(dshCmd, args, env) {
  if (process.platform === 'win32' && (extname(dshCmd).toLowerCase() === '.cmd' || extname(dshCmd).toLowerCase() === '.bat')) {
    const line = [dshCmd, ...args].map(quoteCmdArg).join(' ')
    return spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', '"' + line + '"'], {
      env, encoding: 'utf8', windowsVerbatimArguments: true,
    })
  }
  return spawnSync(dshCmd, args, { env, encoding: 'utf8' })
}

function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (error) {
    err('参数不对：' + String(error?.message ?? error))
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
    err('不认识的参数：' + args.unknown.join(' '))
    usage()
    process.exitCode = 2
    return
  }

  const profile = args.profile
  if (!profile || !PROFILE_RE.test(profile) || profile === '.' || profile === '..') {
    err('profile 名字不合法：' + JSON.stringify(profile) + '（只允许字母数字 . _ -）')
    process.exitCode = 2
    return
  }
  const dshHome = args.dshHome ? resolve(args.dshHome) : (process.env.DSH_HOME ? resolve(process.env.DSH_HOME) : join(homedir(), '.dsh'))
  const profileDir = join(dshHome, 'profiles', profile)
  const profilePkgFile = join(profileDir, 'package.json')
  const nodeModulesDir = join(profileDir, 'node_modules')

  if (!existsSync(profileDir) || !statSync(profileDir).isDirectory()) {
    err('profile 不存在：' + profileDir)
    err('先打开 DSH 建一个 profile（桌面版首次启动会自动建 desktop），再跑这条命令。')
    process.exitCode = 2
    return
  }
  if (!existsSync(profilePkgFile)) {
    err('profile 里没有 package.json：' + profilePkgFile)
    err('这个目录不像一个 DSH profile（缺清单文件），不往里写东西。')
    process.exitCode = 2
    return
  }

  let profileRaw
  let profilePkg
  try {
    profileRaw = readFileSync(profilePkgFile, 'utf8')
    profilePkg = JSON.parse(profileRaw.charCodeAt(0) === 0xFEFF ? profileRaw.slice(1) : profileRaw)
  } catch (error) {
    err('读不出 profile 的 package.json：' + String(error?.message ?? error))
    process.exitCode = 2
    return
  }
  if (!profilePkg || typeof profilePkg !== 'object' || Array.isArray(profilePkg)) {
    err('profile 的 package.json 不是一个 JSON 对象')
    process.exitCode = 2
    return
  }
  if (profilePkg.dependencies !== undefined && (typeof profilePkg.dependencies !== 'object' || profilePkg.dependencies === null || Array.isArray(profilePkg.dependencies))) {
    err('profile 的 package.json 里 dependencies 不是对象')
    process.exitCode = 2
    return
  }
  if (profilePkg.dsh !== undefined && (typeof profilePkg.dsh !== 'object' || profilePkg.dsh === null || Array.isArray(profilePkg.dsh))) {
    err('profile 的 package.json 里 dsh 不是对象')
    process.exitCode = 2
    return
  }
  const profileSection = profilePkg.dsh?.profile
  if (profileSection !== undefined && (typeof profileSection !== 'object' || profileSection === null || Array.isArray(profileSection))) {
    err('profile 的 package.json 里 dsh.profile 不是对象')
    process.exitCode = 2
    return
  }
  if (profileSection?.bundles !== undefined && !Array.isArray(profileSection.bundles)) {
    err('profile 的 package.json 里 dsh.profile.bundles 不是数组')
    process.exitCode = 2
    return
  }

  // —— 1. 解析并校验源 ——
  const sourceInfo = classifySource(args.source ?? DEFAULT_SOURCE)
  out('profile：' + profileDir)
  if (args.dryRun) out('[dry-run] 只打印计划，不动任何文件')

  let target = null
  let localSource = null // dir 或 tgz 的包装方法
  if (sourceInfo.kind === 'npm') {
    if (!PLUGIN_NAME_RE.test(sourceInfo.name)) {
      err('这个 npm 包是 ' + sourceInfo.name + '，不是 dsh-butler（认 @la1379/dsh-butler / dsh-butler / dsh-butler-board）')
      process.exitCode = 2
      return
    }
    target = { name: sourceInfo.name, version: null }
    out('要装：' + sourceInfo.spec + '（npm 包名，交给 dsh plugin add）')
  } else if (sourceInfo.kind === 'dir') {
    try {
      const pkg = readJson(join(sourceInfo.path, 'package.json'))
      const patchText = readText(join(sourceInfo.path, 'cordis.patch.yml'))
      target = validatePackage(pkg, patchText, sourceInfo.path)
    } catch (error) {
      err('源不可用：' + String(error?.message ?? error))
      process.exitCode = 2
      return
    }
    localSource = { kind: 'dir', path: sourceInfo.path }
    out('要装：' + target.name + (target.version ? ' ' + target.version : '') + '（本地目录 ' + sourceInfo.path + '）')
  } else if (sourceInfo.kind === 'tgz') {
    try {
      const info = readTgzPackageInfo(sourceInfo.path)
      target = validatePackage(info.pkg, info.patchText, sourceInfo.path)
      localSource = { kind: 'tgz', path: sourceInfo.path, entries: info.entries }
    } catch (error) {
      err('源不可用：' + String(error?.message ?? error))
      process.exitCode = 2
      return
    }
    out('要装：' + target.name + (target.version ? ' ' + target.version : '') + '（本地 tgz ' + sourceInfo.path + '）')
  } else {
    err('源不可用：' + sourceInfo.why + '（' + sourceInfo.path + '）')
    process.exitCode = 2
    return
  }

  const targetDir = join(nodeModulesDir, ...target.name.split('/'))
  if (localSource?.kind === 'dir' && resolve(localSource.path) === resolve(targetDir)) {
    err('源目录和安装目标同一个目录，没法覆盖：' + targetDir)
    err('请从仓库的 src/dsh-butler 装，别拿 profile 里的安装目录当源。')
    process.exitCode = 2
    return
  }

  // —— 2. 计算旧东西（旧依赖键 / 旧 bundles 条目 / 旧 node_modules 目录） ——
  const deps = { ...(profilePkg.dependencies ?? {}) }
  const oldDepKeys = Object.keys(deps).filter((key) => key !== target.name && PLUGIN_NAME_RE.test(key))
  const rawBundles = Array.isArray(profileSection?.bundles) ? profileSection.bundles : []
  const oldBundles = rawBundles.filter((entry) => typeof entry === 'string' && entry !== target.name && PLUGIN_NAME_RE.test(entry))
  const oldDirs = listPluginDirs(nodeModulesDir).filter((entry) => entry !== target.name)

  const planned = []
  for (const key of oldDepKeys) planned.push('清理 dependencies["' + key + '"]（旧包名）')
  for (const entry of oldBundles) planned.push('清理 bundles 里的旧条目 ' + entry)
  for (const dir of oldDirs) planned.push('清理旧安装目录 node_modules/' + dir)
  if (localSource) planned.push('拷贝源到 node_modules/' + target.name + (targetDir && existsSync(targetDir) ? '（先删旧的目标目录）' : ''))
  else planned.push('委托 dsh plugin --profile ' + profile + ' add ' + sourceInfo.spec)
  planned.push('写 package.json（Node 写，写前备份）')
  for (const line of planned) out('  · ' + line)

  if (args.dryRun) {
    out('')
    out('dry-run 完事，没动盘。去掉 --dry-run 才真装。')
    process.exitCode = 0
    return
  }

  // —— 3. 清理旧目录 ——
  if (!args.noClean) {
    for (const dir of oldDirs) {
      const abs = join(nodeModulesDir, ...dir.split('/'))
      try {
        removeEntry(abs)
        out('[清理] 删除旧目录 node_modules/' + dir)
        const scope = dir.startsWith('@') ? dir.split('/')[0] : ''
        if (scope) {
          const scopeDir = join(nodeModulesDir, scope)
          try { if (existsSync(scopeDir) && !readdirSync(scopeDir).length) rmSync(scopeDir, { recursive: true, force: true }) } catch { /* 空目录删不掉不影响 */ }
        }
      } catch (error) {
        err('[警告] 删不掉旧目录 ' + abs + '：' + String(error?.message ?? error))
        err('       手工删掉它再重跑，否则新旧并存会让 check-install 一直报不一致。')
      }
    }
  } else if (oldDirs.length || oldDepKeys.length || oldBundles.length) {
    err('[警告] --no-clean：旧东西都留着（' + [
      ...oldDepKeys.map((key) => 'dependencies:' + key),
      ...oldBundles.map((entry) => 'bundles:' + entry),
      ...oldDirs.map((dir) => 'node_modules/' + dir),
    ].join('、') + '）')
    err('       旧名还在、新名也装了就是隐性双装，check-install 会报不一致；要干净就重跑并去掉 --no-clean。')
  }

  // —— 4. 写 profile 的 package.json（本地装法）或委托 dsh（npm 装法） ——
  let newPkg = JSON.parse(JSON.stringify(profilePkg))
  if (!newPkg.dependencies || typeof newPkg.dependencies !== 'object' || Array.isArray(newPkg.dependencies)) newPkg.dependencies = {}
  if (!args.noClean) {
    for (const key of oldDepKeys) delete newPkg.dependencies[key]
  }
  if (!newPkg.dsh || typeof newPkg.dsh !== 'object' || Array.isArray(newPkg.dsh)) newPkg.dsh = {}
  if (!newPkg.dsh.profile || typeof newPkg.dsh.profile !== 'object' || Array.isArray(newPkg.dsh.profile)) newPkg.dsh.profile = {}
  if (!Array.isArray(newPkg.dsh.profile.bundles)) newPkg.dsh.profile.bundles = []
  const bundles = newPkg.dsh.profile.bundles.filter((entry) => typeof entry === 'string')
  const keptBundles = args.noClean ? bundles : bundles.filter((entry) => !(PLUGIN_NAME_RE.test(entry) && entry !== target.name))
  const nextBundles = [...keptBundles.filter((entry) => entry !== target.name), target.name]

  const bundleChanged = nextBundles.length !== rawBundles.length || nextBundles.some((entry, i) => entry !== rawBundles[i])
  let depChanged = false

  if (localSource) {
    const depSpec = 'file:' + toPosix(localSource.path)
    if (newPkg.dependencies[target.name] !== depSpec) {
      newPkg.dependencies[target.name] = depSpec
      depChanged = true
    }
    newPkg.dsh.profile.bundles = nextBundles
    const nextText = JSON.stringify(newPkg, null, 2) + '\n'
    const beforeNoBom = profileRaw.charCodeAt(0) === 0xFEFF ? profileRaw.slice(1) : profileRaw
    const changed = nextText !== beforeNoBom
    if (changed) {
      const backup = makeBackup(profileDir, profileRaw)
      writeFileSync(profilePkgFile, nextText, 'utf8')
      out('[写] package.json（备份 ' + backup + '）')
      if (depChanged) out('     dependencies["' + target.name + '"] = ' + JSON.stringify(depSpec))
      if (bundleChanged) {
        if (oldBundles.length && !args.noClean) out('     bundles 去掉旧条目 ' + oldBundles.join(', ') + '，加入 ' + target.name)
        else out('     bundles 加入 ' + target.name)
      }
    } else {
      out('[写] package.json 已经是最新，不用改')
    }

    // 拷贝/解包到目标目录：先删旧目标目录，保证目录内容和源一致。
    try {
      if (existsSync(targetDir)) removeEntry(targetDir)
      mkdirSync(dirname(targetDir), { recursive: true })
      let fileCount
      if (localSource.kind === 'dir') fileCount = copySourceDir(localSource.path, targetDir)
      else fileCount = extractTgzEntries(localSource.entries, targetDir)
      out('[拷贝] ' + fileCount + ' 个文件 -> node_modules/' + target.name)
    } catch (error) {
      err('拷贝/解包失败：' + String(error?.message ?? error))
      process.exitCode = 1
      return
    }
  } else {
    // npm 包名：先清旧条目（旧目录已在上面清），再委托 dsh plugin add。
    newPkg.dsh.profile.bundles = args.noClean
      ? nextBundles
      : nextBundles.filter((entry) => entry !== target.name) // 由 dsh 的 reconcile 写回包名；先清掉本体避免重复
    const beforeNoBom = profileRaw.charCodeAt(0) === 0xFEFF ? profileRaw.slice(1) : profileRaw
    const nextText = JSON.stringify(newPkg, null, 2) + '\n'
    if (nextText !== beforeNoBom) {
      // 先把清掉旧东西的版本写下去，免得 dsh 失败后旧名还挂着。
      const backup = makeBackup(profileDir, profileRaw)
      writeFileSync(profilePkgFile, nextText, 'utf8')
      out('[写] package.json（清理旧条目，备份 ' + backup + '）')
    }
    const dshCmd = args.dsh || 'dsh'
    out('[dsh] ' + dshCmd + ' plugin --profile ' + profile + ' add ' + sourceInfo.spec)
    const env = { ...process.env, DSH_HOME: dshHome }
    let result
    try {
      result = runDshCommand(dshCmd, ['plugin', '--profile', profile, 'add', sourceInfo.spec], env)
    } catch (error) {
      err('起不来 dsh 命令：' + String(error?.message ?? error))
      err('用 --dsh <路径> 指定 dsh 命令（Windows 上通常是 <DSH 安装目录>/resources/runtime/cli/bin/dsh.cmd）。')
      process.exitCode = 1
      return
    }
    if (result.stdout) process.stdout.write(result.stdout)
    if (result.stderr) process.stderr.write(result.stderr)
    if (result.error) {
      err('起不来 dsh 命令（' + dshCmd + '）：' + String(result.error.message ?? result.error))
      err('用 --dsh <路径> 指定 dsh 命令，或先用 --source <本地目录> 装。')
      process.exitCode = 1
      return
    }
    if (result.status !== 0) {
      err('dsh plugin add 失败（退出码 ' + String(result.status) + '）。旧条目已经清掉，修好后再跑一次本命令重试。')
      process.exitCode = 1
      return
    }
    // 委托完再看看 profile 里是不是真的把包名写进了 dependencies 和 bundles。
    let after = null
    try { after = JSON.parse(readFileSync(profilePkgFile, 'utf8').replace(/^\uFEFF/, '')) } catch { after = null }
    const afterDeps = after && typeof after.dependencies === 'object' && after.dependencies !== null ? after.dependencies : {}
    const afterBundles = Array.isArray(after?.dsh?.profile?.bundles) ? after.dsh.profile.bundles : []
    if (!Object.prototype.hasOwnProperty.call(afterDeps, target.name) || !afterBundles.includes(target.name)) {
      err('dsh plugin add 退出 0，但 profile 的 package.json 里还没看到 ' + target.name + '（dependencies/bundles 缺条目）。')
      err('先跑 node scripts/check-install.mjs --profile ' + profile + ' 确认；缺的话把 dsh plugin add 的输出贴出来查。')
      process.exitCode = 1
      return
    }
  }

  out('')
  out('装好了。重启 DSH 才生效（本脚本不会重启，也不用重启——等你方便时自己重启）。')
  out('重启前可以只读确认：node scripts/check-install.mjs --profile ' + profile)
  process.exitCode = 0
}

main()
