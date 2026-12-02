# Helpers for the Tablacus Explorer resources in configuration.personal.dsc.yaml.
# Dot-source release.ps1 before this file.

function Get-TablacusDir {
  Join-Path $env:LOCALAPPDATA 'Programs\TablacusExplorer'
}

# Add-ons installed on top of the ones bundled with Tablacus Explorer.
# Zips come from https://tablacus.github.io/TablacusExplorerAddons/<Id>/<Id>_<Version without dots>.zip.
# To upgrade one, change Version and Sha256 (SHA256 of the zip; the site publishes no hashes).
$TablacusAddons = @(
  @{ Id = 'split'; Version = '1.26'; Sha256 = '3a23e0ef80ebdb31d1dfe9810500c68bb0eabd0eaeecc08466866ea67fa9440a' }
  @{ Id = 'inactivepane'; Version = '1.12'; Sha256 = '38b5159e97b860e6f92acdcb8f8c458efd84332a22af9431d16b349f44d7adaf' }
  @{ Id = 'tabgroups'; Version = '1.45'; Sha256 = '0a7d7766c02268603ca603109985289162db03db2a4939c44a61d1cb56d5f709' }
  @{ Id = 'preview'; Version = '1.48'; Sha256 = '4779111a846392fd38eef3fbaffdabf3eddf1cbf0448c1efd4744be5967385c2' }
  @{ Id = 'statusbar'; Version = '1.20'; Sha256 = '53b14f9c695590ef328d7e2ffda13b86aa98fd64511d85a193f10b9a9e016f32' }
  @{ Id = 'sizestatus'; Version = '1.27'; Sha256 = '98dd48f71ad0c817915a52f41d6eacc4c2fb63de4313c55ad27de92185d15202' }
  @{ Id = 'addonsupdater'; Version = '1.11'; Sha256 = 'bf42b8da1e6a6a55b677994846d7b2ce3f53a471c3cc4489c07591675a4fd787' }
)

# Tablacus Explorer saves config\addons.xml when it exits, so changes made while it runs are lost,
# and its executable is locked.
function Assert-TablacusClosed([string]$Dir) {
  $running = Get-Process -Name TE64, TE32 -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -and $_.Path.StartsWith($Dir, [StringComparison]::OrdinalIgnoreCase) }
  if ($running) { throw "Close Tablacus Explorer ($Dir) and run winget configure again" }
}

function Get-TablacusAddonRequire([string]$Dir, [string]$Id) {
  Join-Path $Dir "addons\$Id\config.xml"
}

function Test-TablacusAddons([string]$Dir) {
  -not ($TablacusAddons | Where-Object {
      -not (Test-Release -Name "TablacusExplorer-$($_.Id)" -Sha256 $_.Sha256 -Require (Get-TablacusAddonRequire $Dir $_.Id))
    })
}

function Install-TablacusAddons([string]$Dir) {
  foreach ($addon in $TablacusAddons) {
    $id = $addon.Id
    Install-Release -Name "TablacusExplorer-$id" -Sha256 $addon.Sha256 -Dir (Join-Path $Dir 'addons') -Extract '*' -KeepTree `
      -Require (Get-TablacusAddonRequire $Dir $id) `
      -Url "https://tablacus.github.io/TablacusExplorerAddons/$id/${id}_$($addon.Version.Replace('.', '')).zip"
  }
  Enable-TablacusAddons -Dir $Dir -Id ($TablacusAddons | ForEach-Object { $_.Id })
}

# Adds an enabled entry to config\addons.xml for each add-on that has no entry yet.
# Existing entries are kept, so add-ons disabled in the options dialog stay disabled.
# Without config\addons.xml, Tablacus Explorer reads init\addons.xml, so start from that.
# Enabled and Level follow what the options dialog writes (SaveAddons in script\sync1.js):
# Enabled is a bit set of 1 = script.js, 2 = lang\, 8 = script.vbs, or 4 when none of them exists.
function Enable-TablacusAddons([string]$Dir, [string[]]$Id) {
  $config = Join-Path $Dir 'config\addons.xml'
  $xml = New-Object Xml.XmlDocument
  $xml.Load($(if (Test-Path -LiteralPath $config) { $config } else { Join-Path $Dir 'init\addons.xml' }))
  $missing = $Id | Where-Object { -not $xml.DocumentElement.SelectSingleNode($_) }
  if (-not $missing) { return }
  foreach ($name in $missing) {
    $addonDir = Join-Path $Dir "addons\$name"
    $enabled = 0
    if (Test-Path -LiteralPath (Join-Path $addonDir 'lang') -PathType Container) { $enabled = 2 }
    if (Test-Path -LiteralPath (Join-Path $addonDir 'script.vbs')) { $enabled = $enabled -bor 8 }
    if (Test-Path -LiteralPath (Join-Path $addonDir 'script.js')) { $enabled = $enabled -bor 1 }
    if (-not ($enabled -band 9)) { $enabled = 4 }
    $addonConfig = New-Object Xml.XmlDocument
    $addonConfig.Load((Get-TablacusAddonRequire $Dir $name))
    $level = $addonConfig.SelectSingleNode('/TablacusExplorer/General/Level')
    $entry = $xml.CreateElement($name)
    $entry.SetAttribute('Enabled', [string]$enabled)
    if ($level -and [int]$level.InnerText -gt 0) { $entry.SetAttribute('Level', $level.InnerText) }
    $xml.DocumentElement.AppendChild($entry) | Out-Null
  }
  New-Item -ItemType Directory -Path (Split-Path $config) -Force -ErrorAction Stop | Out-Null
  $xml.Save($config)
}

# Start menu entry for TE64.exe: the zip has no installer.
function Get-TablacusShortcutPath {
  Join-Path ([Environment]::GetFolderPath('Programs')) 'Tablacus Explorer.lnk'
}

function Install-TablacusShortcut([string]$Dir) {
  $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut((Get-TablacusShortcutPath))
  $shortcut.TargetPath = Join-Path $Dir 'TE64.exe'
  $shortcut.WorkingDirectory = $Dir
  $shortcut.Save()
}
