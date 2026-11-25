# Registers a Windows Task Scheduler job that runs the agent every day.
# Usage (PowerShell):  .\scripts\schedule-daily.ps1 -Time 10:00
# Remove it again:     Unregister-ScheduledTask -TaskName JobAgentDaily -Confirm:$false
param([string]$Time = "10:00")

$root = Split-Path -Parent $PSScriptRoot
$node = (Get-Command node).Source
$log  = Join-Path $root "data\run.log"
New-Item -ItemType Directory -Force (Join-Path $root "data") | Out-Null

$cmd = "/c `"`"$node`" --disable-warning=ExperimentalWarning src\cli.ts run >> `"$log`" 2>&1`""
$action   = New-ScheduledTaskAction -Execute "cmd.exe" -Argument $cmd -WorkingDirectory $root
$trigger  = New-ScheduledTaskTrigger -Daily -At $Time
# StartWhenAvailable: if the PC was off at that time, run as soon as it is on.
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 1)

Register-ScheduledTask -TaskName "JobAgentDaily" -Action $action -Trigger $trigger -Settings $settings `
  -Description "Job agent: find matching jobs, prepare Gmail drafts, email daily report" -Force | Out-Null
Write-Host "Scheduled daily at $Time. Log: $log"
