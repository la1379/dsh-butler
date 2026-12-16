# 把 src/dsh-butler 同步进已安装的 profile。这个脚本只拷文件，不重启进程。
# 用法：pwsh -File scripts/sync-plugin.ps1 [-Profile desktop,test]
param([string[]]$Profile = @('desktop', 'test'))

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$src = Join-Path $root 'src/dsh-butler'

# 同步哪些文件：按「目录里有什么就同步什么」算，不写死清单。
#
# 为什么改掉写死的清单（2026-11-04）：原来是 @('index.js','client.js','panel.html','管家开机词.md')
# 四个名字。后来加了 board-lock.js（t29）和 工人守则.md，清单没跟上——
# 脚本照常跑、照常打印 [sync]，但这两个文件根本没被拷过去。
# 结果 profile 里的 index.js 会 import 一个不存在的 board-lock.js，插件起不来，
# 而报错看上去像「插件坏了」，不像「同步漏了文件」。
# 写死清单一定会再过期，所以改成整目录同步。
#
# 排除两个：package.json（改依赖会触发退出码 42，要整进程重启）
# 和 cordis.patch.yml（常被宿主占着，改了也要走整进程重启才重新读）。
$exclude = @('package.json', 'cordis.patch.yml')

# 2026-11-28 改：原来只同步顶层文件（Get-ChildItem -File 不递归），
# 所以 src/dsh-butler/vendor/ 里的 React 两个 UMD 从来没被拷过去。
# 独立小窗（panel.html）收敛后要靠这两个文件才能起来，漏掉就是白屏。
# 改成先按相对路径铺目录，再按相对路径拷文件，比对哈希也用同一套相对路径。
function Get-SyncItems {
  param([string]$Root)
  $items = @()
  # -File -Recurse 一次铺平：顶层文件 + 子目录（vendor/）一起收，靠下面的相对路径区分。
  # 注意别写成 -Directory -Recurse -File：那两个开关互斥，PS 5.1 会一个都不给（这个坑吃了一次，
  # 症状是脚本打印「7 个文件哈希全部一致」但 vendor/ 压根没拷过去）。
  $items += Get-ChildItem -LiteralPath $Root -File -Recurse
  return $items
}

foreach ($name in $Profile) {
  # 2026-12-07 改：目录名不再硬编码，改成从 package.json 的 name 读。
  #
  # 教训：这行以前写死 dsh-butler，v0.1.0 改包名为 dsh-butler-board 后脚本还拷旧目录，
  # 结果「脚本打印 [sync] 成功、profile 里跑的却是半新半旧」——因为 file: 安装不会给
  # 已存在的旧目录改名，旧目录一直在。写死名字一定会再过期（同 §Get-SyncItems 那段
  # 写死文件清单的教训），所以改成读包名。
  #
  # 前提：宿主按包名解析模块（cordis.patch.yml 的 insert.name 必须与 package.json 的
  # name 逐字一致），所以 profile 下 node_modules/<包名> 就是正确目标。
  # scoped 包（@la1379/dsh-butler）带一级目录，Split-Path + Join-Path 会铺出两级。
  $pkgName = (Get-Content (Join-Path $src 'package.json') -Raw | ConvertFrom-Json).name
  if (-not $pkgName) { throw "读不到 package.json 的 name：$src\package.json" }
  $dst = [IO.Path]::Combine((Join-Path $env:USERPROFILE ".dsh\profiles\$name\node_modules"), $pkgName)
  if (-not (Test-Path $dst)) {
    Write-Host "[skip] $name 没装 $pkgName"
    continue
  }
  $items = Get-SyncItems -Root $src
  $copied = 0
  foreach ($item in $items) {
    $rel = $item.FullName.Substring($src.Length).TrimStart('\', '/')
    if ($exclude -contains $rel) { continue }
    $target = Join-Path $dst $rel
    $targetDir = Split-Path -Parent $target
    if (-not (Test-Path $targetDir)) { New-Item -ItemType Directory -Path $targetDir -Force | Out-Null }
    Copy-Item $item.FullName $target -Force
    $copied += 1
  }
  # 同步完立刻比哈希：别靠记性。这个坑吃过——profile 落后源码，几次重启看到的都不是最新代码。
  $bad = @()
  foreach ($item in $items) {
    $rel = $item.FullName.Substring($src.Length).TrimStart('\', '/')
    if ($exclude -contains $rel) { continue }
    $target = Join-Path $dst $rel
    if (-not (Test-Path $target)) { $bad += $rel; continue }
    $a = (Get-FileHash $item.FullName -Algorithm SHA256).Hash
    $b = (Get-FileHash $target -Algorithm SHA256).Hash
    if ($a -ne $b) { $bad += $rel }
  }
  if ($bad.Count -gt 0) {
    Write-Host "[FAIL] $name 有 $($bad.Count) 个文件哈希不一致：$($bad -join ', ')" -ForegroundColor Red
    exit 1
  }
  Write-Host "[sync] $name <- src/dsh-butler（$copied 个文件，哈希全部一致）"
}

Write-Host ''
Write-Host '同步完了。生效方式分两半：'
Write-Host '  - 前端（client.js / panel.html）：不用重启。宿主每次请求现读磁盘，刷新页面就见效'
Write-Host '    （桌面壳吞了 Ctrl+R，直接开 /butler/panel，或在面板里弹独立窗口）。'
Write-Host '  - 后端（index.js：路由、结算、watch 判定）：必须整进程重启 DSH。热重载实测不生效，'
Write-Host '    新增的路由会一直 404。'
