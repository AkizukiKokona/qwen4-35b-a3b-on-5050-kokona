param([Parameter(Mandatory)][string]$Report)
$Host.UI.RawUI.WindowTitle='Qwen4 · RTX 5050 测试结果'
try {
    $r=Get-Content -LiteralPath $Report -Raw -Encoding utf8 | ConvertFrom-Json
    foreach($c in $r.cases){
        Write-Host "`n$($c.name) · 整卡峰值 $($c.peakMiB) MiB" -ForegroundColor Cyan
        $c.results | Format-Table task,@{N='生成 tok/s';E={'{0:F1}' -f $_.decode}},@{N='预填充 tok/s';E={'{0:F1}' -f $_.prefill}},@{N='总秒数';E={$_.seconds}} -AutoSize | Out-Host
    }
    Write-Host "聊天服务：$($r.selected) · $($r.url)" -ForegroundColor Green
    Write-Host "完整数据：$Report"
} finally {
    Write-Host "`n按回车退出结果窗口（聊天服务不会关闭）。"
    if(-not [Console]::IsInputRedirected){do {$key=[Console]::ReadKey($true).Key} until($key -eq [ConsoleKey]::Enter)}
}
