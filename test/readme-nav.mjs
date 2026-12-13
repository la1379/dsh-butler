// readme-nav：README 自己不烂。
//
// 起因（c120）：README 是要给外人看的第一屏，但里面有三类东西只会「看着没事」地坏：
//   1. 导航里的 `](#锚点)` —— 标题改一个字，点击就跳不动，而渲染出来还是蓝色的；
//   2. `![](docs/shots/xx.png)` —— 图删了或路径写错，GitHub 上就是一个破图标；
//   3. 章节顺序 —— 随手加一节就能把「快速开始 → … → 已知限制」打乱。
// 这三类都不会让任何代码报错，所以只能靠断言盯着。改 README 改坏了，这套要红。
//
// 锚点规则照抄 GitHub（github-slugger）：小写 → 去掉标点符号（保留中英文、数字、空格、连字符、下划线）
// → 空格换成 `-`。不折叠连续连字符（`a  b` → `a--b`），这正是手写锚点最容易错的地方。
//
// 签名：node test/readme-nav.mjs
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createReporter } from './_lib/assert.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const README = join(ROOT, 'README.md')
const { check, skip, finish } = createReporter({ title: 'readme-nav' })

const text = readFileSync(README, 'utf8')
const lines = text.split('\n')

// 约定的六段，顺序固定。第一段是「快速开始」，最后一段是「已知限制」。
const SECTIONS = ['快速开始', '工作流程', '使用示例', '参数说明', '使用前须知', '已知限制']

// —— GitHub 锚点规则 ——
// 先小写，再去标点（\p{P} 标点 + \p{S} 符号），最后空格转连字符。
// 中文标题必须能算出来，所以不能用 [a-z0-9] 白名单。
const slug = (heading) => heading
  .trim()
  .toLowerCase()
  .replace(/[\p{P}\p{S}]/gu, '')
  .replace(/\s/gu, '-')

// 收集所有标题（跳过代码块里的 `# 注释`：本 README 的 CLI 帮助块里全是 `# 加一张卡…`）
const headings = []
let inFence = false
lines.forEach((line, i) => {
  if (/^\s*```/.test(line)) { inFence = !inFence; return }
  if (inFence) return
  const m = /^(#{1,6})\s+(.*)$/.exec(line)
  if (m) headings.push({ level: m[1].length, text: m[2].trim(), line: i + 1 })
})
const anchors = new Set(headings.map((h) => slug(h.text)))

// —— 1. 锚点解析 ——
// 断言「抓到了标题」本身很重要：解析坏了会让后面两条恒过（0 个链接当然全部可达）。
check('抓到了标题（说明文件不是空的、解析没坏）', headings.length >= 10, 'n=' + headings.length)

const linkTargets = [...text.matchAll(/\]\(#([^)\s]+)\)/g)].map((m) => m[1])
check('README 里有可点击的锚点导航', linkTargets.length >= 4, 'n=' + linkTargets.length)

const badAnchors = linkTargets.filter((a) => !anchors.has(decodeURIComponent(a)))
check(
  '每个 `](#锚点)` 都能在文中找到对应标题',
  badAnchors.length === 0,
  badAnchors.length ? '找不到：' + badAnchors.join('、') : linkTargets.length + ' 条全可达',
)

// —— 2. 图片路径 ——
// 既查「引用了但文件不在」，也查「文件在但没被引用」——后者通常是换图时漏删旧图。
const imageTargets = [...text.matchAll(/!\[[^\]]*\]\(([^)\s]+)\)/g)].map((m) => decodeURIComponent(m[1]))
const localImages = imageTargets.filter((p) => !/^https?:/i.test(p))
check('README 里引用了本地截图', localImages.length >= 4, 'n=' + localImages.length)

const missingImages = localImages.filter((p) => !existsSync(join(ROOT, p)))
check(
  '引用的每张本地图都真实存在',
  missingImages.length === 0,
  missingImages.length ? '缺文件：' + missingImages.join('、') : localImages.length + ' 张全在',
)

const shotFiles = existsSync(join(ROOT, 'docs/shots'))
  ? readdirSync(join(ROOT, 'docs/shots'), { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.toLowerCase().endsWith('.png'))
    .map((d) => 'docs/shots/' + d.name)
  : []
const unusedShots = shotFiles.filter((p) => !localImages.includes(p))
check(
  'docs/shots 里没有没被引用的图',
  shotFiles.length > 0 && unusedShots.length === 0,
  shotFiles.length + ' 张，未引用：' + (unusedShots.join('、') || '无'),
)

// —— 3. 徽章 ——
// 结构上必须真的是一张 shields/actions 图，不能只是写了「徽章」两个字。
// 徽章 = 一张图外面套一层链接：`[![说明](图)](目标)`。目标可以是 GitHub 的 workflow，
// 也可以是仓库内的 LICENSE / package.json——指向库里那份真定义比指到 shields.io 更不容易腐。
const badgeLines = lines.filter((line) => /\[!\[[^\]]*\]\([^)\s]+\)\]\([^)\s]+\)/.test(line))
check('徽章至少 2 个（CI + license）', badgeLines.length >= 2, 'n=' + badgeLines.length)
check(
  '徽章里有 CI 和 license 各一个',
  badgeLines.some((l) => /actions\/workflows\/.*badge\.svg/.test(l))
    && badgeLines.some((l) => /license/i.test(l)),
  badgeLines.length + ' 个',
)

// —— 4. 六段顺序 ——
const topLevel = headings.filter((h) => h.level === 2).map((h) => h.text)
const positions = SECTIONS.map((name) => topLevel.indexOf(name))
const missingSections = SECTIONS.filter((_, i) => positions[i] < 0)
check(
  '约定的六段都在（二级标题）',
  missingSections.length === 0,
  missingSections.length ? '缺：' + missingSections.join('、') : SECTIONS.join(' → '),
)
const outOfOrder = positions.some((p, i) => i > 0 && p >= 0 && positions[i - 1] >= 0 && p < positions[i - 1])
check('六段顺序与约定一致', !outOfOrder && missingSections.length === 0, '实际：' + positions.join(','))

// —— 5. 导航在第一屏 ——
// 前 40 行里要能看到导航块：既要有指向 #快速开始 的链接，也要有导航的表格头。
const firstScreen = lines.slice(0, 40).join('\n')
check(
  '第一屏（前 40 行）里有导航块且指向 #快速开始',
  /\]\(#快速开始\)/.test(firstScreen) && /^\|\s*想干什么\s*\|/m.test(firstScreen),
  '前 40 行',
)

// 导航块自己不许空着：至少 6 个跳转项，且首尾两段都在里面。
const navBlock = firstScreen
const navTargets = [...navBlock.matchAll(/\]\(#([^)\s]+)\)/g)].map((m) => decodeURIComponent(m[1]))
check(
  '导航块覆盖六段（至少 6 项，含首尾）',
  navTargets.length >= 6 && navTargets.includes('快速开始') && navTargets.includes('已知限制'),
  navTargets.length + ' 项',
)

// 本地截图若被删除，这条会显式跳过而不是报「没问题」：图不在不算 README 的错。
if (!shotFiles.length) skip('截图文件存在性', 'docs/shots 里一张 png 都没有')

finish()
