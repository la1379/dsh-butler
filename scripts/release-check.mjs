#!/usr/bin/env node
// release-check.mjs —— tag push 发版前的两道只读检查（c131）。
//
// 用法：
//   node scripts/release-check.mjs version <tag>
//     tag 去掉前导 v 后，必须与 src/dsh-butler/package.json 的 version 逐字相同。
//   node scripts/release-check.mjs tar [tgz]
//     tgz 的条目清单必须与 package.json 的 files 白名单严格一致：
//     - tar 条目去掉 npm pack 自动带的 `package/` 前缀；
//     - npm pack 自动塞进去的 package.json 算白名单的一部分；
//     - files 里的目录项（如 vendor/）按磁盘上的文件递归展开；
//     - 多一个、少一个、重复、或条目没带 package/ 前缀都算不一致。
//
// 只读检查，不联网、不发布。只设 process.exitCode，绝不用 process.exit()。
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const PACKAGE_DIR = join(ROOT, 'src', 'dsh-butler')
const PACKAGE_FILE = join(PACKAGE_DIR, 'package.json')

/** 读取被发版包的 package.json。 */
export function readPackageJson(packageDir = PACKAGE_DIR) {
  return JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'))
}

/**
 * npm pack 产物文件名：scoped 包 `@la1379/dsh-butler` 的产物是
 * `la1379-dsh-butler-<version>.tgz`（去掉 @，/ 换成 -）。
 */
export function packFileName(pkg) {
  const name = String(pkg?.name ?? '').replace(/^@/, '').replace(/\//g, '-')
  return name + '-' + String(pkg?.version ?? '') + '.tgz'
}

/** 默认 tgz 路径：<仓库根>/dist/<npm pack 产物名>。 */
export function defaultTgzPath(pkg, root = ROOT) {
  return join(root, 'dist', packFileName(pkg))
}

/**
 * 版本校验：tag 必须形如 v<version>，去掉 v 后与 package.json version 逐字相同。
 * 返回结构供测试和 CLI 共用，不在这里改退出码。
 */
export function checkVersion(version, tag) {
  const raw = String(tag ?? '')
  const tagVersion = raw.startsWith('v') && raw.length > 1 ? raw.slice(1) : null
  return {
    ok: tagVersion !== null && String(version) === tagVersion,
    version: String(version),
    tag: raw,
    tagVersion,
  }
}

/** 统一成 npm 用的正斜杠相对路径，去掉前导 ./。 */
export function normalizeRelPath(value) {
  return String(value).split(sep).join('/').replace(/^\.\//, '')
}

function walkFiles(absDir, relDir, out) {
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    const rel = relDir ? relDir + '/' + entry.name : entry.name
    if (entry.isDirectory()) {
      walkFiles(join(absDir, entry.name), rel, out)
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      out.add(rel)
    }
  }
}

/**
 * 把 package.json 的 files 白名单展开成「tar 里应出现的文件集合」。
 * npm pack 自动带 package.json，所以它也在期望集合里。
 */
export function expectedFromWhitelist(packageDir, files) {
  const out = new Set()
  const list = Array.isArray(files) ? files : []
  for (const item of list) {
    const rel = normalizeRelPath(item)
    if (!rel) continue
    if (rel.endsWith('/')) {
      const dirRel = rel.replace(/\/+$/, '')
      const absDir = join(packageDir, ...dirRel.split('/'))
      if (existsSync(absDir)) walkFiles(absDir, dirRel, out)
    } else {
      out.add(rel)
    }
  }
  out.add('package.json')
  return out
}

/** 真实读 tgz 的条目清单（纯 Node 解 gzip + 解析 tar 头，不依赖外部 tar）。 */
export function parseTarEntries(buffer) {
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
    if (!Number.isFinite(size) || size < 0) break
    const type = String.fromCharCode(head[156] || 48)
    const dataStart = offset + 512
    const dataEnd = dataStart + size
    const data = buffer.subarray(dataStart, Math.min(dataEnd, buffer.length))
    if (type === 'x' || type === 'g') {
      // PAX 扩展头：每条记录 "<字节长> key=value\n"，path= 覆盖真实文件名（中文名走这里）。
      // 长度按字节算，不能按字符串下标切（UTF-8 中文 1 字 3 字节）。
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
      if (type === '5' && !name.endsWith('/')) entries.push(name + '/')
      else entries.push(name)
      paxPath = ''
      longName = ''
    }
    offset = dataStart + Math.ceil(size / 512) * 512
  }
  return entries
}

export function listTarEntries(tgzPath) {
  let buffer = null
  try {
    buffer = gunzipSync(readFileSync(tgzPath))
  } catch (err) {
    return { ok: false, reason: '解不开 tgz：' + String(err?.message ?? err), entries: [] }
  }
  return { ok: true, entries: parseTarEntries(buffer) }
}

/**
 * 把 tar 清单和期望文件集合对比。
 * 规则：条目一律要去掉 package/ 前缀；目录项（以 / 结尾）不计；重复也算错误。
 */
export function compareTarEntries(rawEntries, expectedFiles) {
  const normalized = rawEntries
    .map((entry) => normalizeRelPath(entry))
    .filter((entry) => entry && !entry.endsWith('/'))

  const actual = new Set()
  const duplicates = []
  const badPrefix = []
  for (const entry of normalized) {
    if (!entry.startsWith('package/')) {
      badPrefix.push(entry)
      continue
    }
    const rel = entry.slice('package/'.length)
    if (actual.has(rel)) duplicates.push(rel)
    actual.add(rel)
  }

  const extra = [...actual].filter((file) => !expectedFiles.has(file)).sort()
  const missing = [...expectedFiles].filter((file) => !actual.has(file)).sort()
  return {
    ok: extra.length === 0 && missing.length === 0 && duplicates.length === 0 && badPrefix.length === 0,
    actual,
    extra,
    missing,
    duplicates: [...new Set(duplicates)].sort(),
    badPrefix: [...new Set(badPrefix)].sort(),
    expected: expectedFiles,
  }
}

function fail(message) {
  console.error(message)
  process.exitCode = 1
}

function main(argv) {
  const [mode, ...rest] = argv
  if (mode === 'version') {
    const tag = rest[0]
    if (!tag) {
      console.error('用法：node scripts/release-check.mjs version <tag>')
      process.exitCode = 2
      return
    }
    const pkg = readPackageJson()
    const result = checkVersion(pkg.version, tag)
    if (!result.ok) {
      fail(
        '版本号与 tag 对不上：package.json version=' + result.version +
        '，tag=' + result.tag +
        (result.tagVersion === null ? '（tag 必须以 v 开头）' : '（去掉 v 后是 ' + result.tagVersion + '）'),
      )
      return
    }
    console.log('版本校验通过：tag ' + result.tag + ' ↔ package.json ' + result.version)
    return
  }

  if (mode === 'tar') {
    const pkg = readPackageJson()
    const tgz = rest[0]
      ? resolve(process.cwd(), rest[0])
      : defaultTgzPath(pkg)
    if (!existsSync(tgz)) {
      fail('找不到 tgz：' + tgz)
      return
    }
    const listed = listTarEntries(tgz)
    if (!listed.ok) {
      fail(listed.reason)
      return
    }
    const expectedFiles = expectedFromWhitelist(PACKAGE_DIR, pkg.files)
    const result = compareTarEntries(listed.entries, expectedFiles)
    if (!result.ok) {
      const parts = []
      if (result.extra.length) parts.push('多出来的文件：' + result.extra.join('、'))
      if (result.missing.length) parts.push('缺的文件：' + result.missing.join('、'))
      if (result.duplicates.length) parts.push('重复的条目：' + result.duplicates.join('、'))
      if (result.badPrefix.length) parts.push('没有 package/ 前缀的条目：' + result.badPrefix.join('、'))
      fail('tar 清单与 files 白名单不一致：' + parts.join('；'))
      return
    }
    console.log(
      'tar 清单与 files 白名单一致：' + result.actual.size +
      ' 个文件（含 npm pack 自动带的 package.json）',
    )
    return
  }

  console.error('用法：node scripts/release-check.mjs <version|tar> [参数]')
  process.exitCode = 2
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2))
}
