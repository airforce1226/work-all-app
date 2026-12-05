# Local mode smoke check, run by hand on a Windows PC that has the work-all WSL distro (not shipped: tools/stage.sh
# copies no tools/). Each test command goes to bash exactly as the app sends it: one argument after
#   wsl.exe -d work-all -u <user> --cd ~ -e bash -lc <command>
# with the Windows command line quoted the way Node (libuv) quotes it. bash prints its own -c string back
# ($BASH_EXECUTION_STRING), so PASS means the command reached bash byte for byte.
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\wsl-smoke.ps1 [-User <linux user>]
# ASCII only on purpose: Windows PowerShell 5.1 reads a file without a BOM in the ANSI code page.
param([string]$User = '', [string]$Distro = 'work-all')
$ErrorActionPreference = 'Stop'
$wsl = Join-Path $env:SystemRoot 'System32\wsl.exe'

# libuv's quote_cmd_arg: no quotes unless the argument is empty or has a space, tab or double quote; inside
# quotes, backslashes are doubled only before a quote or the closing quote.
function Quote-NodeArg([string]$a) {
  if ($a.Length -eq 0) { return '""' }
  if ($a.IndexOfAny([char[]]@(' ', "`t", '"')) -lt 0) { return $a }
  if ($a.IndexOfAny([char[]]@('"', '\')) -lt 0) { return '"' + $a + '"' }
  $sb = New-Object System.Text.StringBuilder
  [void]$sb.Append('"')
  $bs = 0
  foreach ($c in $a.ToCharArray()) {
    if ($c -eq '\') { $bs++; continue }
    if ($c -eq '"') { [void]$sb.Append('\' * (2 * $bs + 1)); [void]$sb.Append('"') }
    else { [void]$sb.Append('\' * $bs); [void]$sb.Append($c) }
    $bs = 0
  }
  [void]$sb.Append('\' * (2 * $bs))
  [void]$sb.Append('"')
  return $sb.ToString()
}

function Invoke-Wsl([string[]]$argv) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $wsl
  $psi.Arguments = ($argv | ForEach-Object { Quote-NodeArg $_ }) -join ' '
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.StandardOutputEncoding = New-Object System.Text.UTF8Encoding($false)
  $psi.CreateNoWindow = $true
  $p = [System.Diagnostics.Process]::Start($psi)
  $out = $p.StandardOutput.ReadToEnd()
  $err = $p.StandardError.ReadToEnd()
  $p.WaitForExit()
  return @{ Code = $p.ExitCode; Out = $out; Err = $err }
}

if (-not $User) {
  $who = Invoke-Wsl @('-d', $Distro, '-e', 'id', '-un')
  $User = $who.Out.Trim()
  if ($who.Code -ne 0 -or -not $User) { Write-Output "FAIL cannot read the default user of $Distro (exit $($who.Code)): $($who.Err)"; exit 1 }
}
Write-Output "distro $Distro, user $User"

$nl = "`n"
$hangul = "$([char]0xD55C)$([char]0xAE00) $([char]0xACBD)$([char]0xB85C)"
$tests = @(
  @{ Name = 'single quote'; Text = "it's" },
  @{ Name = 'double quotes'; Text = 'say "hi" and ""' },
  @{ Name = 'dollar and backticks'; Text = '$HOME $(id -u) ${x} `id`' },
  @{ Name = 'backslashes'; Text = 'C:\dir\ a\\b\' },
  @{ Name = 'backslash before quote'; Text = 'a\"b\\"c' },
  @{ Name = 'spaces and tab'; Text = "a  b`tc " },
  @{ Name = 'newline'; Text = "line1${nl}line2${nl}" },
  @{ Name = 'hangul'; Text = $hangul },
  @{ Name = 'all of them'; Text = "'`"`$\ ${nl} x\`"y\\`" $hangul" }
)

$fail = 0
foreach ($t in $tests) {
  # Lines after `exit 0` are never run, so any text may follow; bash echoes the whole -c string between markers.
  $cmd = "printf 'WA<%s>WA' `"`$BASH_EXECUTION_STRING`"; exit 0${nl}# " + $t.Text
  $r = Invoke-Wsl @('-d', $Distro, '-u', $User, '--cd', '~', '-e', 'bash', '-lc', $cmd)
  $i = $r.Out.IndexOf('WA<')
  $j = $r.Out.LastIndexOf('>WA')
  $got = if ($i -ge 0 -and $j -gt $i) { $r.Out.Substring($i + 3, $j - $i - 3) } else { $null }
  if ($r.Code -eq 0 -and $got -ceq $cmd) { Write-Output "PASS $($t.Name)" }
  else {
    $fail++
    Write-Output "FAIL $($t.Name) (exit $($r.Code))"
    Write-Output "  sent: $([BitConverter]::ToString([Text.Encoding]::UTF8.GetBytes($cmd)))"
    if ($null -ne $got) { Write-Output "  got:  $([BitConverter]::ToString([Text.Encoding]::UTF8.GetBytes($got)))" } else { Write-Output "  output: $($r.Out) $($r.Err)" }
  }
}
if ($fail) { Write-Output "$fail of $($tests.Count) failed"; exit 1 }
Write-Output "all $($tests.Count) passed"
