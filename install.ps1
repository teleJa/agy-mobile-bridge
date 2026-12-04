<#
.SYNOPSIS
Unified installer for Antigravity Mobile Connect (agy-mobile-bridge) on Windows.

.DESCRIPTION
Installs or upgrades the agy-mobile-bridge desktop plugin into
%USERPROFILE%\.gemini\config\plugins\agy-mobile-bridge.
Uses prebuilt plugin\dist\ artifacts directly (zero npm install) when available,
or builds from source with Node.js >= 20 and npm.
Safe under Windows PowerShell ConstrainedLanguage mode (no COM/VBScript).

.EXAMPLE
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1

.EXAMPLE
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -DryRun
#>
[CmdletBinding()]
param(
    [switch]$Help,
    [switch]$DryRun,
    [switch]$SkipBuild,
    [string]$PluginDir = "",
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$ExtraArgs = @()
)

$ErrorActionPreference = 'Stop'

function Show-Usage {
    @"
Usage: powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 [options]

Install or upgrade the Antigravity Mobile Connect (agy-mobile-bridge) desktop plugin.

Options:
  -PluginDir <path>    Target plugin directory
                       (default: %USERPROFILE%\.gemini\config\plugins\agy-mobile-bridge)
  -SkipBuild           Skip npm install & build (requires prebuilt plugin\dist\)
  -DryRun              Show planned actions without modifying any files
  -Help                Show this help message and exit

POSIX-style aliases (--plugin-dir, --skip-build, --dry-run, --help) are also accepted.

Notes:
  - If plugin\dist\ artifacts are already present (for example from a Release ZIP),
    install.ps1 installs directly without running npm install.
  - Upgrades replace the plugin directory atomically and NEVER modify
    .gemini\config\config.json or delete paired devices / settings under
    .gemini\antigravity\plugin_data\agy-mobile-bridge\.
"@ | Write-Host
}

function Fail([string]$Message) {
    Write-Error -Message "[install] Error: $Message" -ErrorAction Continue
    exit 1
}

function Info([string]$Message) {
    Write-Host "[install] $Message"
}

function Warn([string]$Message) {
    Write-Warning "[install] $Message"
}

# Accept POSIX-style long flags gracefully alongside native PowerShell parameters
for ($i = 0; $i -lt $ExtraArgs.Count; $i++) {
    $arg = $ExtraArgs[$i]
    switch -Wildcard ($arg) {
        '--help'       { $Help = $true }
        '-h'           { $Help = $true }
        '--dry-run'    { $DryRun = $true }
        '--skip-build' { $SkipBuild = $true }
        '--plugin-dir' {
            if ($i + 1 -ge $ExtraArgs.Count) { Fail "--plugin-dir requires a path argument." }
            $i++
            $PluginDir = $ExtraArgs[$i]
        }
        '--plugin-dir=*' {
            $PluginDir = $arg.Substring('--plugin-dir='.Length)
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

$PluginName = 'agy-mobile-bridge'
$ScriptDir = $PSScriptRoot
if (-not $ScriptDir) {
    $ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
}
$PluginSrc = Join-Path $ScriptDir 'plugin'

$UserHome = if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }
if (-not $UserHome) {
    Fail "Unable to determine user home directory (USERPROFILE/HOME not set)."
}

$DefaultTarget = Join-Path (Join-Path (Join-Path (Join-Path $UserHome '.gemini') 'config') 'plugins') $PluginName
$DataDir = Join-Path (Join-Path (Join-Path (Join-Path $UserHome '.gemini') 'antigravity') 'plugin_data') $PluginName
$TargetDir = if ($PluginDir) { $PluginDir } else { $DefaultTarget }

# Normalize and validate TargetDir against unsafe root/home targets
$TargetDir = $TargetDir.Trim()
if (-not $TargetDir -or $TargetDir -eq '.' -or $TargetDir -eq '..') {
    Fail "Refusing unsafe -PluginDir: '$TargetDir'"
}
while ($TargetDir.Length -gt 3 -and ($TargetDir.EndsWith('\') -or $TargetDir.EndsWith('/'))) {
    $TargetDir = $TargetDir.Substring(0, $TargetDir.Length - 1)
}
$UserHomeNorm = $UserHome.TrimEnd('\', '/')
if ($TargetDir -eq '\' -or $TargetDir -eq '/' -or $TargetDir -match '^[A-Za-z]:\\?$' -or ($TargetDir -ieq $UserHomeNorm)) {
    Fail "Refusing unsafe -PluginDir: '$TargetDir'"
}

$RequiredStatic = @(
    'plugin.json',
    'mcp_config.json',
    (Join-Path (Join-Path 'sidecars' 'bridge') 'sidecar.json')
)
foreach ($rel in $RequiredStatic) {
    if (-not (Test-Path -LiteralPath (Join-Path $PluginSrc $rel) -PathType Leaf)) {
        Fail "Missing plugin\$rel under $ScriptDir. Run this script from the repository root or extracted Release archive."
    }
}

$PluginVersion = 'unknown'
try {
    $manifest = Get-Content -LiteralPath (Join-Path $PluginSrc 'plugin.json') -Raw | ConvertFrom-Json
    if ($manifest.version) { $PluginVersion = [string]$manifest.version }
} catch {
    $PluginVersion = 'unknown'
}

$RequiredBuilt = @(
    (Join-Path 'dist' 'bridge-sidecar.mjs'),
    (Join-Path 'dist' 'mcp-server.mjs'),
    (Join-Path (Join-Path 'dist' 'desktop-ui') 'panel.html'),
    (Join-Path (Join-Path 'dist' 'mobile-ui') 'index.html')
)

function Get-MissingBuiltArtifacts {
    $missing = @()
    foreach ($rel in $RequiredBuilt) {
        if (-not (Test-Path -LiteralPath (Join-Path $PluginSrc $rel) -PathType Leaf)) {
            $missing += "plugin\$rel"
        }
    }
    return $missing
}

function Get-NodeInfo {
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if (-not $cmd) { return $null }
    $ver = (& $cmd.Source -p "process.versions.node" 2>$null)
    if (-not $ver) { return $null }
    $ver = $ver.Trim()
    $majorText = ($ver -split '\.')[0]
    if ($majorText -notmatch '^\d+$') { return $null }
    return @{ Path = $cmd.Source; Version = $ver; Major = [int]$majorText }
}

function Find-AgyBinary {
    $cmd = Get-Command agy -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    $candidates = @(
        (Join-Path (Join-Path (Join-Path $UserHome '.local') 'bin') 'agy.exe'),
        (Join-Path (Join-Path (Join-Path $UserHome '.local') 'bin') 'agy.cmd'),
        (Join-Path (Join-Path (Join-Path $UserHome '.local') 'bin') 'agy')
    )
    foreach ($cand in $candidates) {
        if (Test-Path -LiteralPath $cand -PathType Leaf) { return $cand }
    }
    return $null
}

function Find-TailscaleBinary {
    $cmd = Get-Command tailscale -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    if ($env:ProgramFiles) {
        $tsExe = Join-Path (Join-Path $env:ProgramFiles 'Tailscale') 'tailscale.exe'
        if (Test-Path -LiteralPath $tsExe -PathType Leaf) { return $tsExe }
    }
    return $null
}

$MissingBuilt = Get-MissingBuiltArtifacts
$BuildMode = 'prebuilt'
$NodeInfo = Get-NodeInfo

if ($MissingBuilt.Count -eq 0) {
    $BuildMode = 'prebuilt'
} elseif ($SkipBuild) {
    Fail "-SkipBuild was specified, but required built artifacts are missing: $($MissingBuilt -join ', '). Run without -SkipBuild or run 'npm run build' first."
} else {
    $BuildMode = 'source'
    if (-not (Test-Path -LiteralPath (Join-Path $ScriptDir 'package.json') -PathType Leaf)) {
        Fail "Built plugin artifacts are missing ($($MissingBuilt -join ', ')) and package.json was not found. Re-download a complete Release archive or clone the repository."
    }
    if (-not $NodeInfo -or $NodeInfo.Major -lt 20) {
        $found = if ($NodeInfo) { "v$($NodeInfo.Version)" } else { 'not installed' }
        Fail "Node.js >= 20 is required to build from source (found: $found). Install Node.js 20+ or use a prebuilt Release ZIP."
    }
    if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
        Fail "npm is required to build from source (not found in PATH)."
    }
}

$IsUpgrade = Test-Path -LiteralPath $TargetDir
$AgyBin = Find-AgyBinary

if ($DryRun) {
    Info "Dry run — no files will be modified."
    Info "  Plugin:       $PluginName v$PluginVersion"
    Info "  Mode:         $BuildMode"
    Info "  Action:       $(if ($IsUpgrade) { 'Upgrade existing installation' } else { 'Fresh install' })"
    Info "  Source:       $PluginSrc"
    Info "  Target:       $TargetDir"
    Info "  Preserved:    $DataDir (untouched)"
    Info "  Config file:  $(Join-Path (Join-Path (Join-Path $UserHome '.gemini') 'config') 'config.json') (untouched)"
    if ($BuildMode -eq 'source') {
        if (Test-Path -LiteralPath (Join-Path $ScriptDir 'package-lock.json') -PathType Leaf) {
            Info "  Build plan:   npm ci --no-audit --no-fund (fallback: npm install) && npm run build"
        } else {
            Info "  Build plan:   npm install --no-audit --no-fund && npm run build"
        }
    } else {
        Info "  Build plan:   None (using prebuilt plugin\dist\ artifacts)"
    }
    if ($AgyBin) {
        Info "  Validation:   $AgyBin plugin validate --strict `"$TargetDir`""
    } else {
        Info "  Validation:   agy CLI not found in PATH (will skip strict validation)"
    }
    exit 0
}

if ($BuildMode -eq 'prebuilt') {
    Info "Using prebuilt plugin artifacts for $PluginName v$PluginVersion (zero npm install)."
} else {
    Info "Building $PluginName v$PluginVersion from source with Node.js v$($NodeInfo.Version)..."
    Push-Location -LiteralPath $ScriptDir
    try {
        if (Test-Path -LiteralPath (Join-Path $ScriptDir 'package-lock.json') -PathType Leaf) {
            & npm ci --no-audit --no-fund
            if ($LASTEXITCODE -ne 0) {
                Warn "npm ci failed; falling back to npm install --no-audit --no-fund..."
                & npm install --no-audit --no-fund
                if ($LASTEXITCODE -ne 0) { Fail "npm install failed with exit code $LASTEXITCODE." }
            }
        } else {
            & npm install --no-audit --no-fund
            if ($LASTEXITCODE -ne 0) { Fail "npm install failed with exit code $LASTEXITCODE." }
        }
        & npm run build
        if ($LASTEXITCODE -ne 0) { Fail "npm run build failed with exit code $LASTEXITCODE." }
    } finally {
        Pop-Location
    }

    $MissingAfter = Get-MissingBuiltArtifacts
    if ($MissingAfter.Count -gt 0) {
        Fail "Build completed, but required plugin artifacts are still missing: $($MissingAfter -join ', ')"
    }
}

# Atomic staging and swap (preserves plugin_data and config.json)
$ParentDir = Split-Path -Parent $TargetDir
if ($ParentDir -and -not (Test-Path -LiteralPath $ParentDir)) {
    New-Item -ItemType Directory -Path $ParentDir -Force | Out-Null
}

$StageDir = "$TargetDir.staging-$PID"
$BackupDir = "$TargetDir.backup-$PID"

if (Test-Path -LiteralPath $StageDir) { Remove-Item -LiteralPath $StageDir -Recurse -Force }
if (Test-Path -LiteralPath $BackupDir) { Remove-Item -LiteralPath $BackupDir -Recurse -Force }

try {
    Copy-Item -LiteralPath $PluginSrc -Destination $StageDir -Recurse -Force
    if (-not (Test-Path -LiteralPath (Join-Path $StageDir 'plugin.json') -PathType Leaf) -or
        -not (Test-Path -LiteralPath (Join-Path (Join-Path $StageDir 'dist') 'bridge-sidecar.mjs') -PathType Leaf)) {
        Fail "Staged copy failed integrity check at $StageDir."
    }

    if (Test-Path -LiteralPath $TargetDir) {
        Move-Item -LiteralPath $TargetDir -Destination $BackupDir -Force
    }
    Move-Item -LiteralPath $StageDir -Destination $TargetDir -Force

    if (Test-Path -LiteralPath $BackupDir) {
        Remove-Item -LiteralPath $BackupDir -Recurse -Force
    }
} catch {
    if (Test-Path -LiteralPath $StageDir) {
        Remove-Item -LiteralPath $StageDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    if ((Test-Path -LiteralPath $BackupDir) -and -not (Test-Path -LiteralPath $TargetDir)) {
        Move-Item -LiteralPath $BackupDir -Destination $TargetDir -Force -ErrorAction SilentlyContinue
    }
    Fail "Failed to install plugin into ${TargetDir}: $($_.Exception.Message)"
}

if ($IsUpgrade) {
    Info "Upgraded $PluginName v$PluginVersion at $TargetDir"
} else {
    Info "Installed $PluginName v$PluginVersion to $TargetDir"
}

if ($AgyBin) {
    Info "Validating installed plugin with: $AgyBin plugin validate --strict `"$TargetDir`""
    & $AgyBin plugin validate --strict $TargetDir
    if ($LASTEXITCODE -ne 0) {
        Fail "agy plugin validate --strict failed with exit code $LASTEXITCODE."
    }
} else {
    Info "agy CLI not found in PATH; skipped 'agy plugin validate --strict'."
}

if (-not $NodeInfo -or $NodeInfo.Major -lt 20) {
    $found = if ($NodeInfo) { "v$($NodeInfo.Version)" } else { 'none' }
    Warn "Node.js >= 20 was not detected in PATH (found: $found). Antigravity requires Node.js >= 20 to run the Mobile Connect Sidecar and MCP server."
}

$TailscaleBin = Find-TailscaleBinary
if ($TailscaleBin) {
    Info "Tailscale detected: $TailscaleBin"
} else {
    Info "Tip: Tailscale was not found in PATH. Install Tailscale on this desktop and enable MagicDNS + HTTPS Certificates at https://login.tailscale.com/admin/dns before clicking Start Bridge."
}

Write-Host ""
Write-Host "=== Installation Complete ==="
Write-Host "  Plugin:        $PluginName v$PluginVersion"
Write-Host "  Installed to:  $TargetDir"
Write-Host "  User data:     $DataDir (preserved — paired devices & default model untouched)"
Write-Host ""
Write-Host "Next steps:"
Write-Host "  1. Open Antigravity Desktop -> left sidebar: Plugins -> Mobile Connect."
Write-Host "  2. Click 'Start Bridge' to expose the private Tailscale Serve HTTPS endpoint & QR code."
Write-Host "  3. Scan the QR code with the Android app (embedded tsnet, no phone VPN app needed)"
Write-Host "     or any mobile browser on your Tailscale Tailnet."

if ($IsUpgrade) {
    Write-Host ""
    Write-Host "Upgrade note:"
    Write-Host "  If Mobile Connect was already running before this upgrade, toggle the plugin"
    Write-Host "  off and back on once in Antigravity Customizations (or restart Antigravity)"
    Write-Host "  so the updated Sidecar takes effect."
}
