// test/install-name.mjs —— 安装期名字一致性：包名 / 安装目录名 / patch 的 insert.name。
//
// 为什么单独立一套：v0.1.0 修了个「一装就崩」的坑——包名从 `dsh-butler` 改成
// `dsh-butler-board`，但老 profile 里留着的安装目录还叫 `dsh-butler`（`file:` 安装不会
// 按包名改名旧目录）。宿主按 patch 里的 `insert.name`（包名）去 profile 的
// node_modules 里解析模块，名字对不上就解析不到，启动直接
//   web boot: 1 entry did not activate
//   dsh-butler-board: import failed
// 界面上只弹一句「应用无法启动或已意外停止」。这台机器上一直没复现，是因为
// `scripts/sync-plugin.ps1` 的 exclude 把 patch 排除在外，本地那份 patch 还是老的
// `name: dsh-butler`，跟本地目录名一致。别人的机器没这份历史，装了就崩。
//
// 本套守四件事：
//   1. 仓库是自洽的：patch 的 insert.name 与 package.json 的 name 逐字相等；id 只是
//      标签，仍是 dsh-butler（故意与包名不同）。
//   2. 发出去能跑：package.json 的 files 白名单覆盖 index.js 直接 import 的每一个本地
//      模块，也包含 cordis.patch.yml（漏了就是别人的机器上 import failed）。
//   3. 升级说明还在：README 正文必须同时出现「删掉」和「node_modules/dsh-butler」。
//   4. scripts/check-install.mjs 真能判对：造两个假 profile，不一致的退出码 1、
//      一致的退出码 0。用 DSH_HOME 指向假 home，真 ~/.dsh 一个字节不碰。
//
// 签名：node test/install-name.mjs

import { spawnSync } from 'node:child_process'
import {
  closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createReporter } from './_lib/assert.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const PKG_DIR = join(ROOT, 'src', 'dsh-butler')
const PKG_FILE = join(PKG_DIR, 'package.json')
const PATCH_FILE = join(PKG_DIR, 'cordis.patch.yml')
const INDEX_FILE = join(PKG_DIR, 'index.js')
const README_FILE = join(ROOT, 'README.md')
const CHECK_SCRIPT = join(ROOT, 'scripts', 'check-install.mjs')

const { check, finish } = createReporter({ title: 'install-name' })

const readText = (file) => readFileSync(file, 'utf8')
const readJson = (file) => JSON.parse(readText(file))

// ————————————————————————————————————————————————
// 1. 仓库自洽：patch 的 insert.name / insert.id 与 package.json 的 name
let pkg = null
try {
  pkg = readJson(PKG_FILE)
  check('src/dsh-butler/package.json 能被 JSON.parse', true, '')
} catch (error) {
  check('src/dsh-butler/package.json 能被 JSON.parse', false, String(error?.message ?? error))
}

let patchText = ''
try {
  patchText = readText(PATCH_FILE)
  check('cordis.patch.yml 读得到', true, '')
} catch (error) {
  check('cordis.patch.yml 读得到', false, String(error?.message ?? error))
}

// 行级解析，不引 yaml 依赖（插件零依赖，测试也不加）。
// 只看 `- insert:` 之后那段：`name:` 是包名（宿主按它解析模块），`id:` 只是标签。
const insertStart = patchText.split('\n').findIndex((line) => /^\s*-\s*insert:\s*$/.test(line))
const insertLines = insertStart < 0
  ? []
  : patchText.split('\n').slice(insertStart + 1).filter((line) => !line.trim() || /^\s/.test(line))
const unquote = (raw) => {
  const text = String(raw ?? '').trim()
  const quote = text[0]
  return (quote === '\'' || quote === '"') && text.length >= 2 && text[text.length - 1] === quote
    ? text.slice(1, -1)
    : text
}
const patchName = unquote(insertLines
  .map((line) => line.match(/^\s*name:\s*(.+?)\s*$/))
  .find(Boolean)?.[1])
const patchId = unquote(insertLines
  .map((line) => line.match(/^\s*-\s*id:\s*(.+?)\s*$/))
  .find(Boolean)?.[1])

check('cordis.patch.yml 里有 `- insert:` 段', insertStart >= 0, insertStart >= 0 ? `第 ${insertStart + 1} 行` : '没找到')
check('insert 段里抠得到 name 行', Boolean(patchName), patchName || '（没抠到）')
check(
  'insert.name 与 package.json 的 name 逐字相等',
  Boolean(patchName) && Boolean(pkg) && patchName === pkg.name,
  `patch: ${patchName || '（空）'} / package.json: ${String(pkg?.name)}`,
)
// 2026-12-16 包名改成 scope 形式 @la1379/dsh-butler 后，id 仍是标签 dsh-butler，与 name 不同值。
// 仍然分别断言：它们语义不同（id 是补丁标签，name 是宿主解析模块用的包名），将来任一方变动都要显式改。
check('insert.name 是 @la1379/dsh-butler', patchName === '@la1379/dsh-butler', patchName || '（空）')
check('insert.id 是 dsh-butler', patchId === 'dsh-butler', patchId || '（空）')

// ————————————————————————————————————————————————
// 2. 发出去能跑：files 白名单覆盖 index.js 直接 import 的本地模块
const files = Array.isArray(pkg?.files) ? pkg.files.filter((entry) => typeof entry === 'string') : []
check('package.json 的 files 是非空数组', files.length > 0, files.length + ' 项')

// 卡上点名的四个本地模块：漏任何一个，别人的机器上 import 即崩。
const requiredModules = ['./audit-log.js', './board-lock.js', './card-ids.js', './data-dir.js']
for (const spec of requiredModules) {
  const base = spec.replace(/^\.\//, '')
  check(`files 包含 index.js import 的 ${spec}`, files.includes(base), files.includes(base) ? '' : '缺 ' + base)
}

// 动态兜一层：抄一遍 index.js 里的相对 import，逐个核 files 覆盖。
// 这样明天谁新加一个 import 却忘了加白名单，这里会红，而不是等别人装上崩。
let indexText = ''
try {
  indexText = readText(INDEX_FILE)
} catch (error) {
  check('src/dsh-butler/index.js 读得到', false, String(error?.message ?? error))
}
const localImports = [...indexText.matchAll(/^import\s[^\n]*?from\s+'(\.[^']+)'/gm)].map((match) => match[1])
check('index.js 里扫到了相对 import', localImports.length > 0, `${localImports.length} 条：${localImports.join(', ')}`)
const uncovered = localImports.filter((spec) => !files.includes(spec.replace(/^\.\//, '')))
check('index.js 每个相对 import 都被 files 覆盖', uncovered.length === 0, uncovered.join(', ') || `${localImports.length} 条全在`)

check('files 包含 cordis.patch.yml（发布必须带 patch，否则装上不激活）', files.includes('cordis.patch.yml'), '')

// ————————————————————————————————————————————————
// 2b. 浏览器半边的注册 id 必须等于包名
//
// 官方 cordis-plugin-development/references/ui-plugin.md：「The browser artifact
// registers a lazy factory whose id equals the package name」。宿主按包名建客户端
// 模块行（/plugins/??<包名>/client.js），client.js 注册的 id 对不上就判
// 「loaded without registering」→ 宿主半边照常、浏览器半边静默不挂载。
//
// 2026-12-06 的实锤：v0.1.0 把包名改成 dsh-butler-board，client.js 还写着
// `id: 'dsh-butler'`。桌面端一重启就「Failed to load plugins / web boot: 1 entry
// did not activate」，货架图标和面板全部消失。这一套之前只守了 patch/目录/包名
// 三处，漏了第四处，所以补在这里。
let clientText = ''
try {
  clientText = readText(join(PKG_DIR, 'client.js'))
  check('src/dsh-butler/client.js 读得到', true, '')
} catch (error) {
  check('src/dsh-butler/client.js 读得到', false, String(error?.message ?? error))
}
// 剥掉整行与行尾注释再取 id：id 那行上面可能压着一大段来历注释。
const clientCode = clientText
  .split('\n')
  .map((line) => line.replace(/\/\/.*$/, ''))
  .join('\n')
  .replace(/\/\*[\s\S]*?\*\//g, '')
const clientId = /__ModuleLoader__\.load\(\{\s*id:\s*'([^']+)'/.exec(clientCode)?.[1] ?? ''
check('client.js 里抠得到 __ModuleLoader__.load 的 id', Boolean(clientId), clientId || '（没抠到）')
check(
  'client.js 的注册 id 等于 package.json 的 name',
  Boolean(clientId) && Boolean(pkg) && clientId === pkg.name,
  `client.js: ${clientId || '（空）'} / package.json: ${String(pkg?.name)}`,
)
check(
  '反证：client.js 的 id 不能是已废弃的 dsh-butler-board 或旧包名 dsh-butler（改回包名忘改这里就是它）',
  clientId !== 'dsh-butler-board' && clientId !== 'dsh-butler',
  clientId === 'dsh-butler-board' ? '还是废弃的旧 id，浏览器半边挂不上' : '',
)

// ————————————————————————————————————————————————
// 3. 升级说明还在：README 正文必须同时出现「删掉」和「node_modules/dsh-butler」
let readme = ''
try {
  readme = readText(README_FILE)
  check('README.md 读得到', true, '')
} catch (error) {
  check('README.md 读得到', false, String(error?.message ?? error))
}
check('README 正文出现了「删掉」', readme.includes('删掉'), readme.includes('删掉') ? '' : '升级说明被删了？')
check(
  'README 正文出现了「node_modules/dsh-butler」',
  readme.includes('node_modules/dsh-butler'),
  readme.includes('node_modules/dsh-butler') ? '' : '升级说明被删了？',
)

// ————————————————————————————————————————————————
// 4. check-install.mjs 真能判对：两个假 profile，真 ~/.dsh 不碰。
//    子进程 stdio 走临时文件而不是管道（Windows 沙箱禁管道 stdio）。
const runCheck = (fakeHome, profile) => {
  const outFile = join(fakeHome, 'check.out')
  const errFile = join(fakeHome, 'check.err')
  const fo = openSync(outFile, 'w')
  const fe = openSync(errFile, 'w')
  let status
  try {
    const result = spawnSync(process.execPath, [CHECK_SCRIPT, '--profile', profile], {
      env: { ...process.env, DSH_HOME: fakeHome },
      stdio: ['ignore', fo, fe],
      timeout: 60000,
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

const makeFakeProfile = (bundles, dirName) => {
  const home = mkdtempSync(join(tmpdir(), 'butler-install-name-'))
  const profileDir = join(home, 'profiles', 'test')
  mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-test',
    private: true,
    dsh: { profile: { bundles } },
  }, null, 2) + '\n', 'utf8')
  if (dirName) mkdirSync(join(profileDir, 'node_modules', dirName), { recursive: true })
  return home
}

check('scripts/check-install.mjs 存在', existsSync(CHECK_SCRIPT), CHECK_SCRIPT)

// 4a. 不一致：bundles 里写对了包名，但 node_modules 里还留着老目录 dsh-butler-board
//     —— 2026-12-03~12-07 那段「包名叫 board、目录名不跟」的真实形态的反向构造。
//     2026-12-07 包名统一回 dsh-butler 后，dsh-butler-board 成了「旧名」。
const badHome = makeFakeProfile([pkg?.name], 'dsh-butler-board')
try {
  const bad = runCheck(badHome, 'test')
  check('不一致场景：check-install 退出码是 1', bad.status === 1, '退出码 ' + String(bad.status) + (bad.stderr ? ' / ' + bad.stderr.trim().split('\n').slice(-3).join(' ') : ''))
  check('不一致场景：输出里有「不一致」', bad.stdout.includes('不一致'), bad.stdout.split('\n')[0] ?? '')
  check(
    '不一致场景：给出了删旧目录的命令（Remove-Item … dsh-butler-board）',
    /Remove-Item[^\n]*dsh-butler-board/.test(bad.stdout),
    bad.stdout.split('\n').find((line) => line.includes('Remove-Item')) ?? '（没打印命令）',
  )
} finally {
  rmSync(badHome, { recursive: true, force: true })
}

// 4b. 一致：bundles 和 node_modules 都是包名（scoped 包在 node_modules/@scope/name）
const goodHome = makeFakeProfile([pkg?.name], pkg?.name)
try {
  const good = runCheck(goodHome, 'test')
  check('一致场景：check-install 退出码是 0', good.status === 0, '退出码 ' + String(good.status) + (good.stderr ? ' / ' + good.stderr.trim().split('\n').slice(-3).join(' ') : ''))
  check('一致场景：输出里有「一致」', good.stdout.includes('一致'), good.stdout.split('\n').find((line) => line.startsWith('结论')) ?? '')
} finally {
  rmSync(goodHome, { recursive: true, force: true })
}

// 4c. 不一致：bundles 里写对了包名，但 node_modules 里还留着迁移前的老目录 dsh-butler
//     —— c138 改名到 @la1379/dsh-butler 后的真实形态。
const oldHome = makeFakeProfile([pkg?.name], 'dsh-butler')
try {
  const old = runCheck(oldHome, 'test')
  check('旧目录场景（只留 node_modules/dsh-butler）：退出码是 1', old.status === 1, '退出码 ' + String(old.status))
  check('旧目录场景：输出里有「不一致」', old.stdout.includes('不一致'), old.stdout.split('\n').find((line) => line.startsWith('结论')) ?? '')
  check(
    '旧目录场景：给出了删旧目录的命令（Remove-Item … dsh-butler）',
    /Remove-Item[^\n]*dsh-butler/.test(old.stdout),
    old.stdout.split('\n').find((line) => line.includes('Remove-Item')) ?? '（没打印命令）',
  )
} finally {
  rmSync(oldHome, { recursive: true, force: true })
}

finish()
