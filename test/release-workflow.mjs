// release-workflow：盯住 .github/workflows/release.yml（c131）。
//
// 这条流水线在 GitHub 上跑，本地起不了；所以照 test/ci-workflow.mjs 的串级断言风格，
// 把它「能错的地方」在本地钉住（不写 YAML 解析器、不加依赖）：
//   1. release.yml 在、非空；test.yml 原样未动（内容哈希钉住）
//   2. 只在 tag push v* 触发，不掺 push 全量 / pull_request
//   3. 四步都在：版本校验（与 tag 对不上就退出）→ node test/all.mjs → npm pack → tar 清单核对
//   4. 版本校验 / tar 核对用的是 scripts/release-check.mjs，且两个分支在当前源码里真实存在
//   5. 不出现 npm install / npm ci / npm test
//   6. uses: 都带合规大版本号；各步骤 `- ` 缩进一致
//   7. 与 test.yml 不冲突：并发组分开、不取消对方、平台一致、不共用产物名
//   8. 本地真跑：import scripts/release-check.mjs，喂「版本对不上」「多/少文件」等假数据必须报红；
//      再真跑 `node scripts/release-check.mjs version v<version>` 必须绿（写错 tag 必须红）
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createReporter } from './_lib/assert.mjs'
import {
  checkVersion, compareTarEntries, defaultTgzPath, expectedFromWhitelist, normalizeRelPath, packFileName, parseTarEntries,
} from '../scripts/release-check.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const WORKFLOW_FILE = join(ROOT, '.github', 'workflows', 'release.yml')
const TEST_WORKFLOW_FILE = join(ROOT, '.github', 'workflows', 'test.yml')
const CHECK_SCRIPT = join(ROOT, 'scripts', 'release-check.mjs')
const PUBLISH_SCRIPT = join(ROOT, 'scripts', 'release-publish.mjs')
const PACKAGE_JSON = join(ROOT, 'src', 'dsh-butler', 'package.json')

// test.yml 归 c110 看着，本卡不许动它：内容哈希钉死，谁改了这里立刻红。
// 2026-12-14 建：哈希取自本卡开工时仓库里的 test.yml。
const TEST_YML_SHA256 = '109abe8d5f05888beab7ae9a4cb1519e93a05acd5aa0b33838a05b17bdf1a143'

const { check, skip, finish } = createReporter()

const lines = (text) => text.split(/\r?\n/)
const sha256 = (text) => createHash('sha256').update(text).digest('hex')

// —— 0. 文件在、非空 ——
let yml = ''
if (existsSync(WORKFLOW_FILE)) {
  yml = readFileSync(WORKFLOW_FILE, 'utf8')
  check('.github/workflows/release.yml 存在且非空', yml.trim().length > 0, '文件只有空白')
} else {
  check('.github/workflows/release.yml 存在且非空', false, WORKFLOW_FILE + ' 不存在')
}
check('scripts/release-check.mjs 存在', existsSync(CHECK_SCRIPT), CHECK_SCRIPT)
check('scripts/release-publish.mjs 存在', existsSync(PUBLISH_SCRIPT), PUBLISH_SCRIPT)

// —— 1. 触发：只有 tag push v* ——
check('触发里有 push.tags', /^\s*tags:\s*$/m.test(yml), '')
check("tags 里有 'v*'", /^\s*-\s*['"]?v\*['"]?\s*$/m.test(yml), '')
check('不掺 push 全量 / pull_request（只在 tag push 触发）',
  !/^\s*pull_request:/m.test(yml) && !/^\s*branches:/m.test(yml), '')
check('permissions 有 contents: write（发 Release 必须）', /^\s*contents:\s*write\s*$/m.test(yml), '')

// —— 2. 四步都在（按 run: 逐字抽） ——
const runCommands = lines(yml).map((line) => {
  const m = /^\s*(?:-\s*)?run:\s*(.+?)\s*$/.exec(line)
  return m ? m[1].trim() : null
}).filter(Boolean)
const hasRun = (re) => runCommands.some((cmd) => re.test(cmd))

check('有版本校验步骤（release-check.mjs version <tag>）',
  hasRun(/^node scripts\/release-check\.mjs version "\$\{\{ github\.ref_name \}\}"$/), JSON.stringify(runCommands))
check('有全量测试步骤（node test/all.mjs，逐字相同）',
  runCommands.includes('node test/all.mjs'), JSON.stringify(runCommands))
check('有打包步骤（npm pack ./src/dsh-butler --pack-destination dist）',
  hasRun(/^npm pack \.\/src\/dsh-butler --pack-destination dist$/), JSON.stringify(runCommands))
check('有 tar 清单核对步骤（release-check.mjs tar）',
  hasRun(/^node scripts\/release-check\.mjs tar$/), JSON.stringify(runCommands))
check('有发 Release 步骤（release-publish.mjs --tag <tag>）',
  hasRun(/^node scripts\/release-publish\.mjs --tag "\$\{\{ github\.ref_name \}\}"$/), JSON.stringify(runCommands))

// 顺序：版本校验 → 测试 → pack → tar 核对 → 发 Release。顺序错了等于白做（比如先发再测）。
const order = [
  'version', 'test/all.mjs', 'npm pack', 'release-check.mjs tar', 'release-publish.mjs',
].map((key) => runCommands.findIndex((cmd) => cmd.includes(key)))
check('步骤顺序：版本校验 → 全量测试 → pack → tar 核对 → 发 Release',
  order.every((idx) => idx >= 0) && order.every((idx, i) => i === 0 || idx > order[i - 1]),
  JSON.stringify(order))
const mkdirIdx = runCommands.findIndex((cmd) => /mkdirSync\(['"]dist['"]/.test(cmd))
const packIdx = runCommands.findIndex((cmd) => cmd.includes('npm pack'))
check('pack 之前有一步创建 dist/ 目录（npm pack 不自己建目标目录）',
  mkdirIdx >= 0 && packIdx > mkdirIdx, JSON.stringify({ mkdirIdx, packIdx }))

// —— 3. 两个分支在源码里真实存在（光有 run: 行不够） ——
const checkSource = existsSync(CHECK_SCRIPT) ? readFileSync(CHECK_SCRIPT, 'utf8') : ''
// 注释里提到 process.exit() 不算：只查代码行。
const checkCode = checkSource.replace(/^\s*\/\/.*$/gm, '')
check('release-check.mjs 里有版本对不上就退出的分支',
  /result\.ok/.test(checkCode) && /版本号与 tag 对不上/.test(checkCode) && /process\.exitCode\s*=\s*1/.test(checkCode), '')
check('release-check.mjs 里有 tar 清单不一致就退出的分支',
  /tar 清单与 files 白名单不一致/.test(checkCode) && /result\.ok/.test(checkCode), '')
check('release-check.mjs 不调用 process.exit()（只设 exitCode）',
  !/process\.exit\s*\(/.test(checkCode), '')

// —— 4. 不许出现 npm install / npm ci / npm test ——
const npmHits = ['npm install', 'npm ci', 'npm test'].filter((word) => yml.includes(word))
check('工作流没有 npm install / npm ci / npm test', npmHits.length === 0, npmHits.join('、') || '无')

// —— 5. uses: 的版本号写法合规 ——
const usesRefs = lines(yml).map((line) => {
  const m = /^\s*(?:-\s*)?uses:\s*(\S+)\s*$/.exec(line)
  return m ? m[1] : null
}).filter(Boolean)
const badRefs = usesRefs.filter((ref) => !/^[\w.-]+\/[\w.-]+@v\d+$/.test(ref))
check('工作流里至少有一个 uses:', usesRefs.length > 0, String(usesRefs.length))
check('uses: 全部带合规大版本号（不许 @master / @latest / 不写版本）',
  usesRefs.length > 0 && badRefs.length === 0, badRefs.join('、') || '全部合规')

// —— 6. 各步骤 `- ` 对齐 ——
const stepIndents = lines(yml)
  .filter((line) => /^\s*-\s*(name|uses|run):/.test(line))
  .map((line) => line.match(/^\s*/)[0].length)
check('各步骤以 `- ` 开头且缩进一致', stepIndents.length > 0 && stepIndents.every((n) => n === stepIndents[0]),
  JSON.stringify(stepIndents))

// —— 7. 与 test.yml 不冲突 ——
const testYml = existsSync(TEST_WORKFLOW_FILE) ? readFileSync(TEST_WORKFLOW_FILE, 'utf8') : ''
check('.github/workflows/test.yml 内容未被本卡改动（SHA256 钉住）',
  existsSync(TEST_WORKFLOW_FILE) && sha256(testYml) === TEST_YML_SHA256,
  existsSync(TEST_WORKFLOW_FILE) ? 'sha256=' + sha256(testYml) : '文件不在')

check('两个工作流 name 不同（badge / 并发组按名字分）',
  /^\s*name:\s*release\s*$/m.test(yml) && /^\s*name:\s*test\s*$/m.test(testYml)
  && !/^\s*name:\s*test\s*$/m.test(yml), '')
check('release.yml 的并发组带 github.workflow（与 test.yml 的组不会撞）',
  /^\s*concurrency:/m.test(yml) && /group:\s*\$\{\{\s*github\.workflow\s*\}\}-\$\{\{\s*github\.ref\s*\}\}/.test(yml), '')
check('release.yml 不取消同组运行（cancel-in-progress: false）',
  /^\s*cancel-in-progress:\s*false\s*$/m.test(yml), '')
check('两套工作流平台一致且是 windows-latest',
  /^\s*runs-on:\s*windows-latest\s*$/m.test(yml) && /^\s*runs-on:\s*windows-latest\s*$/m.test(testYml), '')
check('release.yml 有 timeout-minutes 且 ≤ 30',
  (() => { const m = /^\s*timeout-minutes:\s*(\d+)\s*$/m.exec(yml); return Boolean(m) && Number(m[1]) > 0 && Number(m[1]) <= 30 })(),
  (() => { const m = /^\s*timeout-minutes:\s*(\d+)\s*$/m.exec(yml); return m ? m[1] : '没写' })())
check('release.yml 不覆盖 test.yml 的产物路径（pack 目标在 dist/，测试不写 dist/）',
  /--pack-destination dist/.test(yml) && !/dist\//.test(testYml.slice(testYml.indexOf('run:'))), '')

// —— 8. 本地真跑逻辑（不真发 Release） ——
let pkg = null
if (existsSync(PACKAGE_JSON)) {
  try {
    pkg = JSON.parse(readFileSync(PACKAGE_JSON, 'utf8'))
  } catch (err) {
    pkg = null
    check('package.json 可解析', false, err.message)
  }
}
if (!pkg) {
  skip('本地干跑版本 / tar 逻辑', '读不到 src/dsh-butler/package.json')
} else {
  // 8a. checkVersion 对拍：对得上的绿，对不上的红（反向验证的机理就在这）
  // 不写死版本号：bump package.json version 后这套断言不该跟着红。
  const otherVersion = String(pkg.version).replace(/\d+$/, (n) => String(Number(n) + 1))
  check('checkVersion(当前版本, v当前版本) 绿', checkVersion(pkg.version, 'v' + pkg.version).ok === true, pkg.version)
  check('checkVersion(当前版本, 另一版本) 红（版本对不上必须报错）',
    checkVersion(pkg.version, 'v' + otherVersion).ok === false, otherVersion)
  check('checkVersion(当前版本, 当前版本不带 v) 红（tag 不带 v 必须报错）',
    checkVersion(pkg.version, pkg.version).ok === false, '')
  check('checkVersion(当前版本, v当前版本-rc1) 红（逐字比较，不许前缀匹配）',
    checkVersion(pkg.version, 'v' + pkg.version + '-rc1').ok === false, '')

  // 8b. compareTarEntries 对拍：正常清单绿；多一个 / 少一个 / 没 package/ 前缀 / 重复 都红
  const expected = expectedFromWhitelist(join(ROOT, 'src', 'dsh-butler'), pkg.files)
  const goodEntries = ['package/', ...Array.from(expected).map((f) => 'package/' + f)]
  check('compareTarEntries：与 files 白名单严格一致的清单绿',
    compareTarEntries(goodEntries, expected).ok === true, Array.from(expected).sort().join(','))
  check('compareTarEntries：多一个文件红',
    compareTarEntries([...goodEntries, 'package/extra.js'], expected).ok === false, '')
  check('compareTarEntries：少一个文件红',
    compareTarEntries(goodEntries.filter((e) => e !== 'package/package.json'), expected).ok === false, '')
  check('compareTarEntries：没有 package/ 前缀的条目红',
    compareTarEntries([...goodEntries, 'stray.md'], expected).ok === false, '')
  check('compareTarEntries：重复条目红',
    compareTarEntries([...goodEntries, 'package/package.json'], expected).ok === false, '')
  check('compareTarEntries：目录项（以 / 结尾）不计入',
    compareTarEntries([...goodEntries, 'package/vendor/'], expected).ok === true, '')
  check('expectedFromWhitelist 自动把 package.json 算进去（npm pack 自动带）',
    expected.has('package.json') && Array.isArray(pkg.files) && pkg.files.length > 0, String(expected.size))

  // 8b2. tgz 名按 scoped 包名推导（c138）：@la1379/dsh-butler → la1379-dsh-butler-<version>.tgz
  check('packFileName 对 scoped 包去掉 @、/ 换成 -',
    packFileName({ name: '@la1379/dsh-butler', version: '0.1.2' }) === 'la1379-dsh-butler-0.1.2.tgz',
    packFileName({ name: '@la1379/dsh-butler', version: '0.1.2' }))
  check('packFileName 对非 scoped 包仍按 包名-版本.tgz',
    packFileName({ name: 'x', version: '1.2.3' }) === 'x-1.2.3.tgz',
    packFileName({ name: 'x', version: '1.2.3' }))
  check('默认 tgz 名与包名推导一致（release-check / release-publish 不再写死旧名）',
    defaultTgzPath(pkg).endsWith(join('dist', 'la1379-dsh-butler-' + pkg.version + '.tgz'))
      && readFileSync(PUBLISH_SCRIPT, 'utf8').includes("replace(/^@/, '')"),
    defaultTgzPath(pkg))

  // 8b3. PAX 扩展头里的中文 path 必须按字节长解析（GitHub runner 的 tar 读中文名会报
  // 「Archive entry has empty or unreadable filename」，所以 release-check 自己解 tgz）。
  // 造一个最小 tar：一条 PAX 头（path=package/工人守则.md）+ 一条文件。
  const paxBody = Buffer.from('32 path=package/工人守则.md\n', 'utf8')
  const paxHeader = Buffer.alloc(512)
  paxHeader.write('PaxHeader/worker.md', 0, 'utf8')
  paxHeader.write('0000644\0', 100, 'ascii')
  paxHeader.write(paxBody.length.toString(8).padStart(11, '0') + '\0', 124, 'ascii')
  paxHeader.write('x', 156, 'ascii')
  const fileHeader = Buffer.alloc(512)
  fileHeader.write('package/worker.md', 0, 'utf8')
  fileHeader.write('0000644\0', 100, 'ascii')
  fileHeader.write('00000000000\0', 124, 'ascii')
  fileHeader.write('0', 156, 'ascii')
  const parsedPax = parseTarEntries(Buffer.concat([
    paxHeader, paxBody, Buffer.alloc(512 - (paxBody.length % 512)),
    fileHeader, Buffer.alloc(1024),
  ]))
  check('parseTarEntries 按字节解析 PAX path（中文文件名）',
    parsedPax.length === 1 && parsedPax[0] === 'package/工人守则.md', JSON.stringify(parsedPax))

  // 8c. 真跑 CLI：对得上的 tag exit 0；写错版本的 tag exit 1（干跑，不碰网络）
  const cli = (args) => {
    const r = spawnSync(process.execPath, [CHECK_SCRIPT, ...args], {
      cwd: ROOT, encoding: 'utf8', windowsHide: true, timeout: 60 * 1000,
    })
    return { status: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') }
  }
  const good = cli(['version', 'v' + pkg.version])
  check(`node scripts/release-check.mjs version v${pkg.version} 退出码 0`, good.status === 0, 'exit=' + String(good.status) + ' ' + good.out.trim())
  const bad = cli(['version', 'v' + pkg.version + '.9'])
  check('node scripts/release-check.mjs version v<错版本> 退出码 1 且打印「版本号与 tag 对不上」',
    bad.status === 1 && /版本号与 tag 对不上/.test(bad.out), 'exit=' + String(bad.status) + ' ' + bad.out.trim())
  const noTag = cli(['version'])
  check('node scripts/release-check.mjs version 缺 tag 退出码 2', noTag.status === 2, 'exit=' + String(noTag.status))
}

finish()
