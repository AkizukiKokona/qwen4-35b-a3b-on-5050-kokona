$ErrorActionPreference = 'Stop'
$script = Join-Path $PSScriptRoot 'pc_bridge.py'
$py = (Get-Command python -ErrorAction Stop).Source
& $py -u $script
