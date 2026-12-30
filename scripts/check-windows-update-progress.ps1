# Run only with an isolated installer and destination. /R relaunches the installed app.
param(
  [Parameter(Mandatory)][string] $Installer,
  [Parameter(Mandatory)][string] $InstallDir,
  [string] $RelaunchTitle
)
$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class HarnessUpdateProbe {
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string name, string title);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern IntPtr GetDlgItem(IntPtr window, int id);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr window, uint command);
    [DllImport("user32.dll")] static extern int GetWindowRgn(IntPtr window, IntPtr region);
    [DllImport("gdi32.dll")] static extern IntPtr CreateRectRgn(int x, int y, int right, int bottom);
    [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr obj);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr SendMessageTimeout(IntPtr window, uint msg, IntPtr w, IntPtr l,
                                            uint flags, uint timeout, out IntPtr result);

    static bool Masked(IntPtr owner) {
        const int NULLREGION = 1;
        IntPtr region = CreateRectRgn(0, 0, 1, 1);
        if (region == IntPtr.Zero) throw new InvalidOperationException("CreateRectRgn failed");
        try {
            return GetWindowRgn(owner, region) == NULLREGION;
        } finally {
            DeleteObject(region);
        }
    }

    static IntPtr VisibleWindow(uint pid, string name, string title) {
        IntPtr window = IntPtr.Zero;
        while ((window = FindWindowEx(IntPtr.Zero, window, name, title)) != IntPtr.Zero) {
            uint owner;
            GetWindowThreadProcessId(window, out owner);
            if (owner == pid && IsWindowVisible(window)) return window;
        }
        return IntPtr.Zero;
    }

    public static bool AppVisible(uint pid, string title) {
        return VisibleWindow(pid, null, title) != IntPtr.Zero;
    }

    public static int Sample(uint installerPid, out string status) {
        const uint GW_OWNER = 4, PBM_GETPOS = 0x408, SMTO_ABORTIFHUNG = 2;
        // Check the MUI wizard even when the replacement disappeared. Exclude
        // the CRC window and any real error prompts, which lack MUI branding.
        IntPtr wizard = VisibleWindow(installerPid, "#32770", null);
        if (wizard != IntPtr.Zero && GetDlgItem(wizard, 1256) != IntPtr.Zero &&
            !Masked(wizard) && IsWindowVisible(wizard)) {
            status = "native installer wizard visible";
            return -2;
        }
        status = "no visible HarnessUpdateProgress";
        IntPtr popup = VisibleWindow(installerPid, "HarnessUpdateProgress", null);
        if (popup != IntPtr.Zero) {
            uint pid;
            IntPtr owner = GetWindow(popup, GW_OWNER);
            status = "popup has no installer owner";
            if (owner == IntPtr.Zero || GetWindowThreadProcessId(owner, out pid) == 0 || pid != installerPid)
                return -1;
            status = "native installer dialog is not masked";
            if (!Masked(owner)) return IsWindowVisible(owner) ? -2 : -1;
            status = "progress query timed out";
            IntPtr result;
            if (SendMessageTimeout(popup, PBM_GETPOS, IntPtr.Zero, IntPtr.Zero,
                                   SMTO_ABORTIFHUNG, 500, out result) == IntPtr.Zero) return -1;
            status = "visible popup with masked owner";
            return result.ToInt32();
        }
        return -1;
    }
}
'@

# NSIS requires /D to be the last option and unquoted, including paths with spaces.
$target = (Get-Item -LiteralPath $InstallDir).FullName
# This is an interactive UI test on a disposable desktop. Hiding the installer
# would change its first ShowWindow call and could suppress the bug under test.
$started = [DateTime]::Now
$run = Start-Process -FilePath $Installer -ArgumentList "/P /R /UPDATE /ARGS /D=$target" -WindowStyle Normal -PassThru
$timer = [Diagnostics.Stopwatch]::StartNew()
$first = $last = $null
$wizardVisible = $false
$observed = [Collections.Generic.HashSet[string]]::new()
try {
  # Wait only for this installer, not the app it starts on the disposable runner.
  while (-not $run.WaitForExit(75)) {
    if ($timer.Elapsed.TotalMinutes -gt 10) {
      $run.Kill()
      throw "Installer timed out. Observed $($observed -join ', ')"
    }
    $status = ''
    $percent = [HarnessUpdateProbe]::Sample($run.Id, [ref] $status)
    [void] $observed.Add($status)
    if ($percent -eq -2) { $wizardVisible = $true }
    # 100 comes from POSTINSTALL. Require movement during extraction itself.
    if ($percent -ge 0 -and $percent -lt 100) {
      if ($null -eq $first) { $first = $percent }
      $last = $percent
    }
  }
  if ($run.ExitCode -ne 0) { throw "Restart update failed with exit code $($run.ExitCode). Observed $($observed -join ', ')" }
  if ($wizardVisible) { throw "The native NSIS wizard appeared during a successful restart update." }
  if ($null -eq $first -or $last -le $first) {
    throw "No visible update progress ($first -> $last). Observed $($observed -join ', ')"
  }
  Write-Host "Signed installer PID $($run.Id) showed HarnessUpdateProgress with NULLREGION owner ($first% -> $last%)."
} finally {
  $run.Dispose()
}

# The isolated progress fixture has no app. The release workflow also checks
# the actual /R result, including the initially hidden, skipTaskbar main window.
if ($RelaunchTitle) {
  $expected = Join-Path $target 'inspiration-drawer.exe'
  $timer.Restart()
  do {
    foreach ($app in (Get-Process -Name 'inspiration-drawer' -ErrorAction SilentlyContinue)) {
      if ($app.Path -eq $expected -and $app.StartTime -ge $started -and
          [HarnessUpdateProbe]::AppVisible($app.Id, $RelaunchTitle)) {
        Write-Host "Restart update opened the installed app (PID $($app.Id))."
        return
      }
    }
    Start-Sleep -Milliseconds 250
  } while ($timer.Elapsed.TotalSeconds -lt 60)
  throw "Restart update did not reopen a visible main window from $expected."
}
