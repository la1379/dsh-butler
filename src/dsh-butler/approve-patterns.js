// 自动批准的三条正则（c118 从 index.js 的 apply 里整块搬出来，逐字未改）。
// 放行 / 认测试命令 / 反向否决，语义与注释见原处，这里只换位置。



// —— 审批自动应答器 ——
//
// 宿主把审批当 waterfall 发：`ctx.waterfall(scopeTarget(agent, agent), 'approval/request', req, next)`。
// 监听器返回结果就替这个 agent 作答，返回 undefined（或调 next()）就交给下一个。
// 合法返回值只有四个：allowed-once / rejected / cancelled / unavailable，**只有 allowed-once 是放行**。
// 策略是 'never' 时服务直接 rejected，不会走到这里；所以这里的判定只在 'ask' 下起作用。
//
// 只批一条窄路径：reason 里同时有「escalate sandbox」和**明确的测试命令路径**——
// 即工人为了跑 `node test/*.mjs` 申请提权。其余一律返回 undefined 交给人。
// **判断错最坏会把别人正在干的事拦掉**，所以条件按「与」而不是「或」，且写审计后可回溯。
//
// 为什么不再用 /test/i：太宽。实测 'escalate sandbox to delete latest backup' 里
// latest 含 "test" 也会放行，一条删除申请被自动批了。改成认命令路径，只认
// `node test/xxx.mjs`（`node\s+test\/[\w-]+\.mjs` 已含 all.mjs，显式再列一条便于阅读）。
export const AUTO_APPROVE_ESCALATE = /escalate\s+sandbox/i

export const AUTO_APPROVE_TEST = /node\s+test\/all\.mjs|node\s+test\/[\w-]+\.mjs/

// 反向否决，优先级高于放行：这些 reason 说明**沙箱环境本身坏了**（工作区 ACL/授权
// 没建起来），不是被策略挡住。批了也没用——下一次照样起不来，只会把环境问题
// 伪装成「已解决」，所以一律交给人。
export const AUTO_APPROVE_VETO = /sandbox setup|grantWrite|SetNamedSecurityInfoW/i
