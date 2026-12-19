// test/butler-workflow-skill.mjs —— c137：聊天入口工作流做成插件自带 skill。
//
// 验五类：
//   1. 宿主有 ctx.inject(['skills']) 时：apply 注册 provider，name/description/content 对、
//      name 符合宿主 SKILL_NAME 正则、provider === 注册名、list() 返回数组且 candidate 字段齐；
//   2. 正文包含关键段落：提问、复杂/简单判据、复述+计划+等确认、空板先建板、认领管家、
//      schedule_create 900/2700、盯卡查三样、验收、报告格式；
//   3. 宿主没有 skills / 没有 ctx.inject（测试假 ctx）时 apply 照常起，不炸；
//   4. 开机词指向 butler-workflow skill、第 3 条不再写「默认只派，不自己干」；
//   5. package.json 的 files 收了 butler-workflow.md。
//
// 只读真源码；临时板放 tmpdir，不碰仓库根 board.json。
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../src/dsh-butler/index.js'

globalThis.setInterval = () => 0
globalThis.clearInterval = () => {}

const failures = []
let checks = 0
const check = (label, ok, extra = '') => {
  checks += 1
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + (extra ? '  ' + extra : ''))
  if (!ok) failures.push(label)
}

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const SKILL_FILE = new URL('../src/dsh-butler/butler-workflow.md', import.meta.url)
const BOOTWORD_FILE = new URL('../src/dsh-butler/管家开机词.md', import.meta.url)
const PKG_FILE = new URL('../src/dsh-butler/package.json', import.meta.url)
const TMP = mkdtempSync(join(tmpdir(), 'butler-workflow-skill-'))
const boardPath = join(TMP, 'board.json')

const fakeBaseCtx = (extra = {}) => ({
  connection: { requestRejection: () => undefined },
  effect: (fn) => fn(),
  webServer: { register: () => ({ dispose() {} }) },
  ...extra,
})

// 1. 有 skills：注册到 ctx.inject(['skills'], cb)
{
  const registered = []
  const skillsService = { registerProvider: (create) => { registered.push(create); return () => {} } }
  const hostCtx = fakeBaseCtx({
    inject: (deps, cb) => {
      if (deps.includes('skills')) cb({ skills: skillsService })
      return () => {}
    },
  })
  apply(hostCtx, { boardPath, workspaceCwd: TMP })
  check('apply 调了 skills.registerProvider', registered.length === 1, `count=${registered.length}`)
  const provider = registered.length ? registered[0]() : null
  check('registerProvider 工厂返回 provider 对象', provider !== null && typeof provider === 'object')
  check('provider.name 是非空字符串', typeof provider?.name === 'string' && provider.name.length > 0, String(provider?.name))
  check('provider.list 是函数', typeof provider?.list === 'function')
  check('provider.get 是函数', typeof provider?.get === 'function')
  const list = await provider.list()
  check('list() 返回数组', Array.isArray(list), Array.isArray(list) ? `len=${list.length}` : typeof list)
  const candidate = list[0]
  check('candidate.name 符合宿主 SKILL_NAME 正则', SKILL_NAME.test(String(candidate?.name ?? '')), String(candidate?.name))
  check('candidate.name 是 butler-workflow', candidate?.name === 'butler-workflow', String(candidate?.name))
  check('candidate.description 非空', typeof candidate?.description === 'string' && candidate.description.length > 0)
  check('candidate.invocation 两布尔', typeof candidate?.invocation?.modelInvocable === 'boolean' && typeof candidate?.invocation?.userInvocable === 'boolean')
  check('candidate.provider === provider.name（宿主校验）', candidate?.provider === provider?.name, `${candidate?.provider} vs ${provider?.name}`)
  check('candidate.source 是字符串', typeof candidate?.source === 'string')
  check('candidate.rank 是有限数字', typeof candidate?.rank === 'number' && Number.isFinite(candidate.rank), String(candidate?.rank))
  check('candidate.locator 存在', candidate?.locator !== undefined)
  const loaded = await provider.get(candidate)
  check('get() 返回 name 与 candidate 一致', loaded?.name === candidate?.name)
  check('get() 返回 description 与 candidate 一致', loaded?.description === candidate?.description)
  check('get() 返回 invocation/provider/source', loaded?.invocation && loaded?.provider === candidate?.provider && typeof loaded?.source === 'string')
  const onDisk = readFileSync(SKILL_FILE, 'utf8')
  check('get().content 等于磁盘上的 butler-workflow.md', loaded?.content === onDisk, `loaded=${loaded?.content?.length} disk=${onDisk.length}`)
}

// 2. 正文关键段落
{
  const body = readFileSync(SKILL_FILE, 'utf8')
  const must = [
    ['提问', /提问|问.*关键问题/],
    ['复杂/简单判据（2张以上卡）', /2\s*张以上卡/],
    ['超过 1 小时', /1\s*小时/],
    ['并行', /并行/],
    ['复述要求', /复述/],
    ['给计划', /计划/],
    ['等确认', /等.*确认/],
    ['空板先建板', /建板/],
    ['认领管家 --caller root', /--caller root/],
    ['schedule_create 900', /900/],
    ['schedule_create 2700', /2700/],
    ['检查三样（时间戳/git status/交付物）', /时间戳/],
    ['git status', /git status/],
    ['验收 move done', /move.*done/],
    ['报告格式', /报告/],
    ['CLI 建卡用 --prompt-file 走文件', /--prompt-file/],
    ['CLI 改卡用 update <卡id>', /update\s+<卡id>/],
    ['CLI 建卡带 --permission', /--permission/],
    ['CLI 建卡带 --scope', /--scope/],
  ]
  for (const [label, re] of must) check(`正文包含：${label}`, re.test(body))
  check('正文有 skill frontmatter name: butler-workflow', /^---[\s\S]*?\bname:\s*butler-workflow\b[\s\S]*?---/.test(body))
}

// 3. 没有 skills / 没有 ctx.inject：apply 不炸、不注册
{
  let ok1 = true
  try { apply(fakeBaseCtx(), { boardPath, workspaceCwd: TMP }) } catch (e) { ok1 = false; check('无 skills 的假 ctx apply 不抛', false, String(e?.message ?? e)) }
  check('无 skills 的假 ctx apply 不抛', ok1)
  let ok2 = true
  try { apply(fakeBaseCtx({ inject: (deps, cb) => { if (deps.includes('skills')) cb({}); return () => {} } }), { boardPath, workspaceCwd: TMP }) } catch (e) { ok2 = false; check('skills 服务缺 registerProvider 时 apply 不抛', false, String(e?.message ?? e)) }
  check('skills 服务缺 registerProvider 时 apply 不抛', ok2)
  let ok3 = true
  try { apply(fakeBaseCtx({ inject: (deps, cb) => { if (deps.includes('skills')) cb({ skills: { registerProvider: () => { throw new Error('boom') } } }); return () => {} } }), { boardPath, workspaceCwd: TMP }) } catch (e) { ok3 = false; check('registerProvider 抛错时 apply 不抛', false, String(e?.message ?? e)) }
  check('registerProvider 抛错时 apply 不抛', ok3)
}

// 4. 开机词指向 skill、第 3 条不再「默认只派」
{
  const boot = readFileSync(BOOTWORD_FILE, 'utf8')
  check('开机词点名 butler-workflow skill', /butler-workflow/.test(boot))
  check('开机词第 3 条不再写「默认只派，不自己干」', !/默认只派，不自己干/.test(boot))
  check('开机词第 3 条写了复杂派卡/简单自己做', /复杂派卡/.test(boot) && /简单自己做/.test(boot))
  check('开机词第 3 条写清 --prompt-file 建卡', /--prompt-file/.test(boot))
  check('开机词写了 update <卡id> 改卡', /update\s+<卡id>/.test(boot))
  check('开机词写了 --permission 权限档', /--permission/.test(boot))
}

// 5. package.json files 收了 butler-workflow.md
{
  const pkg = JSON.parse(readFileSync(PKG_FILE, 'utf8'))
  check('package.json files 含 butler-workflow.md', Array.isArray(pkg.files) && pkg.files.includes('butler-workflow.md'))
  check('butler-workflow.md 在 src/dsh-butler/ 下真实存在', existsSync(SKILL_FILE))
}

rmSync(TMP, { recursive: true, force: true })

if (failures.length > 0) {
  console.log(`\n${failures.length} 条失败 / 共 ${checks} 条断言`)
  process.exitCode = 1
} else {
  console.log(`\n全部通过：${checks} 条断言`)
}
