// board.json schema 版本 + 迁移（c135）。
//
// 验四件事：
//   1. 空板带 schemaVersion；
//   2. 缺 schemaVersion 的旧板被补上并标 migrated（只读不改盘）；
//   3. 版本比当前高按坏板拒（corrupt:true，reason 说明版本不兼容，不静默降级）；
//   4. 下一次正常写板把版本落盘。
// 另外迁了但没有真写盘的旧板经 writeJsonAtomic 写回后带版本，CLI 的 loadBoard 也补版本。
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BOARD_SCHEMA_VERSION, blankBoard, migrateBoard, normalizeBoard, readBoardOrBlank, writeJsonAtomic,
} from '../src/dsh-butler/index.js'
import { loadBoard } from '../src/dsh-butler/butler-cli.mjs'
import { createReporter } from './_lib/assert.mjs'

const { check, finish } = createReporter({ title: 'schema-version' })

const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'butler-schema-'))
  return { dir, boardPath: join(dir, 'board.json'), cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

// —— 1. 空板带 schemaVersion，跟当前版本常量一致 ——
{
  const b = blankBoard()
  check('当前版本常量是正整数 1', BOARD_SCHEMA_VERSION === 1, String(BOARD_SCHEMA_VERSION))
  check('blankBoard 带 schemaVersion=1', b.schemaVersion === 1, JSON.stringify(b.schemaVersion))
  check('blankBoard 其余字段没变',
    JSON.stringify(Object.keys(b)) === JSON.stringify(['schemaVersion', 'project', 'mainline', 'cards', 'proposals']),
    JSON.stringify(Object.keys(b)))
}

// —— 2. 缺 schemaVersion 的旧板：补版本 + migrated，字符串内容一个字不改 ——
{
  const old = {
    project: '旧板',
    mainline: '主线',
    cards: [{ id: 'c1', title: '甲', status: 'todo' }],
    proposals: [],
    updated: '2026-01-01T00:00:00.000Z',
  }
  const m = migrateBoard(old)
  check('旧板 migrateBoard：migrated=true', m.migrated === true, JSON.stringify(m.migrated))
  check('旧板 migrateBoard：corrupt=false', m.corrupt === false, String(m.corrupt))
  check('旧板 migrateBoard：补了 schemaVersion=1', m.board.schemaVersion === 1, JSON.stringify(m.board.schemaVersion))
  check('旧板 migrateBoard：其余字段原样带过去',
    JSON.stringify({ ...m.board, schemaVersion: undefined }) === JSON.stringify({ ...old, schemaVersion: undefined }),
    JSON.stringify(m.board))
  check('旧板 migrateBoard：不改调用方手里那份原始对象（没原地写）',
    old.schemaVersion === undefined, JSON.stringify(old.schemaVersion))

  const n = normalizeBoard(old)
  check('旧板 normalizeBoard：corrupt=false', n.corrupt === false, String(n.corrupt))
  check('旧板 normalizeBoard：migrated=true', n.migrated === true, JSON.stringify(n.migrated))
  check('旧板 normalizeBoard：返回的 board 带 schemaVersion=1', n.board.schemaVersion === 1, JSON.stringify(n.board.schemaVersion))
  check('旧板 normalizeBoard：cards 内容不变', JSON.stringify(n.board.cards) === JSON.stringify(old.cards))
}

// —— 3. 当前版本的板：直通，migrated 不为真 ——
{
  const cur = { schemaVersion: 1, project: '新板', mainline: '', cards: [], proposals: [] }
  const m = migrateBoard(cur)
  check('当前版本 migrateBoard：migrated=false', m.migrated === false, String(m.migrated))
  check('当前版本 migrateBoard：corrupt=false', m.corrupt === false, String(m.corrupt))
  check('当前版本 migrateBoard：board 逐字不变',
    JSON.stringify(m.board) === JSON.stringify(cur), JSON.stringify(m.board))
  const n = normalizeBoard(cur)
  check('当前版本 normalizeBoard：migrated=false', n.migrated === false, String(n.migrated))
  check('当前版本 normalizeBoard：board 逐字不变',
    JSON.stringify(n.board) === JSON.stringify(cur), JSON.stringify(n.board))
}

// —— 4. 版本比当前高：按坏板拒，reason 说清版本不兼容，不静默降级丢字段 ——
{
  const future = { schemaVersion: 2, project: '未来板', cards: [{ id: 'c1', status: 'todo', newField: 'x' }], extraTop: { a: 1 } }
  const m = migrateBoard(future)
  check('未来版本 migrateBoard：corrupt=true', m.corrupt === true, String(m.corrupt))
  check('未来版本 migrateBoard：migrated=false', m.migrated === false, String(m.migrated))
  check('未来版本 migrateBoard：reason 提到版本不兼容', /版本不兼容/.test(m.reason) && /2/.test(m.reason), m.reason)
  check('未来版本 migrateBoard：board 原样还给调用方（不降级删字段）',
    JSON.stringify(m.board) === JSON.stringify(future), JSON.stringify(m.board))

  const realError = console.error
  let logged = ''
  console.error = (...args) => { logged += args.join(' ') }
  let n
  try {
    n = normalizeBoard(future)
  } finally {
    console.error = realError
  }
  check('未来版本 normalizeBoard：corrupt=true', n.corrupt === true, String(n.corrupt))
  check('未来版本 normalizeBoard：reason 说清版本不兼容', /版本不兼容/.test(n.reason) && /2/.test(n.reason), n.reason)
  check('未来版本 normalizeBoard：不降级成空板去吞字段（board 是 blankBoard 形状，不认未来板）',
    n.board.schemaVersion === 1 && n.board.cards.length === 0, JSON.stringify(n.board))
  check('未来版本 normalizeBoard：喊了一声 console.error', /版本不兼容/.test(logged), logged.slice(0, 120))

  // 不合法版本号（字符串/0/负数/小数）同样按坏板拒，不是静默补版本。
  for (const bad of ['1', 0, -1, 1.5, null]) {
    const mm = migrateBoard({ schemaVersion: bad, cards: [] })
    check('不合法 schemaVersion=' + JSON.stringify(bad) + '：migrateBoard corrupt=true',
      mm.corrupt === true && /不合法/.test(mm.reason), mm.reason)
  }
}

// —— 5. 只读路径不改盘：读旧板后磁盘原文一个字节不变；下一次正常写板才落盘版本 ——
{
  const box = tmp()
  try {
    const oldBoard = { project: '旧板', mainline: '', cards: [{ id: 'c1', title: '甲', status: 'todo' }], proposals: [] }
    writeFileSync(box.boardPath, JSON.stringify(oldBoard, null, 2) + '\n', 'utf8')
    const before = createHash('sha256').update(readFileSync(box.boardPath)).digest('hex')
    const r = await readBoardOrBlank(box.boardPath)
    check('读旧板：migrated=true、corrupt=false', r.migrated === true && r.corrupt === false,
      JSON.stringify({ migrated: r.migrated, corrupt: r.corrupt }))
    check('读旧板：返回板带 schemaVersion=1', r.board.schemaVersion === 1, JSON.stringify(r.board.schemaVersion))
    const afterRead = createHash('sha256').update(readFileSync(box.boardPath)).digest('hex')
    check('只读路径不改盘（读前后 SHA256 相同）', before === afterRead, before + ' vs ' + afterRead)

    // 正常写板：拿读出来的板写回去，版本跟着落盘。
    await writeJsonAtomic(box.boardPath, { ...r.board, updated: '2026-02-02T00:00:00.000Z' })
    const onDisk = JSON.parse(readFileSync(box.boardPath, 'utf8'))
    check('写回盘上带 schemaVersion=1', onDisk.schemaVersion === 1, JSON.stringify(onDisk.schemaVersion))
    check('写回盘上卡片没丢', onDisk.cards?.length === 1 && onDisk.cards[0]?.id === 'c1', JSON.stringify(onDisk.cards))
  } finally {
    box.cleanup()
  }
}

// —— 6. 未来版本的板经 readBoardOrBlank 读：corrupt=true、missing 仍是 false ——
{
  const box = tmp()
  try {
    writeFileSync(box.boardPath, JSON.stringify({ schemaVersion: 99, cards: [], keep: 1 }), 'utf8')
    const realError = console.error
    console.error = () => {}
    let r
    try {
      r = await readBoardOrBlank(box.boardPath)
    } finally {
      console.error = realError
    }
    check('未来版读盘：corrupt=true', r.corrupt === true, String(r.corrupt))
    check('未来版读盘：missing=false（文件确实在）', r.missing === false, String(r.missing))
    check('未来版读盘：没把未来板当正常板给出来（board 为空板形状）',
      r.board?.schemaVersion === 1 && r.board?.cards?.length === 0, JSON.stringify(r.board))
    check('未来版读盘不写盘（原文一个字节没动）',
      readFileSync(box.boardPath, 'utf8') === JSON.stringify({ schemaVersion: 99, cards: [], keep: 1 }),
      readFileSync(box.boardPath, 'utf8'))
  } finally {
    box.cleanup()
  }
}

// —— 7. CLI 的 loadBoard 也守同一套：旧板补版本、未来版拒绝 ——
{
  const box = tmp()
  try {
    writeFileSync(box.boardPath, JSON.stringify({ project: 'cli 旧板', cards: [] }), 'utf8')
    const b = await loadBoard(box.boardPath)
    check('CLI loadBoard 读旧板补 schemaVersion=1', b.schemaVersion === 1, JSON.stringify(b.schemaVersion))

    writeFileSync(box.boardPath, JSON.stringify({ schemaVersion: 3, cards: [] }), 'utf8')
    let err = ''
    try {
      await loadBoard(box.boardPath)
    } catch (error) {
      err = error?.message ?? String(error)
    }
    check('CLI loadBoard 拒绝未来版本', /版本不兼容/.test(err) && /3/.test(err), err.slice(0, 120))
  } finally {
    box.cleanup()
  }
}

// —— 8. board.example.json 同步带版本 ——
{
  const example = JSON.parse(readFileSync(new URL('../board.example.json', import.meta.url), 'utf8'))
  check('board.example.json 带 schemaVersion=1', example.schemaVersion === 1, JSON.stringify(example.schemaVersion))
}

finish()
