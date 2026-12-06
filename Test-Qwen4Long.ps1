param([switch]$KeepWindow,[switch]$Extended)
$ErrorActionPreference='Stop'
$root=$PSScriptRoot
$dir=Join-Path $root ('measurements\long-'+(Get-Date -Format yyyyMMdd-HHmmss))
New-Item -ItemType Directory -Path $dir -Force | Out-Null
$summary=Join-Path $dir 'summary.json'
$entries=[Collections.Generic.List[object]]::new()
$exe=Join-Path $root 'runtime-b13023\llama-server.exe'
$baseCfg=@{Profile='Static';CpuMoeLayers=35;Mtp=1}
$port=18240;$testPort=18241;$testUrl="http://127.0.0.1:$testPort"
$original=$null;$originalArgs=$null;$restored=$null;$restoredPid=$null;$finalContext=$null;$chURL=$null;$errorText=$null;$runningContext=$null
$rt=(& (Join-Path $root 'Start-Qwen4.ps1') -GetCommand -NoWebSearch).Path
function Save($state){
  $payload=@{state=$state;error=$errorText;originalContext=$runningContext;restoredContext=$finalContext;url=$chURL;pid=$restoredPid;cases=$entries.ToArray()}
  $tmp="$summary.tmp"
  $payload | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $tmp -Encoding utf8
  [IO.File]::Move($tmp,$summary,$true)
}
function Start-Server([string]$argLine,[string]$label){
  Start-Process $exe -ArgumentList $argLine -WindowStyle Hidden -PassThru -Environment @{Path=$rt} -RedirectStandardOutput (Join-Path $dir "$label.out.log") -RedirectStandardError (Join-Path $dir "$label.err.log")
}
function Wait-Server($p,$url){
  $d=[DateTime]::UtcNow.AddSeconds(140)
  while([DateTime]::UtcNow -lt $d){
    if($p.HasExited){throw "服务退出：$($p.ExitCode)"}
    try { if((Invoke-RestMethod "$url/health" -TimeoutSec 2).status -eq 'ok'){return} } catch {}
    Start-Sleep -Milliseconds 600
  }
  throw '启动超时'
}
function Get-Peak($path){
  if(Test-Path -LiteralPath $path){ (Import-Csv -LiteralPath $path -Header Timestamp,MiB,Util | ForEach-Object { $n=0;if([int]::TryParse($_.MiB,[ref]$n)){$n} } | Measure-Object -Maximum).Maximum }
}
function Run-Case($name,$context,$batch,$ubatch,[int[]]$inputTokens,[switch]$Short){
  Write-Host "`n>>> $name | 窗口 $context · batch $batch/$ubatch" -ForegroundColor Cyan
  $case=[ordered]@{name=$name;context=$context;batch=$batch;ubatch=$ubatch;peakMiB=$null;error=$null;results=[Collections.Generic.List[object]]::new()}
  $sample=Join-Path $dir "$name.gpu.csv";$p=$null;$gpu=$null
  try {
    $launch=& (Join-Path $root 'Start-Qwen4.ps1') -GetCommand -NoWebSearch -ReasoningEffort Auto -Port $testPort -Context $context -Batch $batch -UBatch $ubatch @baseCfg
    $line=($launch.Argv|ForEach-Object {if($_ -match '\s'){'"'+$_+'"'}else{$_}}) -join ' '
    $gpu=Start-Process nvidia-smi.exe -ArgumentList '--query-gpu=timestamp,memory.used,utilization.gpu --format=csv,noheader,nounits -lms 500' -RedirectStandardOutput $sample -PassThru -WindowStyle Hidden
    $p=Start-Server $line $name
    Wait-Server $p $testUrl
    $actual=(Invoke-RestMethod "$testUrl/props" -TimeoutSec 3).default_generation_settings.n_ctx
    if($actual -ne $context){throw "实际窗口 $actual，不是 $context"}
    & (Join-Path $root 'Measure-Qwen4Context.ps1') -BaseUrl $testUrl -LongTokens $inputTokens -OnlyLong:(!$Short) -TimeoutSeconds 360 | ForEach-Object {
      $case.results.Add($_)
      $_ | ConvertTo-Json -Depth 6 -Compress | Add-Content -LiteralPath (Join-Path $dir "$name.jsonl") -Encoding utf8
      Write-Host ('  输入 {0} tokens | 首字 {1:F2} s | 预填充 {2:F1} tok/s | 生成 {3:F1} tok/s | 标签 {4}' -f $_.prompt,$_.ttft,$_.prefill,$_.decode,$_.needleHits)
    }
  } catch {$case.error=$_.Exception.Message;Write-Warning $case.error}
  finally {
    if($p -and !$p.HasExited){$p.Kill();$p.WaitForExit()}
    if($gpu -and !$gpu.HasExited){$gpu.Kill();$gpu.WaitForExit()}
  }
  $case.peakMiB=Get-Peak $sample
  Write-Host "  整卡峰值：$($case.peakMiB) MiB（含桌面）"
  $entries.Add([pscustomobject]$case); Save 'running'
  return [pscustomobject]$case
}
try {
  if($Extended){
    Write-Host 'Qwen4 128K · Q8 KV / MTP 1 · 短问答与约 96K 实填' -ForegroundColor Green
  } else {
    Write-Host 'Qwen4 32K / 64K · Q8 KV / MTP 1 · 先测 24K 实填，再测约 48K' -ForegroundColor Green
  }
  Write-Host "结果目录：$dir"
  $taken=[Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() | Where-Object Port -eq $testPort
  if($taken){throw "测试端口 $testPort 已占用"}
  $m=@(Get-CimInstance Win32_Process -Filter "Name='llama-server.exe'" | Where-Object {$_.ExecutablePath -eq $exe -and $_.CommandLine -match '(?:^|\s)--port\s+18240(?:\s|$)' -and $_.CommandLine -match '(?:^|\s)--alias\s+qwen4-local(?:\s|$)'})
  if($m.Count -eq 0 -and $Extended){
    $listener=@(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Where-Object LocalAddress -eq '192.168.124.9')
    $proc=if($listener.Count -eq 1){Get-Process -Id $listener[0].OwningProcess -ErrorAction SilentlyContinue}
    if($proc -and $proc.ProcessName -eq 'llama-server'){
      $secret=Join-Path $env:LOCALAPPDATA 'Qwen4Local\lan-api-key.txt'
      $headers=@{Authorization=('Bearer '+(Get-Content -LiteralPath $secret -Raw).Trim())}
      $props=Invoke-RestMethod 'http://192.168.124.9:18240/props' -Headers $headers -TimeoutSec 3
      if($props.model_alias -eq 'qwen4-local' -and $props.build_info -eq 'b13023-7258196bf' -and $props.default_generation_settings.n_ctx -eq 32768){
        $launch=& (Join-Path $root 'Start-Qwen4.ps1') -GetCommand -Lan
        $knownArgs=($launch.Argv | ForEach-Object {if($_ -match '\s'){'"'+$_+'"'}else{$_}}) -join ' '
        $m=@([pscustomobject]@{ProcessId=$proc.Id;CommandLine=('"'+$exe+'" '+$knownArgs);VerifiedByApi=$true})
      }
    }
  }
  if($m.Count -ne 1){throw '未找到唯一的现行 Qwen4 服务，未改动任何服务。'}
  $bind=[regex]::Match($m[0].CommandLine,'--host\s+(\S+)').Groups[1].Value
  $runningContext=[int][regex]::Match($m[0].CommandLine,'(?:^|\s)-c\s+(\d+)').Groups[1].Value
  if(!$bind -or !$runningContext){throw '无法安全备份原启动参数'}
  $chURL="http://${bind}:$port"
  $originalArgs=($m[0].CommandLine -replace '^(?:"[^"]+"|\S+)\s+','')
  $old=Get-Process -Id $m[0].ProcessId
  if($old.Path -ne $exe -and (!$m[0].VerifiedByApi -or $old.ProcessName -ne 'llama-server')){throw '进程已变更，停止测试。'}
  Write-Host '暂时停止此 Qwen4 实例，测试后恢复原访问地址与授权。'
  $old.Kill();$old.WaitForExit();$original=$true
  Save 'running'
  if($Extended){
    $large=Run-Case '128k-q8' 131072 1024 512 @(98304) -Short
    if($large.error -and $large.results.Count -lt 3){
      $baseCfg.CpuMoeLayers=38
      $large=Run-Case '128k-q8-extra-cpu' 131072 1024 512 @(98304) -Short
    }
  } else {
  $a=Run-Case '32k-base' 32768 512 256 @(24576) -Short
  $b=Run-Case '64k-base' 65536 512 256 @(24576,49152) -Short
  if($a.results.Count -ge 3){$c=Run-Case '32k-fast-prefill' 32768 1024 512 @(24576)}
  }
  $choice=$null
  if(!$Extended -and !$a.error -and $a.peakMiB -gt 0 -and $a.peakMiB -le 7550){$choice=$a}
  if($choice -and $c -and !$c.error -and $c.peakMiB -gt 0 -and $c.peakMiB -le 7550 -and $c.results[0].ttft -lt (0.9*$a.results[-1].ttft)){$choice=$c}
  $line=$originalArgs;$finalContext=$runningContext
  if($choice){
    $line=$line -replace '(?<=\s-c\s)\d+',([string]$choice.context) -replace '(?<=\s-b\s)\d+',([string]$choice.batch) -replace '(?<=\s-ub\s)\d+',([string]$choice.ubatch)
    $finalContext=$choice.context
  }
  $restored=Start-Server $line 'chat-restored';Wait-Server $restored $chURL;$restoredPid=$restored.Id
  Write-Host "`n聊天已恢复：$chURL | 上下文 $finalContext" -ForegroundColor Green
  Save 'done'
} catch {
  $errorText=$_.Exception.Message;Write-Warning $errorText
  if($original){
    try {
      if($restored -and !$restored.HasExited){$restored.Kill();$restored.WaitForExit()}
      $restored=Start-Server $originalArgs 'chat-fallback';Wait-Server $restored $chURL
      $restoredPid=$restored.Id;$finalContext=$runningContext;Save 'fallback'
    } catch { $errorText+="；恢复失败：$($_.Exception.Message)";Write-Warning $errorText; Save 'failed' }
  } else {Save 'failed'}
} finally {
  if($KeepWindow){$null=Read-Host '按回车仅关闭测试窗口，不退出聊天服务'}
}
