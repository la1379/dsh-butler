// cli-card-update：add 的 --prompt-file / --permission / --scope，以及 update 各字段（c143）。
// 全程在临时目录造板，绝不碰真实 board.json。
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createReporter } from './_lib/assert.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const CLI = join(ROOT, 'src', 'dsh-butler', 'butler-cli.mjs')

const { check, finish } = createReporter()

const scratch = mkdtempSync(join(tmpdir(), 'butler-cli-card-update-'))
const ws = join(scratch, 'ws')
mkdirSync(join(ws, 'scripts'), { recursive: true })
writeFileSync(join(ws, 'board.json'), JSON.stringify({
  project: 'cli-card-update 测试板',
  mainline: '',
  butler: {},
  cards: [
    { id: 'c1', title: '空 prompt 的卡', status: 'todo' },
    { id: 'c2', title: '已有字段的卡', status: 'todo', prompt: '旧 prompt', scope: ['old/'], permission: 'read-only', skills: ['old-skill'], note: '留着' },
  ],
  proposals: [],
}, null, 2) + '\n', 'utf8')

const run = (args) => spawnSync(process.execPath, [CLI, ...args], {
  cwd: ws,
  encoding: 'utf8',
  timeout: 60000,
  env: { ...process.env, DSH_HOME: join(scratch, 'home'), DSH_WORKSPACE: '', DSH_PORT: '' },
})
const out = (r) => String(r.stdout ?? '') + String(r.stderr ?? '')
const board = () => JSON.parse(readFileSync(join(ws, 'board.json'), 'utf8'))
const card = (id) => board().cards.find((c) => c.id === id)

// 长中文写进文件（命令行传长中文会 GBK 炸——测试里同样走文件）。
const promptFile = join(scratch, 'prompt.md')
const longPrompt = '这是写在文件里的长中文 prompt，带换行。\n第二行：范围 只改 src/dsh-butler/。'
writeFileSync(promptFile, '\uFEFF' + longPrompt + '\n', 'utf8')

// —— 1. add --prompt-file --permission ——
const addRes = run(['add', '带文件的新卡', '--prompt-file', promptFile, '--permission', 'danger-full-access', '--scope', 'src/dsh-butler/', '--scope', 'test/', '--skill', 's1,s2'])
check('add --prompt-file 退出码 0', addRes.status === 0, out(addRes).slice(0, 200))
const added = card('c3')
check('add 建出卡 c3', Boolean(added), added?.id ?? '无')
check('add 的 prompt 来自 --prompt-file（去 BOM）', added?.prompt === longPrompt, JSON.stringify(added?.prompt))
check('add 的 permission 落盘', added?.permission === 'danger-full-access', String(added?.permission))
check('add 的 scope 是数组（可重复）', JSON.stringify(added?.scope) === JSON.stringify(['src/dsh-butler/', 'test/']), JSON.stringify(added?.scope))
check('add 的 skills 是数组（逗号分隔）', JSON.stringify(added?.skills) === JSON.stringify(['s1', 's2']), JSON.stringify(added?.skills))

// —— 2. add 非法 permission 报错、不建卡 ——
const before = board().cards.length
const badPerm = run(['add', '错权限的卡', '--prompt', 'x', '--permission', 'nope'])
check('add 非法 --permission 退出码非 0', badPerm.status !== 0, 'code=' + badPerm.status)
check('add 非法 --permission 报三个合法值', out(badPerm).includes('read-only') && out(badPerm).includes('workspace-write') && out(badPerm).includes('danger-full-access'), out(badPerm).slice(0, 200))
check('add 非法 --permission 没建卡', board().cards.length === before, board().cards.length + ' vs ' + before)

// —— 3. add --prompt-file 读不到文件报错、不建卡 ——
const missing = run(['add', '坏路径卡', '--prompt-file', join(scratch, 'nope.md')])
check('add --prompt-file 读不到退出码非 0', missing.status !== 0, 'code=' + missing.status)
check('add --prompt-file 读不到没建卡', board().cards.length === before, board().cards.length + ' vs ' + before)

// —— 4. update 空 prompt 卡：补 prompt（文件）+ scope + permission + skill ——
const upd = run(['update', 'c1', '--prompt-file', promptFile, '--scope', 'a,b', '--permission', 'workspace-write', '--skill', 's1,s2'])
check('update 退出码 0', upd.status === 0, out(upd).slice(0, 200))
const c1 = card('c1')
check('update 补上 prompt', c1?.prompt === longPrompt, JSON.stringify(c1?.prompt))
check('update 写 scope（逗号分隔数组）', JSON.stringify(c1?.scope) === JSON.stringify(['a', 'b']), JSON.stringify(c1?.scope))
check('update 写 permission', c1?.permission === 'workspace-write', String(c1?.permission))
check('update 写 skills', JSON.stringify(c1?.skills) === JSON.stringify(['s1', 's2']), JSON.stringify(c1?.skills))

// —— 5. update 只传一个字段：其它字段不动 ——
const partial = run(['update', 'c2', '--permission', 'danger-full-access'])
check('update 单字段退出码 0', partial.status === 0, out(partial).slice(0, 200))
const c2 = card('c2')
check('update 只改 permission', c2?.permission === 'danger-full-access', String(c2?.permission))
check('update 没传的 prompt 不动', c2?.prompt === '旧 prompt', String(c2?.prompt))
check('update 没传的 scope 不动', JSON.stringify(c2?.scope) === JSON.stringify(['old/']), JSON.stringify(c2?.scope))
check('update 没传的 skills 不动', JSON.stringify(c2?.skills) === JSON.stringify(['old-skill']), JSON.stringify(c2?.skills))
check('update 没传的 note 不动', c2?.note === '留着', String(c2?.note))

// —— 6. update 未知卡报错 ——
const nope = run(['update', 'c999', '--prompt', 'x'])
check('update 未知卡退出码非 0', nope.status !== 0, 'code=' + nope.status)
check('update 未知卡报出卡号', out(nope).includes('没有这张卡') && out(nope).includes('c999'), out(nope).slice(0, 200))

// —— 7. update 没给字段报错 ——
const noField = run(['update', 'c1'])
check('update 没给字段退出码非 0', noField.status !== 0, 'code=' + noField.status)
check('update 没给字段提示可改哪些', out(noField).includes('--prompt-file') && out(noField).includes('--permission'), out(noField).slice(0, 200))

// —— 8. update --prompt 与 --prompt-file 同时给报错 ——
const both = run(['update', 'c1', '--prompt', 'x', '--prompt-file', promptFile])
check('update 两个 prompt 来源同时给退出码非 0', both.status !== 0, 'code=' + both.status)

// —— 9. update --scope 给空值清掉字段 ——
const clear = run(['update', 'c1', '--scope', ''])
check('update --scope 空值退出码 0', clear.status === 0, out(clear).slice(0, 200))
check('update --scope 空值清掉 scope 字段', card('c1')?.scope === undefined, JSON.stringify(card('c1')?.scope))

// —— 10. --help 列了 update 与 --prompt-file ——
const help = run(['--help'])
check('--help 列了 update 命令', /butler-cli\.mjs update <卡id>/.test(help.stdout), '')
check('--help 写了 add 的 --prompt-file', help.stdout.includes('--prompt-file'))
check('--help 写了 update 的 --prompt-file', help.stdout.includes('update <卡id> [--prompt X | --prompt-file <文件>]'))
check('--help 写了 add 的 --permission', help.stdout.includes('--permission 这张卡的权限档'))

rmSync(scratch, { recursive: true, force: true })
finish()
