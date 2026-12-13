// 开机词 / 守则文件名与 CLI 占位符（c118 从 index.js 的 apply 里整块搬出来，逐字未改）。
// 都是常量或纯函数，「怎么找文件」的逻辑仍留在 apply 里。

import { join } from 'node:path'
import { HERE } from './index.js'

/**
 * 开机词文件名。t43 之前只认「板目录里那一份」，结果 11 个工作区里 10 个点了
 * 「复制开机词」都没反应——因为开机词只写在了项目根那一个工作区。
 *
 * 现在的判断：开机词是**插件自带的资产**，不是某个工作区的资产。就像 index.js
 * 不会每个工作区放一份，开机词也不该逼用户在每个工作区各放一份。
 * 所以三层查找（见 bootwordCandidates / readBootword）：
 *   1. 当前工作区的 管家开机词.md —— 支持单个项目自己定制
 *   2. 插件目录（HERE）的 管家开机词.md —— 插件自带，所有工作区共用
 *   3. 都没有 → ok:false + 一句中文原因（不 500）
 */
export const BOOTWORD_FILE = '管家开机词.md'

/**
 * 工人守则文件名（2026-11-04 新增）。
 *
 * 为什么单独拆一份：卡里写「做什么、已知什么、走哪条路、怎么验收」，
 * 守则写「不许越界、怎么算完、汇报规矩、写代码的硬规矩」。
 * 这两类东西的更新频率和读者都不一样：
 *   - 卡是一次性的，一张卡只派一次
 *   - 守则是每张卡都要的，而且改一次全体受益
 *
 * 之前把守则那段逐字抄进每张卡的 prompt，结果五张卡各抄一遍 635 字，
 * 卡越写越长，工人读到的「约束」比「任务」还多，反而更容易跑偏。
 * 现在 dispatch 时统一拼一次，卡只写任务本身。
 *
 * 查找顺序跟开机词一样（工作区那份优先，插件自带兜底），
 * 但**读不到不算错**：守则是加强项，没有它卡照样能派，只是少一层边界提醒。
 */
export const WORKER_RULES_FILE = '工人守则.md'

/** 本仓库层守则（c97）：只对某个工作区成立的规则，不随插件发出去。 */
export const WORKER_RULES_LOCAL_FILE = '工人守则.local.md'

/**
 * 把守则/开机词里的 `{{CLI}}` 换成 CLI 的真实绝对路径（c67）。
 *
 * 为什么是占位符而不是直接写路径：这两份文件是**给人看的、可以自己改的**，
 * 而插件装在哪个目录因人因机而异（源码开发是 src/dsh-butler/，装进 profile 是
 * node_modules/dsh-butler/）。把本机绝对路径写进插件自带的那份，换个用户就是错的。
 * 所以文件里只写 `{{CLI}}`，谁读进来谁替换——工作区里用户自己那份也一样能用。
 *
 * 不替换的后果是用户照抄一条 `node scripts/butler.mjs move ...`，
 * 而新工作区根本没有 scripts/ 这个目录（那正是 c67 要消掉的坑）。
 */
export const CLI_PLACEHOLDER = '{{CLI}}'

export const bundledCliPath = () => join(HERE, 'butler-cli.mjs')

export const expandCliPlaceholder = (text) => (typeof text === 'string' ? text.split(CLI_PLACEHOLDER).join(bundledCliPath()) : text)
