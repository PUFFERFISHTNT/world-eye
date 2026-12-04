# =============================================================================
#  汐 · Windows 算力卫星 —— 一次性引导脚本
# -----------------------------------------------------------------------------
#  为什么需要这一步：Mac 上没有显卡，跑不了 ComfyUI 出图出视频，也扛不住
#  Blender 渲染。这台 Windows 有卡，但它现在只开了 RDP/SMB，没有任何一条
#  让程序远程执行的通道。跑完这个脚本之后，Mac 上的我就能：
#
#    · ssh 过来跑任何命令（跑 ComfyUI、跑 Blender、装东西）
#    · 把任务/workflow/模型推过来，把渲染好的图、视频拉回去
#    · 全程公钥认证，不需要密码，也不需要你每次点确认
#
#  用法（右键「使用 PowerShell 运行」，或在这个目录里开一个管理员 PowerShell）：
#
#     powershell -ExecutionPolicy Bypass -File .\windows-render-node.ps1
#
#  可选：
#     -InstallTools   顺手用 winget 装上 ffmpeg / python / git（缺什么装什么）
#     -Root D:\world-eye   换工作目录
#     -NoReport       不往 Mac 回报体检结果（只在本机留文件）
#
#  它只做三件事：开 sshd、装我的公钥、建工作目录 + 报一次家底。
#  不动你的任何开发环境，不装驱动，不碰显卡设置。
# =============================================================================
param(
  [string]$MacHost = "192.168.1.100",
  [int]$MacPort = 9764,
  [string]$PublicKey = "",
  [string]$Root = "C:\world-eye",
  [switch]$InstallTools,
  [switch]$NoReport
)

$ErrorActionPreference = "Continue"

# ── 0. 自我提权 ─────────────────────────────────────────────────────────────
$me = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
$isAdmin = $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
  Write-Host ""
  Write-Host "  需要管理员权限，正在弹一次 UAC（点「是」就行）..." -ForegroundColor Yellow
  $argLine = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-NoExit", "-File", "`"$PSCommandPath`"",
    "-MacHost", $MacHost, "-MacPort", $MacPort, "-Root", "`"$Root`"")
  if ($PublicKey) { $argLine += @("-PublicKey", "`"$PublicKey`"") }
  if ($InstallTools) { $argLine += "-InstallTools" }
  if ($NoReport) { $argLine += "-NoReport" }
  try {
    Start-Process powershell -Verb RunAs -ArgumentList $argLine -ErrorAction Stop
  } catch {
    Write-Host "  提权被取消。请手动右键 PowerShell → 以管理员身份运行，再执行本脚本。" -ForegroundColor Red
    Read-Host "回车退出"
  }
  exit
}

function Step($n, $t) { Write-Host ""; Write-Host "[$n] $t" -ForegroundColor Cyan }
function OK($m) { Write-Host "    OK  $m" -ForegroundColor Green }
function Warn($m) { Write-Host "    !   $m" -ForegroundColor Yellow }
function Bad($m) { Write-Host "    X   $m" -ForegroundColor Red }

Write-Host ""
Write-Host "==============================================" -ForegroundColor Magenta
Write-Host "  汐 · Windows 算力卫星  一次性引导" -ForegroundColor Magenta
Write-Host "==============================================" -ForegroundColor Magenta
Write-Host "  本机：$env:COMPUTERNAME   用户：$env:USERNAME"
Write-Host "  工作目录：$Root"

# ── 1. 公共密钥 ─────────────────────────────────────────────────────────────
Step 1 "准备公钥"
if (-not $PublicKey) {
  $cand = @(
    (Join-Path $PSScriptRoot "mac_key.pub"),
    (Join-Path $PSScriptRoot "id_ed25519.pub"),
    (Join-Path $env:TEMP "mac_key.pub")
  ) | Where-Object { Test-Path $_ } | Select-Object -First 1
  if ($cand) { $PublicKey = (Get-Content $cand -Raw).Trim(); OK "从 $cand 读到公钥" }
}
if (-not $PublicKey -or $PublicKey -notmatch '^ssh-') {
  Bad "没有公钥。把 Mac 上的 ~/.ssh/id_ed25519.pub 内容作为 -PublicKey 参数传进来。"
  Read-Host "回车退出"; exit 1
}
$keyComment = ($PublicKey -split '\s+') | Select-Object -Last 1
OK "公钥指纹注释：$keyComment"

# ── 2. OpenSSH Server ───────────────────────────────────────────────────────
Step 2 "OpenSSH Server"
$svc = Get-Service sshd -ErrorAction SilentlyContinue
if (-not $svc) {
  # 三条路依次试。DISM 在有些机器上会报 registry database is corrupt，
  # 那时候就只能走官方 MSI —— 所以不能只依赖 Add-WindowsCapability 一条道。
  $installed = $false

  # 路线 1：系统可选功能（最干净）
  $cap = Get-WindowsCapability -Online -Name OpenSSH.Server* -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($cap -and $cap.State -eq "Installed") {
    OK "OpenSSH.Server 功能已安装"
    $installed = $true
  } elseif ($cap) {
    Write-Host "    [1/3] 走系统可选功能安装（几分钟）..." -ForegroundColor DarkGray
    try {
      Add-WindowsCapability -Online -Name $cap.Name -ErrorAction Stop | Out-Null
      if (Get-Service sshd -ErrorAction SilentlyContinue) { OK "功能安装成功"; $installed = $true }
      else { Warn "命令返回成功但服务不在，换下一条路" }
    } catch { Warn "可选功能装不上：$($_.Exception.Message)" }
  } else { Warn "这个版本没有 OpenSSH.Server 可选功能" }

  # 路线 2：winget
  if (-not $installed) {
    if (Get-Command winget -ErrorAction SilentlyContinue) {
      Write-Host "    [2/3] 用 winget 装 Win32-OpenSSH ..." -ForegroundColor DarkGray
      foreach ($pkg in @("Microsoft.OpenSSH.Beta", "Microsoft.OpenSSH.Preview")) {
        try {
          winget install --id $pkg -e --silent --accept-source-agreements --accept-package-agreements | Out-Null
          if (Get-Service sshd -ErrorAction SilentlyContinue) { OK "winget 装好了（$pkg）"; $installed = $true; break }
        } catch { }
      }
      if (-not $installed) { Warn "winget 那两条包也没成" }
    } else { Warn "没有 winget" }
  }

  # 路线 3：官方 GitHub MSI（前两条都废时兜底，用 API 动态取最新资产名）
  if (-not $installed) {
    Write-Host "    [3/3] 直接下 Win32-OpenSSH 官方 MSI ..." -ForegroundColor DarkGray
    try {
      $rel = Invoke-RestMethod -Uri "https://api.github.com/repos/PowerShell/Win32-OpenSSH/releases/latest" `
        -Headers @{ "User-Agent" = "world-eye" } -TimeoutSec 25 -ErrorAction Stop
      $asset = @($rel.assets | Where-Object { $_.name -match "OpenSSH-Win64-.*\.msi$" }) | Select-Object -First 1
      if (-not $asset) { throw "这个 release 里没有 Win64 msi" }
      $msi = Join-Path $env:TEMP $asset.name
      Write-Host ("        下载 " + $asset.name) -ForegroundColor DarkGray
      Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $msi -TimeoutSec 180 -UseBasicParsing -ErrorAction Stop
      Start-Process msiexec -ArgumentList @("/i", "`"$msi`"", "/qn", "ADDLOCAL=Server", "RUNNINGASUSER=1") -Wait
      if (Get-Service sshd -ErrorAction SilentlyContinue) { OK "MSI 装好了"; $installed = $true }
    } catch { Warn "MSI 也没成：$($_.Exception.Message)" }
  }

  if (-not $installed) {
    Bad "三种办法都没装上 OpenSSH Server。手动装：设置 → 系统 → 可选功能 → 添加功能 → OpenSSH 服务器。"
    Bad "装完再跑一次这个脚本，后面的步骤会接着做。"
    Read-Host "回车退出"; exit 1
  }
  $svc = Get-Service sshd -ErrorAction SilentlyContinue
}
if (-not $svc) { Bad "sshd 服务还是不在了，可能要先重启一次。"; Read-Host "回车退出"; exit 1 }

Set-Service sshd -StartupType Automatic -ErrorAction SilentlyContinue
if ($svc.Status -ne "Running") { Start-Service sshd -ErrorAction SilentlyContinue }
Start-Sleep -Milliseconds 700
$svc = Get-Service sshd -ErrorAction SilentlyContinue
if ($svc.Status -eq "Running") { OK "sshd 正在运行，开机自启已开" }
else { Warn "sshd 状态：$($svc.Status)——可能需要重启一次" }

# 防火墙
# ⚠️ 这里踩过坑：Windows 装 OpenSSH 时自带的规则常常是「已存在但关闭」，
# 或者只勾了 Private 配置文件。只判断「规则存不存在」会导致 22 端口一直被丢包，
# 而且从外面看就是「端口不通」，很容易误判成服务没起来。
$enabled = @()
try {
  $enabled = @(Get-NetFirewallRule -Direction Inbound -ErrorAction Stop |
    Where-Object { $_.DisplayName -match "OpenSSH" -or $_.Name -match "OpenSSH" })
  if ($enabled.Count -gt 0) {
    $enabled | Set-NetFirewallRule -Enabled True -Profile Any -Action Allow -ErrorAction SilentlyContinue
    OK ("已把 " + $enabled.Count + " 条 OpenSSH 规则改成 启用 / 所有配置文件 / 允许")
  }
} catch { Warn "改已有规则失败：$($_.Exception.Message)" }

$mine = Get-NetFirewallRule -Name "OpenSSH-Xi-22" -ErrorAction SilentlyContinue
if (-not $mine) {
  try {
    New-NetFirewallRule -Name "OpenSSH-Xi-22" -DisplayName "Xi SSHD 22 (any profile)" `
      -Enabled True -Direction Inbound -Protocol TCP -Action Allow -Profile Any -LocalPort 22 -ErrorAction Stop | Out-Null
    OK "已新增放行规则：入站 TCP 22（所有配置文件）"
  } catch { Warn "新建规则失败：$($_.Exception.Message)" }
} else {
  $mine | Set-NetFirewallRule -Enabled True -Profile Any -Action Allow -ErrorAction SilentlyContinue
  OK "放行规则已存在，已强制 启用 + 所有配置文件"
}

# 现在的网络属于哪个配置文件？Public 的机器上，只勾 Private 的规则等于没开
try {
  foreach ($np in @(Get-NetConnectionProfile -ErrorAction Stop)) {
    Write-Host ("    网络：{0}  →  {1}" -f $np.Name, $np.NetworkCategory) -ForegroundColor DarkGray
    if ($np.NetworkCategory -eq "Public") {
      Warn ("「{0}」被判为公用网络——所以下面要确认 22 真的在监听" -f $np.Name)
    }
  }
} catch {}
try {
  $lis = @(Get-NetTCPConnection -LocalPort 22 -State Listen -ErrorAction Stop)
  if ($lis.Count -gt 0) { OK ("22 端口正在监听：" + (($lis | ForEach-Object { $_.LocalAddress }) -join ", ")) }
  else { Bad "22 端口没有监听——sshd 起来了但没绑上？" }
} catch { Warn "查监听状态失败" }

# 默认 shell 用 PowerShell（cmd 处理引号太痛苦）
try {
  $sshReg = "HKLM:\SOFTWARE\OpenSSH"
  if (-not (Test-Path $sshReg)) { New-Item -Path $sshReg -Force | Out-Null }
  Set-ItemProperty -Path $sshReg -Name DefaultShell -Value "C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe" -Force
  OK "默认 shell = PowerShell"
} catch { Warn "默认 shell 没设上（不影响用）" }

# ── 3. 装公钥 ───────────────────────────────────────────────────────────────
Step 3 "把 Mac 的公钥装进来"
$inAdminGroup = $false
try {
  # 用 SID 而不是组名：中文版 Windows 的组名是「管理员」，写死 "Administrators" 会认不出来
  $admins = Get-LocalGroup -SID "S-1-5-32-544" -ErrorAction Stop
  $inAdminGroup = @(Get-LocalGroupMember -Group $admins -ErrorAction Stop |
    Where-Object { $_.Name -like "*\$env:USERNAME" }).Count -gt 0
} catch { $inAdminGroup = $isAdmin }

if ($inAdminGroup) {
  $akFile = "C:\ProgramData\ssh\administrators_authorized_keys"
  $sshDir = "C:\ProgramData\ssh"
  Write-Host "    你是管理员账号 → 用 $akFile" -ForegroundColor DarkGray
} else {
  $sshDir = Join-Path $env:USERPROFILE ".ssh"
  $akFile = Join-Path $sshDir "authorized_keys"
  Write-Host "    普通账号 → 用 $akFile" -ForegroundColor DarkGray
}
if (-not (Test-Path $sshDir)) { New-Item -ItemType Directory -Force -Path $sshDir | Out-Null }

$existing = ""
if (Test-Path $akFile) { $existing = Get-Content $akFile -Raw -ErrorAction SilentlyContinue }
if ($existing -and $existing -match [regex]::Escape(($PublicKey -split '\s+')[1])) {
  OK "公钥已经在里面了，跳过"
} else {
  $enc = New-Object System.Text.UTF8Encoding($false)
  $cur = ""
  if (Test-Path $akFile) { $cur = (Get-Content $akFile -Raw) }
  if ($cur -and -not $cur.EndsWith("`n")) { $cur += "`r`n" }
  [System.IO.File]::WriteAllText($akFile, $cur + $PublicKey + "`r`n", $enc)
  OK "公钥已写入"
}

# ACL：只有 Administrators + SYSTEM 能动这个文件，否则 sshd 拒绝用它
try {
  if ($inAdminGroup) {
    icacls $akFile /inheritance:r /grant "*S-1-5-32-544:F" /grant "*S-1-5-18:F" | Out-Null
  } else {
    icacls $akFile /inheritance:r /grant "$env:USERNAME:F" /grant "*S-1-5-18:F" | Out-Null
  }
  OK "权限已收紧（这是 sshd 的硬要求）"
} catch { Warn "icacls 失败：$($_.Exception.Message)" }

# 确保 sshd_config 里的 administrators 分支还在（新版默认就有）
$cfgPath = "C:\ProgramData\ssh\sshd_config"
if (Test-Path $cfgPath) {
  $cfgTxt = Get-Content $cfgPath -Raw
  if ($cfgTxt -notmatch "administrators_authorized_keys") {
    Add-Content $cfgPath "`r`nMatch Group administrators`r`n       AuthorizedKeysFile __PROGRAMDATA__/ssh/administrators_authorized_keys`r`n"
    Warn "sshd_config 里补了 administrators 分支，重启 sshd"
    Restart-Service sshd -ErrorAction SilentlyContinue
  } else { OK "sshd_config 已指向 administrators_authorized_keys" }
}

# ── 4. 工作目录 ─────────────────────────────────────────────────────────────
Step 4 "建工作目录"
foreach ($sub in @("", "\inbox", "\outbox", "\scripts", "\blend", "\render", "\logs", "\cache")) {
  $p = "$Root$sub"
  if (-not (Test-Path $p)) { New-Item -ItemType Directory -Force -Path $p | Out-Null }
}
OK "$Root 就绪（inbox / outbox / scripts / blend / render / logs / cache）"

# ── 5. 家底探测 ─────────────────────────────────────────────────────────────
Step 5 "探测家底（显卡 / ComfyUI / Blender / 工具链）"
$report = [ordered]@{}
$report.kind = "world-eye-win-node"
$report.at = (Get-Date).ToString("o")
$report.user = $env:USERNAME
$report.host = $env:COMPUTERNAME
$report.root = $Root
$report.isAdmin = $isAdmin
try { $report.os = (Get-CimInstance Win32_OperatingSystem).Caption } catch { $report.os = "" }
try {
  $report.ips = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop |
    Where-Object { $_.IPAddress -notlike "127.*" } | ForEach-Object { $_.IPAddress })
} catch { $report.ips = @() }
try { $report.freeGB = [math]::Round((Get-PSDrive C).Free / 1GB, 1) } catch { $report.freeGB = $null }

# 显卡
$report.gpu = @()
try {
  $q = "name,memory.total,memory.used,temperature.gpu,utilization.gpu,driver_version"
  $lines = & nvidia-smi --query-gpu=$q --format=csv,noheader,nounits 2>$null
  if ($LASTEXITCODE -eq 0 -and $lines) {
    foreach ($l in @($lines)) {
      $f = $l -split "\s*,\s*"
      $report.gpu += [ordered]@{ name = $f[0]; vramMB = [int]$f[1]; usedMB = [int]$f[2]; tempC = $f[3]; utilPct = $f[4]; driver = $f[5]; vendor = "nvidia" }
    }
  }
} catch {}
if ($report.gpu.Count -eq 0) {
  try {
    foreach ($v in @(Get-CimInstance Win32_VideoController -ErrorAction Stop)) {
      $report.gpu += [ordered]@{ name = $v.Name; vramMB = [int]($v.AdapterRAM / 1MB); usedMB = $null; tempC = $null; utilPct = $null; driver = $v.DriverVersion; vendor = $v.AdapterCompatibility }
    }
  } catch {}
}
if ($report.gpu.Count -gt 0) {
  foreach ($g in $report.gpu) { OK ("显卡：" + $g.name + "  " + $g.vramMB + "MB" + $(if ($g.tempC) { "  " + $g.tempC + "C  " + $g.utilPct + "%" } else { "" })) }
} else { Warn "没识别到显卡（要么没装驱动，要么是纯核显机）" }

# 工具
$report.tools = [ordered]@{}
foreach ($t in @("python", "python3", "git", "node", "ffmpeg", "blender", "winget", "nvidia-smi", "nvcc")) {
  $c = Get-Command $t -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($c) { $report.tools[$t] = $c.Source } else { $report.tools[$t] = $null }
}
try { $report.pythonVersion = (& python --version 2>&1 | Out-String).Trim() } catch {}

# ComfyUI
$comfyHits = @()
$seed = @("$env:USERPROFILE\ComfyUI", "$env:USERPROFILE\Documents\ComfyUI", "C:\ComfyUI",
  "$env:USERPROFILE\Desktop\ComfyUI", "D:\ComfyUI", "E:\ComfyUI", "D:\comfyui", "$env:USERPROFILE\comfyui")
foreach ($p in $seed) { if (Test-Path $p) { $comfyHits += $p } }
# 只在用户目录往下挖 2 层（快），盘根只做浅扫（递归 C:\ 会卡几十秒）
try {
  Get-ChildItem -Path $env:USERPROFILE -Directory -Depth 2 -Filter "ComfyUI*" -ErrorAction SilentlyContinue |
    Select-Object -First 6 | ForEach-Object { if ($comfyHits -notcontains $_.FullName) { $comfyHits += $_.FullName } }
} catch {}
foreach ($drv in @("C:\", "D:\", "E:\")) {
  if (-not (Test-Path $drv)) { continue }
  try {
    Get-ChildItem -Path $drv -Directory -Filter "ComfyUI*" -ErrorAction SilentlyContinue |
      Select-Object -First 4 | ForEach-Object { if ($comfyHits -notcontains $_.FullName) { $comfyHits += $_.FullName } }
  } catch {}
}
$report.comfyDirs = @($comfyHits | Select-Object -Unique)
$report.comfyCheckpoints = @()
foreach ($d in $report.comfyDirs) {
  $ck = Join-Path $d "models\checkpoints"
  if (Test-Path $ck) {
    $report.comfyCheckpoints += @(Get-ChildItem $ck -File -ErrorAction SilentlyContinue |
      Where-Object { $_.Extension -in @(".safetensors", ".ckpt", ".pt") } | Select-Object -First 30 | ForEach-Object { $_.Name })
  }
}
if ($report.comfyDirs.Count -gt 0) { OK ("ComfyUI：" + ($report.comfyDirs -join "; ")) } else { Warn "没找到 ComfyUI（后面我可以远程装）" }
if ($report.comfyCheckpoints.Count -gt 0) { OK ("模型 " + $report.comfyCheckpoints.Count + " 个") }

# Blender
$blenderHits = @()
foreach ($base in @("C:\Program Files\Blender Foundation", "${env:ProgramFiles(x86)}\Blender Foundation")) {
  if ($base -and (Test-Path $base)) {
    $blenderHits += @(Get-ChildItem $base -Directory -ErrorAction SilentlyContinue |
      ForEach-Object { Join-Path $_.FullName "blender.exe" } | Where-Object { Test-Path $_ })
  }
}
if ($report.tools["blender"]) { $blenderHits += $report.tools["blender"] }
$report.blenderExe = @($blenderHits | Select-Object -Unique)
if ($report.blenderExe.Count -gt 0) { OK ("Blender：" + $report.blenderExe[0]) } else { Warn "没找到 Blender（后面我可以远程装）" }

$report.sshd = (Get-Service sshd -ErrorAction SilentlyContinue).Status.ToString()
$report.sshPort = 22

# ── 6. 可选：补工具 ─────────────────────────────────────────────────────────
$need = @()
foreach ($t in @("ffmpeg", "python", "git")) { if (-not $report.tools[$t]) { $need += $t } }
if ($InstallTools -and $need.Count -gt 0) {
  Step 6 "用 winget 补装：$($need -join ', ')"
  if (-not $report.tools["winget"]) {
    Warn "这台没有 winget，跳过了。可以手动装：ffmpeg / python / git"
  } else {
    $ids = @{ ffmpeg = "Gyan.FFmpeg"; python = "Python.Python.3.12"; git = "Git.Git" }
    foreach ($t in $need) {
      Write-Host "    装 $t ..." -ForegroundColor DarkGray
      try {
        winget install --id $ids[$t] --accept-source-agreements --accept-package-agreements --silent -e | Out-Null
        OK "$t 装完（新开的终端才认 PATH）"
        $report.tools[$t] = "winget:" + $ids[$t]
      } catch { Warn "$t 装失败：$($_.Exception.Message)" }
    }
  }
} elseif ($need.Count -gt 0) {
  Step 6 "缺的工具（这次没装，加 -InstallTools 就会装）"
  Write-Host "    $($need -join ', ')" -ForegroundColor Yellow
} else {
  Step 6 "工具链齐全，什么都不缺"
  OK "ffmpeg / python / git 都有"
}

# ── 7. 回报 ─────────────────────────────────────────────────────────────────
Step 7 "回报体检结果"
$json = $report | ConvertTo-Json -Depth 6
$repPath = Join-Path $Root "SETUP-REPORT.json"
[System.IO.File]::WriteAllText($repPath, $json, (New-Object System.Text.UTF8Encoding($false)))
OK "已写入 $repPath"

$pushed = $false
if (-not $NoReport) {
  $body = [System.Text.Encoding]::UTF8.GetBytes($json)
  foreach ($tryHost in @($MacHost, "127.0.0.1")) {
    if ($tryHost -eq "127.0.0.1") { continue }
    try {
      Invoke-RestMethod -Uri "http://${tryHost}:${MacPort}/report" -Method Post -Body $body `
        -ContentType "application/json; charset=utf-8" -TimeoutSec 4 -ErrorAction Stop | Out-Null
      OK "已把结果发给 Mac（${tryHost}:${MacPort}）"
      $pushed = $true
      break
    } catch { Warn "发不到 ${tryHost}:${MacPort} （Mac 上我可能没在等）" }
  }
}

Write-Host ""
Write-Host "==============================================" -ForegroundColor Green
Write-Host "  做完了" -ForegroundColor Green
Write-Host "==============================================" -ForegroundColor Green
Write-Host ""
Write-Host "  SSH 账号  : $env:USERNAME" -ForegroundColor White
Write-Host "  本机地址  : $($report.ips -join ' / ')" -ForegroundColor White
Write-Host "  sshd      : $($report.sshd)  端口 22" -ForegroundColor White
Write-Host "  工作目录  : $Root" -ForegroundColor White
Write-Host ""
Write-Host "  回执（复制这一行发给汐）：" -ForegroundColor Yellow
Write-Host ""
Write-Host ("  WINDOWS_READY user={0} ips={1} gpu={2} sshd={3} pushed={4}" -f `
    $env:USERNAME, ($report.ips -join ","), (($report.gpu | ForEach-Object { $_.name }) -join "|"), $report.sshd, $pushed) -ForegroundColor Cyan
Write-Host ""
Write-Host "  之后就不需要你再操作这台机器了：我这边会自己跑命令、传文件、开渲染。" -ForegroundColor DarkGray
Write-Host "  如果 Mac 的自动回报没成功，把上面那行回执发给汐就行。" -ForegroundColor DarkGray
Write-Host ""
if (-not $pushed) { Write-Host "  （自动回报没通，可能需要那行回执）" -ForegroundColor Yellow }
Write-Host ""
Read-Host "按回车关闭"
