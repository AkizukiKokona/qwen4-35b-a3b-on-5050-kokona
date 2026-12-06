[CmdletBinding()]
param(
    [ValidateRange(1024,65535)][int]$Port = 18240,
    [switch]$NoWebSearch,
    [switch]$NoChineseUI,
    [switch]$Lan,
    [string]$LanInterface = 'WLAN',
    [string]$Runtime = 'runtime-b13023-zen4-pr33682\llama-server.exe'
)
$ErrorActionPreference = 'Stop'
$exe = if ([IO.Path]::IsPathRooted($Runtime)) { $Runtime } else { Join-Path $PSScriptRoot $Runtime }
if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw "Missing runtime: $exe" }

$presetPath = Join-Path $PSScriptRoot 'qwen4-presets.ini'
if (-not (Test-Path -LiteralPath $presetPath -PathType Leaf)) { throw "Missing preset file: $presetPath" }

$bindAddress = '127.0.0.1'
$keyFile = $null
if ($Lan) {
    $ipConfig = Get-NetIPConfiguration -InterfaceAlias $LanInterface -ErrorAction Stop
    $addresses = @($ipConfig.IPv4Address.IPAddress | Where-Object { $_ -match '^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)' })
    if ($addresses.Count -ne 1) { throw "Expected one private IPv4 address on $LanInterface. Specify the correct interface with -LanInterface." }
    $bindAddress = $addresses[0]
    $keyFile = Join-Path $env:LOCALAPPDATA 'Qwen4Local\lan-api-key.txt'
    if (!(Test-Path -LiteralPath $keyFile -PathType Leaf)) {
        New-Item -ItemType Directory -Path (Split-Path -Parent $keyFile) -Force | Out-Null
        $token = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(24))
        Set-Content -LiteralPath $keyFile -Value $token -Encoding ascii -NoNewline
    }
    if ((Get-Content -LiteralPath $keyFile -Raw).Trim() -notmatch '^[0-9A-F]{48}$') {
        throw "LAN key file is empty or invalid: $keyFile"
    }
}

$llamaArgs = @(
    '--models-preset', $presetPath,
    '--models-max', '1',
    '--host', $bindAddress,
    '--port', $Port
)

if (!$NoChineseUI) {
    $uiPath = Join-Path $PSScriptRoot 'webui-zh'
    if (Test-Path -LiteralPath (Join-Path $uiPath 'index.html') -PathType Leaf) {
        $llamaArgs += @('--path', $uiPath)
    }
}

if (!$NoWebSearch) {
    $mcp = Join-Path $PSScriptRoot 'qwen-web-mcp.json'
    $webServer = (Get-Content -LiteralPath $mcp -Raw | ConvertFrom-Json).mcpServers.web
    if (!(Test-Path -LiteralPath $webServer.command -PathType Leaf) -or !(Test-Path -LiteralPath $webServer.args[-1] -PathType Leaf)) {
        throw 'Web MCP files are missing. Run with -NoWebSearch to start without tools.'
    }
    $llamaArgs += @('--mcp-servers-config', $mcp, '--ui-agent')
}

if ($Lan) { $llamaArgs += @('--api-key-file', $keyFile, '--cors-origins', 'localhost') }

$cuda = 'C:\Program Files\NVIDIA GPU Computing Toolkit\CUDA\v13.3\bin'
$cudaDirs = @((Join-Path $cuda 'x64'), $cuda) | Where-Object { Test-Path -LiteralPath $_ -PathType Container }
$runtimePath = (@($cudaDirs) + $env:Path) -join ';'

Write-Host "Kokona-Qwen4 Router | http://${bindAddress}:$Port | presets=$presetPath | max=1"
if ($Lan) { Write-Host "LAN API key file: $keyFile (keep the key private)" }

$priorPath = $env:Path
try {
    $env:Path = $runtimePath
    & $exe @llamaArgs
    if ($LASTEXITCODE -ne 0) { throw "llama-server stopped with exit code $LASTEXITCODE" }
} finally {
    $env:Path = $priorPath
}
