# we-screen-build.ps1 -- compile we-screen.cs into we-screen.exe with the .NET Framework compiler.
# Verified 2026-11-26 on Win11 (RTX 4090 box): target:winexe, 10,752 bytes out.
# /target:winexe matters: a console subsystem exe flashes a black window on every remote call.
# Run it on the Windows box from this folder: powershell -ExecutionPolicy Bypass -File we-screen-build.ps1

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$src = Join-Path $here 'we-screen.cs'
$out = Join-Path $here 'we-screen.exe'

if (-not (Test-Path $src)) { throw "missing $src" }

$csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) { $csc = 'C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe' }
if (-not (Test-Path $csc)) { throw 'csc.exe not found (.NET Framework 4.x missing?)' }

& $csc /nologo /target:winexe /optimize+ "/out:$out" /r:System.Drawing.dll /r:System.Windows.Forms.dll $src
if ($LASTEXITCODE -ne 0) { throw "csc failed: $LASTEXITCODE" }

$f = Get-Item $out
Write-Output ("built " + $f.FullName + " (" + $f.Length + " bytes)")
