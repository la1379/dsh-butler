// test/package-meta.mjs —— 发布前的包元数据自检：能不能发、发出去都带了什么。
//
// 为什么单独立一套：这张卡之前，「npm publish」和「把 board.json / .butler-token /
// handoff/ 一起打进包里」都只靠人的记性。元数据写错了不会报错，只会在发出去之后
// 才被人看见——那时候已经晚了（包里带密钥，删版本也删不干净）。
//
// 验的七类：
//   1. package.json 是合法 JSON，name/version/license 像样
//   2. 没有 "private": true（有它 npm publish 直接拒）
//   3. files 白名单存在、收全运行时真需要的文件
//   4. files 白名单里一个本机数据都没有（board.json / *.bak-* / test / 示例板）
//   5. files 点到的路径在 src/dsh-butler/ 下真的存在（白名单不许写幻影文件名）
//   6. LICENSE 在仓库根、是 MIT 全文、版权行没有编真名
//   7. board.example.json 能当模板用：顶层形状对、有 todo 和 done、不夹带真卡的 id/标题
//   8. repository / engines 字段在，engines.node 真的 >= 20
//   9. exports / dsh / type / main 没被动过（宿主靠它们加载）
//  10. .gitignore 把本机私有数据挡住了
//
// 只读文件，不写盘、不跑 npm、不碰 board.json 的内容以外的任何东西。
// 签名：node test/package-meta.mjs

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createReporter } from './_lib/assert.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const PKG_DIR = join(ROOT, 'src', 'dsh-butler')
const PKG_FILE = join(PKG_DIR, 'package.json')
const LICENSE_FILE = join(ROOT, 'LICENSE')
const EXAMPLE_FILE = join(ROOT, 'board.example.json')
const REAL_BOARD = join(ROOT, 'board.json')
const GITIGNORE = join(ROOT, '.gitignore')

const { check, finish } = createReporter({ title: 'package-meta' })

const readText = (file) => readFileSync(file, 'utf8')
const readJson = (file) => JSON.parse(readText(file))

// ————————————————————————————————————————————————
// 1. package.json 本身
let pkg = null
try {
  pkg = readJson(PKG_FILE)
} catch (error) {
  check('package.json 能被 JSON.parse', false, String(error?.message ?? error))
}

if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
  check('package.json 是对象', false, String(pkg))
  finish()
} else {
  check('package.json 能被 JSON.parse', true, '')
  check('name 是 dsh-butler', pkg.name === 'dsh-butler', String(pkg.name))
  check('version 是 x.y.z', /^\d+\.\d+\.\d+$/.test(String(pkg.version ?? '')), String(pkg.version))
  check('license 声明为 MIT', pkg.license === 'MIT', String(pkg.license))

  // ————————————————————————————————————————————————
  // 2. private 必须去掉，否则 npm publish 直接拒
  check('没有 "private": true', pkg.private !== true, JSON.stringify(pkg.private))

  // ————————————————————————————————————————————————
  // 3. files 白名单
  const files = Array.isArray(pkg.files) ? pkg.files : null
  check('files 是非空数组', Array.isArray(files) && files.length > 0, JSON.stringify(files))
  const list = Array.isArray(files) ? files.filter((x) => typeof x === 'string') : []
  check('files 里每一项都是字符串', list.length === (files?.length ?? -1), list.length + ' / ' + (files?.length ?? 0))

  // 运行时真需要的：宿主按 main 加载 index.js，client.js / panel.html / vendor 是面板，
  // board-lock / data-dir / audit-log 是 index.js 里 import 的模块，cordis.patch.yml 是安装补丁。
  const mustHave = [
    'index.js', 'client.js', 'panel.html', 'board-lock.js',
    'data-dir.js', 'audit-log.js', 'cordis.patch.yml',
  ]
  for (const name of mustHave) {
    check(`files 收了 ${name}`, list.includes(name), list.includes(name) ? '' : '缺 ' + name)
  }
  for (const name of ['vendor/', '管家开机词.md', '工人守则.md']) {
    check(`files 收了 ${name}`, list.includes(name), list.includes(name) ? '' : '缺 ' + name)
  }

  // ————————————————————————————————————————————————
  // 4. 本机数据一个都不许进包
  const banned = list.filter((item) => (
    /board\.json/i.test(item)
    || /\.bak/i.test(item)
    || /(^|[\\/])test([\\/]|$)/i.test(item)
    || /\.example\.json$/i.test(item)
    || /\.butler-token/i.test(item)
    || /session-(titles|compaction)\.json$/i.test(item)
    || /(^|[\\/])(handoff|audit|state|state_tmp)([\\/]|$)/i.test(item)
  ))
  check('files 里没有 board.json / *.bak-* / test / 本机数据目录', banned.length === 0, banned.join(', '))
  check(
    'files 里没有 .butler-token 和会话账本',
    !list.some((item) => /butler-token|session-titles|session-compaction|titles\.json/i.test(item)),
    '',
  )

  // ————————————————————————————————————————————————
  // 5. 白名单不许写幻影：点到的文件在 src/dsh-butler/ 下必须真的存在
  //    LICENSE 单独算：它在仓库根，包目录里没有（见收尾的 note）。
  const missing = list
    .filter((item) => item !== 'LICENSE')
    .filter((item) => !existsSync(join(PKG_DIR, item.replace(/\/$/, ''))))
  check('files 点到的路径都真实存在', missing.length === 0, missing.join(', '))

  // ————————————————————————————————————————————————
  // 6. LICENSE
  check('仓库根有 LICENSE', existsSync(LICENSE_FILE), LICENSE_FILE)
  let licenseText = ''
  try {
    licenseText = readText(LICENSE_FILE)
  } catch {
    licenseText = ''
  }
  check('LICENSE 里写着 MIT', /MIT License/i.test(licenseText), '')
  check('LICENSE 是全文（不是一行占位）', licenseText.split('\n').length >= 20, licenseText.split('\n').length + ' 行')
  check('LICENSE 有版权行', /Copyright \(c\) 2026/.test(licenseText), '')
  // 版权行必须是占位（项目名），不许编一个真实人名/公司名。
  // 判法：整行逐字比对期望值，任何改动都会红——比用正则猜「像不像人名」可靠。
  const copyrightLine = (licenseText.match(/^Copyright .*$/m)?.[0] ?? '').trim()
  check(
    'LICENSE 版权行是占位，没编真名',
    copyrightLine === 'Copyright (c) 2026 dsh-butler contributors',
    copyrightLine || '（没有版权行）',
  )

  // ————————————————————————————————————————————————
  // 7. board.example.json 能当模板
  let example = null
  try {
    example = readJson(EXAMPLE_FILE)
    check('board.example.json 能被 JSON.parse', true, '')
  } catch (error) {
    check('board.example.json 能被 JSON.parse', false, String(error?.message ?? error))
  }

  if (example && typeof example === 'object' && !Array.isArray(example)) {
    const shape = ['project', 'mainline', 'butler', 'cards', 'proposals', 'updated']
    const missingKeys = shape.filter((key) => !(key in example))
    check('示例板顶层字段齐（project/mainline/butler/cards/proposals/updated）', missingKeys.length === 0, missingKeys.join(', '))
    check('示例板 project / mainline 非空', Boolean(example.project) && Boolean(example.mainline), '')

    const cards = Array.isArray(example.cards) ? example.cards : null
    check('示例板 cards 是非空数组', Array.isArray(cards) && cards.length > 0, String(cards?.length))
    const statuses = new Set((cards ?? []).map((card) => card.status))
    check('示例卡有 todo 和 done 两种状态', statuses.has('todo') && statuses.has('done'), [...statuses].join(', '))
    check(
      '示例卡是 2~3 张（卡上要求 2~3 张）',
      Array.isArray(cards) && cards.length >= 2 && cards.length <= 3,
      String(cards?.length),
    )
    check(
      '示例卡都有 id / title / status / note',
      (cards ?? []).every((card) => card.id && card.title && card.status && card.note),
      '',
    )
    check(
      '每张示例卡的 note 都写明「这是示例」',
      (cards ?? []).every((card) => String(card.note ?? '').includes('示例')),
      '',
    )

    // 不夹带真卡：id 不能撞，标题不能照抄
    let real = null
    try {
      real = readJson(REAL_BOARD)
    } catch {
      real = null
    }
    const realCards = Array.isArray(real?.cards) ? real.cards : []
    const realIds = new Set(realCards.map((card) => String(card.id ?? '')))
    const realTitles = realCards.map((card) => String(card.title ?? '')).filter(Boolean)

    const exampleIds = (cards ?? []).map((card) => String(card.id ?? ''))
    check(
      '示例卡 id 全是 example- 前缀（不占数字号，删掉也不留洞）',
      exampleIds.length > 0 && exampleIds.every((id) => /^example-/.test(id)),
      exampleIds.join(', '),
    )
    check(
      '示例卡 id 和真实 board.json 里一个都不重合',
      exampleIds.every((id) => !realIds.has(id)),
      realIds.size ? `真卡 ${realIds.size} 个 id 里没有撞上的` : 'board.json 不在，只验了 id 形态',
    )

    const copied = []
    for (const card of cards ?? []) {
      const title = String(card.title ?? '')
      const note = String(card.note ?? '')
      for (const realTitle of realTitles) {
        if (realTitle.length < 4) continue
        if (title.includes(realTitle) || realTitle.includes(title)) copied.push(realTitle)
        else if (note.includes(realTitle)) copied.push(realTitle)
      }
    }
    check(
      '示例卡没照抄真实卡的标题',
      copied.length === 0,
      copied.length ? '和真卡重合：' + copied.slice(0, 3).join(' / ') : `比过 ${realTitles.length} 个真标题`,
    )
  }

  // ————————————————————————————————————————————————
  // 8. repository / engines
  const repo = pkg.repository
  const repoUrl = typeof repo === 'string' ? repo : repo?.url
  check('repository 字段存在且是 URL', Boolean(repoUrl) && /^[a-z+]+:\/\//i.test(String(repoUrl)), String(repoUrl))
  // 占位 URL 只允许用保留域名（example.invalid / example.com / localhost），
  // 编一个看起来像真的 github.com/xxx/yyy 会把人引到不存在的仓库，这条拦住它。
  const repoHost = (String(repoUrl ?? '').match(/^[a-z+]+:\/\/([^/]+)/i)?.[1] ?? '').toLowerCase()
  check(
    'repository 要么是真实仓库，要么是保留域名的占位（不编不存在的仓库）',
    Boolean(repoHost) && !/^(www\.)?github\.com$/.test(repoHost),
    repoHost || '（取不到主机名）',
  )
  check('engines 字段存在', Boolean(pkg.engines) && typeof pkg.engines === 'object', JSON.stringify(pkg.engines))
  const nodeRange = String(pkg.engines?.node ?? '')
  const floor = Number(nodeRange.match(/(\d+)/)?.[1] ?? NaN)
  check('engines.node 要求 node >= 20', /^>=?\s*20/.test(nodeRange) && floor >= 20, nodeRange)

  // ————————————————————————————————————————————————
  // 9. 宿主靠这些加载，一个都不许变
  check('type 还是 module', pkg.type === 'module', String(pkg.type))
  check('main 还是 ./index.js', pkg.main === './index.js', String(pkg.main))
  check(
    'exports 三个入口没变',
    pkg.exports?.['.'] === './index.js'
      && pkg.exports?.['./client'] === './client.js'
      && pkg.exports?.['./cordis.patch.yml'] === './cordis.patch.yml',
    JSON.stringify(pkg.exports),
  )
  check(
    'dsh.bundle.patch 没变',
    pkg.dsh?.bundle?.patch === './cordis.patch.yml',
    JSON.stringify(pkg.dsh?.bundle),
  )
  check(
    'dsh.client 的 inject / platform 没变',
    Array.isArray(pkg.dsh?.client?.inject)
      && pkg.dsh.client.inject.includes('connection')
      && pkg.dsh.client.platform === 'web',
    JSON.stringify(pkg.dsh?.client),
  )
}

// ————————————————————————————————————————————————
// 10. .gitignore：本机私有数据必须被挡住
let ignore = ''
try {
  ignore = readText(GITIGNORE)
} catch {
  ignore = ''
}
const ignoreLines = new Set(
  ignore.split('\n').map((line) => line.trim()).filter((line) => line && !line.startsWith('#')),
)
const needIgnore = [
  'board.json', 'board.json.bak-*', 'handoff/', 'audit/', '.butler-token',
  'session-titles.json', 'session-compaction.json', 'titles.json', 'state_tmp/', 'state/',
]
const notIgnored = needIgnore.filter((item) => !ignoreLines.has(item))
check('.gitignore 挡住全部本机私有数据', notIgnored.length === 0, notIgnored.join(', '))
check(
  '.gitignore 没有把 board.example.json 也挡掉（模板要跟着仓库走）',
  !ignoreLines.has('board.example.json') && !ignoreLines.has('*.json'),
  '',
)

// 包目录里那份 LICENSE 副本是可选的：本卡 scope 只允许动仓库根那份。
// 没有它也不算失败——但要让人知道「npm 包里的 LICENSE 正文还没跟上」。
const pkgLicense = join(PKG_DIR, 'LICENSE')
if (existsSync(pkgLicense)) {
  check('包目录里那份 LICENSE 副本也是 MIT', /MIT License/i.test(readText(pkgLicense)), '')
} else {
  console.log('NOTE  包目录下还没有 LICENSE 副本：npm 打包只会带上 package.json 的 license 字段，')
  console.log('      权限正文要等 src/dsh-butler/LICENSE 落地（不在本卡 scope 里）。')
}

finish()
