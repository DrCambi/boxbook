<#
.SYNOPSIS
  Boots WSL when you sign in to Windows and keeps it running, so the Boxbook waker (a systemd user
  service inside WSL, see `npm run waker -- install`) is back after a restart without opening a terminal.

.DESCRIPTION
  Registers a scheduled task for the current user, at sign-in, that runs `wsl.exe -d <Distro> --exec sleep infinity`
  through a headless console (no window). While it runs, WSL stays up. Run once from Windows PowerShell:

    powershell -ExecutionPolicy Bypass -File \\wsl.localhost\Ubuntu\path\to\boxbook\scripts\wsl-autostart.ps1

  (or from WSL: powershell.exe -ExecutionPolicy Bypass -File "$(wslpath -w scripts/wsl-autostart.ps1)").
  Run it again to update the task; -Remove deletes it.

  So that an overnight Windows Update restart signs you back in (and the task fires), turn on
  Settings > Accounts > Sign-in options > "Use my sign-in info to automatically finish setting up after an update".
#>
param([string]$Distro = "Ubuntu", [switch]$Remove)
$ErrorActionPreference = "Stop"
$name = "Boxbook WSL autostart"

if ($Remove) {
  Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue
  Write-Output "Removed the scheduled task '$name' (WSL keeps running until you shut it down)."
  exit 0
}

$env:WSL_UTF8 = "1"
$distros = @(wsl.exe -l -q | ForEach-Object { ($_ -replace "`0", "").Trim() } | Where-Object { $_ })
if ($distros -notcontains $Distro) { throw "No WSL distro named '$Distro'. Installed: $($distros -join ', '). Pass -Distro <name>." }

$user = "$env:USERDOMAIN\$env:USERNAME"
$system = "$env:SystemRoot\System32"
$action = New-ScheduledTaskAction -Execute "$system\conhost.exe" -Argument "--headless $system\wsl.exe -d $Distro --exec sleep infinity"
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force `
  -Description "Boots WSL ($Distro) at sign-in and keeps it running, so the Boxbook waker is up." | Out-Null
Start-ScheduledTask -TaskName $name

Write-Output "Registered and started '$name': at every sign-in it boots WSL ($Distro) and keeps it running."
Write-Output "Also turn on: Settings > Accounts > Sign-in options > 'Use my sign-in info to automatically finish setting up after an update'."
Write-Output "Remove it with: powershell -ExecutionPolicy Bypass -File <this script> -Remove"
