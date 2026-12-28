<#
.SYNOPSIS
  Model Scheduler cross-platform installer (Windows PowerShell 5.1 / 7+).

.EXAMPLE
  .\scripts\install.ps1 -Platform agy
  .\scripts\install.ps1 -Platform dsh -Profile web
  .\scripts\install.ps1 -Platform agy -DryRun
#>
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('agy', 'dsh')]
  [string]$Platform,

  [string]$Version = 'latest',

  [string]$Repo = 'EncoTime/Model_Scheduler',

  [string]$Profile = 'web',

  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

if ($Repo -notmatch '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$') {
  throw "Invalid -Repo value: $Repo"
}
if ($Profile -notmatch '^[A-Za-z0-9-]+$') {
  throw "Invalid -Profile value: $Profile"
}
if ($Version -ne 'latest' -and $Version -notmatch '^v?[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z.-]+)?$') {
  throw "Invalid -Version value: $Version"
}

$baseUrl = if ($Version -eq 'latest') {
  "https://github.com/$Repo/releases/latest/download"
} else {
  "https://github.com/$Repo/releases/download/$Version"
}

$sumsUrl = "$baseUrl/SHA256SUMS.txt"
$agyTargetDir = Join-Path $HOME '.gemini\config\plugins\model-scheduler'
$agyDataDir = Join-Path $HOME '.gemini\antigravity\plugin_data\model-scheduler'

if ($DryRun) {
  Write-Host "[dry-run] Platform: $Platform"
  Write-Host "[dry-run] Checksums URL: $sumsUrl"
  if ($Platform -eq 'agy') {
    Write-Host "[dry-run] Asset URL: $baseUrl/model-scheduler-plugin.zip"
    Write-Host "[dry-run] Verify SHA-256 against SHA256SUMS.txt"
    Write-Host "[dry-run] Target plugin dir: $agyTargetDir"
    Write-Host "[dry-run] Preserves: ~/.gemini/config/config.json and $agyDataDir"
  } else {
    Write-Host "[dry-run] Asset pattern: dsh-model-scheduler-*.tgz (resolved from SHA256SUMS.txt)"
    Write-Host "[dry-run] Verify SHA-256 against SHA256SUMS.txt"
    Write-Host "[dry-run] Install command: dsh plugin --profile $Profile add <verified-tarball.tgz>"
  }
  exit 0
}

$tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("model-scheduler-install-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null

try {
  $sumsPath = Join-Path $tmpDir 'SHA256SUMS.txt'
  Write-Host "Downloading checksums from $sumsUrl..."
  Invoke-WebRequest -Uri $sumsUrl -OutFile $sumsPath -UseBasicParsing
  $sumLines = Get-Content -Path $sumsPath

  $assetName = ''
  $expectedHash = ''
  foreach ($line in $sumLines) {
    if ($line -match '^([0-9a-fA-F]{64})\s+\*?(\S+)$') {
      $hash = $Matches[1].ToLowerInvariant()
      $name = $Matches[2]
      if ($Platform -eq 'agy' -and $name -eq 'model-scheduler-plugin.zip') {
        $assetName = $name
        $expectedHash = $hash
        break
      }
      if ($Platform -eq 'dsh' -and $name -match '^dsh-model-scheduler-[0-9A-Za-z.-]+\.tgz$') {
        $assetName = $name
        $expectedHash = $hash
        break
      }
    }
  }

  if (-not $assetName -or -not $expectedHash) {
    throw "Valid SHA-256 entry for platform '$Platform' not found in SHA256SUMS.txt."
  }

  $assetUrl = "$baseUrl/$assetName"
  $assetPath = Join-Path $tmpDir $assetName
  Write-Host "Downloading $assetName..."
  Invoke-WebRequest -Uri $assetUrl -OutFile $assetPath -UseBasicParsing

  $actualHash = (Get-FileHash -Path $assetPath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actualHash -ne $expectedHash) {
    throw "SHA-256 mismatch for $assetName! Expected: $expectedHash, Actual: $actualHash"
  }
  Write-Host "SHA-256 verified: $actualHash"

  if ($Platform -eq 'agy') {
    $stageDir = Join-Path $tmpDir 'stage'
    Expand-Archive -Path $assetPath -DestinationPath $stageDir -Force
    if (-not (Test-Path (Join-Path $stageDir 'plugin.json'))) {
      throw 'Extracted archive is missing plugin.json.'
    }
    New-Item -ItemType Directory -Path $agyTargetDir -Force | Out-Null
    Copy-Item -Path (Join-Path $stageDir '*') -Destination $agyTargetDir -Recurse -Force
    Write-Host "Installed Model Scheduler for Antigravity -> $agyTargetDir"
    Write-Host 'Reload the plugin in Antigravity: Plugins -> Model Scheduler (toggle off/on).'
  } else {
    if (-not (Get-Command dsh -ErrorAction SilentlyContinue)) {
      throw 'Required command not found: dsh'
    }
    Write-Host "Installing $assetName into DeepSeek Harness profile '$Profile'..."
    & dsh plugin --profile $Profile add $assetPath
    if ($LASTEXITCODE -ne 0) {
      throw "dsh plugin add failed with exit code $LASTEXITCODE"
    }
    Write-Host "Installed Model Scheduler for DeepSeek Harness (profile: $Profile)."
  }
} finally {
  Remove-Item -Path $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
}
