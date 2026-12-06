[CmdletBinding()]
param([int]$Port=18240, [switch]$KeepWindow, [switch]$ContextTest)
$ErrorActionPreference='Stop'
$Host.UI.RawUI.WindowTitle='Qwen4 · RTX 5050 对照测试'
$root=$PSScriptRoot
$kind=if($ContextTest){'context'}else{'compare'}
$log=Join-Path $root ("measurements\$kind-" + (Get-Date -Format 'yyyyMMdd-HHmmss'))
New-Item -ItemType Directory $log -Force | Out-Null
$uri="http://127.0.0.1:$Port"
$summary=Join-Path $log 'summary.json'
$notes=[Collections.Generic.List[object]]::new()
function Start-Local($cfg,[string]$name){
  $params=@{Context=8192;Mtp=0}
  foreach($key in $cfg.Keys){$params[$key]=$cfg[$key]}
  $isBenchmark=$name -notlike 'chat-*'
  if($isBenchmark){$params.ReasoningEffort='Auto';$params.Batch=512;$params.UBatch=256}
  $launch=& (Join-Path $root 'Start-Qwen4.ps1') -GetCommand -Port $Port -NoWebSearch:$isBenchmark @params
  $argLine=($launch.Argv | ForEach-Object { if($_ -match '\s'){ '"'+$_+'"' } else { $_ } }) -join ' '
  Start-Process -FilePath $launch.Exe -ArgumentList $argLine -RedirectStandardOutput (Join-Path $log "$name.stdout.log") -RedirectStandardError (Join-Path $log "$name.stderr.log") -PassThru -WindowStyle Hidden -Environment @{Path=$launch.Path}
}
function Wait-Ready($proc,[string]$name){
  $deadline=[datetime]::UtcNow.AddSeconds(120)
  while([datetime]::UtcNow -lt $deadline){
    if($proc.HasExited){throw "服务退出 ($($proc.ExitCode))；查看 $name.stderr.log"}
    try { if((Invoke-RestMethod "$uri/health" -TimeoutSec 2).status -eq 'ok'){return} } catch {}
    Start-Sleep -Milliseconds 650
  }
  throw "模型启动超时；查看 $name.stderr.log"
}
function Save-Summary($state,$selected){
  @{state=$state;selected=$selected;cases=@($notes.ToArray());url=$uri;directory=$log} | ConvertTo-Json -Depth 9 | Set-Content -LiteralPath $summary -Encoding utf8
}
function Test-Case([string]$name,[hashtable]$cfg){
  Write-Host "`n>>> $name：加载模型并预热…" -ForegroundColor Cyan
  $proc=$null; $gpu=$null; $peak=$null; $results=@(); $failure=$null; $ram=$null
  $sample=Join-Path $log "$name.gpu.csv"
  try {
    $gpu=Start-Process -FilePath 'nvidia-smi.exe' -ArgumentList '--query-gpu=timestamp,memory.used,utilization.gpu --format=csv,noheader,nounits -lms 350' -RedirectStandardOutput $sample -PassThru -WindowStyle Hidden
    $proc=Start-Local $cfg $name
    Wait-Ready $proc $name
    if($ContextTest){
      $results=@(& (Join-Path $root 'Measure-Qwen4Context.ps1') -BaseUrl $uri -Long:($cfg.Context -eq 16384) | ForEach-Object {
        $_ | ConvertTo-Json -Depth 8 -Compress | Add-Content -LiteralPath (Join-Path $log "$name.jsonl") -Encoding utf8
        Write-Host ('  {0}: 实际输入 {1} tokens | 首字 {2:F2} s | 生成 {3:F1} tok/s | 总计 {4:F2} s' -f $_.task,$_.prompt,$_.ttft,$_.decode,$_.seconds)
        $_
      })
    } else {
    & (Join-Path $root 'Measure-Qwen4.ps1') -BaseUrl $uri -Quick | Set-Content -LiteralPath (Join-Path $log "$name.warmup.jsonl") -Encoding utf8
    $results=@(& (Join-Path $root 'Measure-Qwen4.ps1') -BaseUrl $uri | Tee-Object -FilePath (Join-Path $log "$name.jsonl") | ForEach-Object {
      $r=$_|ConvertFrom-Json
      Write-Host ('  {0}: 生成 {1:F1} tok/s | 预填充 {2:F1} tok/s | {3:F2} s | 输出 {4} tokens ({5})' -f $r.task,$r.timings.predicted_per_second,$r.timings.prompt_per_second,$r.totalSec,$r.outputTokens,$r.finish)
      [pscustomobject]@{task=$r.task;seconds=$r.totalSec;prefill=$r.timings.prompt_per_second;decode=$r.timings.predicted_per_second;output=$r.outputTokens;finish=$r.finish;prompt=$r.promptTokens;draft=$r.timings.draft_n;accepted=$r.timings.draft_n_accepted}
    })
    }
    $proc.Refresh(); $ram=[math]::Round($proc.PeakWorkingSet64/1MB)
  } catch { $failure=$_.Exception.Message; Write-Warning "$name：$failure" }
  finally {
    if($proc -and !$proc.HasExited){$proc.Kill();$proc.WaitForExit()}
    if($gpu -and !$gpu.HasExited){$gpu.Kill();$gpu.WaitForExit()}
  }
  if(Test-Path -LiteralPath $sample){$peak=(Import-Csv -LiteralPath $sample -Header Time,MiB,Util | ForEach-Object { $number=0; if([int]::TryParse($_.MiB,[ref]$number)){$number} } | Measure-Object -Maximum).Maximum}
  if($peak){Write-Host "  整卡峰值: $peak MiB（含桌面）"}
  $score=$null
  if(!$failure -and $results.Count -eq 3){
    $score=($results | Where-Object task -ne 'zh-long' | Measure-Object -Property decode -Average).Average
  }
  $entry=[pscustomobject]@{name=$name;args=$cfg;peakMiB=$peak;peakWorkingSetMiB=$ram;score=$score;error=$failure;results=$results}
  $notes.Add($entry)
  Save-Summary 'running' $null
  return $entry
}
$owned=$false; $selected=$null; $active=$null
try {
  Write-Host 'Qwen4 UD-Q3_K_XL · RTX 5050 · 单会话 · Q8 KV' -ForegroundColor Green
  if($ContextTest){Write-Host '8K vs 16K · 同一专家配置与 MTP 1 · 先短问答，后实际约 12K 输入。'}
  else {Write-Host '顺序：当前配置 → 多 3 层专家上显存 → 1 GiB 动态专家缓存 → 较快静态/缓存档开 MTP。'}
  Write-Host '速度为预热后同样的测试请求；保守采用 7450 MiB 整卡峰值作为自动选档上限。'
  Write-Host "日志: $log"
  $exe=(Join-Path $root 'runtime-b13023\llama-server.exe')
  $existing=@(Get-CimInstance Win32_Process -Filter "Name='llama-server.exe'" | Where-Object { $_.ExecutablePath -eq $exe -and $_.CommandLine -match "(?:^|\s)--port\s+$Port(?:\s|$)" })
  if($existing.Count -gt 1){throw '有多个本工作区服务占用测试配置，未关闭任何进程。'}
  if($existing.Count -eq 1){
    Write-Host '暂时停止本工作区的聊天服务（测完恢复）。'
    $old=Get-Process -Id $existing[0].ProcessId; $old.Kill(); $old.WaitForExit()
  } else {
    $probe=[Net.Sockets.TcpClient]::new(); $inUse=$false
    try { try { $probe.Connect('127.0.0.1',$Port); $inUse=$true } catch [Net.Sockets.SocketException] {} } finally { $probe.Dispose() }
    if($inUse){throw "端口 $Port 已被其他服务占用，未关闭它。"}
  }
  $owned=$true
  Save-Summary 'running' $null
  if($ContextTest){
    $base=Test-Case '8K' @{Profile='Static';CpuMoeLayers=35;Mtp=1;Context=8192}
    $larger=Test-Case '16K' @{Profile='Static';CpuMoeLayers=35;Mtp=1;Context=16384}
    $selected=if(!$larger.error -and $larger.results.Count -eq 3 -and $larger.peakMiB -gt 0 -and $larger.peakMiB -le 7450){$larger}else{$base}
    Write-Host "选择 $($selected.name) 恢复聊天；每条请求的首字、生成、显存见上方。" -ForegroundColor Green
  } else {
  $base=Test-Case 'static35' @{Profile='Static';CpuMoeLayers=35}
  $null=Test-Case 'static32' @{Profile='Static';CpuMoeLayers=32}
  $null=Test-Case 'cache1024' @{Profile='Cache';ExpertCacheMiB=1024}
  $valid=@($notes | Where-Object { $_.score -gt 0 -and $_.peakMiB -gt 0 -and $_.peakMiB -le 7450 } | Sort-Object score -Descending)
  $candidate=if($valid.Count){$valid[0]}else{$base}
  if($candidate.score -gt 0){
    $mtp=$candidate.args.Clone(); $mtp.Mtp=1
    $null=Test-Case "$($candidate.name)-mtp1" $mtp
  }
  $selected=$notes | Where-Object { $_.score -gt 0 -and $_.peakMiB -gt 0 -and $_.peakMiB -le 7450 } | Sort-Object score -Descending | Select-Object -First 1
  if(!$selected){$selected=$base}
  Write-Host "`n=== 汇总：中文与代码平均生成速度 ===" -ForegroundColor Green
  $notes | Format-Table name,@{N='tok/s';E={if($_.score){'{0:F1}' -f $_.score}}},peakMiB,peakWorkingSetMiB,error -AutoSize | Out-Host
  }
  $active=Start-Local $selected.args 'chat-restored'
  Wait-Ready $active 'chat-restored'
  Write-Host "已恢复聊天：$($selected.name) · $uri" -ForegroundColor Green
  Save-Summary 'done' $selected.name
} catch {
  Write-Warning $_.Exception.Message
  if($owned){
    try {
      if($active -and !$active.HasExited){$active.Kill();$active.WaitForExit()}
      $fallback=@{Profile='Static';CpuMoeLayers=35}; if($ContextTest){$fallback.Mtp=1}
      $active=Start-Local $fallback 'chat-fallback'
      Wait-Ready $active 'chat-fallback'
      Write-Host "已恢复原聊天配置 · $uri" -ForegroundColor Green
      Save-Summary 'fallback' 'static35'
    } catch { Write-Warning "恢复服务失败：$_"; if($active -and !$active.HasExited){$active.Kill();$active.WaitForExit()}; Save-Summary 'failed' $null }
  } else { Save-Summary 'failed' $null }
} finally {
  if($KeepWindow){$null=Read-Host '按回车退出这个窗口（不关闭已恢复的聊天服务）'}
}
