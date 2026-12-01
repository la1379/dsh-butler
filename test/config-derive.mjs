// test/config-derive.mjs —— 验 c6「换机器不用手改路径」。
//
// 分享出去的第一个硬障碍原来是 cordis.patch.yml 里两条写死的绝对路径：
// 别人 `dsh plugin add` 装完，插件去读一个在他机器上不存在的目录，小窗直接报错。
//
// 现在改成推导，这个套验五件事：
//   ① config 里不给 boardPath / workspaceCwd 时，板路径 = <推导出的 ws>/board.json
//   ② 推导优先级：设了 DSH_WORKSPACE 用它，没设回落 process.cwd()
//   ③ 显式给了 config.boardPath 时绝不被推导覆盖
//   ④ cordis.patch.yml 里不含 'D:/' 也不含 'C:/'（分享前必过的防回归闸）
//   ⑤ state / ping 的返回里看得见 config 摘要，derived 标志正确
//
// 全程只碰临时目录（临时 DSH_HOME + 临时工作区），真实 board.json 一个字节不动。
// 注意：这里**不**比真实 board.json 的哈希——本机跑着的 DSH 插件每 60 秒会往
// 真实板里写 watch 字段，那条断言在这个工区里天然会飘（实测 panel-review /
// butler-claim-gate 两套轮流挂）。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply, derivePaths, deriveWorkspaceCwd, isUnsetConfig } from '../src/dsh-butler/index.js'
import { createReporter } from './_lib/assert.mjs'

const { check, finish } = createReporter()

const HERE = dirname(fileURLToPath(import.meta.url))
const PATCH_FILE = join(HERE, '..', 'src', 'dsh-butler', 'cordis.patch.yml')

// ————————————————————————————————————————————————————————————————
// 0. 「没配」的判定：空串 / 纯空白 / null / undefined 都算没配。
//    这是整套推导的地基——把「配成空串」当成「配了」就等于永远读到空路径。
check('空串算没配', isUnsetConfig('') === true)
check('纯空白算没配', isUnsetConfig('   ') === true)
check('null 算没配', isUnsetConfig(null) === true)
check('undefined 算没配', isUnsetConfig(undefined) === true)
check('真路径不算没配', isUnsetConfig('D:/somewhere') === false)

// ————————————————————————————————————————————————————————————————
// 造一套临时环境：临时 home + 两个真实存在的工作区目录。
const root = mkdtempSync(join(tmpdir(), 'butler-config-derive-'))
const home = join(root, 'dsh')
const wsFromEnv = join(root, 'ws-from-env')
const wsExplicit = join(root, 'ws-explicit')
const wsDerived = join(root, 'ws-derived')

mkdirSync(join(home, 'storages'), { recursive: true })
mkdirSync(join(home, 'sessions'), { recursive: true })
writeFileSync(join(home, 'storages', 'workspace.json'),
  JSON.stringify({ unit: 'v1', global: {}, tables: {} }), 'utf8')
for (const dir of [wsFromEnv, wsExplicit, wsDerived]) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'board.json'), JSON.stringify({
    project: '推导测试', mainline: 'M-路径推导', cards: [], proposals: [],
  }, null, 2) + '\n', 'utf8')
}

const prevHome = process.env.DSH_HOME
const prevWorkspace = process.env.DSH_WORKSPACE
process.env.DSH_HOME = home

/** 起一套假宿主，返回 { hit, restore }。config 原样透传给 apply。 */
function boot(config) {
  const routes = []
  const ctx = {
    connection: { requestRejection: () => undefined },
    effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
    webServer: { register: (route) => { routes.push(route); return { dispose() {} } } },
  }
  apply(ctx, { sessionsRoot: join(home, 'sessions'), settleIntervalMs: 0, ...config })
  const apiRoute = routes.find((item) => item.kind === 'prefix' && item.path === '/butler/api')

  const hit = async (path) => {
    let raw = ''
    const res = {
      statusCode: 0,
      setHeader() {},
      end(text) { raw = String(text); this.statusCode = 200 },
    }
    const req = {
      method: 'GET',
      url: '/butler/api/' + path,
      on(event, fn) {
        if (event === 'end') fn()
      },
    }
    await apiRoute.handler(req, res)
    let data = null
    try { data = JSON.parse(raw) } catch { /* 非 JSON 就留 null */ }
    return { status: res.statusCode, data }
  }
  return { hit }
}

try {
  // ————————————————————————————————————————————————————————————
  // ① 两个都不配 ⇒ 板路径 = <推导出的 ws>/board.json
  const wsNow = wsFromEnv
  process.env.DSH_WORKSPACE = wsNow
  const bare = boot({})
  const bareState = await bare.hit('state')
  check('① 不配 config 也能起来', bareState.data?.ok === true, bareState.data?.error ?? '')
  check('① 板路径 = join(推导出的 ws, board.json)',
    bareState.data?.boardPath === join(wsNow, 'board.json'), String(bareState.data?.boardPath))
  check('① 工作区 = DSH_WORKSPACE 那个', bareState.data?.workspaceCwd === wsNow,
    String(bareState.data?.workspaceCwd))
  check('① derived 标成 true', bareState.data?.config?.derived === true,
    JSON.stringify(bareState.data?.config))
  check('① derivedFrom 说明是从工作区推的', bareState.data?.config?.derivedFrom === 'workspace',
    String(bareState.data?.config?.derivedFrom))

  // ————————————————————————————————————————————————————————————
  // ② 推导优先级：DSH_WORKSPACE 赢过 process.cwd()；没设就回落 process.cwd()
  check('② 设了 DSH_WORKSPACE 就用它',
    deriveWorkspaceCwd({ DSH_WORKSPACE: wsNow }) === wsNow,
    deriveWorkspaceCwd({ DSH_WORKSPACE: wsNow }))
  check('② 没设就回落 process.cwd()',
    deriveWorkspaceCwd({}) === process.cwd(),
    deriveWorkspaceCwd({}) + ' vs cwd=' + process.cwd())
  // 环境变量指向一个不存在的目录：不能拿它拼路径（否则板写到虚空里），要往下一条候选走。
  check('② DSH_WORKSPACE 指向不存在的目录就跳过',
    deriveWorkspaceCwd({ DSH_WORKSPACE: join(root, 'no-such-dir') }) === process.cwd(),
    deriveWorkspaceCwd({ DSH_WORKSPACE: join(root, 'no-such-dir') }))
  // 空串的环境变量等于没设，别因为它就退到 home。
  check('② DSH_WORKSPACE 是空串等于没设',
    deriveWorkspaceCwd({ DSH_WORKSPACE: '   ' }) === process.cwd(),
    deriveWorkspaceCwd({ DSH_WORKSPACE: '   ' }))

  // ————————————————————————————————————————————————————————————
  // ③ 显式给了 boardPath ⇒ 绝不被推导覆盖
  const explicitBoard = join(wsExplicit, 'board.json')
  const pinned = boot({ boardPath: explicitBoard, workspaceCwd: wsExplicit })
  const pinnedState = await pinned.hit('state')
  check('③ 显式 boardPath 不被覆盖', pinnedState.data?.boardPath === explicitBoard,
    String(pinnedState.data?.boardPath))
  check('③ 显式 boardPath 时 derived = false', pinnedState.data?.config?.derived === false,
    JSON.stringify(pinnedState.data?.config))
  check('③ derivedFrom 指向 config.boardPath',
    pinnedState.data?.config?.derivedFrom === 'config.boardPath',
    String(pinnedState.data?.config?.derivedFrom))
  // 就算 DSH_WORKSPACE 还在，显式值也不能被动摇。
  check('③ DSH_WORKSPACE 在场也不动显式值',
    (await pinned.hit('state')).data?.boardPath === explicitBoard)

  // 只给 workspaceCwd：板路径照推，但推到用户指定的那个工作区里。
  const halfPinned = boot({ workspaceCwd: wsExplicit })
  const halfState = await halfPinned.hit('state')
  check('③ 只给 workspaceCwd 时板路径推在它下面',
    halfState.data?.boardPath === join(wsExplicit, 'board.json'), String(halfState.data?.boardPath))
  check('③ 只给 workspaceCwd 时仍算推导（板路径是推的）',
    halfState.data?.config?.derived === true, JSON.stringify(halfState.data?.config))

  // ————————————————————————————————————————————————————————————
  // ④ cordis.patch.yml 里不许再有写死的盘符路径（分享前必过的闸）
  const patchText = readFileSync(PATCH_FILE, 'utf8')
  check('④ cordis.patch.yml 不含 D:/', !patchText.includes('D:/'), '还留着写死的 D 盘路径')
  check('④ cordis.patch.yml 不含 C:/', !patchText.includes('C:/'), '还留着写死的 C 盘路径')
  // 反斜杠写法同样算写死：D:\ 和 D:\\ 都要防。
  check('④ cordis.patch.yml 不含盘符反斜杠写法', !/[A-Za-z]:[\\/]/.test(patchText), '还有盘符路径')

  // 结构：文件仍然是「一条 insert，插一个 dsh-butler，config 是空映射」。
  // 用行判定而不是拉 yaml 依赖——插件包不装 yaml，测试也不该为了这一条多一个依赖。
  const lines = patchText.split('\n')
  check('④ 缩进没混进 tab', !lines.some((line) => line.includes('\t')), '有 tab，YAML 会解析失败')
  check('④ 还有一条 insert（插件仍挂得上）', lines.some((line) => /^- insert:\s*$/.test(line)))
  check('④ id 还是 dsh-butler', lines.some((line) => /^\s*- id: dsh-butler\s*$/.test(line)))
  // config 必须是空映射 `{}`（或空），不是里面还塞着两个死路径。
  check('④ config 留空或空映射',
    lines.some((line) => /^\s*config:\s*(\{\})?\s*$/.test(line)), 'config 那行形状不对')
  check('④ 文件里不再出现 boardPath 的实值',
    !lines.some((line) => /^\s*boardPath:\s*\S/.test(line)), 'boardPath 还带着值')
  check('④ 文件里不再出现 workspaceCwd 的实值',
    !lines.some((line) => /^\s*workspaceCwd:\s*\S/.test(line)), 'workspaceCwd 还带着值')

  // ⑤ state 和 ping 都要看得见 config 摘要
  const ping = await bare.hit('ping')
  check('⑤ ping 通', ping.data?.ok === true, JSON.stringify(ping.data))
  check('⑤ ping 带 config 摘要', !!ping.data?.config, JSON.stringify(ping.data))
  check('⑤ ping 的 config.boardPath 与 state 一致',
    ping.data?.config?.boardPath === bareState.data?.config?.boardPath,
    String(ping.data?.config?.boardPath))
  check('⑤ ping 的 derived 也是 true', ping.data?.config?.derived === true,
    JSON.stringify(ping.data?.config))
  check('⑤ state 的 config 三项齐全',
    typeof bareState.data?.config?.boardPath === 'string'
      && typeof bareState.data?.config?.workspaceCwd === 'string'
      && typeof bareState.data?.config?.derived === 'boolean',
    JSON.stringify(bareState.data?.config))

  // 摘要要跟「实际读的那块板」对得上：写入的板路径就是 state 报的 boardPath。
  check('⑤ 摘要是实话：boardPath 与顶层的 boardPath 相同',
    bareState.data?.config?.boardPath === bareState.data?.boardPath,
    JSON.stringify({ config: bareState.data?.config?.boardPath, top: bareState.data?.boardPath }))

  // 直接调 derivePaths：空 config 在没有 DSH_HOME 参与时也照样给出 board.json 结尾。
  const d = derivePaths({}, { DSH_WORKSPACE: wsDerived })
  check('⑤ derivePaths 空配置推出 board.json',
    d.boardPath === join(wsDerived, 'board.json'), String(d.boardPath))
  check('⑤ derivePaths 标 derived', d.derived === true, JSON.stringify(d))
  const d2 = derivePaths({ boardPath: explicitBoard }, { DSH_WORKSPACE: wsDerived })
  check('⑤ derivePaths 显式 boardPath 原样返回', d2.boardPath === explicitBoard, String(d2.boardPath))
} finally {
  if (prevHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = prevHome
  if (prevWorkspace === undefined) delete process.env.DSH_WORKSPACE
  else process.env.DSH_WORKSPACE = prevWorkspace
  rmSync(root, { recursive: true, force: true })
}

finish()
