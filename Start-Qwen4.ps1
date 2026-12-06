[CmdletBinding()]
param(
    [ValidateSet('Baseline','Static','Cache')][string]$Profile = 'Static',
    [ValidateRange(2048,262144)][int]$Context = 32768,
    [ValidateRange(0,40)][int]$CpuMoeLayers = 35,
    [ValidateRange(0,4096)][int]$ExpertCacheMiB = 1024,
    [ValidateRange(0,1)][double]$ExpertCacheCpuShare = 0,
    [ValidateRange(0,2)][int]$Mtp = 1,
    [ValidateRange(1,16)][int]$Threads = 8,
    [ValidateRange(128,4096)][int]$Batch = 1024,
    [ValidateRange(64,2048)][int]$UBatch = 512,
    [ValidateRange(1024,65535)][int]$Port = 18240,
    [string]$ModelDir = 'D:\Downloads',
    [ValidateSet('Auto','Off','Low','High','XHigh')][string]$ReasoningEffort = 'Low',
    [ValidateRange(-1,65536)][int]$ReasoningBudget = 512,
    [switch]$NoWebSearch,
    [switch]$Lan,
    [string]$LanInterface = 'WLAN',
    [switch]$GetCommand
)
$ErrorActionPreference = 'Stop'
$exe = Join-Path $PSScriptRoot 'runtime-b13023\llama-server.exe'
if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw "Missing runtime: $exe" }
$shard1 = Join-Path $ModelDir 'Qwen4-35B-A3B-UD-Q3_K_XL-00001-of-00002.gguf'
$shard2 = Join-Path $ModelDir 'Qwen4-35B-A3B-UD-Q3_K_XL-00002-of-00002.gguf'
function Confirm-Shard([string]$Path, [long]$Size) {
    $file = Get-Item -LiteralPath $Path -ErrorAction SilentlyContinue
    if (-not $file -or $file.Length -ne $Size) { throw "Missing or incomplete GGUF shard: $Path" }
}
Confirm-Shard $shard1 19360743520
Confirm-Shard $shard2 11520258240
$bindAddress='127.0.0.1'
$keyFile=$null
if($Lan){
    $ipConfig=Get-NetIPConfiguration -InterfaceAlias $LanInterface -ErrorAction Stop
    $addresses=@($ipConfig.IPv4Address.IPAddress | Where-Object {$_ -match '^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)'})
    if($addresses.Count -ne 1){throw "Expected one private IPv4 address on $LanInterface. Specify the correct interface with -LanInterface."}
    $bindAddress=$addresses[0]
    $keyFile=Join-Path $env:LOCALAPPDATA 'Qwen4Local\lan-api-key.txt'
    if(!$GetCommand -and !(Test-Path -LiteralPath $keyFile -PathType Leaf)){
        New-Item -ItemType Directory -Path (Split-Path -Parent $keyFile) -Force | Out-Null
        $token=[Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(24))
        Set-Content -LiteralPath $keyFile -Value $token -Encoding ascii -NoNewline
    }
    if(!$GetCommand -and (Get-Content -LiteralPath $keyFile -Raw).Trim() -notmatch '^[0-9A-F]{48}$'){
        throw "LAN key file is empty or invalid: $keyFile"
    }
}
$llamaArgs = @('-m', $shard1, '--alias', 'qwen4-local', '--host', $bindAddress, '--port', $Port,
    '-ngl','all','-ot','per_layer_token_embd=CPU','--load-mode','mmap','--lazy-mode','on',
    '-np','1','-c',$Context,'-fa','on','-ctk','q8_0','-ctv','q8_0','-b',$Batch,'-ub',$UBatch,
    '-t',$Threads,'--cache-ram','0','--no-mmproj')
switch ($Profile) {
    Baseline { $llamaArgs += '-cmoe' }
    Static   { $llamaArgs += @('-ncmoe',$CpuMoeLayers) }
    Cache    { $llamaArgs += @('-cmoe','--moe-cache-mib',$ExpertCacheMiB,'--moe-cache-cpu-share',$ExpertCacheCpuShare.ToString([cultureinfo]::InvariantCulture)) }
}
if ($Mtp) { $llamaArgs += @('--spec-type','draft-mtp','--spec-draft-n-max',$Mtp) }
if ($ReasoningEffort -eq 'Off') {
    $llamaArgs += @('--reasoning','off','--reasoning-budget',0)
} elseif ($ReasoningEffort -ne 'Auto') {
    $llamaArgs += @('--reasoning','on','--reasoning-effort',$ReasoningEffort.ToLowerInvariant(),
        '--reasoning-budget',$ReasoningBudget,'--reasoning-format','auto')
}
if (!$NoWebSearch) {
    $mcp=Join-Path $PSScriptRoot 'qwen-web-mcp.json'
    $webServer=(Get-Content -LiteralPath $mcp -Raw | ConvertFrom-Json).mcpServers.web
    if (!(Test-Path -LiteralPath $webServer.command -PathType Leaf) -or !(Test-Path -LiteralPath $webServer.args[-1] -PathType Leaf)) {
        throw 'Web MCP files are missing. Run with -NoWebSearch to start without tools.'
    }
    $llamaArgs += @('--mcp-servers-config',$mcp,'--ui-agent')
}
if($Lan){$llamaArgs += @('--api-key-file',$keyFile,'--cors-origins','localhost')}
$cuda = 'C:\Program Files\NVIDIA GPU Computing Toolkit\CUDA\v13.3\bin'
$cudaDirs = @((Join-Path $cuda 'x64'),$cuda) | Where-Object { Test-Path -LiteralPath $_ -PathType Container }
$runtimePath = (@($cudaDirs) + $env:Path) -join ';'
if($GetCommand){ return @{Exe=$exe; Argv=$llamaArgs; Path=$runtimePath} }
$thinking=if ($ReasoningEffort -in 'Off','Auto') {$ReasoningEffort.ToLowerInvariant()} else {"$ReasoningEffort ($ReasoningBudget tokens; -1 = no separate cap)"}
Write-Host "Qwen4 $Profile | $Context context | http://${bindAddress}:$Port | MTP=$Mtp | thinking=$thinking"
if($Lan){Write-Host "LAN API key file: $keyFile (keep the key private)"}
$priorPath=$env:Path
try {
    $env:Path=$runtimePath
    & $exe @llamaArgs
    if ($LASTEXITCODE -ne 0) { throw "llama-server stopped with exit code $LASTEXITCODE" }
} finally { $env:Path=$priorPath }
