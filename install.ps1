# Installs Purgatorium on this computer, reachable from this computer only. Saved as %USERPROFILE%\p9m\bin\launcher.ps1,
# this same file is the command p9m that opens, stops and looks after it (p9m help).
#
#   irm https://github.com/csakaszamok/p9m/releases/download/<version>/install.ps1 | iex
#
# For Windows with Docker Desktop, in Windows PowerShell 5.1 and in PowerShell 7. install.sh does the same with the same
# words on macOS and Linux, but is not for users yet. The folder is %USERPROFILE%\p9m, or p9m in the folder that
# $env:P9M_HOME names. This answers yes to the questions:
#
#   & ([scriptblock]::Create((irm https://github.com/csakaszamok/p9m/releases/download/<version>/install.ps1))) --yes
#
# It looks at the computer, asks, and runs docker. What goes into the folder is decided by the released image
# (services/local/run.ts), which gets the folder and no Docker socket. What the image prints is data: only the keys asked
# for are read, and nothing of it is run.
#
# All of it is one block that ends in the last line: PowerShell runs nothing of a text it cannot read whole, so a download
# that was cut off runs nothing. The block is a scope of its own too: nothing of it stays in the window it was pasted into.
# Only ASCII in here: Windows PowerShell reads a file without a byte order mark in the computer's own code page.
& {
param($Given)
# What cannot work, before anything else is asked of this PowerShell
$no = if ("$($ExecutionContext.SessionState.LanguageMode)" -ne 'FullLanguage') { 'This computer lets PowerShell run signed scripts only (a policy, as a company sets one), so Purgatorium cannot be installed or used from here. Ask who looks after the computer.' }
elseif ($PSVersionTable.PSVersion.Major -lt 5) { 'Windows PowerShell 5.1 or PowerShell 7 is needed.' }
elseif ($Host.Name -like '*ISE Host') { 'PowerShell ISE has no terminal: run this in a PowerShell window.' }
if ($no) { Write-Warning $no; if ($PSCommandPath) { exit 1 }; return }

Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# The release fills these in: its tag (v0.28.0), and its image's digest (sha256:...). Without a digest the image that is
# here under the version's tag is taken, and none is pulled (a checkout, the tests)
$P9M_RELEASE = ''
$P9M_DIGEST = ''
# Seconds for the services to get healthy
$P9M_WAIT = 300

$Version = $P9M_RELEASE -creplace '^v', ''
$Image = "ghcr.io/csakaszamok/p9m:$Version" + $(if ($P9M_DIGEST) { "@$P9M_DIGEST" })
$Releases = 'https://github.com/csakaszamok/p9m/releases'
# The first free one of each is taken
$HttpPorts = 80, 8080, 8180, 8280
$HttpsPorts = 443, 8443, 8543, 8643
$ApiPorts = 8081, 8181, 8281
$Ours = 'label=com.docker.compose.project=p9m'
$LastLine = '} $args'
# This very text, however it came: as a file, or pasted
$Text = {}.Ast.Extent.StartScriptPosition.GetFullScript()
# Its file, or nothing
$Self = {}.File

# What is known by now. The functions change it in place, so none of it needs a scope of the user's session.
# Again: how to go on after an error. Left: what a Ctrl+C now leaves, and what to run then. Up: the services are starting.
# Started: what Again is once they did start, if that is another thing
$It = @{
  Code = 0; Yes = $false; Open = $false; Again = ''; Left = ''; Up = $false; Started = ''; HandedOver = $false
  Docker = ''; Engine = ''; EngineVersion = ''; Runtimes = @(); Data = ''; Dir = ''; State = ''; Gvisor = 'yes'; Publish = $false; DockerSaid = ''
  Port = 0; Who = ''; Why = ''; Http = 0; Https = 0; Api = 0; Url = ''; Name = ''; Password = ''; Installed = ''; Next = ''
  Sandboxes = ''; Asleep = $null; Command = 'p9m'; NewWindow = $false; Found = @(); Prefix = ''; NotAll = $false; Work = ''
  Done = ''; GoOn = ''; Source = ''; Folder = ''; Box = ''; Writes = $false; Made = $false; Lock = $null; Keeper = $null
  Console = $null
  Logs = 'docker compose -p p9m logs'
  How = "& ([scriptblock]::Create((irm $Releases/download/v$Version/install.ps1))) --yes"
}

# --- What only Windows has. Small ones: tests/launcher.ps1 puts others in their place where there is no Windows, or where
# the real ones would change the computer it runs on

# The key of the user's own environment variables, under HKEY_CURRENT_USER
$EnvironmentKey = 'Environment'

function Test-Windows { [Environment]::OSVersion.Platform -eq 'Win32NT' }

# May a script that is a file run here? A computer's or a company's policy counts more than -ExecutionPolicy Bypass
function Test-ScriptPolicy {
  foreach ($of in 'HKEY_LOCAL_MACHINE', 'HKEY_CURRENT_USER') {
    $key = "$of\Software\Policies\Microsoft\Windows\PowerShell"
    $on = [Microsoft.Win32.Registry]::GetValue($key, 'EnableScripts', $null)
    if ($null -eq $on) { continue }
    return ($on -eq 1 -and [string] [Microsoft.Win32.Registry]::GetValue($key, 'ExecutionPolicy', '') -ne 'AllSigned')
  }
  $true
}

# Is there a window to ask in, and to open a terminal in?
function Test-Terminal { [Environment]::UserInteractive -and -not [Console]::IsInputRedirected -and -not [Console]::IsOutputRedirected }

# What is typed, or $null: there is nobody to type
function Read-Answer([string] $Question) {
  $Host.UI.Write($Question)
  try { $Host.UI.ReadLine() } catch [Management.Automation.Host.HostException], [InvalidOperationException], [NotSupportedException] { $null }
}

function Get-HomeFolder { if ($env:USERPROFILE) { $env:USERPROFILE } else { [Environment]::GetFolderPath('UserProfile') } }

# Why p9m cannot be in this folder, or nothing
function Get-DriveTrouble([string] $Path) {
  if ($Path -notmatch '^[A-Za-z]:\\') { return 'is not on a drive of this computer (a network path, for example)' }
  if ((New-Object IO.DriveInfo $Path.Substring(0, 1)).DriveType -eq 'Network') { return 'is on a network drive' }
}

# Where a file or folder really is, links followed, in the names and the case it has on the disk; or the text itself
function Get-RealPath([string] $Path) {
  Import-Native
  $file = [P9mLauncher.Native]::CreateFileW($Path, 0, 7, [IntPtr]::Zero, 3, 0x02000000, [IntPtr]::Zero)
  if ($file.IsInvalid) { return $Path }
  try {
    $name = New-Object Text.StringBuilder 32768
    $long = [P9mLauncher.Native]::GetFinalPathNameByHandleW($file, $name, $name.Capacity, 0)
    if ($long -eq 0 -or $long -ge $name.Capacity) { return $Path }
    $name.ToString() -replace '^\\\\\?\\UNC\\', '\\' -replace '^\\\\\?\\', ''
  } finally { $file.Dispose() }
}

# Only p9m sbx needs it, and what compares two names of a folder
function Import-Native {
  if ('P9mLauncher.Native' -as [type]) { return }
  Add-Type -Namespace P9mLauncher -Name Native -MemberDefinition @'
[DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
public static extern Microsoft.Win32.SafeHandles.SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint how, uint flags, IntPtr template);
[DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
public static extern uint GetFinalPathNameByHandleW(Microsoft.Win32.SafeHandles.SafeFileHandle file, System.Text.StringBuilder path, uint size, uint flags);
[DllImport("kernel32.dll")] public static extern IntPtr GetStdHandle(int which);
[DllImport("kernel32.dll")] public static extern bool GetConsoleMode(IntPtr handle, out uint mode);
[DllImport("kernel32.dll")] public static extern bool SetConsoleMode(IntPtr handle, uint mode);
'@
}

# For the shell of a sandbox a Ctrl+C is a key like the others: it goes to it, and does not end this. And how the window took
# keys and showed text before: a program that is cut off may leave it otherwise
function Enter-ConsoleShell {
  Import-Native
  foreach ($which in -10, -11) {
    $handle = [P9mLauncher.Native]::GetStdHandle($which); $mode = [uint32] 0
    if ([P9mLauncher.Native]::GetConsoleMode($handle, [ref] $mode)) { @{ Handle = $handle; Mode = $mode } }
  }
  [Console]::TreatControlCAsInput = $true
}
function Exit-ConsoleShell($State) {
  foreach ($one in @($State)) { if ($one) { [void] [P9mLauncher.Native]::SetConsoleMode($one.Handle, $one.Mode) } }
}

# From other users: the folder is of this user, of the system and of the administrators, and so is all that is made in it.
# .env, with the password in it, is this user's alone. The container writes as this user
function Protect-Path([string] $Path, [bool] $IsFolder) {
  $who = @([Security.Principal.WindowsIdentity]::GetCurrent().User)
  if ($IsFolder) {
    $who += 'S-1-5-18', 'S-1-5-32-544' | ForEach-Object { New-Object Security.Principal.SecurityIdentifier $_ }
    $item = New-Object IO.DirectoryInfo $Path; $list = New-Object Security.AccessControl.DirectorySecurity; $to = 'ContainerInherit, ObjectInherit'
  } else {
    $item = New-Object IO.FileInfo $Path; $list = New-Object Security.AccessControl.FileSecurity; $to = 'None'
  }
  $list.SetAccessRuleProtection($true, $false)
  foreach ($sid in $who) { $list.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule $sid, 'FullControl', $to, 'None', 'Allow')) }
  # Windows PowerShell has them on the item itself, PowerShell 7 beside it
  if ($item.PSObject.Methods['SetAccessControl']) { $item.SetAccessControl($list); $now = $item.GetAccessControl('Access') }
  else { [IO.FileSystemAclExtensions]::SetAccessControl($item, $list); $now = [IO.FileSystemAclExtensions]::GetAccessControl($item, 'Access') }
  # A disk without such lists (exFAT) may take it without a word
  if (-not $now.AreAccessRulesProtected) { throw 'this disk keeps no access rights' }
}

# The user's own PATH as it is written, %NAMES% and all. Kind: String or ExpandString; '': something else, to be left alone
function Get-UserPath {
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($EnvironmentKey)
  if (-not $key) { return @{ Text = ''; Kind = 'ExpandString' } }
  try {
    if ($key.GetValueNames() -notcontains 'Path') { return @{ Text = ''; Kind = 'ExpandString' } }
    $kind = [string] $key.GetValueKind('Path')
    if ('String', 'ExpandString' -notcontains $kind) { return @{ Text = ''; Kind = '' } }
    @{ Text = [string] $key.GetValue('Path', '', 'DoNotExpandEnvironmentNames'); Kind = $kind }
  } finally { $key.Dispose() }
}
function Write-UserPath([string] $Path, [string] $Kind) {
  $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($EnvironmentKey)
  try { if ($Path) { $key.SetValue('Path', $Path, $Kind) } else { $key.DeleteValue('Path', $false) } } finally { $key.Dispose() }
  # Windows tells its programs when a variable is changed this way, also by deleting one that is not there: a new window then
  # has the new PATH
  [Environment]::SetEnvironmentVariable('P9M_NO_SUCH_VARIABLE', [NullString]::Value, 'User')
}

# Does a program listen on this port of 127.0.0.1? The one in WSL is seen too, which Docker may not notice
function Test-PortAnswer([int] $Port) {
  foreach ($at in [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()) {
    if ($at.Port -eq $Port -and '127.0.0.1', '0.0.0.0', '::' -contains $at.Address.ToString()) { return $true }
  }
  $false
}

# The program that has this port, or nothing
function Get-PortProgram([int] $Port) {
  try {
    $of = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction Stop | Sort-Object { $_.LocalAddress -eq '::1' })[0].OwningProcess
    # What Windows itself listens for (IIS, for example) is its process number 4
    if ($of -eq 4) { 'Windows itself (IIS or another web service)' } else { (Get-Process -Id $of -ErrorAction Stop).ProcessName }
  } catch { Write-Debug "port ${Port}: $_" }
}

function Get-NameAddress([string] $Name) {
  try { [Net.Dns]::GetHostAddresses($Name) | ForEach-Object { $_.ToString() } } catch { Write-Debug "${Name}: $_" }
}

# This computer's own IPv4 addresses, which only an admin lets a sandbox reach
function Get-HostAddress {
  foreach ($card in [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {
    if ($card.OperationalStatus -ne 'Up') { continue }
    foreach ($one in $card.GetIPProperties().UnicastAddresses) {
      $a = $one.Address
      if ($a.AddressFamily -eq 'InterNetwork' -and $a.ToString() -notmatch '^(127|169\.254)\.') { $a.ToString() }
    }
  }
}

# Has the VM of Docker Desktop KVM? Asked in the VM itself, as the image may not be here yet. Where there is no WSL, wsl.exe may
# offer to install it and wait: no answer is a no
function Test-VmKvm {
  $wsl = "$env:SystemRoot\System32\wsl.exe"
  [IO.File]::Exists($wsl) -and (Invoke-Program $wsl @('-d', 'docker-desktop', '-u', 'root', '-e', 'test', '-w', '/dev/kvm') -Out hide -Err hide -Limit 15).Code -eq 0
}

# Only for an address that passed Test-Address
function Open-Browser([string] $Url) {
  $about = New-Object Diagnostics.ProcessStartInfo $Url
  $about.UseShellExecute = $true
  try { [void] [Diagnostics.Process]::Start($about); $true } catch { $false }
}

# --- What asks the network

# What the sign-in page of this address answers on this computer, whatever the DNS says of the name: its status, or 0
function Get-PageStatus([Uri] $Url) {
  $client = New-Object Net.Sockets.TcpClient
  try {
    $client.ReceiveTimeout = 5000; $client.SendTimeout = 5000
    if (-not $client.ConnectAsync('127.0.0.1', $Url.Port).Wait(5000)) { return 0 }
    $stream = $client.GetStream()
    if ($Url.Scheme -eq 'https') {
      # Its certificate may be one of the user's own making: nothing is sent to it that is a secret
      $stream = New-Object Net.Security.SslStream $stream, $false, ([Net.Security.RemoteCertificateValidationCallback] { $true })
      # Windows PowerShell may not offer 1.2 by itself. None: the system chooses, 1.2 and newer among them
      $tls = if ($PSVersionTable.PSVersion.Major -lt 6) { 'Tls12' } else { 'None' }
      $stream.AuthenticateAsClient($Url.DnsSafeHost, $null, [Security.Authentication.SslProtocols] $tls, $false)
    }
    $ask = [Text.Encoding]::ASCII.GetBytes("GET /login HTTP/1.1`r`nHost: $($Url.Authority)`r`nConnection: close`r`n`r`n")
    $stream.Write($ask, 0, $ask.Length)
    $line = (New-Object IO.StreamReader $stream).ReadLine()
    if ($line -match '^HTTP/1\.[01] ([1-5][0-9][0-9])( |$)') { [int] $Matches[1] } else { 0 }
  } catch { 0 } finally { $client.Close() }
}

# A file of a release. $false: it did not come, and why is said
function Save-Download([string] $Url, [string] $To) {
  $had = [Net.ServicePointManager]::SecurityProtocol
  $client = New-Object Net.WebClient
  try {
    # Windows PowerShell on an older Windows does not offer it by itself. 0: Windows chooses
    if ([int] $had -ne 0) { [Net.ServicePointManager]::SecurityProtocol = $had -bor [Net.SecurityProtocolType]::Tls12 }
    if ($client.Proxy) { $client.Proxy.Credentials = [Net.CredentialCache]::DefaultNetworkCredentials }
    $client.DownloadFile($Url, $To); $true
  } catch { Write-Trouble $_.Exception.GetBaseException().Message; $false } finally { $client.Dispose(); [Net.ServicePointManager]::SecurityProtocol = $had }
}

function Wait-Second([int] $Seconds) { Start-Sleep -Seconds $Seconds }

# --- End of what the tests replace

function Say([string] $Line) { $Host.UI.WriteLine($Line) }
function Ok([string] $Line) { Say "  ok   $Line" }
function Note([string] $Line) { Say "  !    $Line" }
function Step([string] $Line) { Say "  ...  $Line" }
function Write-Trouble([string] $Line) { $Host.UI.WriteErrorLine($Line) }

# The end of all, from wherever it is called: Invoke-Main catches it. It is no exit, which would close the user's window
function Leave([int] $Code) { $It.Code = $Code; throw (New-Object OperationCanceledException 'p9m-leaves') }
function Die([string] $Line, [int] $Code = 1) { Write-Trouble $Line; Leave $Code }
function Test-Leaving($Problem) { $Problem.Exception.GetBaseException().Message -ceq 'p9m-leaves' }

# Text from elsewhere, before it is shown: nothing in it may steer the window
function Get-Clean([string] $Line) { $Line -replace '[\x00-\x1f\x7f-\x9f]', '' }

# The lines of a program's output, without those that are empty
function Get-LineList([string] $Lines) { $Lines -split "`r?`n" | Where-Object { $_ -ne '' } }

# Get-Value KEY LINES: what the first line KEY=... says
function Get-Value([string] $Key, [string] $Lines) {
  foreach ($line in $Lines -split "`r?`n") { if ($line.StartsWith("$Key=", 'Ordinal')) { return (Get-Clean $line.Substring($Key.Length + 1)) } }
  ''
}
function Get-Number([string] $Line) { if ($Line -match '\A[0-9]{1,9}\z') { [int] $Line } else { 0 } }

# As one would type it
function Get-Quoted([string] $Path) { "'" + ($Path -replace "['\u2018\u2019\u201a\u201b]", '$0$0') + "'" }

# Asked in the window itself. Enter is a yes
function Confirm-Yes([string] $Question) {
  if ($It.Yes) { Say "$Question Go on? yes (--yes)"; return $true }
  if (-not (Test-Terminal)) {
    Die "$Question`nThere is no terminal to ask on. If your answer is yes, run it with --yes ($($It.How)). Nothing was changed."
  }
  $answer = Read-Answer "$Question Go on? [Y/n] "
  if ($null -eq $answer) { Say ''; return $false }
  $answer -match '\A(y|yes)?\z'
}

# --- Programs

# The words as one line, as Windows programs take it apart again (CommandLineToArgvW). PowerShell's own way loses quotes and
# empty words in 5.1, and does otherwise in 7
function ConvertTo-CommandLine([string[]] $Words) {
  $all = foreach ($word in $Words) {
    if ($word -cmatch '\A[A-Za-z0-9_./:=@,-]+\z') { $word } else { '"' + ($word -replace '(\\*)"', '$1$1\"' -replace '(\\+)\z', '$1$1') + '"' }
  }
  $all -join ' '
}

# Invoke-Program FILE WORDS: runs it and waits. Out, Err: show, take (into the answer) or hide. Terminal: it gets the keys too;
# else its input is empty. Without: names that its environment does not get. Limit: after so many seconds it is ended, and its
# exit status is -1. It is not run by PowerShell itself, for which a line on stderr would be an error
function Invoke-Program {
  param([string] $File, [string[]] $Words, [string] $Folder = '', [string[]] $Without = @(), [string] $Out = 'show', [string] $Err = 'show', [switch] $Terminal, [int] $Limit = 0)
  $about = New-Object Diagnostics.ProcessStartInfo
  $about.FileName = $File
  $about.Arguments = ConvertTo-CommandLine $Words
  $about.UseShellExecute = $false
  if ($Folder) { $about.WorkingDirectory = $Folder }
  $about.RedirectStandardInput = -not $Terminal
  $utf8 = New-Object Text.UTF8Encoding $false
  if ($Out -ne 'show') { $about.RedirectStandardOutput = $true; $about.StandardOutputEncoding = $utf8 }
  if ($Err -ne 'show') { $about.RedirectStandardError = $true; $about.StandardErrorEncoding = $utf8 }
  # Docker Desktop's command prints adverts otherwise ("What's next: Try Docker Debug"). Of its own: the user's window keeps its setting
  if ($File -eq $It.Docker) { $about.EnvironmentVariables['DOCKER_CLI_HINTS'] = 'false' }
  foreach ($name in $Without) { [void] $about.EnvironmentVariables.Remove($name) }
  $said = @{ Out = $null; Err = $null }
  $process = [Diagnostics.Process]::Start($about)
  try {
    if (-not $Terminal) { $process.StandardInput.BaseStream.Dispose() }
    if ($Out -ne 'show') { $said.Out = $process.StandardOutput.ReadToEndAsync() }
    if ($Err -ne 'show') { $said.Err = $process.StandardError.ReadToEndAsync() }
    # In steps: PowerShell looks between them whether Ctrl+C was typed
    $clock = [Diagnostics.Stopwatch]::StartNew()
    while (-not $process.WaitForExit(200)) {
      if ($Limit -eq 0 -or $clock.Elapsed.TotalSeconds -lt $Limit) { continue }
      try { $process.Kill() } catch { Write-Debug "it ended by itself: $_" }
      # Its output is not waited for: a program that it started may still have it open
      return @{ Code = -1; Out = ''; Err = ''; Raw = '' }
    }
  } finally {
    # After a Ctrl+C, which the program got too: what follows shall not run beside it
    if (-not $process.HasExited) { [void] $process.WaitForExit(20000) }
  }
  $answer = @{ Code = $process.ExitCode; Out = ''; Err = ''; Raw = '' }
  foreach ($which in 'Out', 'Err') { if ($said[$which]) { $answer[$which] = $said[$which].GetAwaiter().GetResult().TrimEnd("`r", "`n") } }
  if ($said.Out) { $answer.Raw = $said.Out.Result }
  $process.Dispose()
  $answer
}

function Invoke-Docker([string[]] $Words, [string] $Out = 'take', [string] $Err = 'show') { Invoke-Program $It.Docker $Words -Out $Out -Err $Err }

# The PowerShell that this runs in: the command is run by the same one
function Get-PowerShellProgram {
  $me = [Diagnostics.Process]::GetCurrentProcess().MainModule.FileName
  if ([IO.Path]::GetFileNameWithoutExtension($me) -match '\A(powershell|pwsh)\z') { $me } else { "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" }
}
function Get-FileWordList([string] $File, [string[]] $Words) { @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $File) + $Words }

# Another launcher does the rest, in this window, and its end is the end of this one
function Invoke-Launcher([string] $File, [string[]] $Words) {
  Clear-Work
  $It.HandedOver = $true
  Leave (Invoke-Program (Get-PowerShellProgram) (Get-FileWordList $File $Words) -Terminal).Code
}

# --- Docker

# Test-AtLeast HAVE WANTED: of two versions
function Test-AtLeast([string] $Have, [string] $Wanted) {
  $h = @(($Have -replace '\Av', '') -split '[.+-]') + '0', '0', '0'; $w = $Wanted -split '\.'
  foreach ($i in 0..2) { $a = Get-Number $h[$i]; $b = Get-Number $w[$i]; if ($a -ne $b) { return $a -gt $b } }
  $true
}

function Find-DockerProgram {
  # Windows starts no file without an ending, which may lie beside docker.exe for the shells of WSL
  $found = @(Get-Command docker -CommandType Application -ErrorAction SilentlyContinue | Where-Object { [IO.Path]::GetExtension($_.Path) -or -not (Test-Windows) })
  if (-not $found) { Die 'Docker is not installed. Install Docker Desktop (https://docs.docker.com/get-started/get-docker/), start it, then run this again.' }
  $It.Docker = $found[0].Path
}

# Which Docker this is, and that it is one Purgatorium was tried with. Sets Engine, Runtimes and Data, Docker's own folder
function Find-Docker {
  Find-DockerProgram
  $other = ''
  if ((Invoke-Docker '--version' -Err hide).Out -match 'podman') { $other = 'Podman' }
  $at = Get-Clean (Invoke-Docker 'context', 'inspect', '-f', '{{.Endpoints.docker.Host}}' -Err hide).Out
  # By the pipe's own name. Other programs take the one of Docker Desktop, and are known by what they say of themselves
  if (($at -split '/')[-1] -match '\Apodman([-.]|\z)') { $other = 'Podman' }
  elseif ($at -and $at -notlike 'npipe:*') {
    Die "The docker command here speaks to a Docker elsewhere ($at). Purgatorium is installed on the computer you sit at: choose its own Docker (docker context use desktop-linux), then run this again."
  }
  $format = ('OS={{.OperatingSystem}}', 'TYPE={{.OSType}}', 'NAME={{.Name}}', 'ENGINE={{.ServerVersion}}', 'RUNTIMES={{range $name, $r := .Runtimes}}{{$name}} {{end}}', 'DATA={{.DockerRootDir}}') -join '{{println}}'
  $said = Invoke-Docker 'info', '--format', $format -Err take
  $about = $said.Out; $engine = Get-Value ENGINE $about
  if (-not $other -and -not $engine) {
    if ("$about $($said.Err)" -match 'permission denied|access is denied') {
      Die 'You may not use Docker: only the members of the group docker-users may. An administrator adds you to it (net localgroup docker-users YOUR-NAME /add). Then sign out of Windows and in again, and run this again.'
    }
    Die 'Docker is not running. Open Docker Desktop and wait until it says that it runs, then run this again.'
  }
  $os = Get-Value OS $about
  if ((Get-Value TYPE $about) -eq 'windows' -and -not $other) {
    Die 'Docker runs Windows containers now, and Purgatorium is made of Linux containers. Switch it: a right click on the icon of Docker Desktop beside the clock, "Switch to Linux containers...". Then run this again.'
  }
  if ($os -ceq 'Docker Desktop') { $It.Engine = 'desktop' } elseif ($os -match 'Rancher') { $other = 'Rancher Desktop' } elseif (-not $other) { $other = "Docker on `"$os`"" }
  # The machine's name, whole: a computer may be called anything
  if ('lima-rancher-desktop', 'rancher-desktop' -contains (Get-Value NAME $about)) { $other = 'Rancher Desktop' }
  if ((Invoke-Docker 'version', '--format', '{{range .Server.Components}}{{.Name}} {{end}}' -Err hide).Out -match 'Podman') { $other = 'Podman' }
  if ($other) { Die "This is $other, which Purgatorium was not tried with. On Windows it needs Docker Desktop." }
  if (-not (Test-AtLeast $engine '26.0.2')) { Die "Docker Engine $engine is too old: 26.0.2 or newer is needed. Update Docker Desktop, then run this again." }
  $compose = Get-Clean (Invoke-Docker 'compose', 'version', '--short' -Err hide).Out
  if (-not $compose) { Die 'docker compose is missing: update Docker Desktop, then run this again.' }
  if (-not (Test-AtLeast $compose '2.26.0')) { Die "Docker Compose $compose is too old: 2.26.0 or newer is needed. Update Docker Desktop, then run this again." }
  $It.Runtimes = @((Get-Value RUNTIMES $about) -split ' ')
  $It.Data = Get-Value DATA $about
  $It.EngineVersion = $engine
}

# The image's part of the work, on the folder, with no right it does not need. No log: the password is in what it prints, and
# Docker would write that to its disk. Net, As, Right, Mount: see Find-Inside
function Invoke-Image {
  param([string[]] $Words, [string] $Net = 'none', [string] $As = '', [string] $Right = '', [string] $Mount = '', [string] $Err = 'show')
  Invoke-Docker (@('run', '--rm', '--pull', $(if ($P9M_DIGEST) { 'missing' } else { 'never' }), '--network', $Net, '--log-driver', 'none', '--read-only', '--tmpfs', '/tmp', '--cap-drop', 'ALL') +
    @(if ($Right) { '--cap-add', $Right }) + @('--security-opt', 'no-new-privileges') + @(if ($As) { '--user', $As }) +
    @('--mount', "type=bind,source=$($It.Dir),target=/p9m$Mount", $Image, 'node_modules/.bin/tsx', 'services/local/run.ts') + $Words) -Err $Err
}

# docker compose in the folder. What the user's window happens to have counts more for compose than .env: its own settings,
# and every name that the compose files ask for, are taken away first
function Invoke-Compose([string[]] $Words, [string] $Out = 'show', [string] $Err = 'show') {
  $names = @([Environment]::GetEnvironmentVariables().Keys | Where-Object { $_ -match '\ACOMPOSE_' })
  foreach ($file in Get-ComposeFile 'docker-compose*.yml') {
    $names += [regex]::Matches([IO.File]::ReadAllText($file), '\$\{([A-Z][A-Z0-9_]*)') | ForEach-Object { $_.Groups[1].Value }
  }
  Invoke-Program $It.Docker (@('compose', '-p', 'p9m') + $Words) -Folder $It.Dir -Without @($names | Sort-Object -Unique) -Out $Out -Err $Err
}
function Get-ComposeFile([string] $Pattern) { if ([IO.Directory]::Exists($It.Dir)) { [IO.Directory]::GetFiles($It.Dir, $Pattern) } }

# What of the services is not as it should be, as "name (state)"; nothing: all are healthy
function Get-NotReady {
  $ids = @(Get-LineList (Invoke-Docker 'ps', '-a', '-q', '--filter', $Ours, '--filter', 'label=com.docker.compose.oneoff=False' -Err hide).Out)
  if (-not $ids) { return 'no service' }
  $format = '{{index .Config.Labels "com.docker.compose.service"}}|{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}|{{.State.ExitCode}}|{{.HostConfig.RestartPolicy.Name}}'
  $lines = @(Get-LineList (Invoke-Docker (@('inspect', '-f', $format) + $ids) -Err hide).Out)
  if (-not $lines) { return 'no service' }
  $late = foreach ($line in $lines) {
    $name, $state, $health, $code, $restart = (Get-Clean $line) -split '\|'
    if ($state -ceq 'running' -and ($health -ceq '' -or $health -ceq 'healthy')) { continue }
    # Its work is done
    if ($state -ceq 'exited' -and $code -ceq '0' -and ($restart -ceq 'no' -or $restart -ceq '')) { continue }
    "$name ($(if ($state -ceq 'running') { $health } else { $state }))"
  }
  @($late) -join ', '
}
function Test-Running { [bool] (Invoke-Docker 'ps', '-q', '--filter', $Ours).Out }

# --- The folder

# Docker's name for a folder of this computer, and back. A name without a drive is its own
function Get-MountName([string] $Path) { if ($Path -match '\A[A-Za-z]:\\') { '/run/desktop/mnt/host/' + $Path.Substring(0, 1).ToLowerInvariant() + $Path.Substring(2).Replace('\', '/').TrimEnd('/') } else { $Path } }
function Get-FolderName([string] $Path) { if ($Path -match '\A(?:/run/desktop/mnt/host|/host_mnt|/mnt/host)/([a-z])(/.*)\z') { $Matches[1].ToUpperInvariant() + ':' + $Matches[2].Replace('/', '\') } else { $Path } }

# Two names of one folder? Windows does not tell capital letters from small ones
function Test-SameFolder([string] $A, [string] $B) {
  if (-not $A -or -not $B) { return $false }
  $a, $b = foreach ($one in $A, $B) { $one.TrimEnd('\', '/') }
  [string]::Equals($a, $b, 'OrdinalIgnoreCase') -or [string]::Equals((Get-RealPath $a), (Get-RealPath $b), 'OrdinalIgnoreCase')
}
function Join-Name([string] $Folder, [string[]] $Names) { foreach ($name in $Names) { $Folder = [IO.Path]::Combine($Folder, $name) }; $Folder }

function Get-EnvLine([string] $Folder) {
  $file = Join-Name $Folder '.env'
  if ([IO.File]::Exists($file)) { [IO.File]::ReadAllLines($file) }
}
function Test-Install([string] $Folder) { [bool] (Get-EnvLine $Folder | Where-Object { $_ -cmatch '\ACOMPOSE_FILE=.*docker-compose\.local\.yml' }) }
# The command, as a file. Not called p9m.ps1: PowerShell would take that one for the word p9m, before p9m.cmd, and refuse to
# run it, as it runs no script file until it is told to
function Get-CommandFile { Join-Name $It.Dir 'bin', 'launcher.ps1' }

function Find-Folder {
  $parent = if ($env:P9M_HOME) { $env:P9M_HOME } else { Get-HomeFolder }
  if (-not $parent) { Die 'USERPROFILE is not set: name a parent folder with P9M_HOME.' }
  # Whole, and with the long names for short ones (KOVCSV~1)
  try { $full = [IO.Path]::GetFullPath($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($parent)) } catch { $full = '' }
  if (-not $full -or -not [IO.Directory]::Exists($full)) { Die "There is no folder $(Get-Clean $parent)." }
  $It.Dir = Join-Name $full 'p9m'
  $why = Get-DriveTrouble $It.Dir
  if ($why) { Die "The folder $($It.Dir) $why, where Docker cannot keep it. Name another parent folder with P9M_HOME." }
  if ($It.Dir -match '[,"]') { Die "The folder $($It.Dir) has a , or `" in its name, which Docker does not take. Name another parent folder with P9M_HOME." }
  if ((Get-Clean $It.Dir) -cne $It.Dir) { Die 'The name of the folder has a line break or another control character in it. Name another parent folder with P9M_HOME.' }
}

# State: new, started (an install that did not get to its end), installed. A folder that is not ours is refused
function Find-State {
  $It.State = 'new'
  if (-not [IO.Directory]::Exists($It.Dir) -and -not [IO.File]::Exists($It.Dir)) { return }
  if (Test-Install $It.Dir) { $It.State = $(if ([IO.File]::Exists((Get-CommandFile))) { 'installed' } else { 'started' }) }
  elseif ([IO.File]::Exists((Join-Name $It.Dir '.env'))) {
    Die "The folder $($It.Dir) holds an .env that this install did not make (setup.sh makes such a one): nothing was changed. It stays a server's install: update it as the docs say (https://csakaszamok.github.io/p9m/latest/upgrading/), or name another parent folder with P9M_HOME."
  } else {
    # What may be there without an .env, as in services/local/setup.ts
    $foreign = @([IO.Directory]::GetFileSystemEntries($It.Dir) | ForEach-Object { [IO.Path]::GetFileName($_) } | Where-Object { $_ -cnotmatch '\A(bin|\.DS_Store|desktop\.ini|Thumbs\.db|\.env\.[0-9]+\.tmp)\z' } | Select-Object -First 5)
    if ($foreign) { Die "The folder $($It.Dir) holds files that are not of this install ($(Get-Clean ($foreign -join ' '))): nothing was changed. Move them away, or name another parent folder with P9M_HOME." }
  }
}

# Two of them would share networks and volumes, which have fixed names. A stopped one counts, and so does one that Docker
# does not name, or does not say (its error is above)
function Find-Another {
  foreach ($label in $Ours, 'label=com.docker.compose.service=p9m') {
    $said = Invoke-Docker 'ps', '-a', '--filter', $label, '--format', '{{.Label "com.docker.compose.project.working_dir"}}'
    # An empty line is a container whose folder is not named
    $places = if ($said.Code -ne 0) { , '' } elseif ($said.Raw) { ($said.Raw -replace "`r?`n\z", '') -split "`r?`n" } else { @() }
    foreach ($at in $places) { if (-not (Test-SameFolder $at $It.Dir)) { return $(if ($at) { Get-Clean $at } else { 'a folder Docker does not name' }) } }
  }
  ''
}

# Purgatorium's own volumes in Docker, as STACK_VOLUMES in services/local/inventory.ts (a test compares them). Any other of
# project p9m is from a compose file of the user's own
$StackVolumes = @'
p9m_sandboxes p9m_gvisor p9m_registry_data p9m_sablier_data p9m_registry_cache_data p9m_registry_cache_ghcr_data
p9m_sablier_themes p9m_sablier_plugin p9m_registry_conf p9m_docker_filter_traefik p9m_docker_filter_sablier p9m_docker_filter_executor
p9m_p9m_executor p9m_p9m_web p9m_p9m_certs p9m_p9m_login p9m_p9m_login_scripts p9m_p9m_login_key p9m_p9m_inner_ops p9m_p9m_inner_carry
p9m_p9m_registry_key p9m_p9m_registry_cert p9m_p9m_login_invites p9m_p9m_gateway p9m_p9m_keys p9m_p9m_keys_store p9m_p9m_keys_master p9m_p9m_login_gateway p9m_p9m_quota
'@ -split '\s+'

# A container as Get-Whose reads it
$Whose = '{{.Label "com.docker.compose.project"}}|{{.Names}}|{{.Label "p9m.helper"}}|{{.Label "com.docker.compose.project.working_dir"}}'

# Of containers, so written, the project, the name and the kind. That is box for a sandbox's: compose says that its project is
# in /opt/sandboxes, in a folder of the project's name (as services/dockerFilter/p9mRules.ts asks); helper for one of
# Purgatorium's without a project; own for project p9m; other for all else, whatever it is called or uses
function Get-Whose([string[]] $Lines) {
  foreach ($line in $Lines) {
    $project, $name, $helper, $at = $line -split '\|', 4
    $kind = 'other'
    if ($project -ceq 'p9m') { $kind = 'own' }
    elseif (-not $project) { if ($helper) { $kind = 'helper' } }
    elseif ($at -cmatch '\A/opt/sandboxes/(?:[^/]+/)?([^/]+)\z' -and $Matches[1] -ceq $project) { $kind = 'box' }
    @{ Kind = $kind; Project = $project; Name = $name }
  }
}

# What another Purgatorium left in Docker, as a server that was taken down does: its registry, which every first start makes,
# or its sandboxes, each a compose project of its own. Once p9m has started on that nobody can tell whose it was, and p9m
# uninstall would remove it: so before anything is made. p9m_sandboxes alone is only a pointer to a folder, and is made anew
function Confirm-NoLeftover {
  $It.Again = ' Nothing was made.'
  $has = @(Get-DockerList VOLUME)
  $said = Invoke-Docker 'ps', '-a', '--filter', 'volume=p9m_sandboxes', '--format', $Whose
  if ($said.Code -ne 0) { Die "Docker does not say what it has (above).$($It.Again)" }
  $users = @(Get-Whose @(Get-LineList $said.Out))
  $names = @(Get-NamePart $has)
  $pushed = $names -ccontains 'p9m_registry_data'
  if (-not $pushed -and -not $users) { $It.Again = ''; return }

  # The commands below delete, so they name no container that is not a sandbox's or a helper. Who else uses the volume is
  # only said
  $others = @($users | Where-Object { $_.Kind -ceq 'other' } | ForEach-Object { $_.Name } | Sort-Object -Unique)
  # All of those sandboxes' containers, else the rest of them would run on
  $boxes = @($users | Where-Object { $_.Kind -ceq 'box' } | ForEach-Object { $_.Project } | Sort-Object -Unique)
  $It.Found = @($boxes | ForEach-Object { "PROJECT=$_" })
  $said = Invoke-Docker 'ps', '-a', '--format', $Whose
  if ($said.Code -ne 0) { Die "Docker does not say what it has (above).$($It.Again)" }
  $all = @(Get-Whose @(Get-LineList $said.Out) | Where-Object { 'box', 'helper' -ccontains $_.Kind } | ForEach-Object { "$($_.Project)|$($_.Name)" })
  # A helper that was at work in one of them has no project, and would keep its volumes from being removed
  $containers = @(@(Get-OfSandbox $all) + @($users | Where-Object { $_.Kind -ceq 'helper' } | ForEach-Object { $_.Name }) + @(Get-Helper @(Get-OfSandbox $has)) | Sort-Object -Unique)
  $volumes = @($names | Where-Object { $StackVolumes -ccontains $_ })
  $own = @($has | Where-Object { $_ -clike 'p9m|*' } | ForEach-Object { $_.Substring(4) } | Where-Object { $StackVolumes -cnotcontains $_ })
  $at = Get-Clean (Invoke-Docker 'volume', 'inspect', '-f', '{{index .Options "device"}}', 'p9m_sandboxes' -Err hide).Out
  $at = if ($at -clike '/*') { Get-FolderName $at } else { '' }
  # A local install that is still there: its own line. Else what such a line looks like
  $parent = 'D:\path\to\its\parent'; $its = $Version
  if ($at -match '\A(.*)[\\/]p9m[\\/]opt[\\/]sandboxes\z') {
    $there = $Matches[1]; $dir = Join-Name $(if ($there -match '\A([A-Za-z]:)?\z') { "$there\" } else { $there }) 'p9m'
    $theirs = Get-EnvVersion $dir
    if ((Test-Install $dir) -and (Test-Version $theirs)) { $parent = $there; $its = $theirs }
  }
  $lines = @("Docker still has what belongs to a Purgatorium, and there is none in $($It.Dir). An install would take it over, and its p9m uninstall could later delete it$(if ($pushed) { ', with all images that were pushed to its registry' }). Nothing was made.")
  $back = 'go back to its folder and start it there'; $lost = 'If that folder is deleted'
  if ($at) { $lines += "Its sandboxes were in $at." }
  if ("$at/".Replace('\', '/').StartsWith("$($It.Dir)/".Replace('\', '/'), 'OrdinalIgnoreCase')) {
    $lines += 'That folder was deleted. If you still have it, in the trash or a backup, put it back.'
    $back = 'start it there'; $lost = 'If you do not have it any more'
  }
  if ($boxes) { $lines += "These sandboxes of it are still there: $(Get-Clean ($boxes -join ' '))" }
  if ($others) { $lines += "Its volume p9m_sandboxes is also used by $(Get-Clean ($others -join ' ')), which is not Purgatorium's: stop and remove it yourself, or take the volume out of it." }
  $lines += "If it is still needed, ${back}: docker compose up -d. One with a p9m command (a local install) comes back with this line, where P9M_HOME is the folder that its p9m folder is in:"
  $lines += "  `$env:P9M_HOME = $(Get-Quoted $parent); irm $Releases/download/v$its/install.ps1 | iex"
  $lines += "$lost, or nobody needs any of it, this deletes it for good, which cannot be undone. Then this install goes on:"
  if ($containers) { $lines += "  docker rm -f $(Get-Clean ($containers -join ' '))" }
  if (Test-InProject 'ps', '-a') { $lines += '  docker compose -p p9m down --remove-orphans' }
  if ($volumes) { $lines += "  docker volume rm $($volumes -join ' ')" }
  if ($boxes) { $lines += "The volumes of the sandboxes themselves stay. This shows those of $(Get-Clean $boxes[0]): docker volume ls --filter label=com.docker.compose.project=$(Get-Clean $boxes[0])" }
  $lines += 'The networks of its sandboxes, and its sandboxes in deep sleep, are not named here and stay.'
  if ($own) { $lines += "Not of Purgatorium, but from a compose file of your own, and not deleted by this: $(Get-Clean ($own -join ' '))" }
  Die ($lines -join "`n")
}

# Before anything is done with Docker's project p9m, which is told by its name only: another folder's is left alone. Done:
# what to say of what was done
function Confirm-OwnProject([string] $Done) {
  $another = Find-Another
  if ($another) { Die "The Purgatorium (or something else called p9m) that Docker has is from $another, not from $($It.Dir): this command does nothing to it. $Done If this folder had that name before, give it that name again." }
}

# --- Ports

function Test-OurPort([int] $Port) { [bool] (Invoke-Docker 'ps', '-q', '--filter', $Ours, '--filter', "publish=$Port").Out }

# Who has this port, as far as this user may know
function Get-PortOwner([int] $Port) {
  $who = @(Get-LineList (Invoke-Docker 'ps', '--filter', "publish=$Port", '--format', '{{.Names}}').Out)
  if ($who) { return "the container $(Get-Clean $who[0])" }
  $who = Get-Clean (Get-PortProgram $Port)
  if ($who -ceq 'wslrelay') { 'wslrelay (WSL)' } elseif ($who) { $who } else { 'another program' }
}

# Free, or ours already. Else Why says why not. Publish: the image is here, so Docker is asked too, by a container that does
# nothing
function Test-Usable([int] $Port) {
  if (Test-OurPort $Port) { return $true }
  if (Test-PortAnswer $Port) { $It.Who = Get-PortOwner $Port; $It.Why = "port $Port is taken by $($It.Who)"; return $false }
  if (-not $It.Publish) { return $true }
  $said = Invoke-Docker 'run', '--rm', '--pull', 'never', '--entrypoint', 'true', '-p', "127.0.0.1:${Port}:9", $Image -Err take
  if ($said.Code -eq 0) { return $true }
  $It.DockerSaid = (@(Get-LineList "$($said.Out)`n$($said.Err)") | ForEach-Object { Get-Clean $_ }) -join "`n"
  $It.Who = 'refused by Docker'; $It.Why = "Docker cannot take port $Port"
  $false
}

# The first one of them that can be used; none: says who has them
function Find-Port([int[]] $Ports) {
  $taken = @(); $why = ''; $It.DockerSaid = ''
  foreach ($port in $Ports) {
    if (Test-Usable $port) {
      if ($why) { Note "${why}: using $port" }
      return $port
    }
    if (-not $why) { $why = $It.Why }
    $taken += "$port ($($It.Who))"
  }
  Die "None of these ports is free: $($taken -join ', '). Free one of them, then run this again.$(if ($It.DockerSaid) { "`n$($It.DockerSaid)" })"
}

function Find-PortSet {
  $It.Http = Find-Port $HttpPorts
  if ($It.Http -eq 80) { Ok 'port 80 is free' }
  $It.Https = Find-Port $HttpsPorts
  if ($It.Https -eq 443) { Ok 'port 443 is free' }
  $It.Api = Find-Port $ApiPorts
}

# With the image here, Docker itself is asked. A port it does not take gives way to the next
function Confirm-PortSet {
  $It.Publish = $true
  if (-not (Test-Usable $It.Http)) { $It.Http = Find-Port $HttpPorts }
  if (-not (Test-Usable $It.Https)) { $It.Https = Find-Port $HttpsPorts }
  if (-not (Test-Usable $It.Api)) { $It.Api = Find-Port $ApiPorts }
}

# --- The name

# p9m.lvh.me is somebody else's name for 127.0.0.1. The password is typed at it, so it has to lead here, and nowhere else
function Confirm-Name {
  $there = @(Get-NameAddress 'p9m.lvh.me' | ForEach-Object { Get-Clean $_ })
  if (-not $there) { Die 'p9m.lvh.me has no address here: it should be 127.0.0.1, this computer. Either there is no network, or the DNS of a router or a company leaves out names that lead to your own computer ("DNS rebinding protection"): allow lvh.me there, or use another DNS server (1.1.1.1, 8.8.8.8), then run this again.' }
  foreach ($a in $there) {
    if ('127.0.0.1', '::1' -cnotcontains $a) { Die "p9m.lvh.me is $a here, not 127.0.0.1, so your password would go to another computer. The DNS server says so: use another one (1.1.1.1, 8.8.8.8), then run this again." }
  }
  if ($there -cnotcontains '127.0.0.1') { Die 'p9m.lvh.me is only ::1 here, and Purgatorium listens on 127.0.0.1. Use another DNS server (1.1.1.1, 8.8.8.8), then run this again.' }
}

# --- Start

# Every port of ours that is open to more than this computer, as Docker really bound it. In doubt, a line too
function Get-OpenPort {
  $unknown = 'a port that Docker does not name'
  $said = Invoke-Docker 'ps', '-q', '--filter', $Ours
  if ($said.Code -ne 0) { return $unknown }
  $ids = @(Get-LineList $said.Out)
  if (-not $ids) { return '' }
  $said = Invoke-Docker (@('inspect', '-f', '{{$n := .Name}}{{range $p, $all := .NetworkSettings.Ports}}{{range $all}}{{$n}} {{.HostIp}}:{{.HostPort}}{{println}}{{end}}{{end}}') + $ids) -Err hide
  if ($said.Code -ne 0) { return $unknown }
  Get-Clean (@(Get-LineList $said.Out | Where-Object { $_ -cnotmatch ' 127\.0\.0\.1:[0-9]*\z' } | ForEach-Object { $_ -replace '\A/', '' }) -join ' ')
}

function Confirm-Binding {
  $open = Get-OpenPort
  if (-not $open) { return }
  if ((Invoke-Compose 'stop').Code -ne 0) { Die "Other computers can reach Purgatorium ($open), and it could not be stopped. Stop Docker Desktop." }
  Die "Purgatorium was stopped: other computers could have reached it ($open). It may listen on 127.0.0.1 only. Look for what changes the ports in $(Join-Name $It.Dir '.env'): P9M_API_BIND, or a compose file of your own in COMPOSE_FILE."
}

# An address of the form http(s)://name[:port]: only such a one is given to a program
function Test-Address([string] $Url) { $Url -cmatch '\Ahttps?://[A-Za-z0-9][A-Za-z0-9.-]*(:[0-9]{1,5})?\z' -and [Uri]::IsWellFormedUriString($Url, 'Absolute') }

# Does the sign-in page answer? Traefik takes a moment after its start to know it. Asked here whatever the DNS says of the
# name, or whether there is one: that is Confirm-Name's matter
function Test-Page {
  if (-not (Test-Address $It.Url)) { return $true }
  $status = Get-PageStatus $It.Url
  $status -ge 200 -and $status -lt 400
}

# Wait-Ready [SERVICE]: until all are healthy and the sign-in page answers, or until this one service is healthy
function Wait-Ready([string] $Service = '') {
  Step 'waiting until it is ready'
  $clock = [Diagnostics.Stopwatch]::StartNew()
  while ($true) {
    $late = Get-NotReady
    if ($Service) { if (", $late" -cnotmatch ", ($([regex]::Escape($Service)) \(|no service)") { return } }
    elseif (-not $late) {
      if (Test-Page) { return }
      $late = "no answer at $($It.Url)"
    }
    if ($clock.Elapsed.TotalSeconds -ge $P9M_WAIT) { Die "Purgatorium is not ready after $([int] ($P9M_WAIT / 60)) minutes: $late. $($It.Logs) says why.$($It.Again)" }
    Wait-Second 2
  }
}

function Invoke-Up {
  Step 'starting the services'
  $It.Up = $true
  # Orphans: a service that this .env or release no longer has
  $started = (Invoke-Compose 'up', '-d', '--remove-orphans').Code -eq 0
  # At once, and also after a start that failed: a part of it may run
  Confirm-Binding
  if (-not $started) { Die "The services did not start (above).$($It.Again)" }
  if ($It.Started) { $It.Again = $It.Started; $It.Left = $It.Started.TrimStart() }
  Wait-Ready
  Confirm-Binding
  $It.Up = $false
  Ok 'Purgatorium runs'
}

# One of the executor's scripts for the admin
function Invoke-Script([string] $File, [string[]] $Words, [string] $Err = 'show') { Invoke-Compose (@('exec', '-T', 'p9m-executor', 'node', "/app/scripts/$File") + $Words) -Out take -Err $Err }

# The sandboxes in FAILED= lines
function Show-Failed([string] $Lines, [string] $What) { foreach ($line in Get-LineList $Lines) { if ($line -cmatch '\AFAILED=(.*)') { Note "$(Get-Clean $Matches[1]) $What" } } }

# Sandboxes: how many run and sleep, in words
function Test-SandboxCount {
  $said = Invoke-Script 'pause.mjs' 'count'
  if ($said.Code -ne 0) { return $false }
  $It.Sandboxes = "$(Get-Number (Get-Value RUNNING $said.Out)) running, $(Get-Number (Get-Value ASLEEP $said.Out)) asleep"
  $true
}

# Those that the last stop put to sleep. The server wakes them by itself too, so how many this call woke says nothing
function Invoke-Wake {
  $said = Invoke-Script 'pause.mjs' 'start'
  if ($said.Code -eq 0) { Show-Failed $said.Out 'did not start: see its page' }
  else { Note 'the sandboxes that p9m stop put to sleep could not be woken (above): start them on their page' }
  if (Test-SandboxCount) { Ok "sandboxes: $($It.Sandboxes)" }
}

# What .env says, by the image
function Read-Setting {
  $said = Invoke-Image 'show'
  if ($said.Code -ne 0) { Leave 1 }
  $It.Url = (Get-Value URL $said.Out) -replace '/\z', ''; $It.Name = Get-Value USER $said.Out
  $It.Password = Get-Value PASSWORD $said.Out; $It.Installed = Get-Value VERSION $said.Out
  $It.Http = Get-Number (Get-Value HTTP_PORT $said.Out); $It.Https = Get-Number (Get-Value HTTPS_PORT $said.Out); $It.Api = Get-Number (Get-Value P9M_API_PORT $said.Out)
}

function Show-Page {
  if ((Test-Address $It.Url) -and (Open-Browser $It.Url)) { Say "Opening the sign-in page: $($It.Url)" } else { Say "Open the sign-in page in your browser: $($It.Url)" }
}

# --- Install

# No to gVisor leaves the VMs, where this computer has what they need
function Confirm-Gvisor {
  $no = 'Purgatorium needs gVisor here to keep its sandboxes apart from your computer.'
  if (Confirm-Yes "Sandboxes run on gVisor. For that a service (p9m-gvisor) is root inside Docker Desktop's VM and can reach the`nfolders shared into it.") { return }
  if (-not (Test-VmKvm)) { Die "$no Without gVisor each sandbox would be a VM, and for that Docker Desktop's own VM has no KVM (https://csakaszamok.github.io/p9m/latest/install/#the-qemu-runtime-needs-kvm). Nothing was made." }
  if (-not (Confirm-Yes "Without gVisor each sandbox can be a VM of its own (qemu, in beta), which this computer can run. It needs no such service.")) { Die "$no Nothing was made." }
  $It.Gvisor = 'no'
}

# The same asked of Docker itself, once the image is here
function Confirm-Kvm {
  if ((Invoke-Docker 'run', '--rm', '--pull', 'never', '--network', 'none', '--device', '/dev/kvm', '--entrypoint', 'test', $Image, '-w', '/dev/kvm').Code -ne 0) {
    Die "A container cannot use KVM here (above), so no sandbox could run without gVisor.$($It.Again)"
  }
}

# This very launcher, to its last line
function Test-Whole([string] $Lines) {
  $all = $Lines -split "`r?`n"
  $all -ccontains "`$P9M_RELEASE = '$P9M_RELEASE'" -and $all -ccontains "`$P9M_DIGEST = '$P9M_DIGEST'" -and $Lines.TrimEnd("`r", "`n").EndsWith("`n$LastLine", 'Ordinal')
}

function Write-File([string] $Path, [string] $Lines) {
  # In one step, so that no half of it is ever there. UTF-8, and no byte order mark
  $new = "$Path.new"
  [IO.File]::WriteAllText($new, $Lines, (New-Object Text.UTF8Encoding $false))
  if ([IO.File]::Exists($Path)) { [IO.File]::Replace($new, $Path, [NullString]::Value) } else { [IO.File]::Move($new, $Path) }
}

# cmd looks for a program in the folder one is in first, and only then in the PATH: a file p9m.cmd of a project, which its
# sandbox can write, would run for the word p9m there. Nothing of here is asked then, so it is said while p9m does run, by
# Show-OtherP9m: when the folder is opened, and when its terminal ends
$OtherP9m = "is in this folder, and it is not Purgatorium's. In cmd, the word p9m here runs that file, on this computer and not in the sandbox. Delete it if it is not yours. In PowerShell, p9m runs Purgatorium all the same."

# What the word p9m runs. Windows' own PowerShell by its whole path: cmd looks for a program in the folder one is in first,
# which may be a project of anybody's. PSModulePath: PowerShell 7 leaves its own modules there, which 5.1 cannot load.
# One line, read whole: an uninstall deletes this file while it runs. (goto) ends the batch file there, so cmd does not look
# for the deleted file; and the last command hands on the exit status, which exit /b loses for PowerShell and cmd /c
# First of all: is this file where it says it is? Called by its name alone and in quotes ("p9m" sbx .), cmd says that it is in the
# folder one is in, and a launcher.ps1 of that folder would run. Every such way of typing it ends up in that folder, so nothing is
# done there. That is so in the folder bin itself too, where it is right: that cannot be told apart
$CommandLine = '@setlocal & set "P9M_HERE=" & (for %%F in ("%~dp0.") do @for %%C in (.) do @if /i "%%~fF"=="%%~fC" set "P9M_HERE=1") & if defined P9M_HERE (>&2 echo p9m: nothing was done. Type p9m without quotes, and in another folder than its own.& (goto) 2>nul & call "%SystemRoot%\System32\cmd.exe" /d /c exit 1) else set "PSModulePath=" & "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0launcher.ps1" %* & (goto) 2>nul & call "%SystemRoot%\System32\cmd.exe" /d /c exit %%ERRORLEVEL%%'

# p9m.cmd, and with -Whole the launcher it runs too. This very text is saved: nothing is downloaded once more
function Save-CommandFile([switch] $Whole) {
  $bin = Join-Name $It.Dir 'bin'
  try {
    [void] [IO.Directory]::CreateDirectory($bin)
    $cmd = Join-Name $bin 'p9m.cmd'
    # Not without need: the p9m that is running now may be that file
    if (-not [IO.File]::Exists($cmd) -or [IO.File]::ReadAllText($cmd) -cne "$CommandLine`r`n") { Write-File $cmd "$CommandLine`r`n" }
    if ($Whole) { Write-File (Get-CommandFile) $Text }
  } catch { Die "The p9m command could not be written to $bin ($($_.Exception.GetBaseException().Message)).$($It.Again)" }
}

# The command, and its folder in the user's own PATH
function Save-Command {
  $bin = Join-Name $It.Dir 'bin'
  $cmd = Join-Name $bin 'p9m.cmd'
  Save-CommandFile -Whole
  $It.Command = "& $(Get-Quoted $cmd)"
  try { Add-ToPath $bin $cmd } catch { Note "your PATH could not be changed ($($_.Exception.GetBaseException().Message)): the command is $cmd" }
}

function Test-PathEntry([string] $Entry, [string] $Folder) {
  $one = $Entry.Trim().Trim('"')
  $one -and [string]::Equals([Environment]::ExpandEnvironmentVariables($one).TrimEnd('\', '/'), $Folder, 'OrdinalIgnoreCase')
}

# One more entry at the end. All that is there stays as it is written
function Add-ToPath([string] $Bin, [string] $Cmd) {
  $now = Get-UserPath
  if (-not @($now.Text -split ';' | Where-Object { Test-PathEntry $_ $Bin })) {
    # A p9m of the user's own would be the one that is found
    $another = @(Get-Command p9m -CommandType Application -All -ErrorAction SilentlyContinue | Where-Object { -not (Test-SameFolder ([IO.Path]::GetDirectoryName($_.Path)) $Bin) })
    if ($another) { Note "$($another[0].Path) is another program called p9m: this one is $Cmd"; return }
    if (-not $now.Kind -or $Bin -match ';|%.*%') { Note "$Bin cannot be put into your PATH: the command is $Cmd"; return }
    Write-UserPath ($now.Text + $(if ($now.Text -and -not $now.Text.EndsWith(';')) { ';' }) + $Bin) $now.Kind
  }
  $It.Command = 'p9m'
  $It.NewWindow = -not @($env:Path -split ';' | Where-Object { Test-PathEntry $_ $Bin })
}
function Clear-FromPath([string] $Bin) {
  $now = Get-UserPath
  $all = @($now.Text -split ';'); $rest = @($all | Where-Object { -not (Test-PathEntry $_ $Bin) })
  if ($now.Kind -and $rest.Count -ne $all.Count) { Write-UserPath ($rest -join ';') $now.Kind }
}

function Get-Image {
  if ((Invoke-Docker 'image', 'inspect', $Image -Err hide).Code -eq 0) { Ok 'the image is here'; return }
  if (-not $P9M_DIGEST) { Die "The image $Image is not here, and this install.ps1 has no digest to download it by." }
  Step 'downloading (about 1.5 GB the first time)'
  if ((Invoke-Docker 'pull', $Image -Out show).Code -ne 0) { Die "The download did not finish (above).$($It.Again)" }
}

# Protect-Env: after whatever wrote .env, as the image makes the file anew each time. The folder keeps other users out of the
# new one until then
function Protect-Env {
  $file = Join-Name $It.Dir '.env'
  try { Protect-Path $file $false } catch { Die "$file, which has the password in it, could not be kept from the other users of this computer: $($_.Exception.GetBaseException().Message).$($It.Again)" }
}
function Protect-Folder {
  $new = -not [IO.Directory]::Exists($It.Dir)
  try { [void] [IO.Directory]::CreateDirectory($It.Dir) } catch { Die "The folder $($It.Dir) could not be made: $($_.Exception.GetBaseException().Message)." }
  try { Protect-Path $It.Dir $true } catch {
    if ($new) { [IO.Directory]::Delete($It.Dir) }
    Die "The folder $($It.Dir) could not be kept from the other users of this computer: $($_.Exception.GetBaseException().Message). Name another parent folder with P9M_HOME."
  }
}

# setup by the image. The ports and the secrets of an .env that is there stay
function Invoke-Setup([string[]] $More) {
  $words = @('setup', '--engine', $It.Engine, '--http', $It.Http, '--https', $It.Https, '--api', $It.Api, '--addresses', ((Get-HostAddress | Sort-Object -Unique) -join ','), '--version', $Version) + @(if ($P9M_DIGEST) { '--digest', $P9M_DIGEST }) + $More
  $said = Invoke-Image $words
  if ($said.Code -ne 0) { Die "The folder $($It.Dir) could not be set up (above).$($It.Again)" }
  Protect-Env
  $said.Out
}

function Invoke-Install([string[]] $Words) {
  foreach ($word in $Words) {
    if ('--yes', '-y' -ccontains $word) { $It.Yes = $true } else { Die "Unknown option $(Get-Clean $word). How to use it: install.ps1 [--yes]" 2 }
  }
  if (-not $P9M_RELEASE) { Die "This install.ps1 belongs to no release: take the one of a release, $Releases" }
  Find-Folder
  Say "Purgatorium $Version, on this computer only. Folder: $($It.Dir)"
  if (-not (Test-ScriptPolicy)) { Die 'A policy of this computer, as a company sets one, lets no script file run that nobody signed, and the p9m command is such a file. Ask who looks after the computer. Nothing was made.' }
  Find-Docker
  Ok "Docker Desktop (Engine $($It.EngineVersion)) is running"
  $another = Find-Another
  if ($another) { Die "There is a Purgatorium (or something else called p9m) on this computer already, from $another. Two of them would share networks and volumes: nothing was made." }
  Find-State
  if ($It.State -eq 'installed') {
    Ok 'it is installed already'
    # The same version's p9m.cmd may be missing or of an earlier text
    if ((Get-EnvVersion $It.Dir) -ceq $Version) { Save-CommandFile }
    Invoke-Launcher (Get-CommandFile) (@('update', '--open') + @(if ($It.Yes) { '--yes' }))
  }
  # One that goes on from an earlier run has volumes of its own already
  if ($It.State -eq 'new') { Confirm-NoLeftover }
  Find-PortSet
  Confirm-Name
  Ok 'p9m.lvh.me is this computer'
  Confirm-Gvisor

  $It.Again = ' The same line again goes on from here.'
  # An earlier run may have come as far as starting them
  $It.Left = "Purgatorium is not installed yet, and its services do not run.$($It.Again)"
  if (Test-Running) { $It.Left = "Purgatorium is not installed whole, and its services may run.$($It.Again)" }
  if (-not (Test-Whole $Text)) { Die "This install.ps1 did not come whole.$($It.Again)" }
  Get-Image
  if ($It.Gvisor -eq 'no') { Confirm-Kvm }
  Confirm-PortSet
  Protect-Folder
  $out = Invoke-Setup '--gvisor', $It.Gvisor
  # An .env that was there keeps the ports of that run, which may be taken since
  if ((Get-Value NEW $out) -cne 'yes') { Write-PortSet ($It.Http, $It.Https, $It.Api) "The ports could not be set (above).$($It.Again)" }
  Read-Setting
  $It.Left = "Purgatorium is not installed whole, and its services may run.$($It.Again)"
  Invoke-Up
  Save-Command
  $It.Again = ''; $It.Left = ''
  Say "`n  Address:   $($It.Url)`n  User:      $($It.Name)`n  Password:  $($It.Password)  (keep it; ``p9m password`` makes a new one)`n"
  Show-Page
  Say "Later$(if ($It.NewWindow) { ', in a new PowerShell window' }): $($It.Command) open"
  Say "A project's folder in a sandbox, with a terminal: $($It.Command) sbx . in that folder"
}

function Write-PortSet([int[]] $Ports, [string] $Trouble = "") {
  if ((Invoke-Image 'ports', '--http', $Ports[0], '--https', $Ports[1], '--api', $Ports[2]).Code -ne 0) { if ($Trouble) { Die $Trouble } else { Leave 1 } }
  Protect-Env
}

# --- The command

function Show-Help {
  Say @"
p9m: Purgatorium $Version on this computer, in $($It.Dir)

  p9m open                    start it if it does not run, and open the sign-in page
  p9m sbx .                   this folder in a sandbox of its own, and a terminal there; the same one each time
  p9m start                   start it, and wake the sandboxes that p9m stop put to sleep
  p9m stop                    put the running sandboxes to sleep, and stop it
  p9m status                  whether it runs, its address, its sandboxes, whether a newer version is out
  p9m password                a new admin password; everyone is signed out
  p9m ports <http> <https>    other ports, as p9m ports 8080 8443
  p9m logs                    the services' logs, for a bug report
  p9m update [--yes]          go to the newest version, one minor version at a time; there is no way back
  p9m uninstall               remove it; it asks whether the sandboxes and their files go too
"@
}

# For a start: nobody else may have taken a port since the last one
function Confirm-PortFree {
  foreach ($port in $It.Http, $It.Https, $It.Api) {
    if (-not (Test-OurPort $port) -and (Test-PortAnswer $port)) {
      Die "Port $port is taken by $(Get-PortOwner $port), so Purgatorium was not started. Nothing was changed. Stop that program, or give Purgatorium other ports: p9m ports <http> <https>, as p9m ports 8080 8443."
    }
  }
}

function Invoke-Begin {
  Read-Setting
  Confirm-PortFree
  $It.Left = 'Purgatorium may run, or a part of it: p9m start goes on, p9m stop stops it.'
  Invoke-Up
  Invoke-Wake
  $It.Left = ''
}

function Open-Page {
  Read-Setting
  if (Get-NotReady) { Invoke-Begin }
  if ($It.Url -cmatch '://p9m\.lvh\.me(:|\z)') { Confirm-Name }
  Show-Page
}

# The sandboxes that run. Who wakes them again, Busy: what becomes of one that was busy. Asleep: how many, $null: it did not go
function Invoke-Sleep([string] $Who, [string] $Busy) {
  Step 'putting the sandboxes to sleep'
  $It.Asleep = $null
  $said = Invoke-Script 'pause.mjs' 'stop'
  if ($said.Code -ne 0) { Note 'the sandboxes could not be put to sleep (above): those that run go on running'; return }
  $It.Asleep = Get-Number (Get-Value PAUSED $said.Out)
  switch ($It.Asleep) {
    0 { Ok 'no sandbox was put to sleep' }
    1 { Ok "1 sandbox put to sleep: $Who wakes it" }
    default { Ok "$_ sandboxes put to sleep: $Who wakes them" }
  }
  Show-Failed $said.Out "was still busy, as during a long backup, and $Busy"
}

function Invoke-End {
  if (-not (Test-Running)) { Say 'Purgatorium does not run.'; return }
  $It.Left = 'Purgatorium may still run, with sandboxes that sleep already: p9m stop goes on, p9m start wakes them.'
  Invoke-Sleep 'p9m start' 'may go on running: the next p9m start starts it again'
  if ((Invoke-Compose 'stop').Code -ne 0) {
    # Else they sleep on a server that runs
    if ($null -ne $It.Asleep) { Invoke-Wake }
    Die 'Purgatorium could not be stopped (above).'
  }
  Ok 'Purgatorium is stopped'
  if ($null -eq $It.Asleep) { $It.Code = 1 }
}

# Runs it, and says whether it came to its end: a Die in it has said why, and does not end this command
function Test-Done([scriptblock] $What) {
  try { & $What; $true } catch { if (-not (Test-Leaving $_)) { throw }; $It.Code = 0; $false }
}

function Invoke-Password {
  # Only the running one can end the sessions that there are
  if (Get-NotReady) { Invoke-Begin }
  Read-Setting
  $It.Left = "A new password may be in .env already (Select-String '^ADMIN_PASSWORD=' -LiteralPath $(Get-Quoted (Join-Name $It.Dir '.env')) shows it). The old one may still count, and who was signed in may still be: run p9m password again, which makes another one."
  $said = Invoke-Image 'password'
  if ($said.Code -ne 0) { Leave 1 }
  $It.Password = Get-Value PASSWORD $said.Out
  # The new one has to count before the sessions end: else the old one signs in again. A Die in here must not keep the new
  # password from being shown
  $trouble = ''; $It.Up = $true
  if (-not (Test-Done { Protect-Env })) { $trouble = 'Other users of this computer may be able to read the password (above).' }
  if ((Invoke-Compose 'up', '-d', 'p9m-login').Code -ne 0 -or -not (Test-Done { Wait-Ready 'p9m-login' })) {
    $trouble = 'The login service did not start again with it (above): the old password may still count. Run p9m password again.'
  }
  if (-not (Test-Done { Confirm-Binding })) {
    # Stopped, or not even that
    $trouble = 'Nobody was signed out, as other computers could reach Purgatorium (above). Once that is put right, run p9m password again.'
  } elseif (-not $trouble -and (Invoke-Script 'sign-out-all.mjs').Code -ne 0) {
    $trouble = 'Whoever was signed in is still signed in (above). Run p9m password again.'
  }
  $It.Up = $false; $It.Left = ''
  Say "`n  User:      $($It.Name)`n  Password:  $($It.Password)  (keep it: the old one is gone)`n"
  if ($trouble) { Die $trouble }
  Say 'Everyone was signed out.'
}

function Test-Port([string] $Port) { $Port -cmatch '\A[1-9][0-9]{0,4}\z' -and [int] $Port -le 65535 }

function Invoke-PortChange([string[]] $Words) {
  if ($Words.Count -ne 2 -or -not (Test-Port $Words[0]) -or -not (Test-Port $Words[1])) { Die 'How to use it: p9m ports <http> <https>, as p9m ports 8080 8443' 2 }
  $http, $https = [int[]] $Words
  if ($http -eq $https) { Die 'The two ports have to be different. Nothing was changed.' }
  Read-Setting
  # Its container would still have it when Traefik's starts
  if ($http, $https -contains $It.Api) { Die "Port $($It.Api) is the one of Purgatorium's own API: take another. Nothing was changed." }
  $It.Publish = $true
  foreach ($port in $http, $https) { if (-not (Test-Usable $port)) { Die "This does not go: $($It.Why). Nothing was changed." } }
  # The API's port stays, unless it is taken. Another is none of the two, nor one that Traefik has until it starts anew
  $api = Find-Port @(@($It.Api) + $ApiPorts | Where-Object { $http, $https, $It.Http, $It.Https -notcontains $_ })
  $It.Left = "The new ports may be in $(Join-Name $It.Dir '.env') already, and Purgatorium may run, or a part of it: p9m start goes on."
  Write-PortSet ($http, $https, $api)
  Read-Setting
  Invoke-Up
  Invoke-Wake
  $It.Left = ''
  Say "The address is now $($It.Url)"
  Say 'SSH settings and project links that were fetched before have the old ports: fetch them again.'
}

function Show-Status {
  Read-Setting
  $late = Get-NotReady
  # As in an update: .env is a step ahead of this command, so what runs may be of either version
  $whole = $It.Installed -ceq $Version
  $which = if ($whole) { " $($It.Installed)" } else { Save-Between $It.Installed $Version; '' }
  if (-not (Test-Running)) { Say "Purgatorium$which is stopped (p9m start starts it)" }
  elseif ($late) { Say "Purgatorium$which runs, but not all of it is well: $late" }
  else { Say "Purgatorium$which runs" }
  if (-not $whole) { Note "The update to $($It.Installed) did not get to its end.$($It.Again)" }
  Say "  Address:    $($It.Url)"
  Say "  Folder:     $($It.Dir)"
  if (-not $late -and (Test-SandboxCount)) { Say "  Sandboxes:  $($It.Sandboxes)" }
  if (-not $whole) { return }
  # The only thing that asks the network: GitHub's list of releases
  if (Find-Next) { Say "  Newer:      $(if ($It.Next) { "$($It.Next) is out (p9m update)" } else { 'none, this is the newest version' })" }
}

function Show-Log {
  Write-Trouble 'Look through them before you show them to others: they name your sandboxes.'
  $It.Code = (Invoke-Compose 'logs', '--no-color', '--timestamps', '--tail', '1000').Code
}

# --- p9m sbx . : this folder in a sandbox of its own, and its terminal here

# What is typed. Enter is none of the choices
function Read-Choice([string] $Question) {
  $answer = Read-Answer "$Question "
  if ($null -eq $answer) { Say '' }
  "$answer"
}

# One thing more that stays when this ends before the terminal is open, and how to take it back
function Add-Done([string] $What) {
  $It.Done += "`n  - $What"
  $It.Left = "This stays:$($It.Done)`n$($It.GoOn)"
  $It.Again = "`n$($It.Left)"
}

# The folder of the shell that called this, into Folder: where it really is, so that every way to it gives one sandbox
function Find-ProjectFolder {
  try { $here = [IO.Directory]::GetCurrentDirectory() } catch { $here = '' }
  if (-not $here -or -not [IO.Directory]::Exists($here)) { Die 'The folder you are in is gone. Go to one that is there, then run this again.' }
  $It.Folder = Get-RealPath $here
  if ((Get-Clean $It.Folder) -cne $It.Folder) { Die 'The name of this folder has a line break or another control character in it, which Docker does not take. Nothing was made.' }
  $why = Get-DriveTrouble $It.Folder
  if ($why) { Die "The folder $($It.Folder) $why, where Docker cannot give it to a sandbox. Nothing was made." }
  # cmd goes there by itself when it is called from a network path
  if ($env:SystemRoot -and (Test-Within $It.Folder $env:SystemRoot)) {
    Die "$($It.Folder) is a folder of Windows itself, which no sandbox gets. If you came from a network path (\\...), Windows puts a command there: copy the project to a drive of this computer first. Nothing was made."
  }
}

# Is the process that called the keeper still that one? A number is given anew, so its start counts too
function Test-Process([int] $Id, [long] $Born) {
  try { $process = [Diagnostics.Process]::GetProcessById($Id) } catch { return $false }
  try { -not $process.HasExited -and [Math]::Abs($process.StartTime.ToUniversalTime().Ticks - $Born) -lt 10000000 } catch { $false } finally { $process.Dispose() }
}

# What changes .env, starts the services or makes a sandbox is done by one window at a time. A grant would be lost else, and
# one window's start would cut off what the other one makes. An open file nobody else may open: Windows closes it when its
# holder ends, however that is, so none is left behind. As nobody can read it either, who has it is in a file beside it
function Enter-Lock {
  $file = Join-Name $It.Dir '.sbx.lock'; $who = ''; $waits = 0
  while (-not $It.Lock) {
    try { $It.Lock = New-Object IO.FileStream $file, 'OpenOrCreate', 'ReadWrite', 'None' } catch {
      $why = $_.Exception.GetBaseException()
      # 32, 33: another program has it open
      if ($why.GetType() -ne [IO.IOException] -or ((Test-Windows) -and 32, 33 -notcontains ($why.HResult -band 0xffff))) { Die "Nothing can be written to $($It.Dir) ($($why.Message)).$($It.Again)" }
      $had = $who; $who = Get-LockHolder "$file.by"
      if ($who -cne $had) { $waits = 0 }
      # Again every 30 s. One that is not known may be about to write its number there, so a second later
      if ($waits % 30 -eq $(if ($who) { 0 } else { 1 })) {
        Step "another p9m sbx .$(if ($who) { " (process $who)" }) is at work: waiting for it. If it hangs: Ctrl+C in its window$(if ($who) { ", or Stop-Process -Force -Id $who" })"
      }
      $waits++
      Wait-Second 1
    }
  }
  # Only for that line: without it the lock is as good
  try { [IO.File]::WriteAllText("$file.by", "$PID $([Diagnostics.Process]::GetCurrentProcess().StartTime.ToUniversalTime().Ticks)") } catch { Write-Debug "$file.by: $_" }
}
# The number goes first: this process may go on for hours, with its terminal
function Exit-Lock {
  if (-not $It.Lock) { return }
  try { [IO.File]::Delete((Join-Name $It.Dir '.sbx.lock.by')) } catch { Write-Debug ".sbx.lock.by: $_" }
  $It.Lock.Dispose(); $It.Lock = $null
}
# Its number, or empty: not known, or what stands there is of one that has ended
function Get-LockHolder([string] $File) {
  try {
    $text = New-Object IO.StreamReader (New-Object IO.FileStream $File, 'Open', 'Read', 'ReadWrite, Delete')
    try { $line = $text.ReadToEnd() } finally { $text.Dispose() }
  } catch { return '' }
  if ($line -match '\A([0-9]{1,9}) ([0-9]{1,18})\z' -and (Test-Process $Matches[1] $Matches[2])) { $Matches[1] } else { '' }
}

# p9m __awake: a process of its own that starts the sandbox's sleep countdown over as long as the p9m with the terminal
# lives. One that sleeps all the same is not woken: somebody put it to sleep
function Invoke-Keeper([string] $Name, [int] $Id, [long] $Born) {
  while (Test-Process $Id $Born) {
    $seconds = 20
    $said = Invoke-Script 'sbx.mjs' 'awake', $Name -Err hide
    if ($said.Code -eq 0) { $next = Get-Value NEXT $said.Out; $seconds = if ($next -match '\A[0-9]{5,}\z') { 3600 } else { Get-Number $next } }
    $seconds = [Math]::Max(20, [Math]::Min(3600, $seconds))
    while ($seconds -gt 0) {
      if (-not (Test-Process $Id $Born)) { return }
      Wait-Second 5
      $seconds -= 5
    }
  }
}

function Open-Keeper([string] $Name) {
  $me = [Diagnostics.Process]::GetCurrentProcess()
  $about = New-Object Diagnostics.ProcessStartInfo
  $about.FileName = Get-PowerShellProgram
  $about.Arguments = ConvertTo-CommandLine (Get-FileWordList (Get-CommandFile) '__awake', $Name, $me.Id, $me.StartTime.ToUniversalTime().Ticks)
  # No window, and nothing of this one: neither its keys nor its Ctrl+C
  $about.UseShellExecute = $false; $about.CreateNoWindow = $true
  $about.RedirectStandardInput = $true; $about.RedirectStandardOutput = $true; $about.RedirectStandardError = $true
  # Not the project's folder, which could not be renamed or deleted then
  $about.WorkingDirectory = $It.Dir
  $It.Keeper = [Diagnostics.Process]::Start($about)
  $It.Keeper.StandardInput.Close()
}

# Only what can be one goes on to a command
function Get-SandboxName([string] $Lines) { foreach ($line in Get-LineList $Lines) { if ($line -cmatch '\ANAME=([a-z0-9][a-z0-9_-]*)\z') { $Matches[1] } } }

# Box: the sandbox that has this folder, or empty: none has. Writes: it may change the files
function Find-Box {
  $said = Invoke-Script 'sbx.mjs' 'find', '--source', $It.Source
  # Not none: a second one would be made
  if ($said.Code -ne 0) { Die "Whether this folder has a sandbox could not be told (above).$($It.Again)" }
  $names = @(Get-SandboxName $said.Out)
  $It.Box = ''; $It.Writes = $false
  if ($names.Count -eq 0) { return }
  $It.Box = if ($names.Count -eq 1) { $names[0] } else { Read-Box $names }
  $It.Writes = @(Get-LineList $said.Out) -ccontains "WRITES=$($It.Box)"
}

# There may be several, made in the console
function Read-Box([string[]] $Names) {
  $lines = foreach ($i in 1..$Names.Count) { "`n  $i  $($Names[$i - 1])" }
  $answer = Read-Choice "This folder is in $($Names.Count) sandboxes:$(-join $lines)`nWhich one? [1-$($Names.Count)], Enter for none:"
  foreach ($i in 1..$Names.Count) { if ($answer -ceq "$i") { return $Names[$i - 1] } }
  Die 'Nothing was opened.'
}

# Until no sandbox is being made, also by the console: with a new folder in .env the services are made anew, in the middle of
# that. More: what else to say when it does not end
function Wait-OthersMade([string] $More = '') {
  if ((Invoke-Script 'sbx.mjs' 'settled').Code -ne 0) { Die "The services have to start again for this folder, which cuts off a sandbox that is being made, and whether one is, or its end, is not known (above).$More$($It.Again)" }
}

# A new one, into Box, with Made. Without: another window made one meanwhile
function Add-Box {
  $only = @()
  $answer = Read-Choice "The sandbox may read and CHANGE the files in $($It.Folder).`nGo on? [y] yes  [r] read-only  [N] no:"
  if ($answer -eq 'r') { $only = @('--readonly') } elseif ($answer -ne 'y') { Die 'Nothing was made.' }
  Enter-Lock
  # The question may have stood there for long, or another window was waited for
  Find-Box
  if ($It.Box) {
    Exit-Lock
    if (-not $only -or -not $It.Writes) { Note "another window made $($It.Box) for this folder meanwhile: this opens it"; return }
    $answer = Read-Choice "Another window made $($It.Box) for this folder meanwhile, and $($It.Box) may CHANGE the files in it.`nOpen it all the same? [y] yes  [N] no:"
    if ($answer -eq 'y') { return }
    Die 'Nothing was opened, and no read-only sandbox was made.'
  }
  Wait-OthersMade ' Nothing was changed.'
  $allowed = "the folder is in HOST_MOUNT_ROOTS in $(Join-Name $It.Dir '.env'), so sandboxes may be given it. To undo it: delete it there, then p9m start"
  $It.Left = "This may stay:$($It.Done)`n  - $allowed`n$($It.GoOn)"
  $said = Invoke-Image 'allow', '--source', $It.Source, '--p9m', $It.Dir, '--docker', $It.Data
  if ($said.Code -ne 0) { Die "The folder could not be allowed (above).$($It.Again)" }
  if ((Get-Value ADDED $said.Out) -ceq 'yes') { Add-Done $allowed } else { $It.Left = $It.Again.TrimStart(' ') }
  Protect-Env
  # Once more, as one may have begun since. Also when the folder was in there: a run that was cut off may have left it so,
  # without the services knowing
  Wait-OthersMade
  Invoke-Up
  Step 'making the sandbox: a new one takes 2 to 4 minutes, as its image is put into it; after that this folder opens in seconds'
  $It.Left = "The sandbox may still be being made. That goes on by itself: the console and p9m logs show how it gets on, and p9m sbx . in this`nfolder waits for it and opens it. $($It.Left)"
  $said = Invoke-Script 'sbx.mjs' (@('create', '--source', $It.Source) + $only)
  if ($said.Code -ne 0) { Die "There is no sandbox to open (above).$($It.Again)" }
  Exit-Lock
  $names = @(Get-SandboxName $said.Out)
  if (-not $names) { Die "The sandbox was made, but not named.$($It.Again)" }
  $It.Box = $names[0]; $It.Made = $true
  Ok "sandbox $($It.Box), $(Get-Value URL $said.Out)"
}

# What cmd would run for the word p9m in this folder
function Show-OtherP9m {
  $ends = "$env:PATHEXT".Split(';') -ne ''
  if (-not $ends) { $ends = '.COM', '.EXE', '.BAT', '.CMD' }
  try {
    foreach ($file in [IO.Directory]::GetFiles($It.Folder, 'p9m.*')) { $name = [IO.Path]::GetFileName($file); if ($ends -contains $name.Substring(3)) { Note "$name $OtherP9m" } }
  } catch { Write-Debug "what is called p9m here: $_" }
}

function Invoke-Sandbox {
  if (-not (Test-Terminal)) { Die 'p9m sbx . opens a terminal in the sandbox, and there is no terminal here.' }
  if (-not (Get-HomeFolder)) { Die 'USERPROFILE is not set, so nobody can tell whether this folder is your home, which no sandbox gets.' }
  Find-ProjectFolder
  # Its refusals are said by itself
  $said = Invoke-Image 'folder', '--os', 'windows', '--path', $It.Folder, '--home', (Get-RealPath (Get-HomeFolder)), '--p9m', (Get-RealPath $It.Dir), '--docker', $It.Data
  if ($said.Code -ne 0) { Leave 1 }
  $It.Source = Get-Value SOURCE $said.Out
  if (-not $It.Source) { Die 'What Docker calls this folder could not be told. Nothing was made.' }
  # Every letter of the name has to have come through: else Docker would be given another folder
  if ($It.Source -cne (Get-MountName $It.Folder)) { Die 'Docker would be given another folder than this one, as its name, or that of one it is in, has a character that does not come through. Rename it, then run this again. Nothing was made.' }
  # Or another window makes them anew just now
  if (Get-NotReady) { Enter-Lock; if (Get-NotReady) { Invoke-Begin }; Exit-Lock }
  $It.GoOn = 'Run p9m sbx . again in this folder: it goes on from there.'
  $It.Left = 'Nothing was made.'; $It.Again = " $($It.GoOn)"
  Find-Box
  Show-OtherP9m
  if (-not $It.Box) { Add-Box }
  if (-not $It.Made) {
    $It.Left = "The sandbox $($It.Box) was not opened. $($It.GoOn)"
    if (-not $It.Writes) { Note "$($It.Box) has this folder read-only: it cannot change the files here" }
  }
  $It.Left = "The sandbox $($It.Box) stays, and falls asleep by itself. p9m sbx . in this folder opens it again."
  $It.Again = " $($It.Left)"
  if (-not $It.Made) {
    if ((Invoke-Script 'sbx.mjs' 'wake', $It.Box).Code -ne 0) { Die "The sandbox $($It.Box) could not be started (above)." }
    Ok "sandbox $($It.Box)"
  }
  Open-Shell
}

function Open-Shell {
  Open-Keeper $It.Box
  $before = $It.Left
  $It.Left += "`nIf its terminal is still being made, that goes on by itself: the sandbox's page in the console has the container workspace then."
  $said = Invoke-Script 'sbx.mjs' 'shell', $It.Box
  if ($said.Code -ne 0) { Die "The terminal did not open (above).$($It.Again)" }
  $It.Left = $before
  $words = @($said.Out -split "`r?`n" | Where-Object { $_.StartsWith('ARG=', 'Ordinal') } | ForEach-Object { $_.Substring(4) })
  # These words are run, so they have to be of this sandbox
  if ($words.Count -le 4 -or ($words[0..3] -join "`n") -cne ('exec', '-i', '-t', $It.Box -join "`n")) { Die "Purgatorium does not say how the terminal is opened.$($It.Again)" }
  # From here on a Ctrl+C is a key like others, for the shell
  $It.Console = @(Enter-ConsoleShell)
  $code = (Invoke-Program $It.Docker $words -Terminal).Code
  Exit-ConsoleShell $It.Console
  $It.Console = $null
  # Cut off, as by a sandbox that was put to sleep: a program in it may have left the screen, the cursor or the mouse to itself
  if (($code -gt 128 -or $code -lt 0) -and $Host.UI.SupportsVirtualTerminal) {
    $esc = [char] 27
    Say "$esc[?1047l$esc[?25h$esc[?1000l$esc[?1002l$esc[?1003l$esc[?1006l$esc[0m"
  }
  Show-OtherP9m
  Leave $code
}

# --- Update

function Test-Version([string] $Line) { $Line -cmatch '\A[0-9]+\.[0-9]+\.[0-9]+\z' }

# The version in .env, which a step that did not get to its end may have written already
function Get-EnvVersion([string] $Folder) {
  $lines = @(Get-EnvLine $Folder | Where-Object { $_ -cmatch '\AP9M_VERSION=' })
  if ($lines) { Get-Clean (($lines[-1] -creplace '\AP9M_VERSION=', '') -split '@')[0] } else { '' }
}

# Next: the version after Installed, by GitHub's list of releases and the image's rule; empty: there is none
function Find-Next {
  $said = Invoke-Image 'next', '--installed', $It.Installed -Net bridge
  if ($said.Code -ne 0) { return $false }
  $It.Next = Get-Value NEXT $said.Out
  if ($It.Next -and -not (Test-Version $It.Next)) { Note 'what should be the next version is none'; return $false }
  $true
}

function Get-Sha256([string] $File) {
  $sha = [Security.Cryptography.SHA256]::Create()
  try { [BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($File))).Replace('-', '').ToLowerInvariant() } finally { $sha.Dispose() }
}

# The release of the p9m command in the folder. It is saved last, so that is the last step that got to its end
function Get-SavedVersion {
  $file = Get-CommandFile
  if (-not [IO.File]::Exists($file)) { return '' }
  foreach ($line in [IO.File]::ReadAllLines($file)) { if ($line -cmatch "\A\`$P9M_RELEASE = 'v([^']*)'\z") { return (Get-Clean $Matches[1]) } }
  ''
}

# The new files are there, and it is not known of which version the services are
function Save-Between([string] $New, [string] $Old) {
  $It.Left = "The files in $($It.Dir) are those of $New already, and the services may still be those of $Old. There is no way back: p9m update goes on from there."
  $It.Again = " $($It.Left)"
}

# At which version a step ends that has not changed anything yet
function Save-Place {
  $saved = Get-SavedVersion
  if ($saved -ceq $It.Installed) { $It.Left = "Purgatorium is still at $($It.Installed): p9m update goes on from there."; $It.Again = " $($It.Left)" }
  else { Save-Between $It.Installed $(if ($saved) { $saved } else { 'an older version' }) }
  $saved
}

# That release's own launcher does the step. This one only waits for it, and ends as it did
function Invoke-Step([string] $To) {
  [void] (Save-Place)
  Clear-Work
  $work = Join-Name ([IO.Path]::GetTempPath()) "p9m.$([IO.Path]::GetRandomFileName())"
  try { [void] [IO.Directory]::CreateDirectory($work) } catch { Die "No temporary folder could be made.$($It.Again)" }
  $It.Work = $work
  Step "getting the p9m command of $To"
  foreach ($file in 'SHA256SUMS', 'install.ps1') {
    if (-not (Save-Download "$Releases/download/v$To/$file" (Join-Name $work $file))) { Die "$file of $To could not be downloaded.$($It.Again)" }
  }
  $new = Join-Name $work 'install.ps1'
  # One line for just this name, else it is not known what the file should be
  $wanted = @([IO.File]::ReadAllLines((Join-Name $work 'SHA256SUMS')) | Where-Object { $_ -cmatch '\A[0-9a-f]{64} [ *]install\.ps1\z' })
  if ($wanted.Count -ne 1 -or $wanted[0].Substring(0, 64) -cne (Get-Sha256 $new)) { Die "The install.ps1 of $To is not the one that its SHA256SUMS names, so it was not run.$($It.Again)" }
  $lines = [IO.File]::ReadAllLines($new)
  if ($lines -cnotcontains "`$P9M_RELEASE = 'v$To'" -or $lines[-1] -cne $LastLine) { Die "The install.ps1 of $To is not whole, or of another release, so it was not run.$($It.Again)" }
  $next = Join-Name $It.Dir 'bin', 'next.ps1'
  try {
    [void] [IO.Directory]::CreateDirectory((Join-Name $It.Dir 'bin'))
    [IO.File]::Copy($new, $next, $true)
  } catch { Die "Nothing could be written to $(Join-Name $It.Dir 'bin').$($It.Again)" }
  Invoke-Launcher $next (@('--update', $It.Dir) + @(if ($It.Open) { '--open' }) + @(if ($It.Yes) { '--yes' }))
}

# --open is the install line's: then open it, also where there is nothing newer, or a no to it. A step that fails ends before that
function Read-UpdateOption([string[]] $Words) {
  foreach ($word in $Words) {
    if ('--yes', '-y' -ccontains $word) { $It.Yes = $true } elseif ($word -ceq '--open') { $It.Open = $true } else { Die 'How to use it: p9m update [--yes]' 2 }
  }
}

function Invoke-Update {
  Read-Setting
  if ($It.Installed -cne $Version) {
    # .env is a step ahead of this command: that step did not get to its end. It was asked for, and has no way back
    Say "The update to $($It.Installed) did not get to its end: it goes on."
    if (-not (Test-Version $It.Installed)) { Die "$(Join-Name $It.Dir '.env') has no version in P9M_VERSION. Nothing was changed." }
    # A newer patch of it may be what puts it right. A later minor version has to wait until this one ran
    if ((Find-Next) -and $It.Next.StartsWith(($It.Installed -replace '[0-9]+\z', ''), 'Ordinal')) { Invoke-Step $It.Next }
    Invoke-Step $It.Installed
  }
  if (-not (Find-Next)) {
    if (-not $It.Open) { Die 'Whether there is a newer version could not be told (above). Nothing was changed.' }
  } elseif (-not $It.Next) { Say "Purgatorium $($It.Installed) is the newest version." }
  elseif ($It.Open -and -not $It.Yes -and -not (Test-Terminal)) { Note "$($It.Next) is out: p9m update installs it" }
  elseif (Confirm-Yes "Purgatorium $($It.Installed) is installed, and $($It.Next) is out. The update goes to the newest version, one minor version at a time.`nThere is no way back to an older one.") { Invoke-Step $It.Next }
  else { Say 'Nothing was changed.' }
  if ($It.Open) { Open-Page }
}

# One step of an update: the launcher before this one waits for it (Invoke-Step). It was asked there, so nothing is asked here
function Invoke-UpdateHere([string[]] $Words) {
  if (-not $P9M_RELEASE) { Die 'This install.ps1 belongs to no release.' }
  if ($Words) { $It.Dir = $Words[0]; Read-UpdateOption @($Words | Select-Object -Skip 1) }
  if (-not $It.Dir -or -not [IO.Path]::IsPathRooted($It.Dir) -or -not (Test-Install $It.Dir)) { Die "There is no Purgatorium in $(if ($It.Dir) { $It.Dir } else { 'no folder' }). Nothing was changed." }
  $It.Logs = 'p9m logs'
  # The image of this version is not here yet, so .env is read here
  $It.Installed = Get-EnvVersion $It.Dir
  $saved = Save-Place
  $old = if ($saved) { $saved } else { $It.Installed }
  Say "Purgatorium $($It.Installed): update to $Version"
  Find-Docker
  if (-not (Test-Whole $Text)) { Die "This install.ps1 did not come whole.$($It.Again)" }
  [IO.File]::Delete((Join-Name $It.Dir 'bin', 'next.ps1'))
  Get-Image
  Confirm-OwnProject 'Nothing was changed.'
  Read-Setting
  Confirm-PortFree
  # Without --gvisor: that stays as it is. So do the ports and the secrets of an .env that is there
  [void] (Invoke-Setup @())
  Save-Between $Version $old
  $It.Started = " Purgatorium is at $Version now, and there is no way back: p9m update goes on from there."
  Read-Setting
  Invoke-Up
  Invoke-Wake
  Save-Command
  $It.Again = ''; $It.Left = ''; $It.Started = ''
  Ok "Purgatorium is at $Version"
  if (-not (Find-Next)) { Note 'whether there is a newer version could not be told (above): p9m update looks again' }
  elseif ($It.Next) { Invoke-Step $It.Next }
  else { Say "Purgatorium $Version is the newest version." }
  if ($It.Open) { Open-Page }
}

# --- Uninstall

# Found: how much of the user's there is, and the names of what Docker holds for this install, by the image
# (services/local/inventory.ts). The sandboxes' files are root's and other users': it is root here, in a folder it can only
# read, with the one right to pass over whose the files are. Prefix: SANDBOX_PREFIX as the image reads it, which docker
# compose does too: this file's own reading of .env would be a second one
function Find-Inside([string] $Err = 'show') {
  $said = Invoke-Image 'inventory' -As '0:0' -Right DAC_OVERRIDE -Mount ',readonly' -Err $Err
  if ($said.Code -ne 0) { return $false }
  # Whole: a list cut short would look like a computer without sandboxes
  foreach ($key in 'SANDBOXES', 'ARCHIVES', 'BACKUPS', 'PREFIX', 'VOLUME') { if (-not (Get-Value $key $said.Out)) { return $false } }
  $It.Found = @(Get-LineList $said.Out); $It.Prefix = Get-Value PREFIX $said.Out
  if ($It.Prefix -cnotmatch '\A[a-z0-9][a-z0-9_-]*\z') {
    if ($Err -eq 'show') { Note "SANDBOX_PREFIX in $(Join-Name $It.Dir '.env') cannot begin a sandbox's name: correct it" }
    return $false
  }
  $true
}

function Get-Listed([string] $Key) { foreach ($line in $It.Found) { if ($line.StartsWith("$Key=", 'Ordinal')) { $line.Substring($Key.Length + 1) } } }

# The volume of a host folder, or of a base that system folders lie over
$Base = 'p9m_base_sha256[.][0-9a-f]{64}[.][0-9]+[.][0-9]+'

# Those that are ours by their form. What is removed goes by them, so they are not trusted blindly: only a sandbox's (it
# begins with SANDBOX_PREFIX) or Purgatorium's own, a host folder's or a base's volume only in full, and nothing that could
# be an option or a pattern
function Select-Name([string] $Kind, [string[]] $Names) {
  $its = [regex]::Escape($It.Prefix)
  $form = switch -CaseSensitive ($Kind) {
    'CONTAINER' { "$its-[a-z0-9_-]+" }
    'NETWORK' { "$its-[a-z0-9_-]+_[a-z0-9_-]+" }
    'IMAGE' { '[a-z0-9][A-Za-z0-9._/:@-]*' }
    default { "p9m_host_[0-9a-f]{12}|$Base|(?!p9m_(host|base)_)(p9m_[a-z0-9_-]+|$its-[a-z0-9_-]+_[a-z0-9_-]+)" }
  }
  $Names | Where-Object { $_ -cmatch "\A($form)\z" }
}

# All that Docker has of it, as "<compose project>|<name>" lines
function Get-DockerList([string] $Kind) {
  $words = switch -CaseSensitive ($Kind) {
    'CONTAINER' { 'ps', '-a', '--format', '{{.Label "com.docker.compose.project"}}|{{.Names}}' }
    'NETWORK' { 'network', 'ls', '--format', '{{.Label "com.docker.compose.project"}}|{{.Name}}' }
    'VOLUME' { 'volume', 'ls', '--format', '{{.Label "com.docker.compose.project"}}|{{.Name}}' }
  }
  $said = Invoke-Docker $words
  if ($said.Code -ne 0) { Die "Docker does not say what it has (above).$($It.Again)" }
  Get-LineList $said.Out
}
function Get-NamePart([string[]] $Lines) { foreach ($line in $Lines) { $line.Substring($line.IndexOf('|') + 1) } }

# Of such lines the names that belong to a sandbox, by the compose project, which is the name of its folder: so whatever its
# file says, and if nobody can read it. The container that holds its system folders has no project, but its name. Own: only
# those with a name of that sandbox
function Get-OfSandbox([string[]] $Lines, [switch] $Own) {
  $boxes = @(Get-Listed PROJECT)
  foreach ($line in $Lines) {
    $project, $name = $line -split '\|', 2
    if ($project -ceq '' -and $name -cmatch '\A(.*)-holder\z') { $project = $Matches[1] }
    if ($boxes -cnotcontains $project) { continue }
    if (-not $Own -or $name -ceq $project -or $name.StartsWith("$project-", 'Ordinal') -or $name.StartsWith("${project}_", 'Ordinal')) { $name }
  }
}

# What is removed: ours by the list or by its sandbox, by its form too, and in Docker, compared whole
function Get-There([string] $Kind) {
  $has = @(Get-DockerList $Kind); $all = @(Get-NamePart $has)
  Select-Name $Kind (@(Get-Listed $Kind) + @(Get-OfSandbox $has -Own)) | Where-Object { $all -ccontains $_ } | Sort-Object -Unique -CaseSensitive
}

# Purgatorium's helper containers (label p9m.helper) that hold one of these volumes. Docker compares the names whole
function Get-Helper([string[]] $Volumes) {
  # Without a volume it would be all of them, those of another Purgatorium too
  if (-not $Volumes) { return }
  $said = Invoke-Docker (@('ps', '-a', '--filter', 'label=p9m.helper') + @($Volumes | ForEach-Object { '--filter', "volume=$_" }) + @('--format', '{{.Names}}'))
  if ($said.Code -ne 0) { Die "Docker does not say what it has (above).$($It.Again)" }
  Get-LineList $said.Out
}

# What is large and may be of use to another Purgatorium on this Docker, or to nobody: nothing says which. So it is named,
# and stays. A base that a container uses is not named
function Show-OtherVolume {
  $said = Invoke-Docker 'volume', 'ls', '--format', '|{{.Name}}' -Err hide
  foreach ($name in Get-NamePart @(Get-LineList $said.Out)) {
    if ($name -cnotmatch "\A(p9m-restic-cache|$Base)\z") { continue }
    $users = Invoke-Docker 'ps', '-a', '-q', '--filter', "volume=$name" -Err hide
    if ($users.Code -ne 0 -or $users.Out) { continue }
    $what = if ($name -ceq 'p9m-restic-cache') { 'the cache of the backups' } else { 'the system folders of an image' }
    Say "Still in Docker, and maybe large: $what. If no other Purgatorium on this Docker needs it: docker volume rm $name"
  }
}

# Helpers that were at work when the server was stopped: a measurement of the disk, a backup, a copy. Nobody waits for them
# any more, and one that has ended may stay for good. It keeps its volumes and Purgatorium's image from being removed. They
# have no name to know them by, only what they hold
function Clear-Helper {
  $volumes = @(Get-There VOLUME)
  $ids = @(Get-Helper $volumes)
  if (-not $ids) { return }
  # Stopped first: a backup then takes its lock off the repository, for which it gets the 20 seconds that the server gives
  # it. Most go by themselves after that, maybe just as they are removed here, so what counts is not how that ended but
  # what is there after it
  [void] (Invoke-Docker (@('stop', '-t', '20') + $ids) -Err hide)
  [void] (Invoke-Docker (@('rm', '-f', '-v') + $ids) -Err hide)
  if (-not @(Get-Helper $volumes)) { return }
  Wait-Second 1
  $ids = @(Get-Helper $volumes)
  if (-not $ids) { return }
  $It.NotAll = $true
  Note "a helper container of Purgatorium's could not be removed. Try it yourself: docker rm -f $(Get-Clean ($ids -join ' '))"
}

# Is the folder one that may be deleted whole? Else says why not
function Confirm-OwnFolder {
  if ([IO.Path]::GetFileName($It.Dir) -cne 'p9m' -and -not ((Test-Windows) -and [IO.Path]::GetFileName($It.Dir) -eq 'p9m')) { Die "The folder $($It.Dir) is not called p9m, so it is not deleted. Nothing was removed." }
  if (-not (Test-Install $It.Dir) -or ([IO.File]::GetAttributes($It.Dir) -band [IO.FileAttributes]::ReparsePoint)) { Die "The folder $($It.Dir) is not the one of the install. Nothing was removed." }
  if (Test-Within (Get-HomeFolder) $It.Dir) { Die "Your home folder is in $($It.Dir), so that is not deleted. Nothing was removed." }
  # Windows deletes no folder that a window is in
  if (Test-Within $It.Folder $It.Dir) { Die "You are in $($It.Dir), which would be deleted. Go to another folder (cd ~), then run p9m uninstall again. Nothing was removed." }
}
function Test-Within([string] $Path, [string] $Folder) {
  if (-not $Path) { return $false }
  $inside, $outside = foreach ($one in $Path, $Folder) { (Get-RealPath $one).TrimEnd('\', '/').Replace('\', '/') + '/' }
  $inside.StartsWith($outside, 'OrdinalIgnoreCase')
}

function Get-UserComposeFile { @(Get-ComposeFile '*.yml') + @(Get-ComposeFile '*.yaml') | Where-Object { $_ -match '\.ya?ml\z' } | Sort-Object -Unique }

# All in the folder but what p9m uninstall needs to run again: .env, the command, and every compose file, the user's too, as
# docker compose does nothing without one that COMPOSE_FILE names. By a container: the files are root's and other users' too,
# hence its two rights. It goes into nothing that is mounted there from elsewhere, and follows no link
function Clear-Folder {
  # A name of the user's is no pattern
  $keep = foreach ($file in Get-UserComposeFile) { '!', '-path', ('/p9m/' + ([IO.Path]::GetFileName($file) -replace '[\\*?\[\]]', '\$0')) }
  $words = 'run', '--rm', '--pull', 'never', '--network', 'none', '--log-driver', 'none', '--read-only', '--cap-drop', 'ALL', '--cap-add', 'DAC_OVERRIDE', '--cap-add', 'FOWNER',
    '--security-opt', 'no-new-privileges', '--user', '0:0', '--mount', "type=bind,source=$($It.Dir),target=/p9m,bind-recursive=disabled", '--entrypoint', 'find', $Image,
    '/p9m', '-xdev', '-mindepth', '1', '!', '-path', '/p9m/.env', '!', '-path', '/p9m/bin', '!', '-path', '/p9m/bin/launcher.ps1', '!', '-path', '/p9m/bin/p9m.cmd'
  (Invoke-Docker ($words + @($keep) + '-delete') -Out show).Code -eq 0
}

# What Clear-Folder left. docker-compose.yml first: without it an uninstall that goes on asks docker compose for nothing. The
# command last of all: p9m.cmd is what runs this
function Clear-Rest {
  try {
    [IO.File]::Delete((Join-Name $It.Dir 'docker-compose.yml'))
    foreach ($file in Get-UserComposeFile) { [IO.File]::Delete($file) }
    [IO.File]::Delete((Join-Name $It.Dir '.env'))
    Clear-Command
    [IO.Directory]::Delete($It.Dir)
    $true
  } catch { Write-Trouble $_.Exception.GetBaseException().Message; $false }
}
function Clear-Command {
  $bin = Join-Name $It.Dir 'bin'
  foreach ($name in 'next.ps1', 'launcher.ps1', 'p9m.cmd') { [IO.File]::Delete((Join-Name $bin $name)) }
  # What else is in there is not ours
  if (-not @([IO.Directory]::GetFileSystemEntries($bin))) { [IO.Directory]::Delete($bin) }
}

# Does Docker have a container of the project, or a network? In doubt yes: then docker compose says what is wrong
function Test-InProject([string[]] $Words) {
  $said = Invoke-Docker ($Words + @('-q', '--filter', $Ours))
  $said.Code -ne 0 -or [bool] $said.Out
}

# The images of the release's own compose files. One that only a file of the user's names may be made here, and nobody could
# have it back
function Get-OwnImage {
  $files = foreach ($file in 'docker-compose.yml', 'docker-compose.desktop.yml', 'docker-compose.local.yml') { if ([IO.File]::Exists((Join-Name $It.Dir $file))) { '-f', $file } }
  Get-LineList (Invoke-Compose (@($files) + @('config', '--images')) -Out take -Err hide).Out
}

# By its id, and never by force: an image that has another name too, or a container of the user's, stays
function Clear-Image([string] $Name) {
  $id = Invoke-Docker 'image', 'inspect', '-f', '{{.Id}}', $Name -Err hide
  if ($id.Code -ne 0) { return }
  if ((Invoke-Docker 'image', 'rm', $id.Out -Err hide).Code -ne 0) { Note "the image $Name stays: something else uses it" }
}

function Get-Many([int] $Count, [string] $Names) { "$Count $(($Names -split "\|")[[int] ($Count -ne 1)])" }

function Invoke-Uninstall {
  if (-not (Test-Terminal)) { Die 'p9m uninstall asks whether the sandboxes go too, and there is no terminal to ask on. Nothing was removed.' }
  # Not in a folder that goes
  try { $It.Folder = [IO.Directory]::GetCurrentDirectory() } catch { $It.Folder = '' }
  [IO.Directory]::SetCurrentDirectory([IO.Path]::GetPathRoot($It.Dir))
  if ((Invoke-Docker 'image', 'inspect', $Image -Err hide).Code -ne 0) { Get-Image }
  if (-not (Find-Inside)) { Die 'What there is could not be listed (above). Nothing was removed.' }
  $It.Installed = Get-EnvVersion $It.Dir
  $sandboxes = Get-Number @(Get-Listed SANDBOXES)[0]; $archives = Get-Number @(Get-Listed ARCHIVES)[0]
  $backups = if (@(Get-Listed BACKUPS)[0] -ceq 'yes') { ', and backups on this computer' }
  Say "This removes Purgatorium $($It.Installed) from this computer: its containers, networks and images, and the p9m command.
It has $(Get-Many $sandboxes 'sandbox|sandboxes') and $(Get-Many $archives 'archived sandbox|archived sandboxes')$backups.

Press Enter to keep them: their files stay in Docker's volumes and in $($It.Dir), and a new install finds them.
Type delete to remove them too, with all that is in $($It.Dir). Nobody can bring them back."
  $word = Read-Answer '> '
  if ($null -eq $word) { Say ''; Die 'Nothing was removed.' }
  if ($word -ceq 'delete') { Confirm-OwnFolder } elseif ($word -cne '') { Die 'That was neither Enter nor the word delete. Nothing was removed.' }
  $all = $word -ceq 'delete'

  # Once more: the question may have stood there for long
  Confirm-OwnProject 'Nothing was removed.'
  $It.Again = ' Run p9m uninstall again: it goes on from there.'
  $It.Left = "A part of Purgatorium may be removed already.$($It.Again)"
  $images = @(); $nothing = 'Nothing was removed.'; $compose = Join-Name $It.Dir 'docker-compose.yml'
  # An uninstall that was cut off may have deleted it
  if ([IO.File]::Exists($compose)) {
    $images = @(Get-OwnImage)
    if (-not $all -and (Test-Running)) { Invoke-Sleep 'a new install' 'is stopped with the others' }
    # Not without need: an uninstall that was cut off may have deleted a compose file of the user's in a subfolder, and
    # without that docker compose does nothing. Then no container is left
    if (Test-InProject 'ps', '-a') {
      if ((Invoke-Compose 'stop').Code -ne 0) { Die "Purgatorium could not be stopped (above), so nothing was removed.$($It.Again)" }
      $nothing = 'The services were stopped, and nothing was removed.'
    }
  }
  # Once more: while the question stood there, a sandbox may have been made
  if (-not (Find-Inside -Err hide)) { Die "What there is could not be listed. $nothing$($It.Again)" }
  Confirm-OwnProject $nothing
  $strange = @(foreach ($kind in 'CONTAINER', 'NETWORK', 'VOLUME') { $listed = @(Get-Listed $kind); $good = @(Select-Name $kind $listed); $listed | Where-Object { $good -cnotcontains $_ } })
  if ($strange) { Note "not of this install by their names, so they stay: $(Get-Clean ($strange -join ' '))" }

  Step 'removing the containers and networks'
  $containers = @(Get-There CONTAINER)
  if ($containers) {
    # Files that stay are closed in good order first. -v: only the volumes without a name go with their container
    $gone = if ($all) { (Invoke-Docker (@('rm', '-f', '-v') + $containers)).Code -eq 0 }
    else { (Invoke-Docker (@('stop') + $containers)).Code -eq 0 -and (Invoke-Docker (@('rm') + $containers)).Code -eq 0 }
    if (-not $gone) { $It.NotAll = $true }
  }
  Clear-Helper
  $networks = @(Get-There NETWORK)
  if ($networks -and (Invoke-Docker (@('network', 'rm') + $networks)).Code -ne 0) { $It.NotAll = $true }
  if ([IO.File]::Exists($compose) -and ((Test-InProject 'ps', '-a') -or (Test-InProject 'network', 'ls')) -and (Invoke-Compose 'down', '--remove-orphans').Code -ne 0) { $It.NotAll = $true }
  if ($all) {
    Step 'removing the volumes'
    $volumes = @(Get-There VOLUME)
    if ($volumes -and (Invoke-Docker (@('volume', 'rm') + $volumes)).Code -ne 0) { $It.NotAll = $true }
  }
  if ($It.NotAll) { Die "Not all of it could be removed (above). $($It.Dir) and the p9m command are still here: put it right, then run p9m uninstall again." }

  # All of the list is gone. What project p9m still has is from a compose file of the user's own, and no fault
  $own = @(if ($all) { Get-DockerList VOLUME | Where-Object { $_ -clike 'p9m|*' } | ForEach-Object { $_.Substring(4) } })
  Confirm-AllGone $all

  Step 'removing the images'
  # Compose names an image once for each service of it
  foreach ($name in $images + @(Select-Name IMAGE @(Get-Listed IMAGE)) | Select-Object -Unique) { if ($name -cnotlike 'ghcr.io/csakaszamok/p9m:*') { Clear-Image $name } }
  if ($all) {
    Step "deleting $($It.Dir)"
    if (-not (Clear-Folder)) { Die "Not all of $($It.Dir) could be deleted (above).$($It.Again)" }
  }
  # The last image that is needed: Purgatorium's own, of this version and older ones
  foreach ($id in Get-LineList (Invoke-Docker 'image', 'ls', '-q', '--no-trunc', 'ghcr.io/csakaszamok/p9m').Out | Sort-Object -Unique) { Clear-Image $id }

  $bin = Join-Name $It.Dir 'bin'
  try { Clear-FromPath $bin } catch { Note "$bin is still in your PATH, which could not be changed ($($_.Exception.GetBaseException().Message))" }
  if ($all) {
    if (-not (Clear-Rest)) { Die "The folder $($It.Dir) is left (above): delete it yourself." }
  } else {
    try { Clear-Command } catch { Note "the p9m command in $bin could not be deleted: $($_.Exception.GetBaseException().Message)" }
  }
  $It.Left = ''
  if ($all) {
    Say 'Purgatorium is removed, with its sandboxes and their files.'
    if ($own) { Say "Still in Docker, as it is from a compose file of your own: the volume $(Get-Clean ($own -join ' '))" }
    Show-OtherVolume
  } else {
    $parent = [IO.Path]::GetDirectoryName($It.Dir)
    $where = if (-not (Test-SameFolder $parent (Get-HomeFolder))) { "`$env:P9M_HOME = $(Get-Quoted $parent); " }
    Say "Purgatorium is removed. The sandboxes' files are still in Docker's volumes and in $($It.Dir). This has all of it back:`n  ${where}irm $Releases/download/v$($It.Installed)/install.ps1 | iex"
  }
  if ($It.Runtimes -ccontains 'gvisor') { Say 'Docker Desktop forgets gVisor at its next restart.' }
}

# What is there all the same: said, not guessed at
function Confirm-AllGone([bool] $All) {
  $left = ''; $ofFolder = $false; $roots = @()
  foreach ($kind in @('CONTAINER', 'NETWORK') + @(if ($All) { 'VOLUME' })) {
    $has = @(Get-DockerList $kind); $rest = @(Get-OfSandbox $has)
    if ($rest) { $ofFolder = $true }
    # Those of HOST_MOUNT_ROOTS as it is now are gone. It may have had other folders once, or it could not be read
    if ($kind -ceq 'VOLUME') { $roots = @(Get-NamePart $has | Where-Object { $_ -cmatch '\Ap9m_host_[0-9a-f]{12}\z' }); $rest += $roots }
    if ($kind -ceq 'NETWORK') {
      $said = Invoke-Docker 'network', 'ls', '--filter', $Ours, '--format', '{{.Name}}'
      if ($said.Code -ne 0) { Die "Docker does not say what it has (above).$($It.Again)" }
      $rest += @(Get-LineList $said.Out)
    }
    $rest = @($rest | ForEach-Object { Get-Clean $_ } | Sort-Object -Unique -CaseSensitive)
    # Docker removes no network that a container is in
    if ($kind -ceq 'NETWORK') {
      foreach ($net in $rest) {
        foreach ($who in Get-LineList (Invoke-Docker 'network', 'inspect', '-f', '{{range .Containers}}{{println .Name}}{{end}}', $net -Err hide).Out) {
          $left += "`n  $net is in use by the container $(Get-Clean $who): first stop it, or: docker network disconnect $net $(Get-Clean $who)"
        }
      }
    }
    $remove = switch -CaseSensitive ($kind) { 'CONTAINER' { 'docker rm -f' } 'NETWORK' { 'docker network rm' } default { 'docker volume rm' } }
    if ($rest) { $left += "`n  $remove $($rest -join ' ')" }
  }
  $unread = @(Get-Listed UNREAD | ForEach-Object { '  ' + (Join-Name $It.Dir ((Get-Clean $_) -split '/')) })
  if (-not $left -and -not $unread) { return }
  $boxes = Join-Name $It.Dir 'opt', 'sandboxes'
  $lines = @('Purgatorium is not removed whole.')
  if ($left) {
    $lines += "Docker still has this, under names that Purgatorium does not give, or in use by something else. If you do not need it, remove it yourself:$left"
    if ($ofFolder) { $lines += "If it belongs to a folder that Purgatorium did not make, move that folder out of $boxes instead." }
    if ($roots) { $lines += "A p9m_host_ volume only points at a folder of yours, which stays, with its files.$(if (@(Get-Listed ROOTS)) { " You can also correct HOST_MOUNT_ROOTS in $(Join-Name $It.Dir '.env'): the next p9m uninstall then removes those of its folders." })" }
  }
  if ($unread) { $lines += "This could not be read, so Docker may still have what belongs to it. Look with docker ps -a and docker volume ls, then delete it yourself, or move it out of $boxes if Purgatorium did not make it:"; $lines += $unread }
  $lines += "$($It.Dir) and the p9m command are still here. After that run p9m uninstall again."
  Die ($lines -join "`n")
}

# --- Which of them is asked for

function Invoke-P9m([string] $File, [string[]] $Words) {
  $verb = if ($Words) { $Words[0] } else { 'help' }
  $rest = @($Words | Select-Object -Skip 1)
  switch -CaseSensitive ($verb) {
    { 'help', '-h', '--help', 'open', 'password', 'start', 'stop', 'status', 'logs', 'uninstall' -ccontains $_ } { if ($rest) { Die "p9m $verb takes nothing after it." 2 } }
    'ports' { }
    'update' { Read-UpdateOption $rest }
    'sbx' { if ($rest.Count -ne 1 -or $rest[0] -cne '.') { Die 'How to use it: p9m sbx . in the folder that the sandbox gets.' 2 } }
    # p9m sbx calls it, nobody else
    '__awake' { if ($rest.Count -ne 3) { Leave 2 } }
    default { Die "There is no p9m $(Get-Clean $verb). p9m help names what there is." 2 }
  }
  $It.Dir = [IO.Path]::GetDirectoryName([IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($File)))
  if (-not (Test-Install $It.Dir)) { Die "There is no Purgatorium in $($It.Dir): run the install line first ($Releases)." }
  if ('help', '-h', '--help' -ccontains $verb) { Show-Help; return }
  if ($verb -ceq '__awake') { Find-DockerProgram; Invoke-Keeper @rest; return }
  Find-Docker
  Confirm-OwnProject $(if ($verb -ceq 'uninstall') { 'Nothing was removed.' } else { 'Nothing was changed.' })
  $It.Logs = 'p9m logs'; $It.How = 'p9m update --yes'
  switch -CaseSensitive ($verb) {
    'open' { Open-Page }
    'sbx' { Invoke-Sandbox }
    'start' { Invoke-Begin }
    'stop' { Invoke-End }
    'status' { Show-Status }
    'password' { Invoke-Password }
    'ports' { Invoke-PortChange $rest }
    'logs' { Show-Log }
    'update' { Invoke-Update }
    'uninstall' { Invoke-Uninstall }
  }
}

# What is only for this run
function Clear-Work {
  if ($It.Keeper) { try { $It.Keeper.Kill() } catch { Write-Debug "the keeper has ended: $_" }; $It.Keeper = $null }
  if ($It.Console) { Exit-ConsoleShell $It.Console; $It.Console = $null }
  Exit-Lock
  if ($It.Work) { try { [IO.Directory]::Delete($It.Work, $true) } catch { Write-Debug "$($It.Work): $_" }; $It.Work = '' }
}

# After a Ctrl+C
function Show-Interrupted {
  $It.Code = 130
  # The other launcher says it, or did
  if ($It.HandedOver) { return }
  Say ''
  Write-Trouble "Interrupted.$(if ($It.Left) { " $($It.Left)" })"
  # Ports may be open since the services began to start, and nobody looked yet. This may end here, so it comes last
  if ($It.Up) { $It.Code = if (Test-Done { Confirm-Binding }) { 130 } else { 1 } }
}

function Invoke-Main([string] $File, [string[]] $Words) {
  $ended = $false
  try {
    try {
      if ($File -and [IO.Path]::GetFileName($File) -eq 'launcher.ps1') { Invoke-P9m $File $Words }
      elseif ($Words -and $Words[0] -ceq '--update') { Invoke-UpdateHere @($Words | Select-Object -Skip 1) }
      else { Invoke-Install $Words }
    } catch {
      if (-not (Test-Leaving $_)) {
        $It.Code = 1
        Write-Trouble "This went wrong in the launcher itself, in line $($_.InvocationInfo.ScriptLineNumber): $(Get-Clean $_.Exception.GetBaseException().Message)$($It.Again)"
      }
    }
    $ended = $true
  } finally {
    # A Ctrl+C is no error: PowerShell stops, and only what is in here still runs
    if (-not $ended) { Show-Interrupted }
    Clear-Work
    # A process of its own ends with that code. The user's window is none
    if (-not $ended -and $File -and 'launcher.ps1', 'next.ps1' -contains [IO.Path]::GetFileName($File)) { [Environment]::Exit($It.Code) }
  }
}

$errors = $Error.Count
Invoke-Main $Self @($Given)
while ($Error.Count -gt $errors) { $Error.RemoveAt(0) }
if ($Self) { exit $It.Code }
$ExecutionContext.SessionState.PSVariable.Set('global:LASTEXITCODE', $It.Code)
} $args
