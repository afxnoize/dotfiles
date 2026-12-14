# Upgrades the installed WinGetPackage resources of the given configuration files.
# Packages that are not installed are left alone: winget upgrade only touches installed ones.
# Script resources (release.ps1) are pinned by SHA256 and are not handled here.
param(
  [string[]]$Configuration = @(Join-Path $PSScriptRoot '..\configuration.dev.dsc.yaml')
)

function Get-WinGetPackageId([string]$Path) {
  $isPackage = $false
  $inSettings = $false
  foreach ($line in Get-Content -LiteralPath $Path) {
    if ($line -match '^\s*- resource:\s*(\S+)') {
      $isPackage = $Matches[1] -eq 'Microsoft.WinGet.DSC/WinGetPackage'
      $inSettings = $false
    } elseif ($line -match '^\s*settings:\s*$') {
      $inSettings = $true
    } elseif ($isPackage -and $inSettings -and $line -match '^\s*id:\s*(\S+)') {
      $Matches[1]
      $isPackage = $false
    }
  }
}

$ids = $Configuration | ForEach-Object { Get-WinGetPackageId $_ } | Sort-Object -Unique
$failed = @()
foreach ($id in $ids) {
  Write-Host "==> $id"
  winget upgrade --id $id --exact --source winget --accept-package-agreements --accept-source-agreements --disable-interactivity
  if ($LASTEXITCODE) { $failed += '{0} (0x{1:X8})' -f $id, $LASTEXITCODE }
}

if ($failed) {
  Write-Host "`nNon-zero exit codes:"
  $failed | ForEach-Object { Write-Host "  $_" }
}
