// test/worker-rules.mjs —— 工人守则拆两层（c97）。
//
// 为什么要有这一套：守则随每张卡下发，通用层比卡正文还长的时候，卡的信息就被规则淹了
// （上一张卡正文 2014 字，守则 3576 字，占工人收到的 64%）。c97 把只对本仓库成立的规则
// （目录白名单、sync-plugin、本机路径）搬进 `工人守则.local.md`，通用层压到 1500 字符内。
//
// 这套盯五件事：
//   1. 插件自带通用层 ≤1500 字符（用 [...text].length 数，不是字节）
//   2. 通用层只剩「任何项目都成立」的规则：不含 工作区布局规范.md / sync-plugin.ps1 / c42
//   3. 两层都非空 → 一个空行拼起来，通用层在前、本仓库层在后
//   4. 只有本仓库层也能读到（不会因为缺通用层就读成空）
//   5. 两层都没有 → 空串（dispatch 就不拼这段，不报错）
//
// 3~5 走模块级 readRulesLayers：readWorkerRules 是 apply 里的闭包，外面碰不到，
// 而「两层都没有」在真源码树上根本造不出来（插件自带那两份永远在）。
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readRulesLayers } from '../src/dsh-butler/index.js'
import { createReporter } from './_lib/assert.mjs'

const { check, finish } = createReporter()

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const PKG_DIR = join(ROOT, 'src', 'dsh-butler')
const GENERAL = join(PKG_DIR, '工人守则.md')
const LOCAL = join(PKG_DIR, '工人守则.local.md')
const MAX_CHARS = 1500

// ————————————————————————————————————————————————
// 一、通用层：长度和「不该出现的东西」
// ————————————————————————————————————————————————
const general = readFileSync(GENERAL, 'utf8')
const generalChars = [...general].length
check(`通用层 工人守则.md ≤ ${MAX_CHARS} 字符`, generalChars <= MAX_CHARS,
  generalChars + ' 字符 / ' + Buffer.byteLength(general, 'utf8') + ' 字节')
check('通用层不是空的（长度断言别被空文件混过去）', generalChars > 200, String(generalChars))

// 这三串是 c97 从通用层搬走的具体东西。留在通用层就说明「只对本仓库成立」的规则又混回去了：
// 工作区布局规范.md 在本仓库根本不存在，工人读到会去找一个不存在的文件。
for (const banned of ['工作区布局规范.md', 'sync-plugin.ps1', 'c42']) {
  check(`通用层不含本仓库专属的 ${banned}`, !general.includes(banned),
    general.includes(banned) ? '仍出现在通用层' : '无')
}
check('通用层不含工作区布局那一节', !general.includes('工作区布局'), '')

// 2026-12-17：时间维纪律。
// ① 通用层必须写「开工 45 分钟还没落第一笔写，停下汇报卡在哪」——判空转看时间不看步数；
// ② 「空转」的旧文案（连续 8 步 / 连续多步只读不写）不许再出现在任何给人看的文案里，
//    否则管家会照着「步数」判，跟插件实际的 15 分钟时间维对不上；
// ③ 论文页特有的东西（切片 / compress / PDF OCR / L10 模板）留在 local 层，不进通用层。
check('通用层有「开工 45 分钟还没落第一笔写就停下汇报」',
  general.includes('开工 45 分钟还没落第一笔写') && general.includes('停下汇报'),
  general.includes('开工 45 分钟还没落第一笔写') ? '有' : '缺')
check('通用层空转按时间（15 分钟）写，不写「8 步」',
  !general.includes('8 步') && !/连续多步|连续很多步/.test(general), '')
for (const paperOnly of ['切片', 'compress', 'PDF', 'OCR', 'L10']) {
  check(`通用层不含论文页专属的「${paperOnly}」`, !general.includes(paperOnly),
    general.includes(paperOnly) ? '仍出现在通用层' : '无')
}
for (const [label, text] of [
  ['开机词', readFileSync(join(PKG_DIR, '管家开机词.md'), 'utf8')],
  ['butler-workflow', readFileSync(join(PKG_DIR, 'butler-workflow.md'), 'utf8')],
  ['client.js 空转文案', readFileSync(join(PKG_DIR, 'client.js'), 'utf8')],
  ['index.js 巡卡提醒', readFileSync(join(PKG_DIR, 'index.js'), 'utf8')],
]) {
  check(`${label} 空转文案不再写「8 步/连续多步」`, !/8\s*步|连续多步|连续很多步/.test(text), '')
}

// c107：缺输入时「停下来问，不自己找替代品」。起因是一次第三方试用：作业要求只贴在对话里、
// 没进工作区，工人拿到一张只有标题的卡，一句话没问，翻了 186 次目录，撞到另一门课的作业
// 要求就照着那份把活干完了。守则以前只管「别改别人的文件」（读到就该停），没管「别去别处
// 找材料顶上」。这一条防的就是这个，三个缺口都要点到：文件不在、路径对不上、拿不准是不是同一份。
for (const needed of ['替代品', '不许另找材料顶上', '不在工作区', '路径对不上', '拿不准是不是同一份']) {
  check(`通用层有「缺输入就停」规则，含「${needed}」`, general.includes(needed), '')
}
check('通用层给缺输入留了出口：留 note 或推 review',
  general.includes('note <卡id>') && general.includes('推 review 说明缺口'), '')

// 开机词：派卡前先找输入。同一个事故的另一个原因——管家拿到了要求却没抄进卡。
// 只在本对话里的东西，工人看不到，必须抄进 prompt。
const BOOTWORD = join(PKG_DIR, '管家开机词.md')
const bootword = readFileSync(BOOTWORD, 'utf8')
check('开机词要求派卡前先找这张卡的输入',
  bootword.includes('派卡前先找这张卡的输入') && bootword.includes('输入'), '')
check('开机词写明只在对话里的要求必须抄进 prompt',
  bootword.includes('抄进 prompt') && bootword.includes('工人看不到我们的聊天记录'), '')

// 卡上点名 skill：工人会话里有 skill 清单也有 skill 工具，但没人点名它不会主动去翻
// （c107 那张卡 135 帧里 skill 调用 0 次）。守则要教它「卡上点名了就先读」，开机词要教管家「派卡时点名」。
// 不写死数量、不写死某几个 skill 名、不写机器绝对路径——清单会变，以会话下发的为准。
check('通用层有「卡上点名了 skill 就先用 skill 工具读」规则',
  general.includes('`skill` 工具') && general.includes('不会自己加载'), '')
check('通用层说清卡上没点名的 skill 别乱加', general.includes('没点名的别乱加'), '')
check('通用层补回「权限由建卡的人定」', general.includes('权限由建卡的人定，不由你申请。'), '')
check('通用层 skill 规则不写死 skill 名和数量、不写机器绝对路径',
  !/C:\\Users\\/.test(general) && !/skill`[^`\n]*`[\s\S]{0,40}\d+ 个/.test(general), '')
check('开机词要求派卡时点名 skill',
  bootword.includes('这张卡要用哪个 skill，派卡时点名') && bootword.includes('--skill'), '')

// ————————————————————————————————————————————————
// 二、本仓库层：文件在，且装的是搬过来的那些东西
// ————————————————————————————————————————————————
const local = readFileSync(LOCAL, 'utf8')
const localChars = [...local].length
check('本仓库层 工人守则.local.md 存在且非空', localChars > 200, localChars + ' 字符')
check('本仓库层收着工作区布局（通用层搬出来的）', local.includes('工作区布局'), '')
check('本仓库层收着 sync-plugin 同步细节', local.includes('sync-plugin.ps1'), '')
check('本仓库层用 {{CLI}} 占位符，不写死本机路径',
  local.includes('{{CLI}}') && !/node\s+[A-Za-z]:[\\/]/.test(local), '')

// ————————————————————————————————————————————————
// 三~五、两层怎么拼（真临时文件，不碰真源码树）
// ————————————————————————————————————————————————
const root = mkdtempSync(join(tmpdir(), 'butler-rules-'))
const generalPath = join(root, '工人守则.md')
const localPath = join(root, '工人守则.local.md')
const missingGeneral = join(root, 'nope-通用.md')
const missingLocal = join(root, 'nope-本仓库.md')
const GENERAL_TEXT = '# 通用层桩\n\n任何项目都成立的规则。\n'
const LOCAL_TEXT = '# 本仓库层桩\n\n只有这个仓库成立的规则。\n'
const CLI_STUB = 'C:\\stub\\butler-cli.mjs'
const expand = (text) => text.split('{{CLI}}').join(CLI_STUB)

writeFileSync(generalPath, GENERAL_TEXT, 'utf8')
writeFileSync(localPath, LOCAL_TEXT, 'utf8')

// ③ 两层都在
const both = await readRulesLayers([[generalPath, missingGeneral], [localPath, missingLocal]], { expand })
check('③ 两层都在 → 两段都读到', both.includes('通用层桩') && both.includes('本仓库层桩'), JSON.stringify(both.slice(0, 80)))
check('③ 两层之间是一个空行（不是直接贴在一起）', both === GENERAL_TEXT.trim() + '\n\n' + LOCAL_TEXT.trim(),
  JSON.stringify(both))
check('③ 通用层在前、本仓库层在后', both.indexOf('通用层桩') < both.indexOf('本仓库层桩'), '')

// ④ 只有本仓库层
const onlyLocal = await readRulesLayers([[missingGeneral], [localPath, missingLocal]], { expand })
check('④ 只有本仓库层 → 读到那一段', onlyLocal === LOCAL_TEXT.trim(), JSON.stringify(onlyLocal))
check('④ 顶层候选缺失时退到同层兜底（local 的第二候选也用上）',
  await readRulesLayers([[missingGeneral], [missingLocal, localPath]], { expand }) === LOCAL_TEXT.trim(), '')

// ⑤ 两层都没有
const none = await readRulesLayers([[missingGeneral], [missingLocal]], { expand })
check('⑤ 两层都没有 → 空串（不报错、不编内容）', none === '', JSON.stringify(none))

// 层内去重：同一份文件在两层候选里重复出现时只读一次（normalizePathForMatch 那条逻辑）
check('③ 层内候选重复不会拼出两份',
  await readRulesLayers([[generalPath, generalPath], [missingLocal]], { expand }) === GENERAL_TEXT.trim(), '')

// {{CLI}} 在两层都展开（c67 的替换不能只管通用层）
writeFileSync(localPath, '跑 node {{CLI}} move c1 review', 'utf8')
const expanded = await readRulesLayers([[generalPath], [localPath]], { expand })
check('两层都做了 {{CLI}} 展开', expanded.includes(CLI_STUB) && !expanded.includes('{{CLI}}'),
  JSON.stringify(expanded.slice(-40)))

// 空白文件不算「读到了」（否则空文件会把真实的那层挤掉）
writeFileSync(localPath, '   \n\n  ', 'utf8')
check('本仓库层是纯空白 → 退回同层兜底/当作没有',
  await readRulesLayers([[generalPath], [localPath, missingLocal]], { expand }) === GENERAL_TEXT.trim(), '')

rmSync(root, { recursive: true, force: true })

finish()
