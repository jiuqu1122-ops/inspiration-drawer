$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
if ($forMcpLaunch -and (Get-Process -Name blender)) {
    [Console]::WriteLine('RUNNING')
    return
}
# The Steam uninstall record contains the library path even on secondary drives.
$keys = @(
    'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*'
    'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
    'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*'
)
$candidates = @(
    if (!$forMcpLaunch) { (Get-Command blender.exe -CommandType Application | Select-Object -First 1).Source }
    foreach ($record in Get-ItemProperty -Path $keys) {
        if ($record.DisplayName -match '^Blender(?:\s+[0-9].*)?$' -and $record.InstallLocation) {
            Join-Path $record.InstallLocation 'blender.exe'
        }
    }
    foreach ($base in @($env:ProgramFiles, "$env:LOCALAPPDATA\Programs")) {
        Get-ChildItem -Path "$base\Blender Foundation\Blender *\blender.exe" -File |
            Sort-Object LastWriteTime -Descending | Select-Object -ExpandProperty FullName
    }
)
foreach ($candidate in $candidates) {
    if ($candidate -and [IO.Path]::IsPathRooted($candidate) -and [IO.File]::Exists($candidate)) {
        if ($forMcpLaunch) {
            # Launch installed Blender only. Never execute a workspace/PATH lookalike.
            if ($candidate -notmatch '^[A-Za-z]:\\') { continue }
            $version = [Diagnostics.FileVersionInfo]::GetVersionInfo($candidate)
            if ($version.ProductName -ne 'Blender' -or $version.OriginalFilename -ne 'blender.exe') { continue }
        }
        [Console]::WriteLine([IO.Path]::GetFullPath($candidate))
        break
    }
}
