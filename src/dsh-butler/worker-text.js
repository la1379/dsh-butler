// 派活正文的文字处理（c118 从 index.js 的 apply 里整块搬出来，逐字未改）。
// 纯字符串拼接：范围段、skill 段、兜底正文、纯文本提示词、标题清洗。

import { clean } from './index.js'

/**
 * 卡的范围声明 → 拼进派活正文的一段话（2026-11-04）。
 *
 * 为什么要这个：工人会话跑偏的典型形态不是「不干活」，是**顺着线索往外摸**——
 * 本来改一个函数，读到一个可疑的报错，去查那个报错，又发现隔壁模块有问题……
 * 实测过两次：一次 30 步还在读代码，一次在翻 config.json 的无关配置。
 * 事后检查（读完会话日志再判越界）成本高、而且得有人去看，所以改成**事前把范围说清**。
 *
 * 卡的 `scope` 字段是一个字符串数组，每项是一条路径（相对工作区或绝对）。
 * 没写 scope 的卡不拼这段——不能凭空给所有老卡编一个范围出来。
 *
 * 注意措辞：写「允许碰这些」比写「不许碰别的」管用。工人拿到黑名单会想
 * 「那这个算不算」，拿到白名单就知道边界在哪。
 */
export const scopeBlockOf = (card) => {
  const listOf = (raw) => {
    if (!Array.isArray(raw)) return []
    return raw.map((item) => String(item ?? '').trim()).filter(Boolean)
  }
  const writeList = listOf(card?.scope)
  // 只读参考（readScope）：跟 scope 同构的一份路径清单，但语义相反——
  // 这些路径**可以读、一个字节都不许改**。为什么要单列：以前只有一份
  // 「只允许改动」清单，卡上想点名「这几个文件是参考，读它们别动它们」
  // 时无处可写，只能在正文里用嘴说，工人拿到的是散文不是边界。
  const readList = listOf(card?.readScope)
  // 两份都空就一个字都不拼：不能凭空给老卡长出范围和标题。
  if (!writeList.length && !readList.length) return ''
  const bullet = (item) => '- `' + item + '`'
  const sections = []
  if (writeList.length) {
    sections.push(
      '这张卡**只允许改动**下面这些路径：\n\n' + writeList.map(bullet).join('\n'),
    )
  }
  // 只有 readScope 时这一段单独出现（上面那段不出现），标题照旧是 `## 范围`。
  if (readList.length) {
    sections.push(
      '下面这些是**只读参考**，可以读，但一个字节都不许改：\n\n' + readList.map(bullet).join('\n'),
    )
  }
  const lines = ['## 范围', '', sections.join('\n\n')]
  // 收尾这两行是写白名单的补充说明（「白名单之外的可以读、读到就够了」），
  // 只有在写了可改路径时才说得通：只有只读段时「回到上面这些路径继续」
  // 指的就是不许改的那批，拼上去会自相矛盾。
  if (writeList.length) {
    lines.push(
      '',
      '别的文件可以读（不看代码没法干活），但**读到就够了**——需要改的话先停下，',
      '在交接里写一句「这里也有问题」，然后回到上面这些路径继续。',
    )
  }
  return lines.join('\n')
}

/**
 * 卡上没写 prompt 时，工人拿到的兜底正文。
 *
 * 抽成函数而不是在两处各写一遍：dispatch 和 preview 必须发**同一个字符串**。
 * 分开抄两份的话，改了一处忘了另一处，面板预览的就不是工人真收到的那段话，
 * 「派之前先看一眼」这件事就白做了。test/dispatch-preview.mjs 里有一条断言
 * 专门比这两处（三段拼起来要正好等于 text）。
 */
export const workerFallbackBody = (card) =>
  `任务卡 ${card.id}：${card.title}\n\n目标是把这个活干完，干完写交接：干完什么、还剩什么、下一步是什么。`

/**
 * 卡上点名的 skill → 工人正文里的「这张卡点名的 skill」一段。
 *
 * 为什么要单独一段而不是在守则里提一句：工人会话里**有** skill 清单也**有**
 * `skill` 工具，但没人点名它不会主动去读（c107 的会话里 skill 调用是 0 次）。
 * 卡上写了 `skills`，就把名字列在这里、叫它动手前先读；没写的一个字都不拼，
 * 老卡行为不变。
 */
export const skillsBlockOf = (card) => {
  const names = Array.isArray(card?.skills)
    ? card.skills.map((item) => String(item ?? '').trim()).filter(Boolean)
    : []
  if (!names.length) return ''
  return [
    '## 这张卡点名的 skill',
    '',
    '动手前先用 `skill` 工具读一遍，**它不会自己加载**：',
    '',
    ...names.map((name) => '- `' + name + '`'),
  ].join('\n')
}

/**
 * 「说人话」的提示词。卡的标题是写给干活的人看的（「修 dispatch 不传 workspaceId
 * 导致会话不进索引」），普通人只想知道「这活干成了有什么好处」。
 * 明确要求：术语换成日常说法、只给一句、不解释、看不出就直说看不出——
 * 宁可回答「看不出这活在干什么」，也不要模型自己编一句像样的废话。
 */
export const plainPrompt = (card) => {
  const lines = [
    '你负责把技术任务标题翻成大白话，给完全不懂技术的人看。',
    '',
    '要求：',
    '1. 只输出一句话，中文，20 字以内，说清「这件事做成了有什么用 / 解决了什么麻烦」。',
    '2. 不要出现技术术语。英文单词、字段名、函数名、模块名（例如 dispatch、workspaceId、索引、路由、接口、组件、缓存）一律换成日常说法。',
    '3. 只说结果和好处，不说怎么做的。',
    '4. 只输出那句话本身：不要引号、不要编号、不要「这句话是」之类的开头，不要任何解释。',
    '5. 实在看不出这活在干什么，就只输出：看不出这活在干什么。',
    '',
    '任务卡标题：' + String(card?.title ?? '').trim(),
  ]
  const note = clean(card?.note).slice(0, 200)
  if (note) lines.push('备注：' + note)
  const brief = clean(card?.prompt).slice(0, 300)
  if (brief) lines.push('派活时用的说明：' + brief)
  return lines.join('\n')
}

/** 模型有时会把答案裹在引号里再补一句解释，收一下，只留一句话。 */
export const tidyPlain = (text) => {
  let out = clean(text)
  // 先取出成对括号里的内容：模型爱写「答案是「xxx」」这种。
  const pairs = [['「', '」'], ['『', '』'], ['“', '”'], ['《', '》'], ['"', '"'], ["'", "'"], ['`', '`']]
  for (const [open, close] of pairs) {
    if (!out.startsWith(open)) continue
    const end = out.indexOf(close, open.length)
    if (end > open.length) {
      out = out.slice(open.length, end)
      break
    }
  }
  // 多行/多句只认第一句（模型偶尔会追加解释）。
  const cut = out.search(/[。！？!?]/)
  if (cut >= 0) out = out.slice(0, cut)
  // 剩下的零散包裹符号去掉。
  out = out.replace(/^[「『"'`“”‘’《]+/, '').replace(/[」』"'`“”‘’》]+$/, '').trim()
  return out.length > 60 ? out.slice(0, 60) + '…' : out
}
