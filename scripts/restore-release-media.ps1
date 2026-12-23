param(
  [string]$Cache = (Join-Path $PSScriptRoot '../src-tauri/target/media-runtime-downloads'),
  [string]$SevenZip = '7z.exe',
  [string]$ReleaseDirectory
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$assets = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'media-runtime/assets.json') -Raw | ConvertFrom-Json
$work = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ('drawer-media-' + [guid]::NewGuid()))
try {
  # The previous release is only a cache. The current source pins each file.
  if (!$ReleaseDirectory) {
    $ReleaseDirectory = $work.FullName
    $base = 'https://github.com/jiuqu1122-ops/inspiration-drawer/releases'
    Invoke-WebRequest "$base/latest/download/latest.json" -OutFile (Join-Path $ReleaseDirectory 'latest.json') -TimeoutSec 45
  }
  $index = Get-Content -LiteralPath (Join-Path $ReleaseDirectory 'latest.json') -Raw | ConvertFrom-Json
  $platform = $index.platforms.'windows-x86_64'
  if ($index.version -notmatch '^\d+\.\d+\.\d+$' -or $platform.sha256 -notmatch '^[a-f0-9]{64}$') { throw 'Invalid release index' }
  $name = "Inspiration.Drawer_$($index.version)_x64-setup.exe"
  $installer = Join-Path $ReleaseDirectory $name
  if ($ReleaseDirectory -eq $work.FullName) {
    Invoke-WebRequest "$base/download/v$($index.version)/$name" -OutFile $installer -TimeoutSec 240
  }
  if ((Get-Item -LiteralPath $installer).Length -ne $platform.size -or
      (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash -ne $platform.sha256) { throw 'Installer verification failed' }
  $entries = $assets.models | ForEach-Object { "h\media-runtime\models\$($_.name)" }
  & $SevenZip e -y "-o$($work.FullName)" $installer @entries
  if ($LASTEXITCODE -ne 0) { throw 'Could not extract archived media' }
  New-Item -ItemType Directory -Path $Cache -Force | Out-Null
  foreach ($model in $assets.models) {
    $file = Join-Path $work.FullName $model.name
    if ((Test-Path -LiteralPath $file -PathType Leaf) -and
        (Get-Item -LiteralPath $file).Length -eq $model.bytes -and
        (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -eq $model.sha256) {
      Move-Item -LiteralPath $file -Destination (Join-Path $Cache $model.sha256) -Force
      Write-Output "Verified cached media from $($index.version): $($model.name)"
    }
  }
} finally {
  Remove-Item -LiteralPath $work.FullName -Recurse -Force
}
