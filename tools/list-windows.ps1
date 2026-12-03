# Visible main windows as a JSON array. stdout is JSON only.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
$OutputEncoding = [Console]::OutputEncoding

Add-Type @"
using System;
using System.Runtime.InteropServices;

public static class NativeWins {
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern int GetClassName(IntPtr h, System.Text.StringBuilder s, int n);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int value, int size);

  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int L, T, R, B; }

  public static bool IsCloaked(IntPtr h) {
    int v;
    if (DwmGetWindowAttribute(h, 14, out v, 4) != 0) return false;
    return v != 0;
  }
}
"@

$skipProc = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
foreach ($n in @('TextInputHost','SearchHost','ShellExperienceHost','LockApp','StartMenuExperienceHost')) {
  [void]$skipProc.Add($n)
}

$list = New-Object System.Collections.Generic.List[object]
Get-Process | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero -and $_.MainWindowTitle } | ForEach-Object {
  $h = $_.MainWindowHandle
  if (-not [NativeWins]::IsWindowVisible($h)) { return }
  if ([NativeWins]::IsIconic($h)) { return }
  if ([NativeWins]::IsCloaked($h)) { return }
  if ($skipProc.Contains($_.ProcessName)) { return }
  $r = New-Object NativeWins+RECT
  [void][NativeWins]::GetWindowRect($h, [ref]$r)
  $w = $r.R - $r.L
  $hgt = $r.B - $r.T
  if ($w -lt 16 -or $hgt -lt 16) { return }
  if ($r.L -le -10000 -or $r.T -le -10000) { return }
  $classSb = New-Object System.Text.StringBuilder 256
  [void][NativeWins]::GetClassName($h, $classSb, $classSb.Capacity)
  $list.Add([pscustomobject]@{
    hwnd = ('0x{0:X}' -f $h.ToInt64())
    pid = [int]$_.Id
    processName = $_.ProcessName
    title = $_.MainWindowTitle
    className = $classSb.ToString()
    x = [int]$r.L
    y = [int]$r.T
    w = [int]$w
    h = [int]$hgt
  }) | Out-Null
}

$uniq = @($list | Group-Object { '{0}|{1}' -f $_.pid, $_.title } | ForEach-Object {
  $_.Group | Sort-Object { $_.w * $_.h } -Descending | Select-Object -First 1
})
$json = ConvertTo-Json -InputObject @($uniq) -Compress -Depth 5
if ($args.Count -ge 1 -and $args[0]) {
  [System.IO.File]::WriteAllText($args[0], $json, (New-Object System.Text.UTF8Encoding $false))
} else {
  $json
}
