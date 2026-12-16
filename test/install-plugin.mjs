// test/install-plugin.mjs —— 一键安装脚本 scripts/install-plugin.mjs 的行为测试。
//
// 守什么：
//   1. 一条命令在假 profile 上从零装出：dependencies 有 @la1379/dsh-butler（file: 源）、
//      bundles 有同名条目、目录内容与 src/dsh-butler 逐文件一致，check-install 判一致。
//   2. 旧安装迁移：旧依赖键 / 旧 bundles 条目 / 旧 node_modules/dsh-butler 目录全部清掉，
//      不留「旧名还在、新名也装了」的双装；--no-clean 时只警告不动手。
//   3. 各种错误输入：不存在的 profile、不存在的源、非法 profile 名、不认识的参数、
//      包名不对/缺 patch/裸 @ 的包，退出码都是 2，且不往盘上写东西。
//   4. 本地 tgz 装法（纯 Node 解包，含中文文件名走 PAX）；危险路径的 tgz 拒装。
//   5. npm 包名装法：委托 --dsh 指定的命令；失败（非 0 或写完仍缺条目）退出码 1。
//   6. 全程 DSH_HOME 指向临时目录，真 profile 一个字节不碰；--dry-run 不改任何文件。
//
// 子进程 stdio 走临时文件（Windows 沙箱禁管道 stdio）。只设 process.exitCode。
// 签名：node test/install-plugin.mjs

import { spawnSync } from 'node:child_process'
import {
  closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync,
  rmSync, statSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { createReporter } from './_lib/assert.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const SRC_DIR = join(ROOT, 'src', 'dsh-butler')
const INSTALL_SCRIPT = join(ROOT, 'scripts', 'install-plugin.mjs')
const CHECK_SCRIPT = join(ROOT, 'scripts', 'check-install.mjs')
const PLUGIN_NAME = '@la1379/dsh-butler'

const { check, finish } = createReporter({ title: 'install-plugin' })

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
const toPosix = (p) => String(p).replace(/\\/g, '/')
const homeRoot = mkdtempSync(join(tmpdir(), 'butler-install-plugin-'))
const cleanups = [homeRoot]

function cleanup() {
  for (const dir of cleanups.reverse()) {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* 清不掉不影响结论 */ }
  }
}

const runNode = (script, args, env, cwd = ROOT) => {
  const home = mkdtempSync(join(tmpdir(), 'butler-install-plugin-run-'))
  cleanups.push(home)
  const outFile = join(home, 'out.txt')
  const errFile = join(home, 'err.txt')
  const fo = openSync(outFile, 'w')
  const fe = openSync(errFile, 'w')
  let result
  try {
    result = spawnSync(process.execPath, [script, ...args], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['ignore', fo, fe],
      timeout: 60000,
    })
  } finally {
    closeSync(fo)
    closeSync(fe)
  }
  return {
    status: typeof result.status === 'number' ? result.status : null,
    signal: result.signal ?? null,
    error: result.error ?? null,
    stdout: readFileSync(outFile, 'utf8'),
    stderr: readFileSync(errFile, 'utf8'),
  }
}

const runInstall = (fakeHome, args, extraEnv = {}) =>
  runNode(INSTALL_SCRIPT, args, { DSH_HOME: fakeHome, ...extraEnv })
const runCheck = (fakeHome, args) => runNode(CHECK_SCRIPT, args, { DSH_HOME: fakeHome })

function makeProfile(fakeHome, pkg, dirs = {}) {
  const profileDir = join(fakeHome, 'profiles', 'test')
  mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n', 'utf8')
  for (const rel of Object.keys(dirs)) {
    const abs = join(profileDir, ...rel.split('/'))
    mkdirSync(abs, { recursive: true })
    if (dirs[rel]) writeFileSync(join(abs, 'marker.txt'), dirs[rel], 'utf8')
  }
  return profileDir
}

const freshHome = () => mkdtempSync(join(homeRoot, 'home-'))

function listFiles(dir) {
  const result = []
  const walk = (current, prefix) => {
    for (const name of readdirSync(current).sort()) {
      const abs = join(current, name)
      const rel = prefix ? prefix + '/' + name : name
      const st = statSync(abs)
      if (st.isDirectory()) walk(abs, rel)
      else if (st.isFile()) result.push(rel)
    }
  }
  if (existsSync(dir)) walk(dir, '')
  return result
}

function treeEqual(a, b) {
  const left = listFiles(a)
  const right = listFiles(b)
  if (JSON.stringify(left) !== JSON.stringify(right)) {
    return { ok: false, why: `文件清单不同：源 ${left.length} 个 vs 目标 ${right.length} 个` }
  }
  for (const rel of left) {
    const x = readFileSync(join(a, ...rel.split('/')))
    const y = readFileSync(join(b, ...rel.split('/')))
    if (!x.equals(y)) return { ok: false, why: '内容不同：' + rel }
  }
  return { ok: true, why: left.length + ' 个文件逐字节一致' }
}

const basePkg = () => ({
  name: 'dsh-profile-test',
  private: true,
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } },
})

// —— 0. 脚本在、--help 能跑 ——
check('scripts/install-plugin.mjs 存在', existsSync(INSTALL_SCRIPT), INSTALL_SCRIPT)
{
  const help = runInstall(freshHome(), ['--help'])
  check('--help 退出码 0', help.status === 0, '退出码 ' + String(help.status))
  check('--help 输出用法', help.stdout.includes('用法：node scripts/install-plugin.mjs'), help.stdout.split('\n')[0] ?? '')
}

// —— 1. 从零装：假 profile 里只有基础 bundles ——
{
  const home = freshHome()
  const profileDir = makeProfile(home, basePkg())
  const res = runInstall(home, ['--profile', 'test'])
  check('从零装：退出码 0', res.status === 0, `退出码 ${String(res.status)} / ${res.stderr.trim().split('\n').slice(-3).join(' ')}`)

  const pkg = readJson(join(profileDir, 'package.json'))
  check('从零装：dependencies 有 @la1379/dsh-butler',
    Object.prototype.hasOwnProperty.call(pkg.dependencies ?? {}, PLUGIN_NAME),
    JSON.stringify(pkg.dependencies))
  check('从零装：依赖值是 file:<源绝对路径>',
    pkg.dependencies?.[PLUGIN_NAME] === 'file:' + toPosix(SRC_DIR),
    String(pkg.dependencies?.[PLUGIN_NAME]))
  check('从零装：bundles 含包名且只出现一次',
    Array.isArray(pkg.dsh?.profile?.bundles)
      && pkg.dsh.profile.bundles.filter((entry) => entry === PLUGIN_NAME).length === 1,
    JSON.stringify(pkg.dsh?.profile?.bundles))
  check('从零装：原有基础 bundles 保留',
    pkg.dsh?.profile?.bundles?.includes('@deepseek-ai/dsh-base')
      && pkg.dsh.profile.bundles.includes('@deepseek-ai/dsh-web-app'),
    JSON.stringify(pkg.dsh?.profile?.bundles))

  const target = join(profileDir, 'node_modules', '@la1379', 'dsh-butler')
  check('从零装：安装目录是 node_modules/@la1379/dsh-butler', existsSync(target), target)
  const cmp = treeEqual(SRC_DIR, target)
  check('从零装：目录内容与 src/dsh-butler 逐字节一致（含 files 白名单外的本地文件）', cmp.ok, cmp.why)
  check('从零装：本地文件 工人守则.local.md 也被拷进去', existsSync(join(target, '工人守则.local.md')), '')
  check('从零装：写出来的 package.json 没有 BOM',
    readFileSync(join(profileDir, 'package.json'))[0] !== 0xEF, '')
  const backups = readdirSync(profileDir).filter((name) => name.startsWith('package.json.bak-install-'))
  check('从零装：写之前留了备份文件', backups.length === 1, backups.join(', '))
  check('从零装：输出里有重启提示', res.stdout.includes('重启 DSH'), '')
  check('从零装：输出里给了 check-install 命令', res.stdout.includes('check-install.mjs'), '')

  const chk = runCheck(home, ['--profile', 'test'])
  check('从零装：check-install 判一致（退出码 0）', chk.status === 0, `退出码 ${String(chk.status)} / ${chk.stdout.split('\n').find((l) => l.startsWith('结论')) ?? ''}`)
  check('从零装：check-install 输出「一致」', /结论：一致/.test(chk.stdout), chk.stdout.split('\n').find((l) => l.startsWith('结论')) ?? '')

  // 再跑一遍是幂等的：bundles 不重复、不产生新备份（内容没变）。
  const again = runInstall(home, ['--profile', 'test'])
  check('重复装：退出码 0', again.status === 0, `退出码 ${String(again.status)} / ${again.stderr.trim()}`)
  const pkg2 = readJson(join(profileDir, 'package.json'))
  check('重复装：bundles 仍只出现一次',
    pkg2.dsh?.profile?.bundles?.filter((entry) => entry === PLUGIN_NAME).length === 1,
    JSON.stringify(pkg2.dsh?.profile?.bundles))
  const backups2 = readdirSync(profileDir).filter((name) => name.startsWith('package.json.bak-install-'))
  check('重复装：内容没变就不多写备份', backups2.length === 1, backups2.join(', '))
}

// —— 2. 旧安装迁移：旧依赖键 / 旧 bundles / 旧目录都要清 ——
{
  const home = freshHome()
  const profileDir = makeProfile(home, {
    ...basePkg(),
    dependencies: { 'dsh-butler': 'file:' + toPosix(SRC_DIR) },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-butler'] } },
  }, { 'node_modules/dsh-butler': 'old copy' })

  // 迁移前 check-install 判不一致（旧目录还在）。
  const before = runCheck(home, ['--profile', 'test'])
  check('迁移前：check-install 退出码 1（旧名双装）', before.status === 1, '退出码 ' + String(before.status))

  const res = runInstall(home, ['--profile', 'test'])
  check('迁移：退出码 0', res.status === 0, `退出码 ${String(res.status)} / ${res.stderr.trim().split('\n').slice(-3).join(' ')}`)
  const pkg = readJson(join(profileDir, 'package.json'))
  check('迁移：旧依赖键 dsh-butler 已删',
    !Object.prototype.hasOwnProperty.call(pkg.dependencies ?? {}, 'dsh-butler'), JSON.stringify(pkg.dependencies))
  check('迁移：新依赖键 @la1379/dsh-butler 在', pkg.dependencies?.[PLUGIN_NAME] === 'file:' + toPosix(SRC_DIR), String(pkg.dependencies?.[PLUGIN_NAME]))
  check('迁移：bundles 里旧条目 dsh-butler 已删',
    !(pkg.dsh?.profile?.bundles ?? []).includes('dsh-butler'), JSON.stringify(pkg.dsh?.profile?.bundles))
  check('迁移：bundles 里新条目在', (pkg.dsh?.profile?.bundles ?? []).includes(PLUGIN_NAME), JSON.stringify(pkg.dsh?.profile?.bundles))
  check('迁移：旧目录 node_modules/dsh-butler 已删',
    !existsSync(join(profileDir, 'node_modules', 'dsh-butler')), '')
  check('迁移：输出里记了清理动作（[清理] 删除旧目录）', /\[清理\].*删除旧目录 node_modules\/dsh-butler/.test(res.stdout), '')
  const chk = runCheck(home, ['--profile', 'test'])
  check('迁移后：check-install 判一致（退出码 0）', chk.status === 0, chk.stdout.split('\n').find((l) => l.startsWith('结论')) ?? '')
  const cmp = treeEqual(SRC_DIR, join(profileDir, 'node_modules', '@la1379', 'dsh-butler'))
  check('迁移后：新目录内容与 src/dsh-butler 一致', cmp.ok, cmp.why)
}

// —— 2b. --no-clean：只警告，不动旧东西 ——
{
  const home = freshHome()
  const profileDir = makeProfile(home, {
    ...basePkg(),
    dependencies: { 'dsh-butler': 'file:old' },
    dsh: { profile: { bundles: ['dsh-butler'] } },
  }, { 'node_modules/dsh-butler': 'old copy' })
  const res = runInstall(home, ['--profile', 'test', '--no-clean'])
  check('--no-clean：退出码 0', res.status === 0, `退出码 ${String(res.status)} / ${res.stderr.trim()}`)
  check('--no-clean：stderr 有警告', res.stderr.includes('[警告] --no-clean'), res.stderr.split('\n')[0] ?? '')
  const pkg = readJson(join(profileDir, 'package.json'))
  check('--no-clean：旧依赖键保留', pkg.dependencies?.['dsh-butler'] === 'file:old', JSON.stringify(pkg.dependencies))
  check('--no-clean：旧 bundles 条目保留', (pkg.dsh?.profile?.bundles ?? []).includes('dsh-butler'), JSON.stringify(pkg.dsh?.profile?.bundles))
  check('--no-clean：旧目录保留', existsSync(join(profileDir, 'node_modules', 'dsh-butler')), '')
  check('--no-clean：新条目仍写入', pkg.dependencies?.[PLUGIN_NAME] === 'file:' + toPosix(SRC_DIR)
    && (pkg.dsh?.profile?.bundles ?? []).includes(PLUGIN_NAME), JSON.stringify(pkg.dependencies))
  const chk = runCheck(home, ['--profile', 'test'])
  check('--no-clean：check-install 仍报不一致（双装可见）', chk.status === 1, '退出码 ' + String(chk.status))
}

// —— 3. --dry-run 不动任何文件 ——
{
  const home = freshHome()
  const profileDir = makeProfile(home, basePkg())
  const before = readFileSync(join(profileDir, 'package.json'))
  const res = runInstall(home, ['--profile', 'test', '--dry-run'])
  check('--dry-run：退出码 0', res.status === 0, `退出码 ${String(res.status)}`)
  check('--dry-run：输出标了 dry-run', res.stdout.includes('dry-run'), res.stdout.split('\n')[0] ?? '')
  check('--dry-run：package.json 没动', before.equals(readFileSync(join(profileDir, 'package.json'))), '')
  check('--dry-run：没建 node_modules/@la1379',
    !existsSync(join(profileDir, 'node_modules', '@la1379')), '')
}

// —— 4. 错误输入：退出码 2，且不写东西 ——
{
  const home = freshHome()
  const scenario = (label, fakeHome, args) => {
    const res = runInstall(fakeHome, args)
    check(`${label}：退出码 2`, res.status === 2, `退出码 ${String(res.status)} / ${res.stderr.trim().split('\n')[0] ?? ''}`)
    return res
  }

  const missingProfile = scenario('profile 不存在', home, ['--profile', 'nope'])
  check('profile 不存在：提示里点名目录', missingProfile.stderr.includes('profile 不存在'), missingProfile.stderr.split('\n')[0] ?? '')

  const noPkgHome = freshHome()
  const noPkgDir = join(noPkgHome, 'profiles', 'test')
  mkdirSync(noPkgDir, { recursive: true })
  scenario('profile 缺 package.json', noPkgHome, ['--profile', 'test'])
  check('profile 缺 package.json：没往目录里建文件', readdirSync(noPkgDir).length === 0, '')

  const badNameHome = freshHome()
  scenario('非法 profile 名（../x）', badNameHome, ['--profile', '../x'])
  check('非法 profile 名：没建出 profiles 目录', !existsSync(join(badNameHome, 'profiles')), '')

  const goodHome = freshHome()
  const goodDir = makeProfile(goodHome, basePkg())
  const before = readFileSync(join(goodDir, 'package.json'))
  scenario('不存在的源路径', goodHome, ['--profile', 'test', '--source', join(homeRoot, 'no-such-dir')])
  scenario('不认识的要参数名', goodHome, ['--profile', 'test', '--what'])
  check('错误输入后 profile 的 package.json 没被改', before.equals(readFileSync(join(goodDir, 'package.json'))), '')
  check('错误输入后没建 node_modules/@la1379', !existsSync(join(goodDir, 'node_modules', '@la1379')), '')

  // 包名不对的源
  const badPkgDir = join(homeRoot, 'bad-pkg-name')
  mkdirSync(badPkgDir, { recursive: true })
  writeFileSync(join(badPkgDir, 'package.json'), JSON.stringify({
    name: 'someone-else', version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } },
  }), 'utf8')
  writeFileSync(join(badPkgDir, 'cordis.patch.yml'), '- insert:\n    - id: x\n      name: \'someone-else\'\n', 'utf8')
  const wrongName = scenario('包名不是 dsh-butler 的源', goodHome, ['--profile', 'test', '--source', badPkgDir])
  check('包名不对：报错里说不是 dsh-butler', wrongName.stderr.includes('不是 dsh-butler'), wrongName.stderr.split('\n')[0] ?? '')

  // 缺 cordis.patch.yml 的源
  const noPatchDir = join(homeRoot, 'no-patch')
  mkdirSync(noPatchDir, { recursive: true })
  writeFileSync(join(noPatchDir, 'package.json'), JSON.stringify({
    name: PLUGIN_NAME, version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } },
  }), 'utf8')
  const noPatch = scenario('缺 cordis.patch.yml 的源', goodHome, ['--profile', 'test', '--source', noPatchDir])
  check('缺 patch：报错点到了 cordis.patch.yml', noPatch.stderr.includes('cordis.patch.yml') || noPatch.stderr.includes('ENOENT'), noPatch.stderr.split('\n')[0] ?? '')

  // 裸 @ 开头（YAML 解析失败）的 patch
  const bareAtDir = join(homeRoot, 'bare-at')
  mkdirSync(bareAtDir, { recursive: true })
  writeFileSync(join(bareAtDir, 'package.json'), JSON.stringify({
    name: PLUGIN_NAME, version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } },
  }), 'utf8')
  writeFileSync(join(bareAtDir, 'cordis.patch.yml'), '- insert:\n    - id: dsh-butler\n      name: @la1379/dsh-butler\n', 'utf8')
  const bareAt = scenario('patch 里裸 @ 标量的源', goodHome, ['--profile', 'test', '--source', bareAtDir])
  check('裸 @：报错说没加引号', bareAt.stderr.includes('没加引号'), bareAt.stderr.split('\n')[0] ?? '')

  // patch 的 insert.name 与包名不一致
  const mismatchDir = join(homeRoot, 'patch-mismatch')
  mkdirSync(mismatchDir, { recursive: true })
  writeFileSync(join(mismatchDir, 'package.json'), JSON.stringify({
    name: PLUGIN_NAME, version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } },
  }), 'utf8')
  writeFileSync(join(mismatchDir, 'cordis.patch.yml'), '- insert:\n    - id: dsh-butler\n      name: \'dsh-butler\'\n', 'utf8')
  const mismatch = scenario('patch 名字与包名不一致的源', goodHome, ['--profile', 'test', '--source', mismatchDir])
  check('名字不一致：报错指出不一致', mismatch.stderr.includes('不一致'), mismatch.stderr.split('\n')[0] ?? '')

  // 源目录和安装目标同一个目录
  const sameDir = join(goodDir, 'node_modules', '@la1379', 'dsh-butler')
  mkdirSync(sameDir, { recursive: true })
  writeFileSync(join(sameDir, 'package.json'), JSON.stringify({
    name: PLUGIN_NAME, version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } },
  }), 'utf8')
  writeFileSync(join(sameDir, 'cordis.patch.yml'), '- insert:\n    - id: dsh-butler\n      name: \'@la1379/dsh-butler\'\n', 'utf8')
  const same = scenario('源和安装目标是同一个目录', goodHome, ['--profile', 'test', '--source', sameDir])
  check('同目录：报错说没法覆盖', same.stderr.includes('没法覆盖'), same.stderr.split('\n')[0] ?? '')
  check('同目录：源目录里的文件还在（没删目标）', existsSync(join(sameDir, 'package.json')), '')
}

// —— 5. 本地 tgz 装法：纯 Node 解包（含中文文件名 PAX） + 危险路径拒装 ——
function tarBlock(name, data, type = '0') {
  const header = Buffer.alloc(512, 0)
  header.write(name, 0, 100, 'utf8')
  header.write('0000644\0', 100, 8, 'ascii')
  header.write('0000000\0', 108, 8, 'ascii')
  header.write('0000000\0', 116, 8, 'ascii')
  header.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii')
  header.write('00000000000\0', 136, 12, 'ascii')
  header.write('        ', 148, 8, 'ascii')
  header.write(type, 156, 1, 'ascii')
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  let sum = 0
  for (const byte of header) sum += byte
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
  const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512, 0)
  data.copy(padded)
  return Buffer.concat([header, padded])
}

function paxRecord(key, value) {
  const body = ` ${key}=${value}\n`
  let len = Buffer.byteLength(body, 'utf8') + 1
  while (true) {
    const candidate = String(len) + body
    if (Buffer.byteLength(candidate, 'utf8') === len) return candidate
    len += 1
  }
}

function makeTgz(file, entries) {
  const parts = []
  for (const entry of entries) {
    const nameBytes = Buffer.byteLength(entry.name, 'utf8')
    if (nameBytes > 100 || /[^\x20-\x7e]/.test(entry.name)) {
      const payload = Buffer.from(paxRecord('path', entry.name), 'utf8')
      parts.push(tarBlock('PaxHeader', payload, 'x'))
    }
    parts.push(tarBlock(entry.name, entry.data, entry.type ?? '0'))
  }
  parts.push(Buffer.alloc(1024, 0))
  writeFileSync(file, gzipSync(Buffer.concat(parts)))
}

{
  const home = freshHome()
  const profileDir = makeProfile(home, basePkg())
  const tgzDir = join(home, 'tgz')
  mkdirSync(tgzDir, { recursive: true })
  const tgz = join(tgzDir, 'dsh-butler-0.1.3.tgz')
  const patch = '- insert:\n    - id: dsh-butler\n      name: \'@la1379/dsh-butler\'\n      config: {}\n'
  makeTgz(tgz, [
    { name: 'package/package.json', data: Buffer.from(JSON.stringify({
      name: PLUGIN_NAME, version: '0.1.3', dsh: { bundle: { patch: './cordis.patch.yml' } },
    }), 'utf8') },
    { name: 'package/cordis.patch.yml', data: Buffer.from(patch, 'utf8') },
    { name: 'package/index.js', data: Buffer.from('export const x = 1\n', 'utf8') },
    { name: 'package/说明.txt', data: Buffer.from('中文文件名走 PAX 头\n', 'utf8') },
    { name: 'package/package.json', data: Buffer.from(JSON.stringify({
      name: PLUGIN_NAME, version: '0.1.3', dsh: { bundle: { patch: './cordis.patch.yml' } },
    }), 'utf8') },
  ])
  const res = runInstall(home, ['--profile', 'test', '--source', tgz])
  check('tgz：退出码 0', res.status === 0, `退出码 ${String(res.status)} / ${res.stderr.trim().split('\n').slice(-3).join(' ')}`)
  const target = join(profileDir, 'node_modules', '@la1379', 'dsh-butler')
  check('tgz：安装目录里有中文文件', existsSync(join(target, '说明.txt')), '')
  check('tgz：中文文件内容逐字正确',
    existsSync(join(target, '说明.txt')) && readFileSync(join(target, '说明.txt'), 'utf8') === '中文文件名走 PAX 头\n', '')
  check('tgz：package.json 内容正确',
    existsSync(join(target, 'package.json')) && readJson(join(target, 'package.json')).version === '0.1.3', '')
  const pkg = readJson(join(profileDir, 'package.json'))
  check('tgz：dependencies 指向 tgz 的 file: 路径', pkg.dependencies?.[PLUGIN_NAME] === 'file:' + toPosix(tgz), String(pkg.dependencies?.[PLUGIN_NAME]))
  check('tgz：bundles 含包名', (pkg.dsh?.profile?.bundles ?? []).includes(PLUGIN_NAME), JSON.stringify(pkg.dsh?.profile?.bundles))

  // 危险路径：package/../../evil.txt
  const evilHome = freshHome()
  const evilDir = makeProfile(evilHome, basePkg())
  const evilTgz = join(tgzDir, 'evil.tgz')
  makeTgz(evilTgz, [
    { name: 'package/package.json', data: Buffer.from(JSON.stringify({
      name: PLUGIN_NAME, version: '0.1.3', dsh: { bundle: { patch: './cordis.patch.yml' } },
    }), 'utf8') },
    { name: 'package/cordis.patch.yml', data: Buffer.from(patch, 'utf8') },
    { name: 'package/../../evil.txt', data: Buffer.from('bad', 'utf8') },
  ])
  const evil = runInstall(evilHome, ['--profile', 'test', '--source', evilTgz])
  check('tgz 危险路径：退出码 2', evil.status === 2, `退出码 ${String(evil.status)} / ${evil.stderr.trim().split('\n')[0] ?? ''}`)
  check('tgz 危险路径：报错说路径不安全', evil.stderr.includes('不安全'), evil.stderr.split('\n')[0] ?? '')
  check('tgz 危险路径：没把 evil.txt 写出去', !existsSync(join(evilDir, 'evil.txt')) && !existsSync(join(evilDir, 'node_modules', 'evil.txt')), '')
  check('tgz 危险路径：package.json 没动', !readJson(join(evilDir, 'package.json')).dependencies, '')
}

// —— 6. npm 包名装法：委托 --dsh 命令 ——
{
  const home = freshHome()
  const profileDir = makeProfile(home, {
    ...basePkg(),
    dependencies: { 'dsh-butler': 'file:' + toPosix(SRC_DIR) },
    dsh: { profile: { bundles: ['dsh-butler'] } },
  }, { 'node_modules/dsh-butler': 'old copy' })

  const toolsDir = join(home, 'tools')
  mkdirSync(toolsDir, { recursive: true })
  const fakeDshJs = join(toolsDir, 'fake-dsh.mjs')
  writeFileSync(fakeDshJs, [
    "import { readFileSync, writeFileSync } from 'node:fs'",
    "import { join } from 'node:path'",
    'const args = process.argv.slice(2)',
    'const mode = process.env.FAKE_DSH_MODE || "ok"',
    'const target = args[args.length - 1]',
    'if (mode === "fail") { console.error("fake dsh failed"); process.exitCode = 5; }',
    'else {',
    '  const p = join(process.env.DSH_HOME, "profiles", "test", "package.json")',
    '  const pkg = JSON.parse(readFileSync(p, "utf8"))',
    '  pkg.dependencies = pkg.dependencies || {}',
    '  pkg.dependencies[target] = "0.1.3"',
    '  pkg.dsh = pkg.dsh || {}; pkg.dsh.profile = pkg.dsh.profile || {}',
    '  pkg.dsh.profile.bundles = (pkg.dsh.profile.bundles || []).filter((x) => x !== target)',
    '  if (mode !== "silent") pkg.dsh.profile.bundles.push(target)',
    '  writeFileSync(p, JSON.stringify(pkg, null, 2) + "\\n", "utf8")',
    '}',
    'console.log("fake dsh args: " + args.join(" "))',
  ].join('\n') + '\n', 'utf8')
  // Windows：安装脚本对 .cmd/.bat 走 cmd.exe 调；POSIX 上直接放一个可执行 shell 包装。
  let fakeCmd
  if (process.platform === 'win32') {
    fakeCmd = join(toolsDir, 'dsh.cmd')
    writeFileSync(fakeCmd, '@echo off\r\n"' + process.execPath + '" "' + fakeDshJs + '" %*\r\n', 'utf8')
  } else {
    fakeCmd = join(toolsDir, 'dsh')
    writeFileSync(fakeCmd, '#!/bin/sh\nexec "' + process.execPath + '" "' + fakeDshJs + '" "$@"\n', 'utf8')
  }

  const npmRes = runInstall(home, ['--profile', 'test', '--source', PLUGIN_NAME, '--dsh', fakeCmd])
  check('npm 装法：退出码 0', npmRes.status === 0, `退出码 ${String(npmRes.status)} / ${npmRes.stderr.trim().split('\n').slice(-3).join(' ')}`)
  check('npm 装法：委托了 dsh plugin add', npmRes.stdout.includes('plugin --profile test add ' + PLUGIN_NAME), '')
  check('npm 装法：dsh 输出被透传', npmRes.stdout.includes('fake dsh args:'), '')
  const pkg = readJson(join(profileDir, 'package.json'))
  check('npm 装法：dependencies 由 dsh 写入包名', pkg.dependencies?.[PLUGIN_NAME] === '0.1.3', JSON.stringify(pkg.dependencies))
  check('npm 装法：旧依赖键已清', !Object.prototype.hasOwnProperty.call(pkg.dependencies ?? {}, 'dsh-butler'), JSON.stringify(pkg.dependencies))
  check('npm 装法：bundles 由 dsh 写回包名且不重复',
    (pkg.dsh?.profile?.bundles ?? []).filter((entry) => entry === PLUGIN_NAME).length === 1
      && !(pkg.dsh?.profile?.bundles ?? []).includes('dsh-butler'), JSON.stringify(pkg.dsh?.profile?.bundles))
  check('npm 装法：旧目录已清', !existsSync(join(profileDir, 'node_modules', 'dsh-butler')), '')

  // 失败形态：dsh 非 0
  const failHome = freshHome()
  const failDir = makeProfile(failHome, basePkg())
  const failRes = runInstall(failHome, ['--profile', 'test', '--source', PLUGIN_NAME, '--dsh', fakeCmd], { FAKE_DSH_MODE: 'fail' })
  check('npm 装法失败（dsh 非 0）：退出码 1', failRes.status === 1, `退出码 ${String(failRes.status)} / ${failRes.stderr.trim().split('\n')[0] ?? ''}`)
  check('npm 装法失败：提示里说退出码 5 和重试', failRes.stderr.includes('退出码 5') && failRes.stderr.includes('重试'), failRes.stderr.trim().split('\n')[0] ?? '')
  check('npm 装法失败：没把包名写进 profile', !Object.prototype.hasOwnProperty.call(readJson(join(failDir, 'package.json')).dependencies ?? {}, PLUGIN_NAME), '')

  // 失败形态：dsh 退出 0 但没把条目写进 profile
  const silentHome = freshHome()
  const silentDir = makeProfile(silentHome, basePkg())
  const silentRes = runInstall(silentHome, ['--profile', 'test', '--source', PLUGIN_NAME, '--dsh', fakeCmd], { FAKE_DSH_MODE: 'silent' })
  check('npm 装法失败（dsh 退出 0 但缺条目）：退出码 1', silentRes.status === 1, `退出码 ${String(silentRes.status)} / ${silentRes.stderr.trim().split('\n')[0] ?? ''}`)
  check('npm 装法失败（缺条目）：报错点名 dependencies/bundles',
    silentRes.stderr.includes('dependencies') && silentRes.stderr.includes('bundles'), silentRes.stderr.trim().split('\n')[0] ?? '')

  // 失败形态：--dsh 指向不存在的命令
  const noDshHome = freshHome()
  makeProfile(noDshHome, basePkg())
  const noDsh = runInstall(noDshHome, ['--profile', 'test', '--source', PLUGIN_NAME, '--dsh', join(homeRoot, 'no-such-dsh.exe')])
  check('npm 装法失败（dsh 命令不存在）：退出码 1', noDsh.status === 1, `退出码 ${String(noDsh.status)} / ${noDsh.stderr.trim().split('\n')[0] ?? ''}`)
  check('npm 装法失败（缺命令）：提示用 --dsh 或本地源', noDsh.stderr.includes('--dsh'), noDsh.stderr.trim().split('\n')[0] ?? '')
}

// —— 7. 不碰真 profile：DSH_HOME 指到假目录时输出里是假目录 ——
{
  const home = freshHome()
  makeProfile(home, basePkg())
  const res = runInstall(home, ['--profile', 'test', '--dry-run'])
  check('DSH_HOME 覆盖：输出里的 profile 路径在假 home 下',
    res.stdout.includes(home) && !res.stdout.includes('.dsh' + 'profiles'), res.stdout.split('\n').find((l) => l.startsWith('profile')) ?? '')
  const realProfile = join(process.env.DSH_HOME || join(process.env.USERPROFILE || process.env.HOME || '', '.dsh'), 'profiles', 'desktop', 'package.json')
  if (existsSync(realProfile)) {
    const text = readFileSync(realProfile, 'utf8')
    check('真 profile 没被测试脚本改动过：不含临时假 home 路径', !text.includes('butler-install-plugin'), '')
  } else {
    check('真 profile 没被测试脚本改动过：不含临时假 home 路径', true, '（本机没有真 profile，跳过读它）')
  }
}

cleanup()
finish()
