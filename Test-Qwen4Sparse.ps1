param([switch]$KeepWindow,[switch]$AllowColdStart,[switch]$NoRestore)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$dir = Join-Path $root ('measurements\sparse-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
New-Item -ItemType Directory -Path $dir -Force | Out-Null
$summary = Join-Path $dir 'summary.json'
$entries = [Collections.Generic.List[object]]::new()
$prodExe = Join-Path $root 'runtime-b13023\llama-server.exe'
$testExe = Join-Path $root 'runtime-b13023-pr33682\llama-server.exe'
if (-not (Test-Path -LiteralPath $testExe -PathType Leaf)) { throw "Missing test runtime: $testExe" }

$port = 18240
$testPort = 18241
$testUrl = "http://127.0.0.1:$testPort"
$original = $null
$originalArgs = $null
$restored = $null
$restoredPid = $null
$finalContext = $null
$chURL = $null
$errorText = $null
$runningContext = $null
$verify = [ordered]@{
  healthOk = $false
  propsAliasOk = $false
  propsContextOk = $false
  toolsWebSearchOk = $false
  toolsWebFetchOk = $false
}
$rt = (& (Join-Path $root 'Start-Qwen4.ps1') -GetCommand -NoWebSearch).Path

function Save($state) {
  $payload = [ordered]@{
    state = $state
    error = $errorText
    originalContext = $runningContext
    restoredContext = $finalContext
    url = $chURL
    pid = $restoredPid
    verify = $verify
    cases = $entries.ToArray()
  }
  $tmp = "$summary.tmp"
  $payload | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $tmp -Encoding utf8
  [IO.File]::Move($tmp, $summary, $true)
}

function Start-Server([string]$exePath, [string]$argLine, [string]$label) {
  Start-Process $exePath -ArgumentList $argLine -WindowStyle Hidden -PassThru -Environment @{Path = $rt} `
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

function Verify-Restored($url) {
  $secret = Join-Path $env:LOCALAPPDATA 'Qwen4Local\lan-api-key.txt'
  $headers = @{}
  if (Test-Path -LiteralPath $secret -PathType Leaf) {
    $headers = @{ Authorization = ('Bearer ' + (Get-Content -LiteralPath $secret -Raw).Trim()) }
  }
  $h = Invoke-RestMethod "$url/health" -TimeoutSec 5
  $verify.healthOk = ($h.status -eq 'ok')
  $props = Invoke-RestMethod "$url/props" -Headers $headers -TimeoutSec 5
  $verify.propsAliasOk = ($props.model_alias -eq 'qwen4-local')
  $verify.propsContextOk = ($props.default_generation_settings.n_ctx -eq 32768)
  $toolsResp = Invoke-RestMethod "$url/tools" -Headers $headers -TimeoutSec 5
  $toolNames = @()
  if ($toolsResp -is [array]) {
    $toolNames = @($toolsResp | ForEach-Object { if ($_.name) { $_.name } elseif ($_.function.name) { $_.function.name } })
  } elseif ($toolsResp.tools) {
    $toolNames = @($toolsResp.tools | ForEach-Object { if ($_.name) { $_.name } elseif ($_.function.name) { $_.function.name } })
  }
  $verify.toolsWebSearchOk = ($toolNames -contains 'web_search')
  $verify.toolsWebFetchOk = ($toolNames -contains 'web_fetch')
}

function Run-Case($name, [int]$mtp) {
  Write-Host "`n>>> $name | 窗口 131072 · batch 1024/512 · ncmoe 38 · MTP $mtp" -ForegroundColor Cyan
  $case = [ordered]@{
    name = $name
    context = 131072
    batch = 1024
    ubatch = 512
    cpuMoeLayers = 38
    mtp = $mtp
    peakMiB = $null
    error = $null
    results = [Collections.Generic.List[object]]::new()
  }
  $sample = Join-Path $dir "$name.gpu.csv"
  $p = $null
  $gpu = $null
  try {
    $launch = & (Join-Path $root 'Start-Qwen4.ps1') -GetCommand -NoWebSearch -ReasoningEffort Auto `
      -Port $testPort -Context 131072 -Batch 1024 -UBatch 512 -Profile Static -CpuMoeLayers 38 -Mtp $mtp
    $line = ($launch.Argv | ForEach-Object { if ($_ -match '\s') { '"' + $_ + '"' } else { $_ } }) -join ' '
    $gpu = Start-Process nvidia-smi.exe -ArgumentList '--query-gpu=timestamp,memory.used,utilization.gpu,temperature.gpu --format=csv,noheader,nounits -lms 500' `
      -RedirectStandardOutput $sample -PassThru -WindowStyle Hidden
    $p = Start-Server $testExe $line $name
    Wait-Server $p $testUrl
    $actual = (Invoke-RestMethod "$testUrl/props" -TimeoutSec 3).default_generation_settings.n_ctx
    if ($actual -ne 131072) { throw "实际窗口 $actual，不是 131072" }
    $errPath = Join-Path $dir "$name.err.log"
    $measureScript = Join-Path $root 'Measure-Qwen4Context.ps1'
    $measureJob = Start-Job -ScriptBlock {
      param($scriptPath, $url)
      & $scriptPath -BaseUrl $url -LongTokens @(98304) -OnlyLong -TimeoutSeconds 650
    } -ArgumentList $measureScript, $testUrl
    $lastProgress = ''
    try {
      while ($measureJob.State -eq 'Running') {
        if (Test-Path -LiteralPath $errPath) {
          $hits = Select-String -LiteralPath $errPath -Pattern 'prompt processing, n_tokens =\s*(\d+),\s*progress =\s*([0-9.]+),\s*t =\s*([0-9.]+)\s*s\s*/\s*([0-9.]+)' -ErrorAction SilentlyContinue
          if ($hits) {
            $m = $hits[-1].Matches[0]
            $pct = [math]::Round([double]$m.Groups[2].Value * 100, 1)
            $line = "  [进度] 预填充 $pct% | $($m.Groups[1].Value) tokens | $($m.Groups[3].Value)s | $($m.Groups[4].Value) tok/s"
            if ($line -ne $lastProgress) {
              Write-Host "`r$line   " -NoNewline
              $lastProgress = $line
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
          Write-Host ('  输入 {0} tokens | 首字 {1:F2} s | 预填充 {2:F1} tok/s | 生成 {3:F1} tok/s | 草稿 {4}/{5} | 标签 {6}' -f $r.prompt, $r.ttft, $r.prefill, $r.decode, $r.accepted, $r.draft, $r.needleHits)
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
  Write-Host 'Qwen4 128K · PR #33682 (Q8 CUDA 稀疏解码) · MTP 1 vs MTP 2 对比' -ForegroundColor Green
  Write-Host "结果目录：$dir"
  $taken = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() | Where-Object Port -eq $testPort
  if ($taken) { throw "测试端口 $testPort 已占用" }

  $allLlama = @(Get-CimInstance Win32_Process -Filter "Name='llama-server.exe'")
  if ($AllowColdStart -and $allLlama.Count -eq 0) {
    Write-Host '当前无运行中的 Qwen4 服务，按冷启动模式直接开始测试。'
    $runningContext = 32768
    $chURL = 'http://192.168.124.9:18240'
    $original = $false
    Save 'running'
  } else {
    $m = @($allLlama | Where-Object {
      $_.ExecutablePath -eq $prodExe -and $_.CommandLine -match '(?:^|\s)--port\s+18240(?:\s|$)' -and $_.CommandLine -match '(?:^|\s)--alias\s+qwen4-local(?:\s|$)'
    })
    if ($m.Count -eq 0) {
      $wlanIp = (Get-NetIPConfiguration -InterfaceAlias 'WLAN' -ErrorAction SilentlyContinue).IPv4Address.IPAddress | Where-Object { $_ -match '^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)' } | Select-Object -First 1
      if ($wlanIp) {
        $listener = @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Where-Object LocalAddress -eq $wlanIp)
        $proc = if ($listener.Count -eq 1) { Get-Process -Id $listener[0].OwningProcess -ErrorAction SilentlyContinue }
        if ($proc -and $proc.ProcessName -eq 'llama-server') {
          $secret = Join-Path $env:LOCALAPPDATA 'Qwen4Local\lan-api-key.txt'
          $headers = @{ Authorization = ('Bearer ' + (Get-Content -LiteralPath $secret -Raw).Trim()) }
          $props = Invoke-RestMethod "http://${wlanIp}:$port/props" -Headers $headers -TimeoutSec 3
          if ($props.model_alias -eq 'qwen4-local' -and $props.build_info -eq 'b13023-7258196bf' -and $props.default_generation_settings.n_ctx -eq 32768) {
            $launch = & (Join-Path $root 'Start-Qwen4.ps1') -GetCommand -Lan
            $knownArgs = ($launch.Argv | ForEach-Object { if ($_ -match '\s') { '"' + $_ + '"' } else { $_ } }) -join ' '
            $m = @([pscustomobject]@{ ProcessId = $proc.Id; CommandLine = ('"' + $prodExe + '" ' + $knownArgs); VerifiedByApi = $true })
          }
        }
      }
    }
    if ($m.Count -ne 1) { throw '未找到唯一的现行 Qwen4 服务，未改动任何服务。' }

    $bind = [regex]::Match($m[0].CommandLine, '--host\s+(\S+)').Groups[1].Value
    $runningContext = [int][regex]::Match($m[0].CommandLine, '(?:^|\s)-c\s+(\d+)').Groups[1].Value
    if (!$bind -or !$runningContext) { throw '无法安全备份原启动参数' }
    $chURL = "http://${bind}:$port"
    $originalArgs = ($m[0].CommandLine -replace '^(?:"[^"]+"|\S+)\s+', '')
    $old = Get-Process -Id $m[0].ProcessId
    if ($old.Path -ne $prodExe -and (!$m[0].VerifiedByApi -or $old.ProcessName -ne 'llama-server')) { throw '进程已变更，停止测试。' }

    Write-Host '暂时停止现行 32K LAN 服务，测试后恢复原访问地址与授权。'
    $old.Kill()
    $old.WaitForExit()
    $original = $true
    Save 'running'
  }

  $null = Run-Case '128k-pr33682-mtp1' 1
  $null = Run-Case '128k-pr33682-mtp2' 2

  if ($NoRestore -or !$original) {
    Write-Host "`n两项 128K 测试已完成（跳过脚本内恢复，将由外部守护恢复 32K 服务）。" -ForegroundColor Green
    Save 'done'
  } else {
    $finalContext = $runningContext
    $restored = Start-Server $prodExe $originalArgs 'chat-restored'
    Wait-Server $restored $chURL
    $restoredPid = $restored.Id
    Verify-Restored $chURL

    Write-Host "`n聊天已恢复：$chURL | 上下文 $finalContext | PID $restoredPid" -ForegroundColor Green
    Write-Host ("核验：health={0} propsAlias={1} propsCtx={2} web_search={3} web_fetch={4}" -f $verify.healthOk, $verify.propsAliasOk, $verify.propsContextOk, $verify.toolsWebSearchOk, $verify.toolsWebFetchOk)
    Save 'done'
  }
} catch {
  $errorText = $_.Exception.Message
  Write-Warning $errorText
  if ($original) {
    try {
      if ($restored -and !$restored.HasExited) { $restored.Kill(); $restored.WaitForExit() }
      $restored = Start-Server $prodExe $originalArgs 'chat-fallback'
      Wait-Server $restored $chURL
      $restoredPid = $restored.Id
      $finalContext = $runningContext
      try { Verify-Restored $chURL } catch {}
      Save 'fallback'
    } catch {
      $errorText += "；恢复失败：$($_.Exception.Message)"
      Write-Warning $errorText
      Save 'failed'
    }
  } else {
    Save 'failed'
  }
} finally {
  if ($KeepWindow) { $null = Read-Host '按回车仅关闭测试窗口，不退出聊天服务' }
}
