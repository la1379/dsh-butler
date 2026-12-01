// workspaceId 反查的离线测试：造假的 $DSH_HOME + 假的 workspace.json，
// 验 findWorkspaceIdByPath 的匹配、容错和不写盘。
// 不碰真实 ~/.dsh，不联网，最后比一次哈希证明真 workspace.json 一个字节没动。
//
// 背景（2026-11-01 交接）：sessionController.create 只有传 workspaceId 那条分支
// 才会调 workspace.attachSession，会话才进 sessionIds 索引、面板才看得见。
// dispatch 靠这个函数把工作区路径换成 id。
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findWorkspaceIdByPath } from '../src/dsh-butler/index.js'

const failures = []
const check = (label, ok, extra = '') => {
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + (extra ? '  ' + extra : ''))
  if (!ok) failures.push(label)
}

const realHome = process.env.DSH_HOME || join(process.env.USERPROFILE || process.env.HOME, '.dsh')
const realState = join(realHome, 'storages', 'workspace.json')
let realHashBefore = ''
try {
  realHashBefore = createHash('sha256').update(readFileSync(realState)).digest('hex')
} catch {
  realHashBefore = '(不存在)'
}

const IDS = {
  root: 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa',
  other: 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb',
}

/** 造一套假 home，写一份 workspace.json；返回 {home, root, cleanup} */
function makeSandbox(stateText, { writeState = true } = {}) {
  const box = mkdtempSync(join(tmpdir(), 'butler-wsid-'))
  const home = join(box, 'dsh')
  const wsRoot = join(box, 'workspace-root')
  mkdirSync(wsRoot, { recursive: true })
  mkdirSync(join(home, 'storages'), { recursive: true })
  if (writeState) {
    writeFileSync(join(home, 'storages', 'workspace.json'), stateText, 'utf8')
  }
  return { box, home, wsRoot, cleanup: () => rmSync(box, { recursive: true, force: true }) }
}

const stateWith = (wsRoot) => JSON.stringify({
  unit: 'v1',
  global: { defaultWorkspaceId: IDS.root, workspaceIds: [IDS.root, IDS.other] },
  tables: {
    workspaces: {
      [IDS.root]: { path: wsRoot, sessionIds: ['s1', 's2'] },
      [IDS.other]: { path: wsRoot + '-other', sessionIds: [] },
    },
  },
})

/** 在假 home 下跑一次反查，跑完还原 env */
async function withHome(home, fn) {
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    return await fn()
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
  }
}

// —— 1. 正常命中 ——
{
  const box = makeSandbox('')
  try {
    writeFileSync(join(box.home, 'storages', 'workspace.json'), stateWith(box.wsRoot), 'utf8')
    const got = await withHome(box.home, () => findWorkspaceIdByPath(box.wsRoot))
    check('路径精确命中工作区 id', got === IDS.root, 'got=' + got)
  } finally {
    box.cleanup()
  }
}

// —— 2. 尾斜杠 / 反斜杠 / 大小写都不影响 ——
{
  const box = makeSandbox('')
  try {
    writeFileSync(join(box.home, 'storages', 'workspace.json'), stateWith(box.wsRoot), 'utf8')
    const variants = [
      box.wsRoot + '\\',
      box.wsRoot.toUpperCase(),
      box.wsRoot.replace(/\\/g, '/'),
    ]
    for (const variant of variants) {
      const got = await withHome(box.home, () => findWorkspaceIdByPath(variant))
      check('路径变体仍命中：' + variant.slice(-12), got === IDS.root, 'got=' + got)
    }
  } finally {
    box.cleanup()
  }
}

// —— 3. 不存在的路径（realpath 失败）按原串比，照样命中 ——
{
  const box = makeSandbox('')
  try {
    const ghost = join(box.box, 'not-created-yet')
    writeFileSync(
      join(box.home, 'storages', 'workspace.json'),
      JSON.stringify({
        unit: 'v1',
        global: {},
        tables: { workspaces: { [IDS.other]: { path: ghost, sessionIds: [] } } },
      }),
      'utf8',
    )
    const got = await withHome(box.home, () => findWorkspaceIdByPath(ghost))
    check('路径还不存在也能按原串命中', got === IDS.other, 'got=' + got)
  } finally {
    box.cleanup()
  }
}

// —— 4. 查不到就返回空串（调用方退回 cwd 分支）——
{
  const box = makeSandbox('')
  try {
    writeFileSync(join(box.home, 'storages', 'workspace.json'), stateWith(box.wsRoot), 'utf8')
    const got = await withHome(box.home, () => findWorkspaceIdByPath(join(box.box, '没登记过的目录')))
    check('没登记过的路径返回空串', got === '', 'got=' + JSON.stringify(got))
  } finally {
    box.cleanup()
  }
}

// —— 5. 空路径 / undefined 直接返回空串，不读盘 ——
{
  const got1 = await findWorkspaceIdByPath('')
  const got2 = await findWorkspaceIdByPath(undefined)
  const got3 = await findWorkspaceIdByPath('   ')
  check('空路径返回空串', got1 === '' && got2 === '' && got3 === '', JSON.stringify([got1, got2, got3]))
}

// —— 6. 容错：文件不存在 / JSON 坏 / 结构不对 一律空串，不抛 ——
{
  const missing = makeSandbox('', { writeState: false })
  try {
    const got = await withHome(missing.home, () => findWorkspaceIdByPath(missing.wsRoot))
    check('workspace.json 不存在返回空串', got === '', 'got=' + got)
  } finally {
    missing.cleanup()
  }

  const broken = makeSandbox('{ 这不是 json')
  try {
    const got = await withHome(broken.home, () => findWorkspaceIdByPath(broken.wsRoot))
    check('workspace.json 坏了返回空串', got === '', 'got=' + got)
  } finally {
    broken.cleanup()
  }

  const wrongShape = makeSandbox(JSON.stringify({ unit: 'v1', tables: { workspaces: '不是对象' } }))
  try {
    const got = await withHome(wrongShape.home, () => findWorkspaceIdByPath(wrongShape.wsRoot))
    check('tables.workspaces 类型不对返回空串', got === '', 'got=' + got)
  } finally {
    wrongShape.cleanup()
  }

  const noTables = makeSandbox(JSON.stringify({ unit: 'v1', global: {} }))
  try {
    const got = await withHome(noTables.home, () => findWorkspaceIdByPath(noTables.wsRoot))
    check('没有 tables 字段返回空串', got === '', 'got=' + got)
  } finally {
    noTables.cleanup()
  }
}

// —— 7. realpath 生效：软链/别名目录能对上真身 ——
{
  const box = makeSandbox('')
  try {
    writeFileSync(join(box.home, 'storages', 'workspace.json'), stateWith(box.wsRoot), 'utf8')
    // 用真身的 realpath 写法去查，应该命中
    const viaReal = realpathSync(box.wsRoot)
    const got = await withHome(box.home, () => findWorkspaceIdByPath(viaReal))
    check('realpath 形式命中', got === IDS.root, 'got=' + got)
  } finally {
    box.cleanup()
  }
}

// —— 8. 真 workspace.json 一个字节没动 ——
{
  let after = ''
  try {
    after = createHash('sha256').update(readFileSync(realState)).digest('hex')
  } catch {
    after = '(不存在)'
  }
  check('真实 workspace.json 没被改', realHashBefore === after)
}

console.log('')
if (failures.length) {
  console.log('挂了 ' + failures.length + ' 条：')
  for (const item of failures) console.log('  - ' + item)
  process.exit(1)
}
console.log('全绿')
