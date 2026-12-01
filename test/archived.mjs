// 归档过滤的离线测试：造假的 $DSH_HOME + 假的 sessions 目录，验 collectSessions 的过滤。
// 不碰真实 ~/.dsh，不联网，不写 workspace.json（最后还会比一次哈希证明没写）。
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, encodeCwd, normalizeSessionId } from '../src/dsh-butler/index.js'

const failures = []
const check = (label, ok, extra = '') => {
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + (extra ? '  ' + extra : ''))
  if (!ok) failures.push(label)
}

const FAKE_CWD = 'C:\\fake\\butler-ws'
const IDS = {
  // 裸 uuid 目录名 + 归档表里的 session- 前缀形式：这条专门验前缀归一
  bareArchived: '11111111-1111-4111-8111-111111111111',
  // 目录名带 session- 前缀，归档表也带：最普通的一种
  prefixedArchived: '22222222-2222-4222-8222-222222222222',
  // 没归档，必须留下
  livePlain: '33333333-3333-4333-8333-333333333333',
  livePrefixed: '44444444-4444-4444-8444-444444444444',
}

check('normalizeSessionId 抹前缀', normalizeSessionId('session-abc') === 'abc')
check('normalizeSessionId 幂等', normalizeSessionId('abc') === 'abc')
check('normalizeSessionId 空值', normalizeSessionId(undefined) === '')

/** 造一套假的 home + sessions，返回 {home, sessionsRoot, boardPath, cleanup} */
function makeSandbox(archivedIds, { writeState = true, rawState = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'butler-arch-'))
  const home = join(root, 'dsh')
  const sessionsRoot = join(home, 'sessions')
  const boardPath = join(root, 'board.json')

  const dir = join(sessionsRoot, encodeCwd(FAKE_CWD))
  for (const name of [
    IDS.bareArchived,
    'session-' + IDS.prefixedArchived,
    IDS.livePlain,
    'session-' + IDS.livePrefixed,
  ]) {
    mkdirSync(join(dir, name), { recursive: true })
    // 非 .jsonl.zstd，describeSession 不会去解压，只算体量
    writeFileSync(join(dir, name, 'blob.bin'), 'x'.repeat(64))
  }
  mkdirSync(join(home, 'storages'), { recursive: true })
  if (writeState) {
    const text = rawState ?? JSON.stringify({
      unit: 'v1',
      global: { archivedSessionIds: archivedIds },
      tables: {},
    })
    writeFileSync(join(home, 'storages', 'workspace.json'), text, 'utf8')
  }
  writeFileSync(boardPath, JSON.stringify({ project: '假板', cards: [] }), 'utf8')
  return { root, home, sessionsRoot, boardPath, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

/** 用假 home 起一次宿主，取一次 state */
async function stateWith(sandbox, extraConfig = {}) {
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = sandbox.home
  try {
    const routes = []
    const ctx = {
      connection: { requestRejection: () => undefined },
      effect: (fn) => fn(),
      webServer: { register: (route) => { routes.push(route); return { dispose() {} } } },
    }
    apply(ctx, {
      boardPath: sandbox.boardPath,
      workspaceCwd: FAKE_CWD,
      sessionsRoot: sandbox.sessionsRoot,
      ...extraConfig,
    })
    const route = routes.find((r) => r.kind === 'prefix' && r.path === '/butler/api')
    let raw = ''
    const res = {
      statusCode: 0,
      setHeader() {},
      end(body) { raw = String(body) },
    }
    await route.handler({ method: 'GET', url: '/butler/api/state', on() {} }, res)
    return JSON.parse(raw)
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
  }
}

const ids = (data) => (data?.sessions ?? []).map((s) => s.id).sort()

// —— 1. 正常情况：归档的不在，未归档的在（两种目录名写法都覆盖）——
{
  const box = makeSandbox([
    'session-' + IDS.bareArchived,
    'session-' + IDS.prefixedArchived,
  ])
  const before = createHash('sha256').update(readFileSync(join(box.home, 'storages', 'workspace.json'))).digest('hex')
  const data = await stateWith(box)
  const after = createHash('sha256').update(readFileSync(join(box.home, 'storages', 'workspace.json'))).digest('hex')

  check('state 通', data?.ok === true, data?.error ?? '')
  const got = ids(data)
  check('裸 uuid 目录被归档过滤掉', !got.includes(IDS.bareArchived), got.join(','))
  check('session- 前缀目录被归档过滤掉', !got.includes('session-' + IDS.prefixedArchived), got.join(','))
  check('未归档的裸 uuid 还在', got.includes(IDS.livePlain), got.join(','))
  check('未归档的 session- 前缀还在', got.includes('session-' + IDS.livePrefixed), got.join(','))
  check('总数只剩 2 个', got.length === 2, 'got=' + got.length)
  check('workspace.json 一个字节都没动', before === after)
  box.cleanup()
}

// —— 2. workspace.json 不存在：当空数组，不能崩 ——
{
  const box = makeSandbox([], { writeState: false })
  const data = await stateWith(box)
  check('文件缺失时 state 不崩', data?.ok === true, data?.error ?? '')
  check('文件缺失时不过滤（4 个都在）', ids(data).length === 4, 'got=' + ids(data).length)
  box.cleanup()
}

// —— 3. JSON 坏了：当空数组，不能崩 ——
{
  const box = makeSandbox([], { rawState: '{ 这不是 json' })
  const data = await stateWith(box)
  check('JSON 坏了 state 不崩', data?.ok === true, data?.error ?? '')
  check('JSON 坏了不过滤（4 个都在）', ids(data).length === 4, 'got=' + ids(data).length)
  box.cleanup()
}

// —— 4. 字段缺失 / 类型不对：当空数组 ——
{
  const box = makeSandbox([], { rawState: JSON.stringify({ unit: 'v1', global: {}, tables: {} }) })
  const data = await stateWith(box)
  check('字段缺失 state 不崩', data?.ok === true, data?.error ?? '')
  check('字段缺失不过滤', ids(data).length === 4, 'got=' + ids(data).length)
  box.cleanup()
}
{
  const box = makeSandbox([], {
    rawState: JSON.stringify({ global: { archivedSessionIds: 'not-an-array' } }),
  })
  const data = await stateWith(box)
  check('字段类型不对不崩', data?.ok === true, data?.error ?? '')
  check('字段类型不对不过滤', ids(data).length === 4, 'got=' + ids(data).length)
  box.cleanup()
}

// —— 5. 开关：hideArchivedSessions:false 恢复原行为 ——
{
  const box = makeSandbox(['session-' + IDS.bareArchived])
  const data = await stateWith(box, { hideArchivedSessions: false })
  check('开关关掉时 state 通', data?.ok === true, data?.error ?? '')
  check('开关关掉时归档会话又回来了', ids(data).length === 4, 'got=' + ids(data).length)
  box.cleanup()
}

// —— 6. 不传开关 = 默认开（true）——
{
  const box = makeSandbox(['session-' + IDS.bareArchived])
  const data = await stateWith(box)
  check('默认就是开（归档被过滤）', ids(data).length === 3, 'got=' + ids(data).length)
  box.cleanup()
}

console.log(failures.length ? `\n${failures.length} 项失败` : '\n全绿')
process.exit(failures.length ? 1 : 0)
