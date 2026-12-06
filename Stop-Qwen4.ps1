[CmdletBinding()]
param([ValidateRange(1024,65535)][int]$Port = 18240,[switch]$StatusOnly)
$ErrorActionPreference='Stop'
$exe=Join-Path $PSScriptRoot 'runtime-b13023\llama-server.exe'
$portPattern="(?:^|\s)--port\s+$Port(?:\s|$)"
$servers=@(Get-CimInstance Win32_Process -Filter "Name='llama-server.exe'" | Where-Object {
    $_.ExecutablePath -eq $exe -and $_.CommandLine -match $portPattern -and $_.CommandLine -match '(?:^|\s)--alias\s+qwen4-local(?:\s|$)'
})
if(!$servers.Count){ Write-Host "Qwen4 is not running on port $Port."; return }
if($StatusOnly){ $servers | Select-Object ProcessId,ExecutablePath,CommandLine; return }
foreach($server in $servers){
    $p=Get-Process -Id $server.ProcessId -ErrorAction SilentlyContinue
    if(!$p){continue}
    if($p.Path -ne $exe){throw "Process ID $($p.Id) no longer matches the Qwen4 runtime."}
    Stop-Process -InputObject $p -ErrorAction Stop
    if(!$p.WaitForExit(10000)){throw "Process $($p.Id) did not exit."}
    Write-Host "Qwen4 stopped (PID $($p.Id)). Model files were not changed."
}
