// settle-health.js 的纯函数测试。
//
// 要防的病：定时结算以前 `catch { }` 把失败吞了，板被别的进程锁住、或 workspace.json
// 读到一半坏了，结算会连着几小时什么都不做，面板上一个字都看不出异常。
// 这一套只测「记账本」本身——怎么接进定时器和两个路由，在 test/settle.mjs 第 18 段，
// 那里走真 apply + 真路由，验的是接线不是这几个函数。
//
// 测的东西：
//   一、初始状态三个字段
//   二、失败记账是纯函数（返回新对象、入参一个字节不改）
//   三、recent 封顶 5 条、留的是最后 5 条
//   四、连续失败累加、成功一轮只清计数不清历史
//   五、message 缺 / 不是字符串时不炸，落成占位文本
import { createReporter } from './_lib/assert.mjs'
import { createSettleHealth, recordSettleFailure, recordSettleSuccess } from '../src/dsh-butler/settle-health.js'

const { check, finish } = createReporter({ title: '结算健康度（settle-health）' })

// —— 一、初始状态 ——
{
  const fresh = createSettleHealth()
  check('初始 consecutiveFailures 是 0', fresh.consecutiveFailures === 0, String(fresh.consecutiveFailures))
  check('初始 lastError 是 null', fresh.lastError === null, String(fresh.lastError))
  check('初始 recent 是空数组', Array.isArray(fresh.recent) && fresh.recent.length === 0, JSON.stringify(fresh.recent))
}

// —— 二、失败记账是纯函数 ——
{
  const before = createSettleHealth()
  const snapshot = JSON.stringify(before)
  const after = recordSettleFailure(before, { ts: 1700000000000, message: '板被锁住', boards: ['C:\\a\\board.json'] })
  check('recordSettleFailure 返回新对象', after !== before, 'same reference')
  check('原状态没有被改（字节级）', JSON.stringify(before) === snapshot, JSON.stringify(before))
  check('新状态 consecutiveFailures 累加到 1', after.consecutiveFailures === 1, String(after.consecutiveFailures))
  check('新状态 lastError 记下那句话', after.lastError === '板被锁住', String(after.lastError))
  check('新状态 recent 有一条', after.recent.length === 1, String(after.recent.length))
  check('recent 那条的 message 对', after.recent[0].message === '板被锁住', JSON.stringify(after.recent[0]))
  check('recent 那条的 ts 原样保留', after.recent[0].ts === 1700000000000, String(after.recent[0].ts))
  check('recent 那条的 boards 原样保留',
    JSON.stringify(after.recent[0].boards) === JSON.stringify(['C:\\a\\board.json']),
    JSON.stringify(after.recent[0].boards))
}

// —— 三、recent 封顶 5 条，留最后 5 条 ——
{
  let state = createSettleHealth()
  const messages = []
  for (let i = 1; i <= 7; i += 1) {
    const message = '第 ' + i + ' 次失败'
    messages.push(message)
    state = recordSettleFailure(state, { ts: 1700000000000 + i, message, boards: [] })
  }
  check('连记 7 次后 recent 只剩 5 条', state.recent.length === 5, String(state.recent.length))
  check('连记 7 次后 consecutiveFailures 是 7', state.consecutiveFailures === 7, String(state.consecutiveFailures))
  const kept = state.recent.map((item) => item.message)
  check('留下的是最后 5 条（第 3~7 次）',
    JSON.stringify(kept) === JSON.stringify(['第 3 次失败', '第 4 次失败', '第 5 次失败', '第 6 次失败', '第 7 次失败']),
    JSON.stringify(kept))
  check('最新的那条在最后', state.recent[4].message === '第 7 次失败', String(state.recent[4]?.message))
  check('最老的两条被挤掉了', !kept.includes('第 1 次失败') && !kept.includes('第 2 次失败'),
    JSON.stringify(messages))
}

// —— 四、成功一轮：只清计数，历史留着 ——
{
  let state = createSettleHealth()
  state = recordSettleFailure(state, { ts: 1700000000001, message: '锁超时', boards: ['C:\\a\\board.json'] })
  state = recordSettleFailure(state, { ts: 1700000000002, message: '锁又超时', boards: [] })
  check('成功前 consecutiveFailures 是 2', state.consecutiveFailures === 2, String(state.consecutiveFailures))

  const snapshot = JSON.stringify(state)
  const ok = recordSettleSuccess(state)
  check('recordSettleSuccess 返回新对象', ok !== state, 'same reference')
  check('成功不改入参（字节级）', JSON.stringify(state) === snapshot, JSON.stringify(state))
  check('成功一轮后 consecutiveFailures 归零', ok.consecutiveFailures === 0, String(ok.consecutiveFailures))
  check('成功一轮后 lastError 还留着', ok.lastError === '锁又超时', String(ok.lastError))
  check('成功一轮后 recent 还留着两条', ok.recent.length === 2, String(ok.recent.length))
  check('成功一轮后 recent 内容没变',
    ok.recent[0].message === '锁超时' && ok.recent[1].message === '锁又超时',
    JSON.stringify(ok.recent.map((item) => item.message)))
}

// —— 五、message 异常的兜底 ——
{
  const missing = recordSettleFailure(createSettleHealth(), { ts: 1700000000000, boards: [] })
  check('message 缺失时落成非空占位文本',
    typeof missing.lastError === 'string' && missing.lastError.length > 0, JSON.stringify(missing.lastError))
  check('message 缺失时 recent 那条也是同样的占位',
    missing.recent[0].message === missing.lastError, JSON.stringify(missing.recent[0].message))

  const blank = recordSettleFailure(createSettleHealth(), { ts: 1700000000000, message: '   ', boards: [] })
  check('message 只有空白时也落成占位', blank.lastError.trim().length > 0 && blank.lastError !== '   ',
    JSON.stringify(blank.lastError))

  const nonString = recordSettleFailure(createSettleHealth(), { ts: 1700000000000, message: 42, boards: [] })
  check('message 不是字符串时不炸，转成字符串',
    typeof nonString.lastError === 'string' && nonString.lastError.includes('42'),
    JSON.stringify(nonString.lastError))

  const errObject = recordSettleFailure(createSettleHealth(), { ts: 1700000000000, message: new Error('EBUSY: 资源忙') })
  check('message 是 Error 时取它的 message',
    errObject.lastError === 'EBUSY: 资源忙', JSON.stringify(errObject.lastError))

  const weird = recordSettleFailure(createSettleHealth(), { ts: 1700000000000, message: '坏板', boards: 'not-an-array' })
  check('boards 不是数组时落成空数组', Array.isArray(weird.recent[0].boards) && weird.recent[0].boards.length === 0,
    JSON.stringify(weird.recent[0].boards))

  const noTs = recordSettleFailure(createSettleHealth(), { message: '没给时间戳' })
  check('ts 缺失时补一个数字时间', Number.isFinite(noTs.recent[0].ts), JSON.stringify(noTs.recent[0].ts))

  // 空对象喂进去也不能崩：这条护的是「调用方漏传第二个参数」。
  let threw = null
  let fromUndefined = null
  try {
    fromUndefined = recordSettleFailure(createSettleHealth())
  } catch (error) {
    threw = error
  }
  check('第二个参数整个不给时不抛错', threw === null, String(threw?.message ?? ''))
  check('第二个参数不给时仍然记成一条失败',
    fromUndefined?.consecutiveFailures === 1 && fromUndefined?.recent?.length === 1,
    JSON.stringify(fromUndefined))

  // 状态本身是坏的（null / 不是对象）时也该给一份能用的状态，而不是崩在一半。
  const fromNull = recordSettleFailure(null, { ts: 1, message: '状态丢了' })
  check('状态是 null 时也能记一笔', fromNull.consecutiveFailures === 1 && fromNull.recent.length === 1,
    JSON.stringify(fromNull))
}

finish()
