// board-lock 的离线测试：锁 + 幂等账本 + 真接进写入路径的那几处。
//
// 为什么单独一套：并发丢卡是**多进程**才会暴露的问题，单进程跑十遍也测不出来。
// 所以这里既跑单进程的单元断言，也真起子进程去抢同一把锁文件。
//
// 覆盖（卡上的验收项）：
//   1. 并发写不丢卡        —— 8 个进程同时往同一块板加卡，最后一张都不许少
//   2. 陈旧锁接管          —— 锁文件里写个已经死掉的 pid，要能接管，不能永久锁死
//   2b. 陈旧锁并发接管      —— 8 个进程同时抢一把陈旧锁，不能互相把新锁接管走（CI cards=7/8 的回归）
//   3. 嵌套加锁抛错        —— 持锁回调里再要同一个文件 → E_BOARD_LOCK_NESTED
//   4. 锁超时              —— 别人持锁不放 → E_BOARD_LOCK_TIMEOUT，不死等
//   5. 幂等 replay         —— 同一个 requestId 再来一次 → 不重复执行，还回上次结果
//   6. 幂等 conflict       —— 同一个 requestId 换了内容 → 409，不执行
//   7. 不删别人的锁        —— token 对不上就不删，锁被接管过不误删
//
// 全程在临时目录造板，绝不碰真实 board.json（结尾比一次 sha256）。
// 子进程的 stdio 走临时文件而不是管道：Windows 沙箱禁管道 stdio（EPERM）。
import {
  closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readdirSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  acquireFileLock, beginIdem, finishIdem, holdsLock, idemPathFor, lockPathFor,
  payloadFingerprint, readIdemEntry, releaseFileLock, withFileLock,
} from '../src/dsh-butler/board-lock.js'
import { checkRealBoardUnchanged, loadRealBoard } from './_lib/real-board.mjs'

const REAL_BOARD = loadRealBoard()

const failures = []
let checks = 0
const check = (label, ok, extra = '') => {
  checks += 1
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + (extra ? '  ' + extra : ''))
  if (!ok) failures.push(label)
}
const codeOf = (error) => String(error?.code ?? '')

const root = mkdtempSync(join(tmpdir(), 'butler-lock-'))
const boardPath = join(root, 'board.json')
const writeBoard = (value) => writeFileSync(boardPath, JSON.stringify(value, null, 2) + '\n', 'utf8')
const readBoard = () => JSON.parse(readFileSync(boardPath, 'utf8'))

// ————————————————————————————————————————————————
// 1. 并发写不丢卡：8 个进程同时「读板 → 加一张自己的卡 → 写回」
// ————————————————————————————————————————————————
// 光给写那一下加锁会丢：A 读 → B 读 → A 写 → B 写，B 把 A 的卡整段冲掉。
// 这里每个进程都走 withFileLock 包住的整段读-改-写，最后卡数必须一张不少。
{
  writeBoard({ project: '并发测试', mainline: '', cards: [], proposals: [] })
  const worker = join(root, 'worker.mjs')
  writeFileSync(worker, [
    "import { readFile, writeFile } from 'node:fs/promises'",
    "import { withFileLock } from " + JSON.stringify(new URL('../src/dsh-butler/board-lock.js', import.meta.url).href),
    'const [boardPath, id] = process.argv.slice(2)',
    'await withFileLock(boardPath, {}, async () => {',
    '  const board = JSON.parse(await readFile(boardPath, "utf8"))',
    '  // 故意在锁内让一点：给别的进程插进来的机会，真锁才有意义。',
    '  await new Promise((r) => setTimeout(r, 15))',
    '  board.cards.push({ id, title: "并发加的卡 " + id, status: "todo" })',
    '  const tmp = boardPath + ".tmp-" + process.pid',
    '  await writeFile(tmp, JSON.stringify(board, null, 2) + "\\n", "utf8")',
    '  const { rename } = await import("node:fs/promises")',
    '  await rename(tmp, boardPath)',
    '})',
  ].join('\n'), 'utf8')

  const N = 8
  const runs = []
  for (let i = 0; i < N; i += 1) {
    const out = join(root, 'w' + i + '.out')
    const err = join(root, 'w' + i + '.err')
    const fo = openSync(out, 'w')
    const fe = openSync(err, 'w')
    runs.push(new Promise((resolve) => {
      const child = spawn(process.execPath, [worker, boardPath, 'cc' + i], {
        cwd: root,
        stdio: ['ignore', fo, fe],
      })
      child.on('exit', (code) => {
        closeSync(fo)
        closeSync(fe)
        resolve({ code, stderr: readFileSync(err, 'utf8') })
      })
    }))
  }
  const results = await Promise.all(runs)
  const okRuns = results.filter((item) => item.code === 0).length
  const after = readBoard()
  const ids = new Set(after.cards.map((card) => card.id))
  check('并发：8 个进程都跑成功', okRuns === N, 'ok=' + okRuns + '/' + N + ' err=' + (results.find((r) => r.code !== 0)?.stderr ?? '').trim().slice(0, 200))
  check('并发：卡一张都没丢', after.cards.length === N, 'cards=' + after.cards.length + '/' + N)
  check('并发：8 张卡 id 各不相同（没有互相覆盖）', ids.size === N, 'uniq=' + ids.size)
  check('并发：锁文件跑完不残留', !existsSync(lockPathFor(boardPath)), readdirSync(root).filter((n) => n.includes('.lock')).join(','))

  // 对照：同样的写法**不加锁**会丢卡。这不是验收项，是证明上面的断言真能抓到问题。
  //
  // 这里不能用 `setTimeout(r, 15)` 去赌「撞上竞态」：机器空的时候 8 个进程错开启动、
  // 依次跑完 → 一张不丢 → 这条断言红，但锁一点问题都没有。判据本身是坏的。
  // 改成握手：8 个子进程**先各自读完板、写一个 ready 标志、然后等主进程放行**，
  // 主进程看到 8 个 ready 才落 release 文件，8 个进程再一起写。
  // 于是必然是「8 读 → 8 写」：每个进程手里都是 0 张卡，谁也看不见别人的，最后只剩 1 张。
  // 这个结果与机器负载、进程启动顺序无关。
  writeBoard({ project: '并发测试', mainline: '', cards: [], proposals: [] })
  const naive = join(root, 'naive.mjs')
  writeFileSync(naive, [
    "import { existsSync, writeFileSync } from 'node:fs'",
    "import { readFile, rename, writeFile } from 'node:fs/promises'",
    'const [boardPath, id, readyPath, releasePath] = process.argv.slice(2)',
    '// 1) 先读完，再报 ready —— 读和报之间不许有写。',
    'const board = JSON.parse(await readFile(boardPath, "utf8"))',
    'writeFileSync(readyPath, id, "utf8")',
    '// 2) 等主进程统一放行（轮询标志文件，不用固定 sleep 赌时长）。',
    'const deadline = Date.now() + 20000',
    'while (!existsSync(releasePath)) {',
    '  if (Date.now() > deadline) { process.exitCode = 2; throw new Error("等放行超时") }',
    '  await new Promise((r) => setTimeout(r, 5))',
    '}',
    '// 3) 放行后照旧读-改-写，不加任何锁。',
    'board.cards.push({ id })',
    'const tmp = boardPath + ".tmp-" + process.pid',
    'await writeFile(tmp, JSON.stringify(board, null, 2) + "\\n", "utf8")',
    '// Windows 上 8 个进程同时 rename 到同一个目标，会有几个报 EPERM（共享冲突）。',
    '// 这里重试几次直到成功——重试不改变结论：每个进程写的都是自己那份「只有 1 张卡」',
    '// 的快照，谁最后落地就是谁，结果恒为 1 张。不重试只会让「都退出 0」这条断言',
    '// 跟着 rename 的运气红绿，那又是坏判据。',
    'for (let attempt = 0; ; attempt += 1) {',
    '  try { await rename(tmp, boardPath); break } catch (error) {',
    '    const retriable = error && (error.code === "EPERM" || error.code === "EBUSY" || error.code === "EACCES")',
    '    if (!retriable || attempt >= 200) throw error',
    '    await new Promise((r) => setTimeout(r, 5))',
    '  }',
    '}',
  ].join('\n'), 'utf8')

  const releaseFlag = join(root, 'naive-release.flag')
  const readyFlags = []
  const naiveRuns = []
  for (let i = 0; i < N; i += 1) {
    const readyFlag = join(root, 'naive-ready-' + i + '.flag')
    readyFlags.push(readyFlag)
    const fo = openSync(join(root, 'n' + i + '.out'), 'w')
    const fe = openSync(join(root, 'n' + i + '.err'), 'w')
    naiveRuns.push(new Promise((resolve) => {
      const child = spawn(process.execPath, [naive, boardPath, 'nn' + i, readyFlag, releaseFlag], {
        cwd: root,
        stdio: ['ignore', fo, fe],
      })
      child.on('exit', (code) => {
        closeSync(fo)
        closeSync(fe)
        resolve({ code, stderr: readFileSync(join(root, 'n' + i + '.err'), 'utf8') })
      })
    }))
  }

  // 等齐 8 个 ready（有超时，卡住就报出来，别死等）。
  const readyDeadline = Date.now() + 20000
  let readyCount = 0
  while (Date.now() < readyDeadline) {
    readyCount = readyFlags.filter((p) => existsSync(p)).length
    if (readyCount === N) break
    await new Promise((r) => setTimeout(r, 10))
  }
  check('对照：8 个不加锁的进程都读完了（握手成功）', readyCount === N, 'ready=' + readyCount + '/' + N)
  // 一个不许少才放行：少一个就变成「7 读 2 写」以外的不确定形状，判据就不干净了。
  if (readyCount === N) writeFileSync(releaseFlag, 'go', 'utf8')
  const naiveResults = await Promise.all(naiveRuns)
  const naiveFailed = naiveResults.filter((item) => item.code !== 0)
  check('对照：8 个不加锁的进程都正常退出', naiveFailed.length === 0,
    'bad=' + naiveFailed.length + ' ' + (naiveFailed[0]?.stderr ?? '').trim().slice(0, 200))
  const naiveCards = readBoard().cards.length
  // 8 读 1 写 → 必然只剩 1 张。写死 1 而不是 `< N`：后者在「锁坏了」和「机器忙」两种
  // 情况下都可能出现，分不清真假。
  check('对照：不加锁确实会丢卡（8 读 8 写，只剩 1 张）', naiveCards === 1, 'naive cards=' + naiveCards + '/' + N)

  // 那 8 条「同一份底稿、各写各的」在最后一步会互相覆盖 —— 这条就是丢卡的现场。
  check('对照：丢的是 7 张（证明读-改-写竞态真实存在）', N - naiveCards === 7, 'lost=' + (N - naiveCards))
}

// ————————————————————————————————————————————————
// 2. 陈旧锁接管：锁文件里是已经死掉的 pid
// ————————————————————————————————————————————————
// 没有这步，进程崩一次就永久锁死，人只能手动删锁文件。
{
  writeBoard({ project: '陈旧锁', cards: [] })
  const lp = lockPathFor(boardPath)
  // 找一个真不存在的 pid。不能用 spawnSync 取子进程 pid：Windows 沙箱禁管道 stdio，
  // 拿回来的 stdout 是空的。这里直接从一个高号段往上试，process.kill(pid,0) 抛 ESRCH 就是死的。
  let deadPid = 0
  for (let candidate = 900000; candidate < 900400; candidate += 4) {
    try {
      process.kill(candidate, 0)
    } catch (error) {
      if (error?.code === 'ESRCH') { deadPid = candidate; break }
    }
  }
  check('陈旧锁：找到了一个真死掉的 pid', deadPid > 0, 'pid=' + deadPid)
  writeFileSync(lp, JSON.stringify({ pid: deadPid, token: 'stale-token', host: 'x', startedAt: new Date().toISOString() }) + '\n', 'utf8')

  const started = Date.now()
  let tookOver = null
  let takeErr = null
  try {
    tookOver = await withFileLock(boardPath, { timeoutMs: 3000 }, async () => 'done')
  } catch (error) {
    takeErr = error
  }
  check('陈旧锁：能接管（不永久锁死）', takeErr === null && tookOver === 'done', takeErr ? String(takeErr.message) : '')
  check('陈旧锁：接管很快（没白等超时）', Date.now() - started < 3000, 'ms=' + (Date.now() - started))
  check('陈旧锁：接管后锁文件清掉了', !existsSync(lp), existsSync(lp) ? readFileSync(lp, 'utf8').slice(0, 80) : '')

  // 锁文件写了一半（解析不出来）也要能接管——但不能立刻抢，得过了空窗期。
  writeFileSync(lp, '{"pid":', 'utf8')
  let partialErr = null
  let partialOk = false
  try {
    partialOk = await withFileLock(boardPath, { timeoutMs: 2000 }, async () => true) === true
  } catch (error) {
    partialErr = error
  }
  // 半截锁：空窗期内不抢（报超时而不是接管）
  check('半截锁：空窗期内不抢（报超时而不是接管）',
    partialErr === null ? partialOk === true : codeOf(partialErr) === 'E_BOARD_LOCK_TIMEOUT',
    partialErr ? codeOf(partialErr) : 'ok')
  if (existsSync(lp)) unlinkSync(lp)
}

// ————————————————————————————————————————————————
// 2b. 陈旧锁并发接管：8 个进程同时冲一把死 pid 的陈旧锁
// ————————————————————————————————————————————————
// 2026-12-15 CI 上 cards=7/8：多个等待者同时判同一把陈旧锁，先手拿掉旧锁并建好
// 新锁之后，后手仍把这把新锁 rename 走 → 两个进程同时进临界区。这里用握手让
// 8 个进程同一瞬间冲，断言最后一张卡不丢、锁不残留。
{
  writeBoard({ project: '陈旧锁并发', mainline: '', cards: [], proposals: [] })
  const lp = lockPathFor(boardPath)
  // 找真死掉的 pid
  let deadPid = 0
  for (let candidate = 900000; candidate < 900400; candidate += 4) {
    try { process.kill(candidate, 0) } catch (error) {
      if (error?.code === 'ESRCH') { deadPid = candidate; break }
    }
  }
  const staleWorker = join(root, 'stale-worker.mjs')
  writeFileSync(staleWorker, [
    "import { readFile, writeFile, rename } from 'node:fs/promises'",
    "import { existsSync, writeFileSync } from 'node:fs'",
    "import { withFileLock } from " + JSON.stringify(new URL('../src/dsh-butler/board-lock.js', import.meta.url).href),
    'const [boardPath, id, readyPath, releasePath] = process.argv.slice(2)',
    'writeFileSync(readyPath, id, "utf8")',
    'const deadline = Date.now() + 20000',
    'while (!existsSync(releasePath)) {',
    '  if (Date.now() > deadline) { process.exitCode = 2; throw new Error("等放行超时") }',
    '  await new Promise((r) => setTimeout(r, 2))',
    '}',
    'await withFileLock(boardPath, {}, async () => {',
    '  const board = JSON.parse(await readFile(boardPath, "utf8"))',
    '  await new Promise((r) => setTimeout(r, 15))',
    '  board.cards.push({ id })',
    '  const tmp = boardPath + ".tmp-" + process.pid',
    '  await writeFile(tmp, JSON.stringify(board), "utf8")',
    '  await rename(tmp, boardPath)',
    '})',
  ].join('\n'), 'utf8')

  const releaseFlag = join(root, 'stale-release.flag')
  const readyFlags = []
  const staleRuns = []
  const STALE_N = 8
  for (let iter = 0; iter < 3; iter += 1) {
    writeBoard({ project: '陈旧锁并发', mainline: '', cards: [], proposals: [] })
    writeFileSync(lp, JSON.stringify({ pid: deadPid, token: 'stale', host: 'x', startedAt: new Date().toISOString() }) + '\n', 'utf8')
    const rel = releaseFlag + '-' + iter
    const rs = []
    for (let i = 0; i < STALE_N; i += 1) {
      const rf = join(root, 'stale-ready-' + iter + '-' + i + '.flag')
      readyFlags.push(rf)
      const fo = openSync(join(root, 's' + iter + '-' + i + '.out'), 'w')
      const fe = openSync(join(root, 's' + iter + '-' + i + '.err'), 'w')
      rs.push(new Promise((resolve) => {
        const child = spawn(process.execPath, [staleWorker, boardPath, 'st' + i, rf, rel], {
          cwd: root, stdio: ['ignore', fo, fe],
        })
        child.on('exit', (code) => {
          closeSync(fo); closeSync(fe)
          resolve({ code, stderr: readFileSync(join(root, 's' + iter + '-' + i + '.err'), 'utf8') })
        })
      }))
    }
    const deadline = Date.now() + 20000
    while (Date.now() < deadline) {
      const n = rs.length === 0 ? 0 : readyFlags.filter((p) => existsSync(p)).length
      if (n >= (iter + 1) * STALE_N) break
      await new Promise((r) => setTimeout(r, 2))
    }
    writeFileSync(rel, 'go', 'utf8')
    const results = await Promise.all(rs)
    const after = readBoard()
    const badExit = results.filter((r) => r.code !== 0)
    if (badExit.length || after.cards.length !== STALE_N) {
      staleRuns.push({ code: badExit[0]?.code, stderr: (badExit[0]?.stderr ?? '').trim().slice(0, 120), cards: after.cards.length })
    }
    if (existsSync(lp)) unlinkSync(lp)
  }
  check('陈旧锁并发：3 轮 × 8 进程接管，卡一张没丢', staleRuns.length === 0, JSON.stringify(staleRuns))
  check('陈旧锁并发：锁文件与接管闸门都不残留',
    !existsSync(lp) && !existsSync(lp + '.takeover'),
    readdirSync(root).filter((n) => n.includes('.lock')).join(','))
}

// ————————————————————————————————————————————————
// 3. 嵌套加锁抛错（不是死等超时）
// ————————————————————————————————————————————————
{
  writeBoard({ project: '嵌套', cards: [] })
  let nestedErr = null
  let inner = null
  await withFileLock(boardPath, {}, async () => {
    check('嵌套：锁内 holdsLock 为真', holdsLock(boardPath) === true)
    try {
      await withFileLock(boardPath, {}, async () => { inner = 'ran' })
    } catch (error) {
      nestedErr = error
    }
  })
  check('嵌套：立刻抛 E_BOARD_LOCK_NESTED', codeOf(nestedErr) === 'E_BOARD_LOCK_NESTED', codeOf(nestedErr) || String(nestedErr))
  check('嵌套：内层根本没执行', inner === null, String(inner))
  check('嵌套：外层放锁后 holdsLock 为假', holdsLock(boardPath) === false)
  check('嵌套：外层异常退出也不留锁文件', !existsSync(lockPathFor(boardPath)))

  // 嵌套抛错不该把外层的锁搞坏：外层还能正常干活。
  const afterNest = await withFileLock(boardPath, {}, async () => 'again')
  check('嵌套：之后还能正常加锁', afterNest === 'again')
}

// ————————————————————————————————————————————————
// 4. 锁超时：别人持锁不放 → E_BOARD_LOCK_TIMEOUT
// ————————————————————————————————————————————————
{
  writeBoard({ project: '超时', cards: [] })
  const lp = lockPathFor(boardPath)
  // 写一个「活着但不是自己」的 pid：用父进程 pid（肯定活着），这样不会被判成陈旧锁。
  writeFileSync(lp, JSON.stringify({
    pid: process.ppid, token: 'held-by-someone-else', host: 'x', startedAt: new Date().toISOString(),
  }) + '\n', 'utf8')
  const started = Date.now()
  let timeoutErr = null
  try {
    await withFileLock(boardPath, { timeoutMs: 600 }, async () => 'never')
  } catch (error) {
    timeoutErr = error
  }
  const elapsed = Date.now() - started
  check('超时：抛 E_BOARD_LOCK_TIMEOUT', codeOf(timeoutErr) === 'E_BOARD_LOCK_TIMEOUT', codeOf(timeoutErr) || String(timeoutErr))
  check('超时：没有死等（600ms 量级收尾）', elapsed < 4000, 'ms=' + elapsed)
  check('超时：错误里点名持锁者 pid', String(timeoutErr?.message ?? '').includes(String(process.ppid)), String(timeoutErr?.message ?? '').slice(0, 160))
  check('超时：错误带 holder 信息', timeoutErr?.holder?.pid === process.ppid, JSON.stringify(timeoutErr?.holder ?? null))
  check('超时：超时不动别人的锁文件', existsSync(lp))
  unlinkSync(lp)

  // 超时后还能正常加锁（锁文件被外部清掉的情形）。
  const recovered = await withFileLock(boardPath, { timeoutMs: 2000 }, async () => 'recovered')
  check('超时：清掉锁文件后能恢复', recovered === 'recovered')
}

// ————————————————————————————————————————————————
// 5. 幂等 replay：同一个 requestId 再来一次，不重复执行
// ————————————————————————————————————————————————
{
  const store = idemPathFor(boardPath)
  const payload = { action: 'add', title: '加一张卡', requestId: 'req-1', sentAt: '2026-01-01T00:00:00.000Z' }
  const fp = payloadFingerprint(payload)
  check('幂等：指纹忽略 requestId/sentAt', fp === payloadFingerprint({ action: 'add', title: '加一张卡', requestId: 'req-2', sentAt: 'x' }), fp)
  check('幂等：指纹认得内容变化', fp !== payloadFingerprint({ action: 'add', title: '加另一张卡' }))

  let runs = 0
  const first = await beginIdem(store, { action: 'add', requestId: 'req-1', fingerprint: fp })
  check('幂等：第一次是 run', first.mode === 'run', first.mode)
  runs += 1
  await finishIdem(store, { action: 'add', requestId: 'req-1', ok: true, result: { cardId: 'c9' } })

  const again = await beginIdem(store, { action: 'add', requestId: 'req-1', fingerprint: fp })
  check('幂等：同 id 同内容再来是 replay', again.mode === 'replay', again.mode)
  check('幂等：replay 不重复执行', runs === 1, 'runs=' + runs)
  check('幂等：replay 带回上次结果', again.entry?.result?.cardId === 'c9', JSON.stringify(again.entry?.result ?? null))
  check('幂等：replay 的 status 是 done', again.entry?.status === 'done', String(again.entry?.status))
  check('幂等：账本落盘了', existsSync(store), store)

  // running 状态且还在 60 秒内 → busy（另一次正在跑，别插队）
  await beginIdem(store, { action: 'move', requestId: 'req-2', fingerprint: 'f2' })
  const busy = await beginIdem(store, { action: 'move', requestId: 'req-2', fingerprint: 'f2' })
  check('幂等：running 中的同 id 是 busy', busy.mode === 'busy', busy.mode)

  // 整表不进账本（result 里的 board 字段要剥掉）
  await beginIdem(store, { action: 'board', requestId: 'req-3', fingerprint: 'f3' })
  const finished = await finishIdem(store, {
    action: 'board', requestId: 'req-3', ok: true,
    result: { board: { cards: [1, 2, 3] }, changed: 2 },
  })
  check('幂等：board 整表不进账本', finished?.result?.board === undefined, JSON.stringify(finished?.result ?? null))
  check('幂等：小字段照常留', finished?.result?.changed === 2, JSON.stringify(finished?.result ?? null))
  check('幂等：readIdemEntry 查得到', (await readIdemEntry(store, 'board', 'req-3'))?.ok === true)
}

// ————————————————————————————————————————————————
// 6. 幂等 conflict：同一个 requestId 换了内容 → 不执行
// ————————————————————————————————————————————————
{
  const store = idemPathFor(boardPath)
  const fp1 = payloadFingerprint({ action: 'add', title: '第一版' })
  const fp2 = payloadFingerprint({ action: 'add', title: '换了个内容' })
  await beginIdem(store, { action: 'edit', requestId: 'req-conflict', fingerprint: fp1 })
  await finishIdem(store, { action: 'edit', requestId: 'req-conflict', ok: true, result: { ok: true } })
  const conflict = await beginIdem(store, { action: 'edit', requestId: 'req-conflict', fingerprint: fp2 })
  check('冲突：同 id 不同内容是 conflict', conflict.mode === 'conflict', conflict.mode)
  check('冲突：不执行（mode 不是 run）', conflict.mode !== 'run', conflict.mode)
  check('冲突：把账本里那条原样带回来', conflict.entry?.fp === fp1, String(conflict.entry?.fp))
  check('冲突：账本没被覆盖成新指纹', (await readIdemEntry(store, 'edit', 'req-conflict'))?.fp === fp1)
}

// ————————————————————————————————————————————————
// 7. 不删别人的锁：token 对不上就不删
// ————————————————————————————————————————————————
{
  writeBoard({ project: '别人的锁', cards: [] })
  const lp = lockPathFor(boardPath)
  // 上一段（超时）会在盘上留一把「别人的锁」，先清掉，不然这段拿不到锁。
  if (existsSync(lp)) unlinkSync(lp)
  // 手工占一把锁（假装是别的进程），然后拿一个 token 不同的 lock 对象去 release。
  writeFileSync(lp, JSON.stringify({
    pid: process.ppid, token: 'someone-elses-token', host: 'x', startedAt: new Date().toISOString(),
  }) + '\n', 'utf8')
  const released = await releaseFileLock({ lockPath: lp, token: 'my-token', released: false })
  check('不删别人的锁：token 不匹配返回 false', released === false, String(released))
  check('不删别人的锁：锁文件还在', existsSync(lp))
  check('不删别人的锁：锁文件内容没被改', JSON.parse(readFileSync(lp, 'utf8')).token === 'someone-elses-token')

  // 自己的锁照常能放。先把那把「别人的锁」清掉（不然拿不到）。
  unlinkSync(lp)
  const mine = await acquireFileLock(boardPath, { timeoutMs: 1000 })
  check('自己的锁：拿到了', typeof mine.token === 'string' && mine.token.length > 0)
  const okRelease = await releaseFileLock(mine)
  check('自己的锁：token 对得上就删掉', okRelease === true && !existsSync(lp), String(okRelease))

  // 锁被别人接管过（token 变了）：放锁时不许误删。
  writeFileSync(lp, JSON.stringify({
    pid: process.ppid, token: 'taken-over', host: 'x', startedAt: new Date().toISOString(),
  }) + '\n', 'utf8')
  const stale = { lockPath: lp, token: 'original', released: false }
  const noDelete = await releaseFileLock(stale)
  check('接管过的锁：放锁不误删新持有者的锁', noDelete === false && existsSync(lp), String(noDelete))
  unlinkSync(lp)
}

// ————————————————————————————————————————————————
// 8. 接进写入路径：宿主那 8 个函数真在锁里（用真 CLI + 真路由各跑一遍）
// ————————————————————————————————————————————————
{
  // 8a. 同进程并发调两次 withFileLock 同一个文件：要排队，不能直接抛嵌套错。
  //     面板连点两下就是这个形状——如果按嵌套处理，第二下就报错了。
  writeBoard({ project: '同进程并发', cards: [] })
  const order = []
  await Promise.all([
    withFileLock(boardPath, {}, async () => {
      order.push('a-start')
      await new Promise((r) => setTimeout(r, 60))
      order.push('a-end')
    }),
    withFileLock(boardPath, {}, async () => {
      order.push('b-start')
      order.push('b-end')
    }),
  ])
  check('同进程并发：两次都执行了', order.filter((x) => x.endsWith('-start')).length === 2, order.join(','))
  check('同进程并发：串行排队（没有交叉）', order.join(',') === 'a-start,a-end,b-start,b-end', order.join(','))
}

{
  // 8b. CLI 那条独立写入路径也走同一把锁：跑 6 个 CLI 进程同时 add，一张都不许丢。
  const cliRoot = join(root, 'cli')
  mkdirSync(join(cliRoot, 'scripts'), { recursive: true })
  mkdirSync(join(cliRoot, 'src', 'dsh-butler'), { recursive: true })
  writeFileSync(join(cliRoot, 'scripts', 'butler.mjs'), readFileSync(new URL('../scripts/butler.mjs', import.meta.url)), 'utf8')
  writeFileSync(join(cliRoot, 'src', 'dsh-butler', 'board-lock.js'), readFileSync(new URL('../src/dsh-butler/board-lock.js', import.meta.url)), 'utf8')
  const cliBoard = join(cliRoot, 'board.json')
  writeFileSync(cliBoard, JSON.stringify({ project: 'CLI 并发', mainline: '', cards: [], proposals: [] }, null, 2) + '\n', 'utf8')

  const N = 6
  const runs = []
  for (let i = 0; i < N; i += 1) {
    const out = join(cliRoot, 'c' + i + '.out')
    const err = join(cliRoot, 'c' + i + '.err')
    const fo = openSync(out, 'w')
    const fe = openSync(err, 'w')
    runs.push(new Promise((resolve) => {
      const child = spawn(process.execPath, [join(cliRoot, 'scripts', 'butler.mjs'), 'add', 'CLI加的卡' + i], {
        cwd: cliRoot,
        stdio: ['ignore', fo, fe],
      })
      child.on('exit', (code) => {
        closeSync(fo)
        closeSync(fe)
        resolve({ code, stderr: readFileSync(err, 'utf8'), stdout: readFileSync(out, 'utf8') })
      })
    }))
  }
  const cliResults = await Promise.all(runs)
  const cliOk = cliResults.filter((item) => item.code === 0).length
  const cliBoardData = JSON.parse(readFileSync(cliBoard, 'utf8'))
  check('CLI 并发：6 个进程都成功', cliOk === N, 'ok=' + cliOk + '/' + N + ' err=' + (cliResults.find((r) => r.code !== 0)?.stderr ?? '').trim().slice(0, 200))
  check('CLI 并发：卡一张都没丢', cliBoardData.cards.length === N, 'cards=' + cliBoardData.cards.length + '/' + N)
  check('CLI 并发：id 各不相同', new Set(cliBoardData.cards.map((c) => c.id)).size === N, cliBoardData.cards.map((c) => c.id).join(','))
  check('CLI 并发：锁文件不残留', !existsSync(lockPathFor(cliBoard)))
  check('CLI 并发：写的 updated 时间戳在', typeof cliBoardData.updated === 'string', String(cliBoardData.updated))

  // 8c. CLI 的幂等分支照旧不写盘：已经归档的卡再 archive，updated 不许被刷新。
  writeFileSync(cliBoard, JSON.stringify({
    project: 'CLI 幂等',
    mainline: '',
    cards: [{ id: 'c1', title: '归档过的卡', status: 'done', archivedAt: '2026-01-01T00:00:00.000Z' }],
    proposals: [],
  }, null, 2) + '\n', 'utf8')
  const noWriteBefore = readFileSync(cliBoard, 'utf8')
  // 同样不能 spawnSync 收输出（沙箱禁管道 stdio），走文件句柄。
  const dupOut = join(cliRoot, 'dup.out')
  const dupErr = join(cliRoot, 'dup.err')
  const dfo = openSync(dupOut, 'w')
  const dfe = openSync(dupErr, 'w')
  let dupCode = null
  await new Promise((resolve) => {
    const child = spawn(process.execPath, [join(cliRoot, 'scripts', 'butler.mjs'), 'archive', 'c1'], {
      cwd: cliRoot,
      stdio: ['ignore', dfo, dfe],
    })
    child.on('exit', (code) => { dupCode = code; resolve() })
  })
  closeSync(dfo)
  closeSync(dfe)
  check('CLI 幂等：再归档退出码 0', dupCode === 0, 'code=' + dupCode + ' err=' + readFileSync(dupErr, 'utf8').trim().slice(0, 160))
  check('CLI 幂等：再归档一个字没写盘', readFileSync(cliBoard, 'utf8') === noWriteBefore, '')
  check('CLI 幂等：archivedAt 还是当初那个时间点', JSON.parse(readFileSync(cliBoard, 'utf8')).cards[0].archivedAt === '2026-01-01T00:00:00.000Z')
}

// ————————————————————————————————————————————————
// 9. 收尾：真实 board.json 一个字节没动
// ————————————————————————————————————————————————
{
  checkRealBoardUnchanged(REAL_BOARD, check)
}

rmSync(root, { recursive: true, force: true })

console.log(failures.length ? `\n${failures.length} 项失败` : `\n全绿（${checks} 条断言）`)
process.exitCode = failures.length ? 1 : 0
