<#
.SYNOPSIS
  Model Scheduler cross-platform installer (Windows PowerShell 5.1 / 7+).

.EXAMPLE
  .\scripts\install.ps1 -Platform agy
  .\scripts\install.ps1 -Platform dsh -Profile web
  .\scripts\install.ps1 -Platform opencode
  .\scripts\install.ps1 -Platform codex
  .\scripts\install.ps1 -Platform pi
  .\scripts\install.ps1 -Platform agy -DryRun
#>
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('agy', 'dsh', 'opencode', 'codex', 'pi')]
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
if ($Version -ne 'latest') {
  if ($Version -notmatch '^v?[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z.-]+)?$') {
    throw "Invalid -Version value: $Version"
  }
  if (-not $Version.StartsWith('v')) {
    $Version = "v$Version"
  }
}

$baseUrl = if ($Version -eq 'latest') {
  "https://github.com/$Repo/releases/latest/download"
} else {
  "https://github.com/$Repo/releases/download/$Version"
}

$homeRoot = if ($HOME) { $HOME } else { $env:USERPROFILE }
$sumsUrl = "$baseUrl/SHA256SUMS.txt"
$agyTargetDir = Join-Path $homeRoot '.gemini\config\plugins\model-scheduler'
$agyDataDir = Join-Path $homeRoot '.gemini\antigravity\plugin_data\model-scheduler'
$dshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $homeRoot '.dsh' }
$dshCacheDir = Join-Path $dshHome 'plugin_cache\model-scheduler'
$localAppData = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $homeRoot 'AppData\Local' }
$opencodeTargetDir = Join-Path $localAppData 'opencode\plugins\opencode-model-scheduler'
$codexHomeDir = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $homeRoot '.codex' }
$codexMarketplaceDir = Join-Path $codexHomeDir 'marketplaces\model-scheduler-marketplace'
$piAgentDirTrimmed = if ($env:PI_CODING_AGENT_DIR) { $env:PI_CODING_AGENT_DIR.Trim() } else { '' }
$piAgentDir = if ($piAgentDirTrimmed) { $piAgentDirTrimmed } else { Join-Path $homeRoot '.pi\agent' }
$piTargetDir = Join-Path $piAgentDir 'plugins\pi-model-scheduler'

function Test-IsReparsePoint {
  param([Parameter(Mandatory = $true)][System.IO.FileSystemInfo]$Item)
  return (($Item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)
}

function Invoke-WithRetry {
  param(
    [Parameter(Mandatory = $true)][scriptblock]$Action,
    [int]$MaxAttempts = 4
  )
  for ($attempt = 1; $attempt -le $MaxAttempts; $attempt++) {
    try {
      & $Action
      return
    } catch {
      if ($attempt -ge $MaxAttempts) { throw }
      Start-Sleep -Milliseconds (150 * $attempt)
    }
  }
}

function Remove-EntrySafely {
  param([Parameter(Mandatory = $true)][System.IO.FileSystemInfo]$Item)
  if (Test-IsReparsePoint -Item $Item) {
    Invoke-WithRetry {
      if ($Item.PSIsContainer) {
        [System.IO.Directory]::Delete($Item.FullName, $false)
      } else {
        [System.IO.File]::Delete($Item.FullName)
      }
    }
    return
  }
  if ($Item.PSIsContainer) {
    $children = Get-ChildItem -LiteralPath $Item.FullName -Force
    foreach ($child in $children) {
      Remove-EntrySafely -Item $child
    }
    Invoke-WithRetry {
      try {
        [System.IO.File]::SetAttributes($Item.FullName, [System.IO.FileAttributes]::Normal)
      } catch {}
      [System.IO.Directory]::Delete($Item.FullName, $false)
    }
  } else {
    Invoke-WithRetry {
      [System.IO.File]::SetAttributes($Item.FullName, [System.IO.FileAttributes]::Normal)
      [System.IO.File]::Delete($Item.FullName)
    }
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
      Invoke-WithRetry { Copy-Item -LiteralPath $item.FullName -Destination $destPath -Force }
    }
  }
}

function Sync-WithBackup {
  param(
    [Parameter(Mandatory = $true)][string]$StageDir,
    [Parameter(Mandatory = $true)][string]$TargetDir,
    [Parameter(Mandatory = $true)][string]$TempRoot
  )
  $backupDir = Join-Path $TempRoot ('backup-' + (Split-Path -Leaf $TargetDir))
  if (Test-Path -LiteralPath $backupDir) {
    Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue
  }
  $hadExisting = Test-Path -LiteralPath $TargetDir -PathType Container
  if ($hadExisting) {
    New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
    Sync-StageToTarget -StageDir $TargetDir -TargetDir $backupDir
  }
  try {
    Sync-StageToTarget -StageDir $StageDir -TargetDir $TargetDir
    Remove-StaleEntries -StageDir $StageDir -TargetDir $TargetDir
  } catch {
    if ($hadExisting -and (Test-Path -LiteralPath $backupDir)) {
      Write-Warning "Sync to $TargetDir failed; attempting rollback..."
      try {
        Sync-StageToTarget -StageDir $backupDir -TargetDir $TargetDir
        Remove-StaleEntries -StageDir $backupDir -TargetDir $TargetDir
      } catch {}
    } elseif (-not $hadExisting -and (Test-Path -LiteralPath $TargetDir)) {
      Remove-Item -LiteralPath $TargetDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    throw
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
    'pi' {
      Write-Host "[dry-run] Asset pattern: pi-model-scheduler-*.tgz (resolved from SHA256SUMS.txt)"
      Write-Host "[dry-run] Verify SHA-256 against SHA256SUMS.txt"
      Write-Host "[dry-run] Target plugin dir: $piTargetDir"
      Write-Host "[dry-run] Install command: pi install `"$piTargetDir`" (if pi CLI is available)"
    }
  }
  exit 0
}

if ($Platform -eq 'agy' -and (Test-Path -LiteralPath (Join-Path $agyTargetDir '.marketplace-managed'))) {
  throw "Refusing to overwrite Marketplace-managed plugin at $agyTargetDir (.marketplace-managed marker present). Update via Antigravity Plugins UI instead."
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
      if ($Platform -eq 'pi' -and $name -match '^pi-model-scheduler-[0-9A-Za-z.-]+\.tgz$') {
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
      Sync-WithBackup -StageDir $stageDir -TargetDir $agyTargetDir -TempRoot $tmpDir
      Write-Host "Installed Model Scheduler for Antigravity -> $agyTargetDir"
      Write-Host 'Reload the plugin in Antigravity: Plugins -> Model Scheduler (toggle off/on).'
    }
    'dsh' {
      if (-not (Get-Command dsh -ErrorAction SilentlyContinue)) {
        throw 'Required command not found: dsh'
      }
      New-Item -ItemType Directory -Path $dshCacheDir -Force | Out-Null
      $cachedTarball = Join-Path $dshCacheDir $assetName
      Copy-Item -LiteralPath $assetPath -Destination $cachedTarball -Force
      Write-Host "Installing $assetName into DeepSeek Harness profile '$Profile'..."
      & dsh plugin --profile $Profile add $cachedTarball
      if ($LASTEXITCODE -ne 0) {
        throw "dsh plugin add failed with exit code $LASTEXITCODE"
      }
      Get-ChildItem -LiteralPath $dshCacheDir -Filter 'dsh-model-scheduler-*.tgz' -File | Where-Object { $_.Name -ne $assetName } | Remove-Item -Force -ErrorAction SilentlyContinue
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
      Sync-WithBackup -StageDir $stageDir -TargetDir $opencodeTargetDir -TempRoot $tmpDir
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
      Sync-WithBackup -StageDir $stageDir -TargetDir $codexMarketplaceDir -TempRoot $tmpDir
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
          } elseif ($addText -match 'already (added|configured)') {
            Write-Host 'Marketplace already configured; refreshing plugin...'
          } else {
            throw "codex plugin marketplace add failed with exit code $LASTEXITCODE`: $addOut"
          }
        }
        $pluginOut = & codex plugin add model-scheduler@model-scheduler-marketplace 2>&1
        if ($LASTEXITCODE -ne 0) {
          if (($pluginOut | Out-String) -match 'already\s+installed') {
            Write-Host 'Plugin already installed; reinstalling updated version from marketplace...'
            $remPOut = & codex plugin remove model-scheduler@model-scheduler-marketplace 2>&1
            if ($LASTEXITCODE -ne 0) {
              throw "codex plugin remove failed with exit code $LASTEXITCODE`: $remPOut"
            }
            $readdPOut = & codex plugin add model-scheduler@model-scheduler-marketplace 2>&1
            if ($LASTEXITCODE -ne 0) {
              throw "codex plugin add failed after remove with exit code $LASTEXITCODE`: $readdPOut"
            }
          } else {
            throw "codex plugin add failed with exit code $LASTEXITCODE`: $pluginOut"
          }
        }
      } finally {
        $ErrorActionPreference = $prevEap
      }
      Write-Host 'Installed Model Scheduler for OpenAI Codex (model-scheduler@model-scheduler-marketplace).'
    }
    'pi' {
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
      if (-not (Test-Path -LiteralPath (Join-Path $stageDir 'package.json')) -or -not (Test-Path -LiteralPath (Join-Path $stageDir 'dist\extension.js'))) {
        throw 'Extracted Pi archive is missing package.json or dist\extension.js.'
      }
      Sync-WithBackup -StageDir $stageDir -TargetDir $piTargetDir -TempRoot $tmpDir
      Write-Host "Installed Model Scheduler for Pi Coding Agent -> $piTargetDir"
      if (Get-Command pi -ErrorAction SilentlyContinue) {
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        try {
          $global:LASTEXITCODE = 1
          $piOut = & pi install $piTargetDir 2>&1
          $piExit = $LASTEXITCODE
          $piText = ($piOut | Out-String)
          if ($piExit -eq 0) {
            Write-Host 'Registered Model Scheduler in Pi Coding Agent.'
          } elseif ($piText -match 'already\s+(installed|added|configured)') {
            Write-Host 'Model Scheduler is already registered in Pi Coding Agent; files updated in place.'
          } else {
            throw "pi install failed (exit=$piExit): $piText"
          }
        } finally {
          $ErrorActionPreference = $prevEap
        }
      } else {
        Write-Host "Pi CLI ('pi') not found in PATH. Register the package manually after installing Pi:"
        Write-Host "  pi install `"$piTargetDir`""
        Write-Host 'Or install directly from the distribution branch:'
        Write-Host "  pi install git:github.com/$Repo@dist/pi"
      }
    }
  }
} finally {
  Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
}
