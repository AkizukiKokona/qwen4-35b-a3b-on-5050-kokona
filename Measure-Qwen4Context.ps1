param([Parameter(Mandatory)][string]$BaseUrl,[switch]$Long,[switch]$Quick,[int[]]$LongTokens,[switch]$OnlyLong,[int]$TimeoutSeconds=170)
$ErrorActionPreference='Stop'
function Invoke-LocalJson($path,$value){
  $bytes=[Text.Encoding]::UTF8.GetBytes(($value|ConvertTo-Json -Depth 8 -Compress))
  Invoke-RestMethod -Method Post -Uri "$BaseUrl$path" -ContentType 'application/json; charset=utf-8' -Body $bytes -TimeoutSec 40
}
$short='用中文解释为什么海水是咸的。请用三段文字，至少写250字，避免重复。'
$tasks=@(@{Name='短问答预热';Prompt=$short;Limit=48;Report=$false})
if(!$Quick){ $tasks+=@(@{Name='短问答 1';Prompt=$short;Limit=160;Report=$true},@{Name='短问答 2';Prompt=$short;Limit=160;Report=$true}) }
if($OnlyLong){$tasks=@($tasks[0])}
if($Long -and !$LongTokens){$LongTokens=@(12288)}
foreach($target in $LongTokens){
  Write-Host "  正在用本地分词器生成约 $target tokens 的测试输入…"
  $header="以下是社区能源站的维护记录，其中埋了两条标签。先阅读，再回答文末问题。`n开头标签：北斗-7349。`n"
  $ending="`n末尾标签：橙塔-5182。`n问题：请先逐字输出开头与末尾的两条标签，再用约250字概括材料、说明三个维护建议。"
  $rows=foreach($j in 1..([int][math]::Ceiling($target/39))){"记录 $j：站点$($j%17)巡检显示直流电压为$(329+($j*11)%110)伏，环境温度$(18+($j*3)%17)摄氏度。值班员核对逆变器和电池状态，发现负载峰值通常出现在傍晚；如有报警，需记录编号并安排复查。`n"}
  $lo=1;$hi=$rows.Count;$prompt=$null;$tok=0
  while($lo -le $hi){
    $mid=[int][math]::Floor(($lo+$hi)/2)
    $p=$header+(-join $rows[0..($mid-1)])+$ending
    $n=@((Invoke-LocalJson '/tokenize' @{content=$p;add_special=$false}).tokens).Count
    if($n -le $target){$lo=$mid+1;$prompt=$p;$tok=$n}else{$hi=$mid-1}
  }
  if($tok -lt ($target - 80)){throw "长提示分词失败：$tok tokens"}
  Write-Host "  原始输入经分词为 $tok tokens（另加聊天模板）。"
  $tasks+=@{Name=('约{0}K实填' -f [int]($target/1024));Prompt=$prompt;Limit=160;Report=$true;Needles=@('北斗-7349','橙塔-5182')}
}
if($LongTokens | Where-Object {$_ -ge 98304}){$TimeoutSeconds=[math]::Max($TimeoutSeconds,650)}
$client=[Net.Http.HttpClient]::new()
$client.Timeout=[TimeSpan]::FromSeconds($TimeoutSeconds)
try {
  foreach($task in $tasks){
    Write-Host "  正在运行 $($task.Name)…"
    $payload=@{model='qwen4-local';messages=@(@{role='user';content=$task.Prompt});temperature=0;max_tokens=$task.Limit;seed=42;cache_prompt=$false;chat_template_kwargs=@{enable_thinking=$false};stream=$true;stream_options=@{include_usage=$true}}|ConvertTo-Json -Depth 8 -Compress
    $req=[Net.Http.HttpRequestMessage]::new([Net.Http.HttpMethod]::Post,"$BaseUrl/v1/chat/completions")
    $req.Content=[Net.Http.StringContent]::new($payload,[Text.Encoding]::UTF8,'application/json')
    $ct=[Threading.CancellationTokenSource]::new([TimeSpan]::FromSeconds($TimeoutSeconds)); $res=$null;$reader=$null
    $clock=[Diagnostics.Stopwatch]::StartNew();$ttft=$null;$timings=$null;$usage=$null;$finish=$null;$text=[Text.StringBuilder]::new()
    try {
      $res=$client.SendAsync($req,[Net.Http.HttpCompletionOption]::ResponseHeadersRead,$ct.Token).GetAwaiter().GetResult()
      if(!$res.IsSuccessStatusCode){throw "HTTP $([int]$res.StatusCode): $($res.Content.ReadAsStringAsync($ct.Token).GetAwaiter().GetResult())"}
      $reader=[IO.StreamReader]::new($res.Content.ReadAsStream($ct.Token),[Text.Encoding]::UTF8)
      while($null -ne ($line=$reader.ReadLineAsync($ct.Token).AsTask().GetAwaiter().GetResult())){
        if(!$line.StartsWith('data: ')){continue}
        $data=$line.Substring(6);if($data -eq '[DONE]'){break}
        $j=$data|ConvertFrom-Json
        if($j.error){throw ($j.error|ConvertTo-Json -Compress)}
        if($j.timings){$timings=$j.timings}; if($j.usage){$usage=$j.usage}
        if($j.choices.Count -gt 0){
          $d=$j.choices[0];if($d.finish_reason){$finish=$d.finish_reason}
          if($d.delta.content){if($null -eq $ttft){$ttft=[math]::Round($clock.Elapsed.TotalSeconds,3)}; [void]$text.Append($d.delta.content)}
        }
      }
      $clock.Stop();$answer=$text.ToString()
      if(!$timings -or !$ttft -or !$answer){throw "未收到模型输出或定时数据 ($($task.Name))"}
      if($task.Report){
        $hits=if($task.Needles){@($task.Needles|Where-Object {$answer.Contains($_)}).Count}else{$null}
        [pscustomobject]@{task=$task.Name;seconds=[math]::Round($clock.Elapsed.TotalSeconds,2);ttft=$ttft;prefill=$timings.prompt_per_second;decode=$timings.predicted_per_second;output=($usage.completion_tokens ?? $timings.predicted_n);finish=$finish;prompt=($usage.prompt_tokens ?? $timings.prompt_n);cached=$timings.cache_n;draft=$timings.draft_n;accepted=$timings.draft_n_accepted;needleHits=$hits;answer=$answer}
      }
    }finally { if($reader){$reader.Dispose()};if($res){$res.Dispose()};$req.Dispose();$ct.Dispose() }
  }
} finally {$client.Dispose()}
