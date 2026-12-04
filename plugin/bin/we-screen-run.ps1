# we-screen-run.ps1 -- run we-screen.exe in the interactive desktop session.
#
# Why (measured 2026-11-26 10:4x):
#   Driving Windows over SSH puts us in session 0, which has no desktop.
#   Running we-screen.exe info there returns session:0, interactive:false,
#   vw:1024, vh:768, and "shot" throws Win32Exception (invalid handle).
#   Launching through schtasks /it lands in console session 1, which is the
#   real desktop: session:1, interactive:true, vw:2560, vh:1600, and a
#   1280-wide JPEG took 122 ms / 119 KB.
#
# Usage (-Args are passed through to the exe as-is):
#   powershell -ExecutionPolicy Bypass -File we-screen-run.ps1 info
#   powershell -ExecutionPolicy Bypass -File we-screen-run.ps1 shot 1280 D:\world-eye\bin\a.jpg
#
# Exit 0 = ran (stdout is the exe's JSON line). Exit 1 = timeout / no output.

param([Parameter(ValueFromRemainingArguments = $true)][string[]]$Args)

$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$exe = Join-Path $here 'we-screen.exe'
if (-not (Test-Path $exe)) { Write-Error "missing $exe"; exit 1 }

$id = [Guid]::NewGuid().ToString('n').Substring(0, 10)
$tmp = $env:TEMP
$outFile = Join-Path $tmp "we-screen-$id.out"
$cmdFile = Join-Path $tmp "we-screen-$id.cmd"
$taskName = "WeScreenRun-$id"

$quoted = @()
foreach ($a in $Args) { $quoted += ('"' + ($a -replace '"', '\"') + '"') }
$argLine = $quoted -join ' '

$lines = @(
  '@echo off',
  ('"' + $exe + '" ' + $argLine + ' > "' + $outFile + '" 2>&1')
)
Set-Content -Path $cmdFile -Value $lines -Encoding ASCII

schtasks /create /tn $taskName /tr ('"' + $cmdFile + '"') /sc once /st 23:58 /it /f | Out-Null
schtasks /run /tn $taskName | Out-Null

$text = $null
for ($i = 0; $i -lt 60; $i++) {
  Start-Sleep -Milliseconds 150
  if (Test-Path $outFile) {
    Start-Sleep -Milliseconds 120
    try { $text = Get-Content -Path $outFile -Raw -ErrorAction Stop } catch { $text = $null }
    if ($text) { break }
  }
}

schtasks /delete /tn $taskName /f 2>&1 | Out-Null
Remove-Item $cmdFile -ErrorAction SilentlyContinue
Remove-Item $outFile -ErrorAction SilentlyContinue

if (-not $text) { Write-Error 'we-screen-run: no output (session not interactive?)'; exit 1 }
Write-Output $text.Trim()
exit 0
