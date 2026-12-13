// config 默认值（c118 从 index.js 的 apply 里整块搬出来，逐字未改）。
// 只负责「把默认值和 rawConfig 叠成一个对象」；路径推导仍由调用方做，
// 因为那份推导要同时产出 derived / derivedFrom 给 configSummary 用。

import { join } from 'node:path'
import { PATROL_INTERVAL_MS, SETTLE_INTERVAL_MS, SETTLE_STALE_MS, dshHome } from './index.js'

export function defaultConfig(rawConfig = {}) {
  const config = {
    boardPath: '',
    workspaceCwd: '',
    sessionsRoot: join(dshHome(), 'sessions'),
    // 归档的会话（workspace.json 的 global.archivedSessionIds）默认不显示。
    // 设 false 恢复旧行为，排查用。
    hideArchivedSessions: true,
    // 「说人话」用的模型。别写死在调用处：不同 profile 的默认模型不一样，
    // 会话级配置还能把 agent-default-model 覆盖成别的（实测见过 qodercn / dmodel）。
    // 这两个值只是兜底，config 里给了就用 config 的。
    plainProvider: 'buddy',
    plainModel: 'deepseek-v4.1-flash',
    // 翻译是点一下就等的交互，不能无限挂着。超时走 abort，流会以 aborted 收尾。
    plainTimeoutMs: 20_000,
    // 执行结算的间隔和「多久没动算断了」。都做成可配：
    // 间隔给 0 = 关掉自动结算；staleMs 放宽，跑长任务的机器可以设大一点。
    settleIntervalMs: SETTLE_INTERVAL_MS,
    settleStaleMs: SETTLE_STALE_MS,
    // 巡卡间隔：0 = 不建巡卡提醒。默认半小时，跟开机词第 9 条对齐。
    patrolIntervalMs: PATROL_INTERVAL_MS,
    // 自动批准「工人为了跑测试而提权」的审批请求。
    // 默认关：这是替人做决定，必须用户显式打开。打开后也只批一条很窄的路径
    // （reason 里同时出现 escalate sandbox 和 test），其余一律交回人类。
    autoApproveTests: false,
    // 派卡时若请求和卡上都没给 permission，用这个档。
    //
    // 为什么默认 danger-full-access（2026-11-10 定，实测换来的）：
    // 以前两个都空就 null，等于沿用宿主默认的 workspace-write。但派出去的会话
    // **必然**要碰两件事，而这两件在 workspace-write 下全被挡：
    //   1. 写 board.json —— board-lock 是 tmp+rename，搬陈旧锁也靠 rename
    //   2. 跑 test/all.mjs —— handoff 的 spawnSync 管道 stdio、appoint 改 src 下文件
    // 结果每张卡都要人手动点两次 allowed-once（c54 实测连点两次）。
    // 派卡本来就在本工区内干活，卡有 scope 圈范围，靠 scope 抽查兜底更实在。
    //
    // 要收紧：卡上写 permission 字段，或 CLI 传 --permission，都会盖掉这个默认值。
    // 设成 '' 则退回老行为（不动权限）。
    dispatchDefaultPermission: 'danger-full-access',
    // 同时最多几张卡在跑。0 = 不限（回到老行为）。
    //
    // 为什么要有这个（2026-11-27 加）：之前 dispatch 里一个判断都没有，
    // 派二十张就是二十个真实会话同时跑。卡一多，人抽查不过来，出了问题
    // 也说不清是哪张引起的——这正是「派出去就不管」的土壤。
    // 默认 3：一个人能在半小时内看完的并发量。
    //
    // 超限拒绝而不是排队：排队意味着「点了派卡但没派」，人以为派出去了。
    // 拒绝并说清现在几张在跑，人才知道要等还是先 abort 一张。
    maxConcurrentDoing: 3,
    ...rawConfig,
  }
  return config
}
