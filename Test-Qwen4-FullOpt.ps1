param([switch]$KeepWindow,[switch]$Only32KLong)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$dir = Join-Path $root ('measurements\fullopt-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
New-Item -ItemType Directory -Path $dir -Force | Out-Null
$summary = Join-Path $dir 'summary.json'
$entries = [Collections.Generic.List[object]]::new()
$testExe = Join-Path $root 'runtime-b13023-pr33682\llama-server.exe'
if (-not (Test-Path -LiteralPath $testExe -PathType Leaf)) { throw "Missing test runtime: $testExe" }

$testPort = 18241
$testUrl = "http://127.0.0.1:$testPort"
$errorText = $null
$rt = (& (Join-Path $root 'Start-Qwen4.ps1') -GetCommand -NoWebSearch).Path

function Save($state) {
  $payload = [ordered]@{
    state = $state
    error = $errorText
    cases = $entries.ToArray()
  }
  $tmp = "$summary.tmp"
  $payload | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $tmp -Encoding utf8
  [IO.File]::Move($tmp, $summary, $true)
}

function Start-Server([string]$argLine, [string]$label) {
  Start-Process $testExe -ArgumentList $argLine -WindowStyle Hidden -PassThru -Environment @{Path = $rt} `
    -RedirectStandardOutput (Join-Path $dir "$label.out.log") `
    -RedirectStandardError (Join-Path $dir "$label.err.log")
}

function Wait-Server($p, $url) {
  $d = [DateTime]::UtcNow.AddSeconds(140)
  while ([DateTime]::UtcNow -lt $d) {
    if ($p.HasExited) { throw "服务退出：$($p.ExitCode)" }
    try {
      if ((Invoke-RestMethod "$url/health" -TimeoutSec 2).status -eq 'ok') { return }
    } catch {}
    Start-Sleep -Milliseconds 600
  }
  throw '启动超时'
}

function Get-Peak($path) {
  if (Test-Path -LiteralPath $path) {
    (Import-Csv -LiteralPath $path -Header Timestamp,MiB,Util,Temp | ForEach-Object {
      $n = 0
      if ([int]::TryParse($_.MiB, [ref]$n)) { $n }
    } | Measure-Object -Maximum).Maximum
  }
}

function Run-FullOptCase($name, [int]$context, [int]$cpuMoeLayers, [int[]]$longTokens, [switch]$onlyLong, [int]$timeoutSec) {
  Write-Host "`n>>> $name | 窗口 $context · batch 1024/512 · ncmoe $cpuMoeLayers · MTP 2" -ForegroundColor Cyan
  $case = [ordered]@{
    name = $name
    context = $context
    batch = 1024
    ubatch = 512
    cpuMoeLayers = $cpuMoeLayers
    mtp = 2
    peakMiB = $null
    error = $null
    results = [Collections.Generic.List[object]]::new()
  }
  $sample = Join-Path $dir "$name.gpu.csv"
  $errPath = Join-Path $dir "$name.err.log"
  $p = $null
  $gpu = $null
  try {
    $launch = & (Join-Path $root 'Start-Qwen4.ps1') -GetCommand -NoWebSearch -ReasoningEffort Auto `
      -Port $testPort -Context $context -Batch 1024 -UBatch 512 -Profile Static -CpuMoeLayers $cpuMoeLayers -Mtp 2
    $line = ($launch.Argv | ForEach-Object { if ($_ -match '\s') { '"' + $_ + '"' } else { $_ } }) -join ' '
    $gpu = Start-Process nvidia-smi.exe -ArgumentList '--query-gpu=timestamp,memory.used,utilization.gpu,temperature.gpu --format=csv,noheader,nounits -lms 500' `
      -RedirectStandardOutput $sample -PassThru -WindowStyle Hidden
    $p = Start-Server $line $name
    Wait-Server $p $testUrl
    $actual = (Invoke-RestMethod "$testUrl/props" -TimeoutSec 3).default_generation_settings.n_ctx
    if ($actual -ne $context) { throw "实际窗口 $actual，不是 $context" }

    $measureScript = Join-Path $root 'Measure-Qwen4Context.ps1'
    $measureJob = Start-Job -ScriptBlock {
      param($scriptPath, $url, $toks, $oLong, $tSec)
      if ($toks -and $toks.Count -gt 0) {
        & $scriptPath -BaseUrl $url -LongTokens $toks -OnlyLong:$oLong -TimeoutSeconds $tSec
      } else {
        & $scriptPath -BaseUrl $url -TimeoutSeconds $tSec
      }
    } -ArgumentList $measureScript, $testUrl, $longTokens, ([bool]$onlyLong), $timeoutSec

    $lastProgress = ''
    try {
      while ($measureJob.State -eq 'Running') {
        if (Test-Path -LiteralPath $errPath) {
          $hits = Select-String -LiteralPath $errPath -Pattern 'prompt processing, n_tokens =\s*(\d+),\s*progress =\s*([0-9.]+),\s*t =\s*([0-9.]+)\s*s\s*/\s*([0-9.]+)' -ErrorAction SilentlyContinue
          if ($hits) {
            $m = $hits[-1].Matches[0]
            $pct = [math]::Round([double]$m.Groups[2].Value * 100, 1)
            $lineTxt = "  [进度] 预填充 $pct% | $($m.Groups[1].Value) tokens | $($m.Groups[3].Value)s | $($m.Groups[4].Value) tok/s"
            if ($lineTxt -ne $lastProgress) {
              Write-Host "`r$lineTxt   " -NoNewline
              $lastProgress = $lineTxt
            }
          }
        }
        Start-Sleep -Seconds 2
      }
      if ($lastProgress) { Write-Host '' }
      $jobResults = Receive-Job $measureJob -Wait -AutoRemoveJob -ErrorAction Stop
      foreach ($r in @($jobResults)) {
        if ($r -and $null -ne $r.decode) {
          $case.results.Add($r)
          $r | ConvertTo-Json -Depth 6 -Compress | Add-Content -LiteralPath (Join-Path $dir "$name.jsonl") -Encoding utf8
          Write-Host ('  [{0}] 输入 {1} tokens | 首字 {2:F2} s | 预填充 {3:F1} tok/s | 生成 {4:F1} tok/s | 草稿 {5}/{6} | 标签 {7}' -f $r.task, $r.prompt, $r.ttft, $r.prefill, $r.decode, $r.accepted, $r.draft, $r.needleHits)
        }
      }
    } finally {
      if ($measureJob -and $measureJob.State -eq 'Running') { Stop-Job $measureJob -ErrorAction SilentlyContinue; Remove-Job $measureJob -Force -ErrorAction SilentlyContinue }
    }
  } catch {
    $case.error = $_.Exception.Message
    Write-Warning $case.error
  } finally {
    if ($p -and !$p.HasExited) { $p.Kill(); $p.WaitForExit() }
    if ($gpu -and !$gpu.HasExited) { $gpu.Kill(); $gpu.WaitForExit() }
  }
  $case.peakMiB = Get-Peak $sample
  Write-Host "  整卡峰值：$($case.peakMiB) MiB（含桌面）"
  $entries.Add([pscustomobject]$case)
  Save 'running'
  return [pscustomobject]$case
}

try {
  Write-Host 'Qwen4 全优化对照测试 · PR #33682 + MTP 2 · 短上下文(32K) + 64K(约48K实填)' -ForegroundColor Green
  Write-Host "结果目录：$dir"
  $taken = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() | Where-Object Port -eq $testPort
  if ($taken) { throw "测试端口 $testPort 已占用" }

  Save 'running'
  if ($Only32KLong) {
    $null = Run-FullOptCase '32k-pr33682-mtp2' 32768 35 @(24576) -onlyLong -timeoutSec 300
  } else {
    $null = Run-FullOptCase 'short-32k-pr33682-mtp2' 32768 35 @() -timeoutSec 120
    $null = Run-FullOptCase '64k-pr33682-mtp2' 65536 35 @(49152) -onlyLong -timeoutSec 600
  }
  Save 'done'
} catch {
  $errorText = $_.Exception.Message
  Write-Warning $errorText
  Save 'failed'
} finally {
  if ($KeepWindow) { $null = Read-Host '按回车仅关闭测试窗口，不退出聊天服务' }
}
