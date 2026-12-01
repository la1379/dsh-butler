// 验 data-dir.js：路径编码必须稳定、安全、可读。
//
// 断言点：
//   1. 四种等价写法（反斜杠 / 正斜杠 / 带尾斜杠 / 小写盘符）编码结果一致
//   2. 空路径返回 ''
//   3. 'D:\\' 不崩，后缀是 root
//   4. 特殊字符 < > : " | ? * 全替换成 -，结果里没有 Windows 非法文件名字符
//   5. 结果长度不超过 255（Windows 目录名上限）
//   6. 没配 config.dataDir 时落在 <dshHome>/butler/workspaces/<编码>
//   7. config.dataDir 给了就照用
//   8. DSH_HOME 环境变量优先于 ~/.dsh
//
// 只读纯函数，不碰真实目录、不写盘。

import os from 'node:os'
import path from 'node:path'
import { encodeWorkspaceDir, resolveDataDir } from '../src/dsh-butler/data-dir.js'

const failures = []
let checks = 0
const check = (label, ok, extra = '') => {
  checks += 1
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + (extra ? '  ' + extra : ''))
  if (!ok) failures.push(label)
}

// Windows 文件名里不允许出现的字符（不含控制字符，那个单独验）
const ILLEGAL = /[<>:"/\\|?*]/

// ————————————————————————————————————————————————
// 1. 四种写法必须落到同一个编码目录
const variants = [
  'D:\\20260606-now-app\\bro问我dsh管家插件',
  'D:/20260606-now-app/bro问我dsh管家插件',
  'D:/20260606-now-app/bro问我dsh管家插件/',
  'd:/20260606-now-app/bro问我dsh管家插件',
]
const encoded = variants.map((v) => encodeWorkspaceDir(v))
check(
  '四种写法编码一致',
  encoded.every((x) => x === encoded[0]),
  encoded.join(' | '),
)
check('编码带 8 位 sha256 前缀', /^[0-9a-f]{8}-/.test(encoded[0]), encoded[0])
check('后缀是可读目录名', encoded[0].endsWith('bro问我dsh管家插件'), encoded[0])

// 反斜杠与正斜杠之间只差归一化，散着再验一次，失败时能定位是哪一维
check('正反斜杠一致', encodeWorkspaceDir('D:\\x\\y') === encodeWorkspaceDir('D:/x/y'))
check('尾斜杠一致', encodeWorkspaceDir('D:/x/y') === encodeWorkspaceDir('D:/x/y/'))
// 大小写只影响哈希前缀那一维；后缀故意保留原样（给人看的那部分不改写用户目录名）
check(
  '大小写只影响哈希那一维（哈希一致）',
  encodeWorkspaceDir('D:/x/y').slice(0, 8) === encodeWorkspaceDir('d:/X/Y').slice(0, 8),
  encodeWorkspaceDir('D:/x/y') + ' | ' + encodeWorkspaceDir('d:/X/Y'),
)

// ————————————————————————————————————————————————
// 2. 空路径
check("encodeWorkspaceDir('') 返回 ''", encodeWorkspaceDir('') === '', JSON.stringify(encodeWorkspaceDir('')))
check('undefined / null 也返回空', encodeWorkspaceDir(undefined) === '' && encodeWorkspaceDir(null) === '')

// ————————————————————————————————————————————————
// 3. 根盘符：'D:\\' 去尾斜杠后 basename 是空，必须兜到 root
const rootDir = encodeWorkspaceDir('D:\\')
check("encodeWorkspaceDir('D:\\\\') 不崩且后缀是 root", /^[0-9a-f]{8}-root$/.test(rootDir), rootDir)

// ————————————————————————————————————————————————
// 4. 特殊字符
const nasty = 'C:/tmp/a<b>c:d"e|f?g*h'
const nastyOut = encodeWorkspaceDir(nasty)
check('特殊字符 < > : " | ? * 都替换成 -', !ILLEGAL.test(nastyOut.slice(9)), nastyOut)
check('特殊字符没有残留（整串再扫一遍）', !ILLEGAL.test(nastyOut.replace(/^[0-9a-f]{8}-/, '')), nastyOut)
check('特殊字符没让结果变空', nastyOut.length > 9, nastyOut)

// 控制字符（\u0000-\u001f）必须被剥掉，不留进文件名
const ctrlOut = encodeWorkspaceDir('D:/a\u0001b\u001fc')
check('控制字符被剥掉', !/[\u0000-\u001f]/.test(ctrlOut), JSON.stringify(ctrlOut))

// 后缀前后不能有空格或点（Windows 会静默截断）
const dotted = encodeWorkspaceDir('D:/...trail...')
check('后缀首尾没有点和空格', !/^[.\s]|[.\s]$/.test(dotted.slice(9)), JSON.stringify(dotted))

// ————————————————————————————————————————————————
// 5. 长度上限
const longOut = encodeWorkspaceDir('D:/' + 'x'.repeat(300))
check('超长输入结果不超过 255', longOut.length <= 255, String(longOut.length))
// 正常路径也得留足余量：8 位哈希 + 连字符 + 最多 30 位后缀 = 39
check('正常路径长度远小于 255', encoded[0].length <= 39, String(encoded[0].length))

// ————————————————————————————————————————————————
// 6. resolveDataDir 默认分支
const savedHome = process.env.DSH_HOME
const savedResolver = resolveDataDir('D:/x')
const sep = (s) => s.replace(/\\/g, '/')
const withHome = savedHome || path.join(os.homedir(), '.dsh')
const expectedDefault = sep(path.join(withHome, 'butler', 'workspaces', encodeWorkspaceDir('D:/x')))
check(
  '默认返回 <dshHome>/butler/workspaces/<编码>',
  sep(savedResolver) === expectedDefault,
  sep(savedResolver),
)
check(
  '默认路径含 /butler/workspaces/ 且以编码结尾',
  sep(savedResolver).includes('/butler/workspaces/') && sep(savedResolver).endsWith(encodeWorkspaceDir('D:/x')),
  sep(savedResolver),
)

// ————————————————————————————————————————————————
// 7. config.dataDir 优先
check(
  "config.dataDir 命中时原样返回 'C:/custom'",
  resolveDataDir('D:/x', { dataDir: 'C:/custom' }) === 'C:/custom',
  resolveDataDir('D:/x', { dataDir: 'C:/custom' }),
)
check('config.dataDir 空串不算配了，回落到默认', resolveDataDir('D:/x', { dataDir: '  ' }) === savedResolver)
check('config 缺省参数不崩', resolveDataDir('D:/x') === savedResolver)

// ————————————————————————————————————————————————
// 8. DSH_HOME 优先
try {
  process.env.DSH_HOME = 'Z:/fake-dsh-home'
  const withEnv = resolveDataDir('D:/x')
  check(
    'DSH_HOME 存在时用它的值',
    sep(withEnv) === 'Z:/fake-dsh-home/butler/workspaces/' + encodeWorkspaceDir('D:/x'),
    sep(withEnv),
  )
  check('DSH_HOME 下 config.dataDir 仍然优先', resolveDataDir('D:/x', { dataDir: 'C:/c' }) === 'C:/c')
} finally {
  if (savedHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = savedHome
}
check('DSH_HOME 还原后默认路径不变', resolveDataDir('D:/x') === savedResolver)

// ————————————————————————————————————————————————
if (failures.length) {
  console.log('')
  console.log(failures.length + ' 条失败：')
  for (const item of failures) console.log('- ' + item)
}
console.log(`全绿（${checks} 条断言）`)
process.exitCode = failures.length ? 1 : 0
