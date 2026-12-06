[CmdletBinding()]
param([string]$BaseUrl = 'http://127.0.0.1:18240', [switch]$Quick)
$ErrorActionPreference = 'Stop'
$tasks = @(
    @{Name='zh-smoke'; Prompt='用中文解释为什么海水是咸的。请写 3 个要点，最后用一句话总结。'; Max=192}
    @{Name='code'; Prompt='Implement a Python bounded LRU cache with a dictionary and a doubly linked list, without collections.OrderedDict. Include type hints and two runnable tests. Explain complexity briefly.'; Max=320}
    @{Name='zh-long'; Prompt=(('参考材料：一套家用太阳能系统的组件包括光伏板、逆变器、电池和智能电表。系统白天优先供本地负载，余额充电，之后才向电网输出。' * 50) + "`n问题：用中文编写一份给普通家庭的选型建议，列出取舍和三个常见误区。请避免复读。" ); Max=320}
)
if ($Quick) { $tasks = @($tasks[0]) }
$health = Invoke-RestMethod "$BaseUrl/health" -TimeoutSec 8
if ($health.status -ne 'ok') { throw "llama-server health: $($health.status)" }
foreach ($task in $tasks) {
    $body = @{model='qwen4-local'; messages=@(@{role='user';content=$task.Prompt}); temperature=0; max_tokens=$task.Max; seed=42; cache_prompt=$false; chat_template_kwargs=@{enable_thinking=$false}} | ConvertTo-Json -Depth 8 -Compress
    $stopwatch = [Diagnostics.Stopwatch]::StartNew()
    $r = Invoke-RestMethod -Method Post -Uri "$BaseUrl/v1/chat/completions" -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body)) -TimeoutSec 300
    $stopwatch.Stop()
    $answer = $r.choices[0].message.content
    if ([string]::IsNullOrWhiteSpace($answer)) { throw "No visible answer for $($task.Name)" }
    [pscustomobject]@{task=$task.Name; totalSec=[math]::Round($stopwatch.Elapsed.TotalSeconds,2); promptTokens=$r.usage.prompt_tokens; outputTokens=$r.usage.completion_tokens; finish=$r.choices[0].finish_reason; timings=$r.timings; answer=$answer} | ConvertTo-Json -Depth 8 -Compress
}
