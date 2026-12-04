<#
.SYNOPSIS
Unified uninstaller for Antigravity Mobile Connect (agy-mobile-bridge) on Windows.

.DESCRIPTION
Removes %USERPROFILE%\.gemini\config\plugins\agy-mobile-bridge cleanly without
affecting other plugins, accounts, config.json, or conversations.
Preserves plugin_data by default; pass -PurgeData (or --purge-data) to also
delete paired devices, settings, and audit logs.
Safe under Windows PowerShell ConstrainedLanguage mode.

.EXAMPLE
powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1

.EXAMPLE
powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1 -PurgeData
#>
[CmdletBinding()]
param(
    [switch]$Help,
    [switch]$DryRun,
    [switch]$PurgeData,
    [switch]$KeepSettings,
    [switch]$KeepData,
    [string]$PluginDir = "",
    [string]$DataDir = "",
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$ExtraArgs = @()
)

$ErrorActionPreference = 'Stop'

function Show-Usage {
    @"
Usage: powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1 [options]

Uninstall the Antigravity Mobile Connect (agy-mobile-bridge) desktop plugin.

Options:
  -PluginDir <path>    Plugin directory to remove
                       (default: %USERPROFILE%\.gemini\config\plugins\agy-mobile-bridge)
  -DataDir <path>      Plugin data directory
                       (default: %USERPROFILE%\.gemini\antigravity\plugin_data\agy-mobile-bridge)
  -PurgeData           Also delete plugin_data (paired devices, default model
                       settings, audit log, and cached local APK updates)
  -KeepSettings        Keep plugin_data (default behavior; accepted for compatibility)
  -KeepData            Alias for -KeepSettings
  -DryRun              Show planned actions without deleting anything
  -Help                Show this help message and exit

POSIX-style aliases (--plugin-dir, --data-dir, --purge-data, --keep-settings,
--keep-data, --dry-run, --help) are also accepted.
"@ | Write-Host
}

function Fail([string]$Message) {
    Write-Error -Message "[uninstall] Error: $Message" -ErrorAction Continue
    exit 1
}

function Info([string]$Message) {
    Write-Host "[uninstall] $Message"
}

for ($i = 0; $i -lt $ExtraArgs.Count; $i++) {
    $arg = $ExtraArgs[$i]
    switch -Wildcard ($arg) {
        '--help'          { $Help = $true }
        '-h'              { $Help = $true }
        '--dry-run'       { $DryRun = $true }
        '--purge-data'    { $PurgeData = $true }
        '--keep-settings' { $KeepSettings = $true }
        '--keep-data'     { $KeepData = $true }
        '--plugin-dir' {
            if ($i + 1 -ge $ExtraArgs.Count) { Fail "--plugin-dir requires a path argument." }
            $i++
            $PluginDir = $ExtraArgs[$i]
        }
        '--plugin-dir=*' {
            $PluginDir = $arg.Substring('--plugin-dir='.Length)
        }
        '--data-dir' {
            if ($i + 1 -ge $ExtraArgs.Count) { Fail "--data-dir requires a path argument." }
            $i++
            $DataDir = $ExtraArgs[$i]
        }
        '--data-dir=*' {
            $DataDir = $arg.Substring('--data-dir='.Length)
        }
        default {
            Fail "Unknown option: $arg (run with -Help for usage)"
        }
    }
}

if ($Help) {
    Show-Usage
    exit 0
}

if ($PurgeData -and ($KeepSettings -or $KeepData)) {
    Fail "Cannot combine -PurgeData with -KeepSettings / -KeepData."
}

$PluginName = 'agy-mobile-bridge'
$UserHome = if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }
if (-not $UserHome) {
    Fail "Unable to determine user home directory (USERPROFILE/HOME not set)."
}
$UserHomeNorm = $UserHome.TrimEnd('\', '/')

function Resolve-SafeDir([string]$PathVal, [string]$FlagName) {
    $clean = $PathVal.Trim()
    if (-not $clean -or $clean -eq '.' -or $clean -eq '..') {
        Fail "Refusing unsafe ${FlagName}: '$PathVal'"
    }
    while ($clean.Length -gt 3 -and ($clean.EndsWith('\') -or $clean.EndsWith('/'))) {
        $clean = $clean.Substring(0, $clean.Length - 1)
    }
    if ($clean -eq '\' -or $clean -eq '/' -or $clean -match '^[A-Za-z]:\\?$' -or ($clean -ieq $UserHomeNorm)) {
        Fail "Refusing unsafe ${FlagName}: '$PathVal'"
    }
    return $clean
}

$DefaultTarget = Join-Path (Join-Path (Join-Path (Join-Path $UserHome '.gemini') 'config') 'plugins') $PluginName
$DefaultData = Join-Path (Join-Path (Join-Path (Join-Path $UserHome '.gemini') 'antigravity') 'plugin_data') $PluginName

$TargetDir = Resolve-SafeDir $(if ($PluginDir) { $PluginDir } else { $DefaultTarget }) '-PluginDir'
$TargetDataDir = Resolve-SafeDir $(if ($DataDir) { $DataDir } else { $DefaultData }) '-DataDir'

if ($DryRun) {
    Info "Dry run — no files will be deleted."
    if (Test-Path -LiteralPath $TargetDir) {
        Info "  Would remove plugin: $TargetDir"
    } else {
        Info "  Plugin not present:  $TargetDir (nothing to remove)"
    }
    if ($PurgeData) {
        if (Test-Path -LiteralPath $TargetDataDir) {
            Info "  Would purge data:    $TargetDataDir"
        } else {
            Info "  Plugin data absent:  $TargetDataDir (nothing to purge)"
        }
    } else {
        Info "  Would preserve data: $TargetDataDir"
    }
    Info "  Untouched:           other plugins, .gemini\config\config.json, accounts, conversations"
    exit 0
}

if (Test-Path -LiteralPath $TargetDir) {
    Remove-Item -LiteralPath $TargetDir -Recurse -Force
    Info "Removed plugin directory: $TargetDir"
} else {
    Info "Plugin directory not found (already uninstalled): $TargetDir"
}

if ($PurgeData) {
    if (Test-Path -LiteralPath $TargetDataDir) {
        Remove-Item -LiteralPath $TargetDataDir -Recurse -Force
        Info "Purged plugin data directory: $TargetDataDir"
    } else {
        Info "Plugin data directory not found: $TargetDataDir"
    }
} else {
    if (Test-Path -LiteralPath $TargetDataDir) {
        Info "Preserved plugin data (paired devices & settings): $TargetDataDir"
        Info "Pass -PurgeData if you also want to remove saved settings and paired devices."
    } else {
        Info "No plugin data directory found at $TargetDataDir (preserved by default)."
    }
}

Info "Uninstall complete. Other plugins, accounts, config.json, and conversations were untouched."
