# LanStock 一键启动（Windows / PowerShell）
# 首次运行会自动安装依赖并构建；之后直接启动。
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

if (-not (Test-Path 'node_modules')) {
  Write-Host '首次启动：正在安装依赖…'
  pnpm install
}
if (-not (Test-Path 'dist/index.html') -or -not (Test-Path 'dist-server/index.js')) {
  Write-Host '正在构建前端与服务端…'
  pnpm run build
}
# 端口优先级：当前进程环境变量 > .env 中的 PORT > 8787（与 node 服务端一致）
$displayPort = $env:PORT
if (-not $displayPort -and (Test-Path '.env')) {
  $portLine = Select-String -Path '.env' -Pattern '^\s*PORT\s*=\s*(.+?)\s*$' | Select-Object -First 1
  if ($portLine) { $displayPort = $portLine.Matches[0].Groups[1].Value.Trim().Trim('"').Trim("'") }
}
if (-not $displayPort) { $displayPort = '8787' }

Write-Host ''
Write-Host 'LanStock 正在启动' -ForegroundColor Green
Write-Host ("  本机访问：http://localhost:{0}" -f $displayPort)
Write-Host '  按 Ctrl+C 停止服务。'
Write-Host ''
node dist-server/index.js
