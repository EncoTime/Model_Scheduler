<#
.SYNOPSIS
  Model Scheduler cross-platform installer (Windows PowerShell 5.1 / 7+).

.EXAMPLE
  .\scripts\install.ps1 -Platform agy
  .\scripts\install.ps1 -Platform dsh -Profile web
  .\scripts\install.ps1 -Platform opencode
  .\scripts\install.ps1 -Platform codex
  .\scripts\install.ps1 -Platform agy -DryRun
#>
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('agy', 'dsh', 'opencode', 'codex')]
  [string]$Platform,

  [string]$Version = 'latest',

  [string]$Repo = 'EncoTime/Model_Scheduler',

  [string]$Profile = 'web',

  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

if ($PSVersionTable.PSVersion.Major -lt 6) {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
}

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
$localAppData = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $HOME 'AppData\Local' }
$opencodeTargetDir = Join-Path $localAppData 'opencode\plugins\opencode-model-scheduler'
$codexHomeDir = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $HOME '.codex' }
$codexMarketplaceDir = Join-Path $codexHomeDir 'marketplaces\model-scheduler-marketplace'

function Test-IsReparsePoint {
  param([Parameter(Mandatory = $true)][System.IO.FileSystemInfo]$Item)
  return (($Item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)
}

function Remove-EntrySafely {
  param([Parameter(Mandatory = $true)][System.IO.FileSystemInfo]$Item)
  if (Test-IsReparsePoint -Item $Item) {
    if ($Item.PSIsContainer) {
      [System.IO.Directory]::Delete($Item.FullName, $false)
    } else {
      [System.IO.File]::Delete($Item.FullName)
    }
    return
  }
  if ($Item.PSIsContainer) {
    $children = Get-ChildItem -LiteralPath $Item.FullName -Force
    foreach ($child in $children) {
      Remove-EntrySafely -Item $child
    }
    [System.IO.Directory]::Delete($Item.FullName, $false)
  } else {
    [System.IO.File]::SetAttributes($Item.FullName, [System.IO.FileAttributes]::Normal)
    [System.IO.File]::Delete($Item.FullName)
  }
}

function Sync-StageToTarget {
  param(
    [Parameter(Mandatory = $true)][string]$StageDir,
    [Parameter(Mandatory = $true)][string]$TargetDir
  )
  New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null
  $stageItems = Get-ChildItem -LiteralPath $StageDir -Force
  foreach ($item in $stageItems) {
    if (Test-IsReparsePoint -Item $item) { continue }
    $destPath = Join-Path $TargetDir $item.Name
    if ($item.PSIsContainer) {
      if (Test-Path -LiteralPath $destPath) {
        $existing = Get-Item -LiteralPath $destPath -Force
        if ((Test-IsReparsePoint -Item $existing) -or (-not $existing.PSIsContainer)) {
          Remove-EntrySafely -Item $existing
        }
      }
      Sync-StageToTarget -StageDir $item.FullName -TargetDir $destPath
    } else {
      if (Test-Path -LiteralPath $destPath) {
        $existing = Get-Item -LiteralPath $destPath -Force
        if ((Test-IsReparsePoint -Item $existing) -or $existing.PSIsContainer) {
          Remove-EntrySafely -Item $existing
        } else {
          [System.IO.File]::SetAttributes($existing.FullName, [System.IO.FileAttributes]::Normal)
        }
      }
      Copy-Item -LiteralPath $item.FullName -Destination $destPath -Force
    }
  }
}

function Remove-StaleEntries {
  param(
    [Parameter(Mandatory = $true)][string]$StageDir,
    [Parameter(Mandatory = $true)][string]$TargetDir
  )
  $targetItems = Get-ChildItem -LiteralPath $TargetDir -Force
  foreach ($item in $targetItems) {
    $candidate = Join-Path $StageDir $item.Name
    if (-not (Test-Path -LiteralPath $candidate)) {
      Remove-EntrySafely -Item $item
    } elseif ($item.PSIsContainer -and -not (Test-IsReparsePoint -Item $item)) {
      Remove-StaleEntries -StageDir $candidate -TargetDir $item.FullName
    }
  }
}

if ($DryRun) {
  Write-Host "[dry-run] Platform: $Platform"
  Write-Host "[dry-run] Checksums URL: $sumsUrl"
  switch ($Platform) {
    'agy' {
      Write-Host "[dry-run] Asset URL: $baseUrl/model-scheduler-plugin.zip"
      Write-Host "[dry-run] Verify SHA-256 against SHA256SUMS.txt"
      Write-Host "[dry-run] Target plugin dir: $agyTargetDir (prunes stale files)"
      Write-Host "[dry-run] Preserves: ~/.gemini/config/config.json and $agyDataDir"
    }
    'dsh' {
      Write-Host "[dry-run] Asset pattern: dsh-model-scheduler-*.tgz (resolved from SHA256SUMS.txt)"
      Write-Host "[dry-run] Verify SHA-256 against SHA256SUMS.txt"
      Write-Host "[dry-run] Install command: dsh plugin --profile $Profile add <verified-tarball.tgz>"
    }
    'opencode' {
      Write-Host "[dry-run] Asset pattern: opencode-model-scheduler-*.tgz (resolved from SHA256SUMS.txt)"
      Write-Host "[dry-run] Verify SHA-256 against SHA256SUMS.txt"
      Write-Host "[dry-run] Target plugin dir: $opencodeTargetDir"
      Write-Host "[dry-run] Next step: register `"$opencodeTargetDir`" in opencode.jsonc plugins[]"
    }
    'codex' {
      Write-Host "[dry-run] Asset pattern: codex-model-scheduler-*.zip (resolved from SHA256SUMS.txt)"
      Write-Host "[dry-run] Verify SHA-256 against SHA256SUMS.txt"
      Write-Host "[dry-run] Marketplace dir: $codexMarketplaceDir"
      Write-Host "[dry-run] Install commands: codex plugin marketplace add `"$codexMarketplaceDir`" && codex plugin add model-scheduler@model-scheduler-marketplace"
    }
  }
  exit 0
}

$tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("model-scheduler-install-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null

try {
  $sumsPath = Join-Path $tmpDir 'SHA256SUMS.txt'
  Write-Host "Downloading checksums from $sumsUrl..."
  Invoke-WebRequest -Uri $sumsUrl -OutFile $sumsPath -UseBasicParsing
  $sumLines = Get-Content -LiteralPath $sumsPath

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
      if ($Platform -eq 'opencode' -and $name -match '^opencode-model-scheduler-[0-9A-Za-z.-]+\.tgz$') {
        $assetName = $name
        $expectedHash = $hash
        break
      }
      if ($Platform -eq 'codex' -and $name -match '^codex-model-scheduler-[0-9A-Za-z.-]+\.zip$') {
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

  $actualHash = (Get-FileHash -LiteralPath $assetPath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actualHash -ne $expectedHash) {
    throw "SHA-256 mismatch for $assetName! Expected: $expectedHash, Actual: $actualHash"
  }
  Write-Host "SHA-256 verified: $actualHash"

  switch ($Platform) {
    'agy' {
      $stageDir = Join-Path $tmpDir 'stage'
      Expand-Archive -LiteralPath $assetPath -DestinationPath $stageDir -Force
      if (-not (Test-Path -LiteralPath (Join-Path $stageDir 'plugin.json'))) {
        throw 'Extracted archive is missing plugin.json.'
      }
      Sync-StageToTarget -StageDir $stageDir -TargetDir $agyTargetDir
      Remove-StaleEntries -StageDir $stageDir -TargetDir $agyTargetDir
      Write-Host "Installed Model Scheduler for Antigravity -> $agyTargetDir"
      Write-Host 'Reload the plugin in Antigravity: Plugins -> Model Scheduler (toggle off/on).'
    }
    'dsh' {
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
    'opencode' {
      $tarExe = if ($env:SystemRoot -and (Test-Path -LiteralPath (Join-Path $env:SystemRoot 'System32\tar.exe'))) {
        Join-Path $env:SystemRoot 'System32\tar.exe'
      } else {
        'tar'
      }
      if (-not (Get-Command $tarExe -ErrorAction SilentlyContinue)) {
        throw 'Required command not found: tar'
      }
      $stageDir = Join-Path $tmpDir 'stage'
      New-Item -ItemType Directory -Path $stageDir -Force | Out-Null
      Push-Location -LiteralPath $tmpDir
      try {
        & $tarExe -xzf $assetName -C stage --strip-components=1
        if ($LASTEXITCODE -ne 0) {
          throw "tar extraction failed with exit code $LASTEXITCODE"
        }
      } finally {
        Pop-Location
      }
      if (-not (Test-Path -LiteralPath (Join-Path $stageDir 'package.json'))) {
        throw 'Extracted OpenCode archive is missing package.json.'
      }
      Sync-StageToTarget -StageDir $stageDir -TargetDir $opencodeTargetDir
      Remove-StaleEntries -StageDir $stageDir -TargetDir $opencodeTargetDir
      Write-Host "Installed Model Scheduler for OpenCode -> $opencodeTargetDir"
      Write-Host 'Ensure your opencode.jsonc includes:'
      Write-Host ("  { `"plugins`": [`"" + ($opencodeTargetDir -replace '\\', '\\') + "`"] }")
    }
    'codex' {
      if (-not (Get-Command codex -ErrorAction SilentlyContinue)) {
        throw 'Required command not found: codex'
      }
      $stageDir = Join-Path $tmpDir 'stage'
      Expand-Archive -LiteralPath $assetPath -DestinationPath $stageDir -Force
      if (-not (Test-Path -LiteralPath (Join-Path $stageDir '.agents\plugins\marketplace.json')) -or -not (Test-Path -LiteralPath (Join-Path $stageDir 'plugins\model-scheduler\plugin.json'))) {
        throw 'Extracted Codex archive is missing marketplace metadata or plugin.json.'
      }
      Sync-StageToTarget -StageDir $stageDir -TargetDir $codexMarketplaceDir
      Remove-StaleEntries -StageDir $stageDir -TargetDir $codexMarketplaceDir
      Write-Host "Installed Codex marketplace files -> $codexMarketplaceDir"
      $prevEap = $ErrorActionPreference
      $ErrorActionPreference = 'Continue'
      try {
        $addOut = & codex plugin marketplace add $codexMarketplaceDir 2>&1
        if ($LASTEXITCODE -ne 0) {
          $addText = ($addOut | Out-String)
          if ($addText -match 'already added from a different source') {
            Write-Warning 'Marketplace points to a different local directory; replacing registration...'
            $remOut = & codex plugin marketplace remove model-scheduler-marketplace 2>&1
            if ($LASTEXITCODE -ne 0) {
              throw "codex plugin marketplace remove failed with exit code $LASTEXITCODE`: $remOut"
            }
            $readdOut = & codex plugin marketplace add $codexMarketplaceDir 2>&1
            if ($LASTEXITCODE -ne 0) {
              throw "codex plugin marketplace add failed after remove with exit code $LASTEXITCODE`: $readdOut"
            }
          } else {
            throw "codex plugin marketplace add failed with exit code $LASTEXITCODE`: $addOut"
          }
        }
        $pluginOut = & codex plugin add model-scheduler@model-scheduler-marketplace 2>&1
        if ($LASTEXITCODE -ne 0) {
          if (($pluginOut | Out-String) -notmatch 'already\s+installed') {
            throw "codex plugin add failed with exit code $LASTEXITCODE`: $pluginOut"
          }
        }
      } finally {
        $ErrorActionPreference = $prevEap
      }
      Write-Host 'Installed Model Scheduler for OpenAI Codex (model-scheduler@model-scheduler-marketplace).'
    }
  }
} finally {
  Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
}
