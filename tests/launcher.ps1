# Test for install.ps1, which is the p9m command of Windows too, with stand-ins for Docker (tests/fake-docker/docker) and for
# what looks at the system: nothing is installed, no Docker is used, no registry is written but a key of the test's own.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File tests/launcher.ps1 [PART...]    or with pwsh
# Without a PART all of it. It runs in Windows PowerShell 5.1 and in PowerShell 7, there on Linux too: what only Windows can
# show is skipped there, and said. LAUNCHER_JOBS: how many parts run side by side (3)
# Only ASCII in here, as in install.ps1. A name as Windows users have: see $person
[Diagnostics.CodeAnalysis.SuppressMessage('PSAvoidUsingPositionalParameters', '', Justification = 'The cases read like those of tests/launcher.sh')]
[Diagnostics.CodeAnalysis.SuppressMessage('PSUseApprovedVerbs', '', Justification = 'Its own words, as those of tests/launcher.sh')]
param()
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Set-StrictMode -Version 2
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
$repo = [IO.Path]::GetDirectoryName($PSScriptRoot)
$windows = [Environment]::OSVersion.Platform -eq 'Win32NT'
$shell = [Diagnostics.Process]::GetCurrentProcess().MainModule.FileName
$utf8 = New-Object Text.UTF8Encoding $false
$person = "Kov$([char] 0xe1)cs $([char] 0xc9)va it's `$5"
$digest = 'sha256:' + '7'.PadLeft(64, '0')
$base = 'p9m_base_sha256.' + '5'.PadLeft(64, '0') + '.100000.100000'
$others = "p9m p9m_photos p9m_host_other p9m_base_other p9m-a1_docker_data2 xp9m-a1_docker_data my-db nextcloud_data"
$image = 'ghcr.io/csakaszamok/p9m'
$at = 'https://github.com/csakaszamok/p9m/releases/download'

# --- What stands in for Windows, in the launcher itself: put in after its own, so these count
$standins = @'
function Get-StateLine([string] $Name) { $f = [IO.Path]::Combine($env:P9M_TEST, 'state', $Name); if ([IO.File]::Exists($f)) { [IO.File]::ReadAllLines($f) } }
function Test-State([string] $Name) { [IO.File]::Exists([IO.Path]::Combine($env:P9M_TEST, 'state', $Name)) }
function Add-StateLine([string] $Name, [string] $Line) { [IO.File]::AppendAllText([IO.Path]::Combine($env:P9M_TEST, 'state', $Name), "$Line`n") }
function Test-ScriptPolicy { -not (Test-State policy) }
function Test-Terminal { Test-State terminal }
function Read-Answer([string] $Question) {
  $Host.UI.Write($Question)
  $all = @(Get-StateLine terminal)
  if (-not $all.Count) { return $null }
  [IO.File]::WriteAllText([IO.Path]::Combine($env:P9M_TEST, 'state', 'terminal'), (-join ($all | Select-Object -Skip 1 | ForEach-Object { "$_`n" })))
  $Host.UI.WriteLine($all[0])
  $all[0]
}
function Enter-ConsoleShell { Add-StateLine console enter; @{ Handle = 1; Mode = 2 } }
function Exit-ConsoleShell($State) { Add-StateLine console "exit $(@($State)[0].Mode)" }
function Protect-Path([string] $Path, [bool] $IsFolder) { if (Test-State no-rights) { throw 'this disk keeps no access rights' }; Add-StateLine protected "$(if ($IsFolder) { 'folder' } else { 'file' }) $Path" }
function Get-UserPath { @{ Text = "$(@(Get-StateLine path) -join '')"; Kind = $(if (Test-State path-kind) { "$(Get-StateLine path-kind)" } else { 'ExpandString' }) } }
function Write-UserPath([string] $Path, [string] $Kind) { if (Test-State path-locked) { throw 'access denied' }; [IO.File]::WriteAllText([IO.Path]::Combine($env:P9M_TEST, 'state', 'path'), $Path); Add-StateLine path-writes $Kind }
function Test-PortAnswer([int] $Port) { @(Get-StateLine listening) + @(Get-StateLine running) -contains "$Port" }
function Get-PortProgram([int] $Port) { Get-StateLine program }
function Get-NameAddress([string] $Name) { if ($Name -eq 'p9m.lvh.me') { Get-StateLine name } }
function Get-HostAddress { '192.168.1.9', '10.0.0.7', '192.168.1.9' }
function Test-VmKvm { Test-State kvm }
function Open-Browser([string] $Url) { Add-StateLine browser $Url; -not (Test-State no-browser) }
function Get-PageStatus([Uri] $Url) { if (-not (Test-State running)) { 0 } elseif (Test-State page) { [int] @(Get-StateLine page)[0] } else { 200 } }
function Save-Download([string] $Url, [string] $To) {
  Add-StateLine downloads $Url
  if (Test-State no-download) { Write-Trouble 'no network'; return $false }
  $from = [IO.Path]::Combine($env:P9M_TEST, 'state', 'releases', @($Url -split '/')[-2], @($Url -split '/')[-1])
  if (-not [IO.File]::Exists($from)) { Write-Trouble '404'; return $false }
  [IO.File]::Copy($from, $To); $true
}
function Wait-Second([int] $Seconds) { Add-StateLine slept "$Seconds"; Start-Sleep -Milliseconds 50 }
if (-not (Test-Windows)) {
  function Get-DriveTrouble([string] $Path) { if ($Path -like '*/network/*') { 'is on a network drive' } }
  function Get-RealPath([string] $Path) { (Invoke-Program '/usr/bin/realpath' @('-m', '--', $Path) -Out take).Out }
}
'@

# --- Helpers

function fail([string] $Line) { throw "TEST: $Line" }
function text([string] $File) { if ([IO.File]::Exists($File)) { [IO.File]::ReadAllText($File) } else { '' } }
function join([string] $Folder) { foreach ($name in $args) { $Folder = [IO.Path]::Combine($Folder, $name) }; $Folder }
function put-file([string] $File, [string] $Lines) { [IO.File]::WriteAllText($File, $Lines, $utf8) }
# state NAME: its file. put, add NAME LINE...; drop NAME; lines NAME
function state([string] $Name) { join $script:C state $Name }
function put([string] $Name) { put-file (state $Name) (-join ($args | ForEach-Object { $_ } | ForEach-Object { "$_`n" })) }
function add([string] $Name) { [IO.File]::AppendAllText((state $Name), (-join ($args | ForEach-Object { $_ } | ForEach-Object { "$_`n" })), $utf8) }
function drop { foreach ($name in $args) { [IO.File]::Delete((state $name)) } }
function has([string] $Name) { [IO.File]::Exists((state $Name)) }
# It may be written to at the same moment, which Windows would not allow otherwise
function lines([string] $Name) {
  if (-not (has $Name)) { return }
  $text = New-Object IO.StreamReader (New-Object IO.FileStream (state $Name), 'Open', 'Read', 'ReadWrite')
  try { while ($null -ne ($line = $text.ReadLine())) { $line } } finally { $text.Dispose() }
}
function clear-log { put log }
function edit([string] $File, [string] $Pattern, [string] $By) { put-file $File ([regex]::Replace((text $File), $Pattern, $By, 'Multiline')) }

# As Windows programs take a line apart; the launcher has its own of these, which is tested too
function commandline([string[]] $Words) { ($Words | ForEach-Object { if ($_ -match '\A[\w./:=@-]+\z') { $_ } else { '"' + ($_ -replace '(\\*)"', '$1$1\"' -replace '(\\+)\z', '$1$1') + '"' } }) -join ' ' }

# launch FILE WORDS: a process with the computer's own environment, and nothing of this one's Docker
function launch([string] $File, [string[]] $Words, [string] $In = '', [hashtable] $More = @{}) {
  $about = New-Object Diagnostics.ProcessStartInfo $File
  $about.Arguments = commandline $Words
  $about.UseShellExecute = $false
  $about.RedirectStandardInput = $true; $about.RedirectStandardOutput = $true; $about.RedirectStandardError = $true
  $about.StandardOutputEncoding = $utf8; $about.StandardErrorEncoding = $utf8
  $about.WorkingDirectory = if ($In) { $In } else { $script:C }
  $names = $about.EnvironmentVariables
  if (-not $windows) { $names.Clear(); $names['HOME'] = join $tmp pwsh; $names['TMPDIR'] = join $script:C work; $names['LANG'] = 'C.UTF-8' }
  # 5.1 started from 7 would look for its modules among those of 7
  if ($names.ContainsKey('PSModulePath')) { $names.Remove('PSModulePath') }
  if ($names.ContainsKey('P9M_HOME')) { $names.Remove('P9M_HOME') }
  $names['PATH'] = (join $script:C bin) + $(if (-not $windows) { ':' + (join $tmp tools) })
  $names['P9M_TEST'] = $script:C; $names['P9M_TEST_SH'] = $sh; $names['USERPROFILE'] = $script:H; $names['NO_COLOR'] = '1'
  $names['TEMP'] = join $script:C work; $names['TMP'] = join $script:C work
  $names['POWERSHELL_TELEMETRY_OPTOUT'] = '1'; $names['POWERSHELL_UPDATECHECK'] = 'Off'
  foreach ($key in $More.Keys) { $names[$key] = $More[$key] }
  $process = [Diagnostics.Process]::Start($about)
  $process.StandardInput.Close()
  @{ Process = $process; Out = $process.StandardOutput.ReadToEndAsync(); Err = $process.StandardError.ReadToEndAsync() }
}
# finish RUN: waits for it. Its output in $out, its exit status in $code
function finish($Run) {
  if (-not $Run.Process.WaitForExit(180000)) { $Run.Process.Kill(); fail 'it does not end' }
  $Run.Process.WaitForExit()
  $script:said = $Run.Out.Result; $script:out = $script:said + $Run.Err.Result; $script:code = $Run.Process.ExitCode
}
$hostwords = @('-NoProfile') + $(if ($windows) { '-ExecutionPolicy', 'Bypass' })
function tries([string[]] $Words, [string] $In = '', [hashtable] $More = @{}) { finish (launch $shell ($hostwords + '-File' + $Words) $In $More) }

# As the user pastes it: irm URL | iex, and with words the line for that
function paste([string[]] $Words = @(), [hashtable] $More = @{}, [string] $From = (join $tmp install.ps1)) {
  $file = join $script:C paste.ps1
  $quoted = foreach ($word in $Words) { "'$word'" }
  $run = if ($Words) { "& ([scriptblock]::Create(`$text)) $($quoted -join ' ')" } else { '$text | Invoke-Expression' }
  put-file $file "`$text = [IO.File]::ReadAllText('$($From -replace "'", "''")')`n$run`nexit `$LASTEXITCODE`n"
  tries $file -More $More
}
# The same where there is a terminal, with these answers typed
function typed([string] $Answer, [string[]] $Words = @()) { put terminal $Answer; paste $Words; drop terminal }
function launcher { if ($script:command) { $script:command } else { join $script:H p9m bin launcher.ps1 } }
function p9m { tries (@(launcher) + $args) }
function p9m-typed([string] $Answer) { put terminal $Answer; tries (@(launcher) + $args); drop terminal }
# p9m sbx . typed in that folder
function in-folder([string] $Folder, [string[]] $Answers = @()) { put terminal @Answers; put no-tty; tries (launcher), 'sbx', '.' -In $Folder; drop terminal }

# A computer of its own for each case: Windows with Docker Desktop
$script:C = ''; $script:H = ''; $script:n = 0; $script:command = ''; $script:out = ''; $script:said = ''; $script:code = 0; $script:before = ''; $script:P = ''; $script:ready = ''
function computer {
  $script:n++
  $script:C = join $T $script:n; $script:H = join $script:C $person
  foreach ($name in 'bin', 'state', 'work', $person) { [void] [IO.Directory]::CreateDirectory((join $script:C $name)) }
  fake-docker
  put log; put name 127.0.0.1; put context 'npipe:////./pipe/dockerDesktopLinuxEngine'
  info 'Docker Desktop' docker-desktop 29.10.2 'io.containerd.runc.v2 runc '
}
function fake-docker {
  $to = join $script:C bin
  put-file (join $to docker) ((text (join $repo tests fake-docker docker)).Replace("`r", ''))
  if ($windows) { [IO.File]::Copy((join $repo tests fake-docker docker.cmd), (join $to docker.cmd), $true) } else { chmod 755 (join $to docker) }
}
function info([string] $Os, [string] $Name, [string] $Engine, [string] $Runtimes, [string] $Type = 'linux') { put info "OS=$Os" "TYPE=$Type" "NAME=$Name" "ENGINE=$Engine" "RUNTIMES=$Runtimes" 'DATA=/var/lib/docker' }
# docker-is SHELL: what docker does in place of the stand-in, which is $0.real, with the state's folder in $S
function docker-is([string] $Lines) {
  $docker = join $script:C bin docker
  if (-not [IO.File]::Exists("$docker.real")) { [IO.File]::Move($docker, "$docker.real") }
  put-file $docker "#!/bin/sh`nS=`$(dirname `"`$0`")/../state`n$($Lines.Replace("`r", ''))`nexec `"`$0.real`" `"`$@`"`n"
  if (-not $windows) { chmod 755 $docker }
}
function docker-again { [IO.File]::Delete((join $script:C bin docker.real)); fake-docker }
# after WORDS SHELL: once the docker call with WORDS is done, SHELL happens
function after([string] $Words, [string] $Lines) { docker-is "case `"`$*`" in *'$Words'*) `"`$0.real`" `"`$@`"; code=`$?`n$Lines`nexit `$code ;; esac" }
# Ctrl+C, once that call is done: to the launcher, and to one that waits for it, as from a terminal
function interrupts([string] $Words) { after $Words 'up=$(ps -o ppid= -p $PPID | tr -d " "); case $(ps -o args= -p "$up") in *launcher.ps1*update*) kill -INT "$up" ;; esac; kill -INT $PPID; sleep 0.3; code=130' }

function says { foreach ($one in $args) { if (-not $script:out.Contains([string] $one)) { fail "it does not say `"$one`"" } } }
function silent { foreach ($one in $args) { if ($script:out.Contains([string] $one)) { fail "it says `"$one`"" } } }
function asked { foreach ($one in $args) { if (-not @(lines log | Where-Object { $_ -cmatch $one })) { fail "no docker call like $one" } } }
function never { foreach ($one in $args) { $calls = @(lines log | Where-Object { $_ -cmatch $one }); if ($calls) { fail "a docker call like ${one}: $($calls[0])" } } }
function ends([int] $Status) { if ($script:code -ne $Status) { fail "exit status $($script:code), not $Status" } }
function check($Is, [string] $Line) { if (-not $Is) { fail $Line } }
function same([string] $Is, [string] $Wanted, [string] $Line = 'not the same') { if ($Is -cne $Wanted) { fail "${Line}: `"$Is`", not `"$Wanted`"" } }
# The docker calls that have these words came in this order
function order {
  $all = @(lines log); $last = -1
  foreach ($word in $args) {
    $here = -1
    for ($i = $last + 1; $i -lt $all.Count; $i++) { if ($all[$i].Contains($word)) { $here = $i; break } }
    if ($here -lt 0) { fail "no docker call `"$word`" after the one before it" }
    $last = $here
  }
}
$changes = '^(run|pull|compose .* (up|stop|exec|down))( |$)'
function inside([string] $Folder) { if ([IO.Directory]::Exists($Folder)) { @([IO.Directory]::GetFileSystemEntries($Folder) | ForEach-Object { [IO.Path]::GetFileName($_) } | Sort-Object) } }
# What is in the home folder. On Windows PowerShell itself makes AppData there, for its caches: nothing of ours may be in it
function made {
  inside $script:H | Where-Object { -not $windows -or $_ -ne 'AppData' -or (Get-ChildItem -LiteralPath (join $script:H AppData) -Recurse -Force -Filter '*p9m*') }
}
function nothing-temporary { check (-not (inside (join $script:C work) | Where-Object { $_ -like 'p9m*' })) 'it left a temporary folder' }
# refused TEXT...: exit 1, said, and nothing made
function refused {
  ends 1; says @args; never $changes; nothing-temporary
  check (-not (made | Where-Object { $_ -ne 'p9m' })) "it left $(made)"
  check (-not (has path-writes)) 'the PATH was written'
}
# Far enough: past everything about Docker and the folder, stopped by the check of the name, which has no address here
function goes-on { put name; paste --yes; ends 1; says 'DNS rebinding protection' }
function env-file { join $script:H p9m .env }
function setting([string] $Key) { foreach ($line in (text (env-file)) -split "`n") { if ($line.StartsWith("$Key=")) { return $line.Substring($Key.Length + 1) } } }

function copy-tree([string] $From, [string] $To) {
  [void] [IO.Directory]::CreateDirectory($To)
  foreach ($one in [IO.Directory]::GetFiles($From)) { [IO.File]::Copy($one, (join $To ([IO.Path]::GetFileName($one)))) }
  foreach ($one in [IO.Directory]::GetDirectories($From)) { copy-tree $one (join $To ([IO.Path]::GetFileName($one))) }
}
# A computer where it is installed and runs: installed once, then put back as it was, at the same path
function installed {
  if (-not $script:ready) {
    computer; paste --yes; ends 0
    clear-log; drop browser downloads slept
    info 'Docker Desktop' docker-desktop 29.10.2 'gvisor io.containerd.runc.v2 runc '
    $script:ready = $script:C; copy-tree $script:C (join $T ready)
  } else {
    $script:C = $script:ready; $script:H = join $script:C $person
    # A program that just ended may still have a file open for a moment, on Windows
    foreach ($i in 1..40) { try { if ([IO.Directory]::Exists($script:C)) { [IO.Directory]::Delete($script:C, $true) }; break } catch { if ($i -eq 40) { throw }; Start-Sleep -Milliseconds 250 } }
    copy-tree (join $T ready) $script:C
  }
  $script:before = text (env-file)
}
function sum([string] $File) { $sha = [Security.Cryptography.SHA256]::Create(); -join ($sha.ComputeHash([IO.File]::ReadAllBytes($File)) | ForEach-Object { $_.ToString("x2") }) }
# release VERSION [LINE]: what GitHub has of it, with LINE put into the script after its sum was taken
function release([string] $Version, [string] $Line = '') {
  $to = join $script:C state releases "v$Version"; [void] [IO.Directory]::CreateDirectory($to)
  $file = join $to install.ps1
  put-file $file (text (join $tmp install.ps1)).Replace("`$P9M_RELEASE = 'v0.28.0'", "`$P9M_RELEASE = 'v$Version'")
  put-file (join $to SHA256SUMS) "$('1'.PadLeft(64, '0'))  check-host.sh`n$(sum $file)  install.ps1`n"
  if ($Line) { put-file $file (text $file).Replace("`nSet-StrictMode", "`n$Line`nSet-StrictMode") }
}
function sums([string] $Version, [string] $Lines) { put-file (join $script:C state releases "v$Version" SHA256SUMS) $Lines }
function at-version([string] $Version) {
  same (setting P9M_VERSION) $Version '.env'
  check (text (join $script:H p9m bin launcher.ps1)).Contains("`n`$P9M_RELEASE = 'v$Version'`n") 'the command is of another version'
  same ((inside (join $script:H p9m bin)) -join ' ') 'launcher.ps1 p9m.cmd' 'in bin'
  nothing-temporary
}
# Nothing was downloaded, started or written since it was installed
function unchanged {
  never '^(pull|compose .* (up|stop|down)|rm|volume rm|network rm|image rm)( |$)' 'run.ts setup'
  same (text (env-file)) $script:before '.env changed'; check ([IO.File]::Exists((join $script:H p9m bin launcher.ps1))) 'no command'
}
function opened { check (has browser) 'no browser' }
# installed, with what two sandboxes have in Docker, and names of others close to them
function with-sandboxes {
  installed
  put inventory SANDBOXES=2 ARCHIVES=1 BACKUPS=no PREFIX=p9m VOLUME=p9m_sandboxes VOLUME=p9m_gvisor VOLUME=p9m_p9m_certs VOLUME=p9m-a1_docker_data VOLUME=p9m-b2_docker_data `
    VOLUME=p9m_host_0a1b2c3d4e5f "VOLUME=$base" NETWORK=p9m-a1_default CONTAINER=p9m-a1 CONTAINER=p9m-a1-frps IMAGE=coredns/coredns:1.11.3
  put volumes p9m_sandboxes p9m_p9m_certs p9m-a1_docker_data p9m-b2_docker_data p9m_host_0a1b2c3d4e5f $base @($others -split ' ')
  put containers p9m-a1 p9m-a1-frps p9m-a1-frps2 postgres
  put networks bridge p9m-a1_default p9m-a1_default2 p9m_other home_default
  [void] [IO.Directory]::CreateDirectory((join $script:H p9m opt sandboxes admin p9m-a1 .x)); [void] [IO.Directory]::CreateDirectory((join $script:H p9m data))
  put-file (join $script:H p9m opt sandboxes admin p9m-a1 .x file) '1'; put-file (join $script:H p9m .hidden) '1'
}
# left KIND NAMES: just these are left in Docker
function left([string] $Kind, [string] $Names) { same (@(lines $Kind) -join ' ') $Names "$Kind left"; check (-not (has unknown)) "asked to remove $(lines unknown)" }
function folder-there { check ([IO.File]::Exists((join $script:H p9m opt sandboxes admin p9m-a1 .x file)) -and [IO.File]::Exists((join $script:H p9m bin launcher.ps1))) 'the folder or the command is gone' }
function all-there {
  left volumes "p9m_sandboxes p9m_p9m_certs p9m-a1_docker_data p9m-b2_docker_data p9m_host_0a1b2c3d4e5f $base $others"
  left containers 'p9m-a1 p9m-a1-frps p9m-a1-frps2 postgres'; left networks 'bridge p9m-a1_default p9m-a1_default2 p9m_other home_default'; folder-there
}
# more LINE...: on the image's list. in-docker KIND PROJECT NAME: one more there, made by that compose project
function more { add inventory @args }
function in-docker([string] $Kind, [string] $Project, [string] $Name) { add $Kind $Name; add labels "$Project|$Name" }
# Exit 1, the folder, the command and the images are there, and nobody says that it is removed
function stays { ends 1; silent 'Purgatorium is removed'; folder-there; never '^image rm' 'entrypoint find'; check (@($script:out.Trim() -split "`r?`n")[-1].Contains('p9m uninstall again')) 'the last line does not say how to go on' }
function gone-whole { ends 0; says 'Purgatorium is removed, with'; check (-not [IO.Directory]::Exists((join $script:H p9m))) "the folder is left: $(inside (join $script:H p9m))" }
# a sandbox with its files in p9m_sandboxes, its tunnel, and its holder without a project
function box([string] $Name) {
  add containers $Name "$Name-frps" "$Name-holder"; add labels "$Name|$Name" "$Name|$Name-frps" "$Name|${Name}_docker_data"
  add uses "p9m_sandboxes $Name"; add volumes "${Name}_docker_data"
}
function helper { add helpers ($args -join ' ') }
function helpers-left([string] $Names) { same (@(lines helpers | ForEach-Object { ($_ -split ' ')[0] }) -join ' ') $Names 'helpers left' }
# The commands that the refusal prints, each as it stands there, and all of them go
function does-it {
  $way = @($script:out -split "`r?`n" | Where-Object { $_ -like '  docker *' } | ForEach-Object { $_.Trim() }); check $way 'no command'
  foreach ($line in $way) { finish (launch $(if ($windows) { $sh } else { '/bin/sh' }) (@(join $script:C bin docker) + @($line -split ' ' | Select-Object -Skip 1))); check ($script:code -eq 0) "the printed command $line" }
}
# installed, and P the folder of a project, whose name has what a shell or PowerShell could take for something else
function project {
  installed
  $script:P = join $script:H "it's $([char] 0xe9) #1 [shop] ``x"; [void] [IO.Directory]::CreateDirectory($script:P)
}
# What Docker calls a folder
function mount-name([string] $Folder) { if ($windows) { '/run/desktop/mnt/host/' + $Folder.Substring(0, 1).ToLowerInvariant() + $Folder.Substring(2).Replace('\', '/') } else { $Folder } }
function roots { setting HOST_MOUNT_ROOTS }
function nothing-made { never 'run.ts allow' 'sbx.mjs create' ' up( |$)'; same (text (env-file)) $script:before '.env changed'; no-keeper }
function keepers {
  if ($windows) { @(Get-CimInstance Win32_Process | Where-Object { "$($_.CommandLine)".Contains($script:C) -and "$($_.CommandLine)".Contains('__awake') }) }
  else { @(ps -Aww -o pid=,args= | Where-Object { $_.Contains($script:C) -and $_.Contains('__awake') }) }
}
# None is left, a moment later
function no-keeper { foreach ($i in 1..60) { if (-not @(keepers)) { return }; Start-Sleep -Milliseconds 250 }; fail 'something still keeps the sandbox awake' }
function lock-free { $file = join $script:H p9m .sbx.lock; if ([IO.File]::Exists($file)) { (New-Object IO.FileStream $file, 'Open', 'ReadWrite', 'None').Dispose() } }
# other-window [BORN]: this process has the lock, as p9m writes it. other-ends: it has it no more. holder: where p9m says who it is
$script:lock = $null
function holder { join $script:H p9m .sbx.lock.by }
function other-window([string] $Born = [Diagnostics.Process]::GetCurrentProcess().StartTime.ToUniversalTime().Ticks) { $script:lock = New-Object IO.FileStream (join $script:H p9m .sbx.lock), 'OpenOrCreate', 'ReadWrite', 'None'; put-file (holder) "$PID $Born" }
function other-ends { if ($script:lock) { $script:lock.Dispose(); $script:lock = $null } }
# sbx-starts ANSWER...: p9m sbx . typed in the folder of the project, not waited for. waited RUN TIMES: until it waited so often
function sbx-starts { put terminal @args; put no-tty; launch $shell ($hostwords + '-File' + (launcher) + 'sbx' + '.') $script:P }
function waited($Run, [int] $Times) {
  foreach ($i in 1..1200) { if (@(lines slept | Where-Object { $_ -eq '1' }).Count -ge $Times) { return }; if ($Run.Process.HasExited) { break }; Start-Sleep -Milliseconds 100 }
  if (-not $Run.Process.HasExited) { $Run.Process.Kill() }
  finish $Run; fail "it did not wait $Times times"
}
$awake = 'awake_times() { i=0; while [ "$(grep -c "sbx.mjs awake" "$S/log")" -lt "$1" ]; do i=$((i + 1)); [ $i -lt 900 ] || { echo "not kept awake"; exit 99; }; sleep 0.1; done; }'

# it WHAT {...}: one case. A part goes on after a failed one, and has failed
$script:failed = 0; $script:passed = 0
function it([string] $What, [scriptblock] $Case) {
  try { . $Case; $script:passed++; Write-Output "PASS: $What" } catch {
    $script:failed++
    Write-Output "FAIL: ${What}: $($_.Exception.Message -replace '^TEST: ', '') (line $($_.InvocationInfo.ScriptLineNumber), $($_.ScriptStackTrace -replace '\r?\n', ' < '))"
    foreach ($line in $script:out -split "`r?`n") { Write-Output "  | $line" }
    if ($script:C) { foreach ($line in lines log) { Write-Output "  docker $line" } }
  }
}
function skip([string] $What, [string] $Why) { Write-Output "SKIP: ${What}: $Why" }

# --- The parts. Each has its own computers and counts on no other, so they run side by side
$parts = [ordered] @{}

$parts.docker_refused = {
it 'no Docker: refused' { computer; [IO.File]::Delete((join $C bin docker)); [IO.File]::Delete((join $C bin docker.cmd)); paste --yes; refused 'Docker is not installed' 'https://docs.docker.com/' }
it 'Docker not running: refused' { computer; drop info; put info.exit 1; put info.err 'error during connect: open //./pipe/dockerDesktopLinuxEngine: The system cannot find the file specified.'; paste --yes; refused 'Docker is not running' }
it 'a user who may not use Docker: refused with the cure' { computer; drop info; put info.exit 1; put info.err 'permission denied while trying to connect to the Docker daemon socket'; paste --yes; refused 'docker-users' }
it 'Windows containers: refused, with the way to the others' { computer; info 'Docker Desktop' docker-desktop 29.10.2 'io.containerd.runhcs.v1 ' windows; paste --yes; refused 'Switch to Linux containers' }
it 'Rancher Desktop: refused by name' { computer; info 'Alpine Linux v3.22' lima-rancher-desktop 28.3.3 'runc '; paste --yes; refused 'Rancher Desktop' }
it "Podman's own docker command: refused by name" { computer; put version 'podman version 5.6.2'; paste --yes; refused Podman }
it 'Podman behind the docker command: refused by name' { computer; put components 'Podman Engine Conmon OCI Runtime (crun)'; paste --yes; refused Podman }
it "Podman's own pipe: refused by name" { computer; put context 'npipe:////./pipe/podman-machine-default'; paste --yes; refused Podman }
it 'an Engine in WSL: refused by name' { computer; info 'Ubuntu 24.04.3 LTS' laptop 29.10.2 'runc '; paste --yes; refused 'Ubuntu 24.04.3 LTS' 'Docker Desktop' }
it 'a Docker on another computer: refused' { computer; put context 'ssh://anna@server'; paste --yes; refused 'ssh://anna@server' }
it 'a Docker by TCP: refused' { computer; put context 'tcp://localhost:2375'; paste --yes; refused 'tcp://localhost:2375' }
it 'Engine 26.0.1: refused' { computer; info 'Docker Desktop' docker-desktop 26.0.1 'runc '; paste --yes; refused 26.0.2 26.0.1 }
it 'Compose 2.25: refused' { computer; put compose-version v2.25.0; paste --yes; refused 2.26.0 2.25.0 }
it 'no Compose: refused' { computer; put compose-version; put compose-version.exit 1; paste --yes; refused 'docker compose' }
foreach ($v in '26.0.2', '26.1.0', '100.0.0-rc.1') { it "Engine $v is new enough" { computer; info 'Docker Desktop' docker-desktop $v 'runc '; put compose-version 2.26.0; goes-on } }
it 'a policy that lets no script file run: refused, before Docker is asked' { computer; put policy; paste --yes; refused 'A policy of this computer'; never . }
}

$parts.folder_ports_and_gvisor_refused = {
it 'another p9m project on this computer: refused, with its folder' { computer; put projects /opt/p9m; paste --yes; refused /opt/p9m }
it 'our own project, stopped, is no other one' { computer; put projects (join $H p9m); goes-on }
it 'our own, in other letters: Windows does not tell them apart' { computer; put projects (join $H p9m).ToUpperInvariant(); goes-on }
it 'a server that was taken down, its registry still there: refused, with how to go on, which is the way to an install' {
  computer; put volumes my-db p9m_registry_data p9m_photos; put labels 'p9m|p9m_registry_data'; put containers postgres
  paste --yes; silent my-db p9m_photos postgres 'docker rm' 'p9m down' 'sandboxes of it'
  refused 'docker volume rm p9m_registry_data' 'Nothing was made' 'go back to its folder and start it there: docker compose up -d' 'in deep sleep, are not named here and stay' 'cannot be undone' 'images that were pushed' "`$env:P9M_HOME = 'D:\path" 'v0.28.0/install.ps1 | iex'
  check (-not (made)) 'something was made'
  does-it; paste --yes; ends 0; says first-password; left containers postgres
}
it 'its sandboxes are still there: named, and the printed commands remove them first, then an install works' {
  computer; put containers postgres; put volumes p9m_registry_data p9m_sandboxes p9m_p9m_web; put labels 'p9m|p9m_registry_data' 'p9m|p9m_p9m_web'; box p9m-a1; box p9m-b2; put made
  put devices 'p9m_sandboxes /run/desktop/mnt/host/d/srv/p9m/opt/sandboxes'
  paste --yes; refused 'sandboxes of it are still there: p9m-a1 p9m-b2' 'Its sandboxes were in D:\srv\p9m\opt\sandboxes' 'docker rm -f p9m-a1 p9m-a1-frps p9m-a1-holder p9m-b2 p9m-b2-frps p9m-b2-holder' 'docker volume rm p9m_registry_data p9m_sandboxes p9m_p9m_web' 'docker volume ls --filter label=com.docker.compose.project=p9m-a1'
  does-it; left containers postgres; left volumes 'p9m-a1_docker_data p9m-b2_docker_data'; paste --yes; ends 0; says first-password
}
it 'helpers that were at work in those sandboxes: in the printed command too, each once, and no others' {
  computer; put volumes p9m_registry_data p9m_sandboxes; box p9m-a1; helper h-du disk-usage p9m-a1_docker_data; helper h-re restic p9m_sandboxes p9m-a1_docker_data; helper h-other disk-usage box-c3_docker_data; helper h-mine - p9m-a1_docker_data
  paste --yes; refused 'docker rm -f h-du h-re p9m-a1 p9m-a1-frps p9m-a1-holder'; does-it; helpers-left 'h-other h-mine'; paste --yes; ends 0
}
it "others that use p9m_sandboxes, or are called as a sandbox's are: named, and in no command" {
  computer; put volumes p9m_sandboxes; box p9m-a1; box p9m-b2; add containers tool-1 tool-db loner p9m-c3 p9m-a1-mine; add labels 'mytool|tool-1' 'mytool|tool-db' 'p9m-c3|p9m-c3' 'p9m-a1|p9m-a1-mine'
  add uses 'p9m_sandboxes tool-1' 'p9m_sandboxes loner' 'p9m_sandboxes p9m-c3'
  put dirs 'tool-1 /home/me/mytool' 'tool-db /home/me/mytool' 'p9m-c3 /opt/sandboxes/admin/p9m-c4' 'p9m-a1-mine /home/me/p9m-a1' 'p9m-b2-holder /home/me'
  paste --yes; refused 'docker rm -f p9m-a1 p9m-a1-frps p9m-a1-holder p9m-b2 p9m-b2-frps' 'still there: p9m-a1 p9m-b2' "also used by loner p9m-c3 tool-1, which is not Purgatorium's: stop and remove it yourself, or take the volume out of it"
  foreach ($w in 'tool', 'loner', 'c3', 'mine', 'b2-holder') { check (-not ($out -split "`n" | Where-Object { $_ -like "  docker*$w*" })) "$w is in a command" }
}
it 'only others use p9m_sandboxes: refused, and no command removes a container' {
  computer; put volumes p9m_sandboxes; put containers loner; put uses 'p9m_sandboxes loner'; paste --yes; silent 'docker rm' 'still there'; refused 'also used by loner, which'
}
it 'its folder was the one of this install, and is deleted: put it back, not go back to it' {
  computer; put volumes p9m_registry_data; put devices "p9m_sandboxes $(mount-name (join $H p9m opt sandboxes))"
  paste --yes; silent 'go back'; refused 'That folder was deleted. If you still have it, in the trash or a backup, put it back.' 'docker compose up -d'
}
it 'p9m_sandboxes alone, or another volume of the project: no reason to refuse' {
  computer; put volumes p9m_sandboxes; paste --yes; ends 0
  computer; put volumes p9m_photos; put labels 'p9m|p9m_photos'; paste --yes; ends 0
}
it "a volume from a compose file of the user's own: said, and in no command" {
  computer; put volumes p9m_photos p9m_registry_data; put labels 'p9m|p9m_registry_data' 'p9m|p9m_photos'
  paste --yes; refused 'compose file of your own, and not deleted by this: p9m_photos'; check (-not ($out -split "`n" | Where-Object { $_ -like '  docker*photos*' })) 'it is in a command'
}
foreach ($f in 'volume-ls', 'users') { it "Docker does not say what it has ($f): refused" { computer; put "$f.exit" 1; put "$f.err" 'Error: the daemon does not answer'; paste --yes; refused 'the daemon does not answer' 'Nothing was made'; check (-not (made)) 'the folder was made' } }
it 'uninstall and Enter of one under another P9M_HOME: its own install line is said, and has it back' {
  computer; $there = join $C "it's here"; [void] [IO.Directory]::CreateDirectory($there); paste --yes -More @{ P9M_HOME = $there }; ends 0
  $script:command = join $there p9m bin launcher.ps1; p9m-typed '' uninstall; $script:command = ''; ends 0; says "`$env:P9M_HOME = '$($there -replace "'", "''")'; irm $at/v0.28.0/install.ps1 | iex"
  put devices "p9m_sandboxes $(mount-name (join $there p9m opt sandboxes))"; clear-log; drop path-writes; paste --yes; refused "`$env:P9M_HOME = '$($there -replace "'", "''")'; irm $at/v0.28.0/install.ps1 | iex" 'go back to its folder'
  paste --yes -More @{ P9M_HOME = $there }; ends 0; says first-password
}
it 'an install that was cut off after its volumes were made goes on' { computer; put up.exit 1; paste --yes; ends 1; drop up.exit; paste --yes; ends 0; says first-password }
it "a folder with files of the user's: refused, and left as it is" { computer; [void] [IO.Directory]::CreateDirectory((join $H p9m)); put-file (join $H p9m notes.txt) mine; paste --yes; refused notes.txt P9M_HOME; same (text (join $H p9m notes.txt)) mine }
it "a server's folder: refused, and left as it is" { computer; [void] [IO.Directory]::CreateDirectory((join $H p9m)); put-file (env-file) "COMPOSE_FILE=docker-compose.yml`n"; paste --yes; refused setup.sh; same (text (env-file)) "COMPOSE_FILE=docker-compose.yml`n" }
it 'P9M_HOME that is not there: refused' { computer; paste --yes -More @{ P9M_HOME = (join $H none) }; refused (join $H none) }
it "P9M_HOME with a name that Docker's mounts do not take: refused" { computer; [void] [IO.Directory]::CreateDirectory((join $C 'a,b')); paste --yes -More @{ P9M_HOME = (join $C 'a,b') }; refused 'a,b' }
it 'P9M_HOME with [ and ] in its name is a folder, no pattern' { computer; $there = join $C 'x [1] `a'; [void] [IO.Directory]::CreateDirectory($there); paste --yes -More @{ P9M_HOME = $there }; ends 0; check ([IO.File]::Exists((join $there p9m .env))) 'no .env' }
it 'a disk that keeps no access rights: refused, and no folder is left' { computer; put no-rights; paste --yes; ends 1; says 'could not be kept from the other users'; check (-not (made)) 'the folder is left' }
# Windows' own answer about a path is in the part its_functions
if (-not $windows) { it 'a network drive: refused' { computer; $there = join $C network x; [void] [IO.Directory]::CreateDirectory($there); paste --yes -More @{ P9M_HOME = $there }; refused 'is on a network drive' } }
it 'all candidates of a port taken: refused, with who has them' { computer; put listening 443 8443 8543 8643; put program nginx; put published '8443 my-app'; paste --yes; refused '443 (nginx)' '8443 (the container my-app)' 8643 }
it 'p9m.lvh.me at another address: refused' { computer; put name 203.0.113.9; paste --yes; refused 203.0.113.9 }
it 'p9m.lvh.me also at another address: refused' { computer; put name 127.0.0.1 2001:db8::1; paste --yes; refused 2001:db8::1 }
it 'p9m.lvh.me at ::1 only: refused' { computer; put name ::1; paste --yes; refused 'only ::1' }
it 'p9m.lvh.me with no address: refused, DNS rebinding protection named' { computer; put name; paste --yes; refused 'DNS rebinding protection' }
it 'no to gVisor where there is no KVM: refused' { computer; typed n; refused "root inside Docker Desktop's VM" 'Nothing was made' KVM }
it 'no to gVisor, and to VMs too: refused' { computer; put kvm; put terminal n n; paste; refused 'Nothing was made' qemu }
it 'no to gVisor, and yes to VMs: set up so, once a container was seen to have KVM' {
  computer; put kvm; put terminal n y; paste; ends 0; asked 'run.ts setup .* --gvisor no$'; order 'pull ' '--device /dev/kvm --entrypoint test' 'run.ts setup'
}
it 'no to gVisor, and Docker gives a container no KVM: nothing is made' {
  computer; put kvm; put terminal n y; docker-is 'case "$*" in *"--device /dev/kvm"*) echo "no such device" >&2; exit 1 ;; esac'; paste; ends 1; says 'cannot use KVM'; never 'run.ts setup'; check (-not (made)) 'the folder was made'
}
it 'no terminal and no --yes: refused' { computer; paste; refused '--yes' '[scriptblock]::Create' }
it 'an unknown option: refused' { computer; paste --force; ends 2; says '--yes'; never $changes }
}

$parts.the_users_window = {
it 'pasted into a window: nothing of it stays there, and the window does too' {
  computer; put name
  put-file (join $C window.ps1) @"
`$ErrorActionPreference = 'Continue'
`$names = { @(Get-Variable -Scope Global | ForEach-Object Name) + @(Get-ChildItem function: | ForEach-Object Name) }
`$text = [IO.File]::ReadAllText('$((join $tmp install.ps1) -replace "'", "''")'); `$more = `$null; `$_ = `$null; `$foreach = `$null
`$tls = [Net.ServicePointManager]::SecurityProtocol; `$where = [IO.Directory]::GetCurrentDirectory(); `$encoding = [Console]::OutputEncoding.CodePage
`$had = & `$names; `$Error.Clear()
`$text | Invoke-Expression
`$code = `$LASTEXITCODE
`$more = @(& `$names | Where-Object { `$had -notcontains `$_ -and 'code', 'LASTEXITCODE', 'Matches', 'had', 'StackTrace', 'PSCmdlet' -notcontains `$_ })
"more: `$(`$more -join ' ')."; "errors: `$(`$Error.Count)."; "preference: `$ErrorActionPreference."; "code: `$code."
"same: `$(`$tls -eq [Net.ServicePointManager]::SecurityProtocol -and `$where -eq [IO.Directory]::GetCurrentDirectory() -and `$encoding -eq [Console]::OutputEncoding.CodePage)."
try { `$noSuch.x; 'loose' } catch { 'strict' }
"@
  tries (join $C window.ps1); ends 0; says 'more: .' 'errors: 0.' 'preference: Continue.' 'code: 1.' 'same: True.' loose
}
it 'a text cut off anywhere runs nothing: PowerShell cannot read it' {
  $text = text (join $repo install.ps1); $ends = @(); $i = $text.IndexOf("`n")
  while ($i -ge 0 -and $i -lt $text.Length - 1) { $ends += $i + 1; $i = $text.IndexOf("`n", $i + 1) }
  # Of what comes before the block only comments may be a whole script
  $start = $text.IndexOf("`n& {`n") + 1; check ($start -gt 0) 'no block'
  check (-not ($text.Substring(0, $start) -split "`n" | Where-Object { $_ -and $_ -notlike '#*' })) 'something stands before the block'
  $cuts = @($ends | Where-Object { $_ -gt $start }); $step = if ($windows) { 40 } else { 12 }
  # And inside the last lines after every letter
  $cuts = @(for ($i = 0; $i -lt $cuts.Count; $i += $step) { $cuts[$i] }) + @(($text.Length - 60)..($text.Length - 8))
  foreach ($cut in $cuts) {
    $problems = $null; $tokens = $null; [void] [Management.Automation.Language.Parser]::ParseInput($text.Substring(0, $cut), [ref] $tokens, [ref] $problems)
    if (-not $problems) { fail "cut at $cut it is a whole script: $($text.Substring($cut - 40, 40))" }
  }
  same @($text.TrimEnd("`n") -split "`n")[-1] '} $args' 'the last line'
}
it 'its file is ASCII with line ends of one letter, so that every PowerShell reads the same' { foreach ($f in 'install.ps1', 'tests/launcher.ps1') { foreach ($b in [IO.File]::ReadAllBytes((join $repo $f))) { if ($b -gt 126 -or ($b -lt 32 -and 10 -ne $b)) { fail "$f has the byte $b" } } } }
it 'no command is built as a string, and nothing changes the execution policy or the computer' {
  $code = ((text (join $repo install.ps1)) -split "`n" | Where-Object { $_ -notmatch '^\s*#' }) -join "`n"
  foreach ($bad in 'Invoke-Expression', '(^|[^|] )\biex\b', 'Set-ExecutionPolicy', 'HKLM:', "'Machine'", 'LocalMachine', '\bRunAs\b') { foreach ($line in $code -split "`n") { if ($line -match $bad -and $line -notmatch '\| iex["`''\n]?' ) { fail "$bad in: $line" } } }
}
}

$parts.installs = {
it 'a yes on a terminal installs' {
  computer; typed y; ends 0; says "Purgatorium 0.28.0, on this computer only. Folder: $(join $H p9m)" 'port 80 is free' http://p9m.lvh.me first-password admin
  asked "^pull ${image}:0.28.0@$digest`$" "run.ts setup --engine desktop --http 80 --https 443 --api 8081 --addresses 10.0.0.7,192.168.1.9 --version 0.28.0 --digest $digest --gvisor yes`$"
  order 'pull ' 'run.ts setup' 'compose -p p9m up -d' HostIp; same (lines browser) http://p9m.lvh.me 'the browser got'
}
it "the image's part runs without Docker's socket, network, rights or log" {
  foreach ($call in lines log | Where-Object { $_.Contains('run.ts') }) {
    foreach ($o in '--network none', '--log-driver none', '--read-only', '--cap-drop ALL', '--security-opt no-new-privileges', "--mount type=bind,source=$(join $H p9m),target=/p9m ") { check $call.Contains($o) "no $o in $call" }
    check (-not $call.Contains('docker.sock')) 'a socket'
  }
}
it 'the password is on no command line and in no file but .env' {
  never first-password; check (-not (has leaks)) "$(lines leaks)"
  foreach ($file in [IO.Directory]::GetFiles($C, '*', 'AllDirectories')) { if ([IO.Path]::GetDirectoryName($file) -ne (join $C bin) -and $file -ne (env-file) -and (text $file).Contains('first-password')) { fail $file } }
}
it 'the folder is kept from other users before anything is in it, and .env each time that it was written' {
  same (@(lines protected)[0]) "folder $(join $H p9m)"; check (@(lines protected) -ccontains "file $(env-file)") '.env was not'
}
it 'Enter is a yes' { computer; typed ''; ends 0; says first-password }
it 'the command is saved, with its folder at the end of the PATH, and the last lines say to open a new window' {
  computer; put path 'C:\Tools;%USERPROFILE%\bin;;C:\x y'; paste --yes; ends 0
  same (text (state path)) "C:\Tools;%USERPROFILE%\bin;;C:\x y;$(join $H p9m bin)"; same (lines path-writes) ExpandString
  says 'in a new PowerShell window: p9m open' 'p9m sbx .'
  same (text (join $H p9m bin launcher.ps1)) (text (join $tmp install.ps1)) 'the command is not this file'
  $cmd = text (join $H p9m bin p9m.cmd); check ($cmd -match '\A[ -~]+\r\n\z') 'p9m.cmd is not one line of ASCII'; check $cmd.Contains('-File "%~dp0launcher.ps1" %* & (goto) 2>nul & call "%SystemRoot%\System32\cmd.exe" /d /c exit %%ERRORLEVEL%%') $cmd
  same ((inside (join $H p9m bin)) -join ' ') 'launcher.ps1 p9m.cmd'
}
it "Docker's adverts are off in every call, and the window's own setting stays as it was" {
  computer; $file = join $C window.ps1
  put-file $file "`& ([scriptblock]::Create([IO.File]::ReadAllText('$((join $tmp install.ps1) -replace "'", "''")'))) --yes`n`"hints=[`$env:DOCKER_CLI_HINTS]`"`n"
  tries $file; ends 0; says 'hints=[]'; p9m stop; ends 0; check (-not (has hints)) "not off: $(lines hints)"
}
it 'no file has a byte order mark' { foreach ($f in 'launcher.ps1', 'p9m.cmd') { check ([IO.File]::ReadAllBytes((join $H p9m bin $f))[0] -lt 128) $f } }
it 'its folder is in the PATH already, in other letters and with \ at its end: not once more' {
  computer; $had = "C:\Tools;$((join $H p9m bin).ToUpperInvariant())\"; put path $had; put-file (state path) $had; paste --yes; ends 0; same (text (state path)) $had; check (-not (has path-writes)) 'it was written'
}
it 'a PATH of a plain string stays one' { computer; put path-kind String; paste --yes; ends 0; same (lines path-writes) String; same (text (state path)) (join $H p9m bin) }
it 'a PATH that is something else, or cannot be written: said, with where the command is, and installed all the same' {
  computer; put path-kind ''; paste --yes; ends 0; check (-not (has path-writes)) 'written'; says (join $H p9m bin p9m.cmd)
  computer; put path-locked; paste --yes; ends 0; says 'access denied' "& '$((join $H p9m bin p9m.cmd) -replace "'", "''")' open"
}
it "a p9m of the user's own is on the PATH: left, and said" {
  computer; $name = if ($windows) { 'p9m.cmd' } else { 'p9m' }; put-file (join $C bin $name) "echo mine`n"; if (-not $windows) { chmod 755 (join $C bin p9m) }
  paste --yes; ends 0; check (-not (has path-writes)) 'the PATH was written'; says 'another program called p9m' (join $H p9m bin p9m.cmd)
}
it 'run as a file, it saves itself' { computer; tries (join $tmp install.ps1), '--yes'; ends 0; same (text (join $H p9m bin launcher.ps1)) (text (join $tmp install.ps1)) }
it 'no browser opens: the address is said' { computer; put no-browser; paste --yes; ends 0; says 'Open the sign-in page in your browser: http://p9m.lvh.me' }
}

$parts.install_in_trouble = {
it 'port 80 answers on 127.0.0.1 though Docker could publish it: 8080' { computer; put listening 80; put program wslrelay; paste --yes; ends 0; says 'port 80 is taken by wslrelay (WSL): using 8080' http://p9m.lvh.me:8080; asked 'run.ts setup .*--http 8080 --https 443 --api 8081 ' }
it 'a port that Docker cannot take, though nothing answers there: the next one' { computer; put unpublishable 80; paste --yes; ends 0; says 'Docker cannot take port 80: using 8080'; asked 'run.ts setup .*--http 8080 ' }
it 'no port that Docker can take: refused with what it said' { computer; put unpublishable 80 8080 8180 8280; paste --yes; ends 1; says 'ports are not available'; check (-not (made)) 'the folder was made' }
it 'output of the image is text, never run; unknown keys are passed over' {
  computer; put setup "URL=`$(Set-Content $C/ran x)" PATH=/nowhere "EVIL=x; Set-Content $C/ran x"; put show "URL=`$(Set-Content $C/ran x)" PATH=/nowhere HTTP_PORT=80
  paste --yes; ends 0; check (-not [IO.File]::Exists((join $C ran))) 'it ran'; says '$(Set-Content'; check (-not (has browser)) 'the browser was given it'
}
it 'a port open to other computers after the start: stopped' { computer; put bindings '/p9m-traefik-1 0.0.0.0:80' '/p9m-p9m-1 127.0.0.1:8081'; paste --yes; ends 1; says 0.0.0.0:80; order ' up -d' 'compose -p p9m stop'; silent first-password }
it 'where the services listen cannot be told: stopped' { computer; put bindings.exit 1; paste --yes; ends 1; order ' up -d' 'compose -p p9m stop' }
it 'open to other computers though the start failed: stopped too' { computer; put bindings '/p9m-traefik-1 0.0.0.0:80'; put up.exit 1; paste --yes; ends 1; order ' up -d' 'compose -p p9m stop' }
it 'a service that does not get healthy: said by name, and the same line goes on with the same password' {
  computer; put services 'p9m-login|running|starting|0|unless-stopped' 'traefik|running||0|unless-stopped'; paste --yes; ends 1; says 'p9m-login (starting)' 'The same line again'; drop services; paste --yes; ends 0; says first-password
}
it 'a one-shot service that failed: not healthy' { computer; put services 'traefik|running||0|unless-stopped' 'p9m-init|exited||1|no'; paste --yes; ends 1; says 'p9m-init (exited)' }
it 'no network at the download: nothing was made, and the same line goes on' { computer; put pull.exit 1; paste --yes; ends 1; says 'The same line again'; check (-not (made)) 'the folder was made'; drop pull.exit; paste --yes; ends 0 }
it 'an install cut off, its port taken since: it gets another' { computer; put up.exit 1; paste --yes; ends 1; drop up.exit running; put listening 80; paste --yes; ends 0; says http://p9m.lvh.me:8080 first-password }
it 'a release line that nobody filled in: refused' { computer; tries (join $repo install.ps1), '--yes'; refused releases }
}

$parts.open_and_start = {
it 'the install line again: installed already, opened, the same password' { installed; paste; ends 0; says installed; opened; same (text (env-file)) $before; never '^pull' 'run.ts setup' }
it 'a p9m.cmd of an earlier text: the install line again and an update write it anew' {
  installed; $cmd = join $H p9m bin p9m.cmd; $right = text $cmd
  put-file $cmd "@rem old`r`n"; paste; ends 0; same (text $cmd) $right 'the install line'
  release 0.28.1; put-file $cmd "@rem old`r`n"; put steps '0.28.0 0.28.1'; p9m update --yes; ends 0; at-version 0.28.1; same (text $cmd) $right 'the update'
  put-file $cmd "@rem newer`r`n"; put steps; paste; ends 0; same (text $cmd) "@rem newer`r`n" 'an older install line'
}
it 'open starts a stopped p9m first' { installed; drop running; p9m open; ends 0; order ' up -d' 'pause.mjs start'; says '2 running, 1 asleep'; opened }
it 'open leaves a running one alone' { installed; p9m open; ends 0; never ' up '; opened }
it 'open where p9m.lvh.me leads elsewhere: no browser' { installed; put name 203.0.113.9; p9m open; ends 1; says 203.0.113.9; check (-not (has browser)) 'a browser' }
it 'start whose port is taken since: by whom, p9m ports, and nothing changes' { installed; drop running; put listening 443; put program nginx; p9m start; ends 1; says 443 nginx 'p9m ports'; never ' (up|stop)( |$)'; same (text (env-file)) $before }
it 'start without a DNS that knows p9m.lvh.me: it runs, at once' { installed; drop running; put name; p9m start; ends 0; says 'Purgatorium runs'; order ' up -d' 'pause.mjs start' }
it 'start, not ready: p9m logs is named' { installed; drop running; put page 502; p9m start; ends 1; says 'no answer' 'p9m logs'; silent 'docker compose' }
foreach ($b in '0.0.0.0:80', '[::]:80', ':::80', ':80', '192.168.1.5:80') { it "a port bound to ${b}: stopped" { installed; drop running; put bindings "/p9m-traefik-1 $b"; p9m start; ends 1; order ' up -d' 'compose -p p9m stop' } }
it 'a sandbox that does not start is named' { installed; put pause-start RESUMED=1 FAILED=p9m-k3x9ab; p9m start; ends 0; says p9m-k3x9ab }
it 'start whose sandboxes cannot be woken: said, and it runs' { installed; put pause-start.exit 1; put pause-start.err 'pause: no sandbox is woken'; put pause-start; p9m start; ends 0; says 'could not be woken' }
}

$parts.updates = {
it "update: asks once, says there is no way back, then each step by that release's own launcher" {
  installed; release 0.28.1; release 0.29.2; put steps '0.28.0 0.28.1' '0.28.1 0.29.2'; p9m-typed y update; ends 0; at-version 0.29.2; says 'no way back' 0.28.1
  same ([regex]::Matches($out, 'Go on\?').Count) 1 'it asked'
  order 'next --installed 0.28.0' "pull ${image}:0.28.1" '--version 0.28.1 ' ' up -d' HostIp 'next --installed 0.28.1' "pull ${image}:0.29.2" '--version 0.29.2 ' ' up -d' 'next --installed 0.29.2'
  never 'run.ts setup .*--gvisor'; same (setting ADMIN_PASSWORD) first-password
  foreach ($v in '0.28.1', '0.29.2') { foreach ($f in 'install.ps1', 'SHA256SUMS') { check (@(lines downloads) -ccontains "$at/v$v/$f") "no $v/$f" } }
  check (-not (has browser)) 'a browser'; check (@(lines protected) -ccontains "file $(env-file)") '.env was not kept from others'
}
it 'update --yes needs no terminal' { installed; release 0.28.1; put steps '0.28.0 0.28.1'; p9m update --yes; ends 0; at-version 0.28.1 }
it 'update without a terminal: refused, nothing changed' { installed; release 0.28.1; put steps '0.28.0 0.28.1'; p9m update; ends 1; says 'p9m update --yes'; unchanged }
it 'no to the update: nothing changed' { p9m-typed n update; ends 0; says 'Nothing was changed'; unchanged }
it 'update at the newest version: said, not asked' { put steps; p9m update; ends 0; says newest; silent 'Go on?'; unchanged }
it 'update without the list of releases: said, nothing changed' { put next.exit 1; put next.err 'Could not ask for the list of releases: no network'; p9m update --yes; ends 1; says 'Could not ask' 'Nothing was changed'; unchanged }
it 'update takes --yes and nothing else' { p9m update --force; ends 2; p9m update 0.29.0; ends 2; unchanged }
it 'a script that is not the one of SHA256SUMS: not a line of it runs' {
  installed; release 0.28.1 "[IO.File]::WriteAllText('$($C -replace "'", "''")/ran', 'x')"; put steps '0.28.0 0.28.1'; p9m update --yes; ends 1; says SHA256SUMS 'still at 0.28.0'; check (-not [IO.File]::Exists((join $C ran))) 'it ran'; unchanged; at-version 0.28.0
}
it 'SHA256SUMS without one good line for install.ps1: refused' {
  release 0.28.1; $right = sum (join $C state releases v0.28.1 install.ps1)
  foreach ($lines in '', "$right  old-install.ps1`n", "$right  install.ps1.sig`n", "$right  install.ps1`n$right  install.ps1`n", "$($right.Substring(1))  install.ps1`n") { sums 0.28.1 $lines; p9m update --yes; ends 1; says SHA256SUMS; unchanged; at-version 0.28.0 }
}
it 'an install.ps1 of another release, or not whole, with its right sum: refused' {
  $file = join $C state releases v0.28.1 install.ps1
  put-file $file (text (join $tmp install.ps1)).Replace("'v0.28.0'", "'v0.27.9'"); sums 0.28.1 "$(sum $file)  install.ps1`n"; p9m update --yes; ends 1; says 'not whole'; unchanged; at-version 0.28.0
  release 0.28.1; $whole = text $file; put-file $file $whole.Substring(0, $whole.Length - 3); sums 0.28.1 "$(sum $file)  install.ps1`n"; p9m update --yes; ends 1; says 'not whole'; unchanged; at-version 0.28.0
}
it 'a next version that is none is not looked for' { put steps '0.28.0 ../../evil'; drop downloads; p9m update --yes; ends 1; unchanged; check (-not (has downloads)) 'it was' }
it 'no network at the download of the script: said, nothing changed' { release 0.28.1; put steps '0.28.0 0.28.1'; put no-download; p9m update --yes; ends 1; says 'still at 0.28.0'; unchanged }
}

$parts.updates_in_trouble = {
it 'a step that does not get healthy ends the update, with the version it is at; run again it goes on, and does not ask again' {
  installed; release 0.28.1; release 0.29.2; put steps '0.28.0 0.28.1' '0.28.1 0.29.2'; put services 'p9m-login|running|starting|0|unless-stopped'
  p9m update --yes; ends 1; says 'p9m-login (starting)' 'is at 0.28.1' 'p9m update'; never 0.29.2; same (setting P9M_VERSION) 0.28.1
  drop services; clear-log; p9m update; ends 0; at-version 0.29.2; order '--version 0.28.1 ' ' up -d' '--version 0.29.2 '
}
it 'a start that fails after the new files are there: neither at the new version nor still at the old one, and so without network too' {
  installed; release 0.28.1; put steps '0.28.0 0.28.1'; put up.exit 1; p9m update --yes; ends 1
  $between = "files in $(join $H p9m) are those of 0.28.1 already, and the services may still be those of 0.28.0"
  says $between 'no way back' 'p9m update goes on'; silent 'is at 0.28.1' 'still at'
  drop up.exit; put no-download; p9m update; ends 1; says 'could not be downloaded' $between; silent 'still at'
  drop no-download; after 'image inspect' 'exit 1'; put pull.exit 1; p9m update; ends 1; says 'The download did not finish' $between; silent 'still at'
}
it 'the install line goes on with it too, then opens' { installed; release 0.28.1; put steps '0.28.0 0.28.1'; put up.exit 1; p9m update --yes; ends 1; drop up.exit browser; paste; ends 0; at-version 0.28.1; opened }
it 'a newer patch of the version that did not get healthy: it goes there' {
  installed; put up.exit 1; release 0.28.1; release 0.28.2; put steps '0.28.0 0.28.1'; p9m update --yes; ends 1
  drop up.exit; put steps '0.28.0 0.28.2' '0.28.1 0.28.2'; clear-log; p9m update; ends 0; at-version 0.28.2; never 'version 0.28.1 '
}
it 'update of a stopped p9m: started, and its sandboxes woken' { installed; drop running; release 0.28.1; put steps '0.28.0 0.28.1'; p9m update --yes; ends 0; order '--version 0.28.1 ' ' up -d' 'pause.mjs start'; at-version 0.28.1 }
it 'update of a stopped p9m whose port is taken since: said, before anything is changed' { installed; drop running; put listening 443; release 0.28.1; put steps '0.28.0 0.28.1'; p9m update --yes; ends 1; says 443 'p9m ports'; never 'run.ts setup'; same (text (env-file)) $before }
it 'open to other computers after a step: stopped' { installed; put bindings '/p9m-traefik-1 0.0.0.0:80'; release 0.28.1; put steps '0.28.0 0.28.1'; p9m update --yes; ends 1; order ' up -d' 'compose -p p9m stop' }
it 'the install line, a newer version out, no terminal: said, and opened as it is' { installed; release 0.28.1; put steps '0.28.0 0.28.1'; paste; ends 0; says '0.28.1 is out' 'p9m update'; opened; unchanged }
it 'the install line and a no: opened as it is; and a yes: updated, then opened' { drop browser; typed n; ends 0; opened; unchanged; drop browser; typed y; ends 0; at-version 0.28.1; opened }
it 'the install line with --yes: updated, then opened' { installed; release 0.28.1; put steps '0.28.0 0.28.1'; paste --yes; ends 0; at-version 0.28.1; opened }
it 'the install line without network: opened as it is' { installed; put next.exit 1; paste; ends 0; opened; unchanged }
it 'a step on a folder that is no install: refused' { $else = join $C else; [void] [IO.Directory]::CreateDirectory($else); tries (join $tmp install.ps1), '--update', $else; ends 1; check (-not (inside $else)) 'something was made'; tries (join $tmp install.ps1), '--update'; ends 1 }
}

$parts.uninstalls = {
it 'uninstall and Enter: containers, networks, images and the command go; volumes and the folder stay' {
  with-sandboxes; put path "C:\Tools;$(join $H p9m bin);%X%\y"; put-file (state path) "C:\Tools;$(join $H p9m bin);%X%\y"; p9m-typed '' uninstall; ends 0; says '2 sandboxes' '1 archived sandbox' 'Type delete'
  order 'run.ts inventory' 'pause.mjs stop' 'compose -p p9m stop' 'stop p9m-a1 p9m-a1-frps' 'rm p9m-a1 p9m-a1-frps' 'network rm p9m-a1_default' 'compose -p p9m down' 'image rm'
  left containers 'p9m-a1-frps2 postgres'; left networks 'bridge p9m-a1_default2 p9m_other home_default'
  never '^volume rm' '^compose .* down.* (-v|--volumes)' 'entrypoint find'; asked '^image rm id-coredns/coredns:1.11.3$' '^image rm id-ghcr.io/traefik/traefik:v3$'
  same (text (env-file)) $before; check ([IO.File]::Exists((join $H p9m opt sandboxes admin p9m-a1 .x file))) 'the folder'; check (-not [IO.Directory]::Exists((join $H p9m bin))) 'the command stays'; check (-not (has image)) 'the image stays'
  same (text (state path)) 'C:\Tools;%X%\y' 'the PATH'; says 'irm ' 'releases/download/v0.28.0/install.ps1 | iex' 'forgets gVisor at its next restart'; silent P9M_HOME
}
it 'the install line after it: the same password' { paste --yes; ends 0; says first-password }
it 'where gVisor is not there, nothing is said of it' { with-sandboxes; info 'Docker Desktop' docker-desktop 29.10.2 'runc '; p9m-typed '' uninstall; ends 0; silent gVisor }
it 'the look inside: root, but read-only, without a network, and with one right' {
  $look = @(lines log | Where-Object { $_.Contains('run.ts inventory') })[0]; foreach ($o in '--user 0:0', ',readonly', '--cap-drop ALL --cap-add DAC_OVERRIDE ', '--network none') { check $look.Contains($o) "no $o" }; check (-not $look.Contains('docker.sock')) 'a socket'
}
it 'uninstall and delete: just the names of the list, and the folder' {
  with-sandboxes; p9m-typed delete uninstall; gone-whole; left containers 'p9m-a1-frps2 postgres'; left networks 'bridge p9m-a1_default2 p9m_other home_default'; left volumes $others; check (-not (has image)) 'the image'; same (text (state path)) '' 'the PATH'
}
foreach ($word in 'Delete', 'yes', 'delete ', ' delete') { it "`"$word`" is not delete: nothing is removed" { with-sandboxes; p9m-typed $word uninstall; ends 1; says 'Nothing was removed'; unchanged; all-there } }
it 'uninstall without a terminal: refused; --yes is no answer to it' { p9m uninstall; ends 1; says terminal; unchanged; p9m uninstall --yes; ends 2; p9m uninstall delete; ends 2; unchanged }
it 'nobody types any more: nothing is removed' { put terminal; tries (launcher), 'uninstall'; drop terminal; ends 1; says 'Nothing was removed'; unchanged }
it 'what there is cannot be listed: nothing is removed' {
  with-sandboxes; put inventory.exit 1; p9m-typed delete uninstall; ends 1; says 'Nothing was removed'; unchanged
  with-sandboxes; put inventory VOLUME=p9m_sandboxes; p9m-typed delete uninstall; ends 1; says 'Nothing was removed'; unchanged
}
it 'a name in the list that is none of ours never gets to docker' {
  with-sandboxes; more VOLUME=p9m_host_other VOLUME=p9m_base_other VOLUME=my-db VOLUME=nextcloud_data VOLUME=-f 'VOLUME=*' 'VOLUME=p9m-a1_docker_data my-db' 'VOLUME=$(touch x)' 'CONTAINER=postgres x' CONTAINER=postgres CONTAINER=--all NETWORK=bridge NETWORK=home_default EVIL=x
  p9m-typed delete uninstall; ends 0; left volumes $others; left networks 'bridge p9m-a1_default2 p9m_other home_default'; left containers 'p9m-a1-frps2 postgres'; says 'not of this install' p9m_host_other postgres
}
it 'a server with another SANDBOX_PREFIX' {
  with-sandboxes; edit (state inventory) '^PREFIX=.*' 'PREFIX=box'; more VOLUME=box-c3_docker_data CONTAINER=box-c3; add volumes box-c3_docker_data; add containers box-c3
  p9m-typed delete uninstall; ends 0; left containers 'p9m-a1 p9m-a1-frps p9m-a1-frps2 postgres'; check (-not (@(lines volumes) -clike 'box-*')) 'its volume is left'
}
it 'a volume that Docker does not remove: said, the folder and the command stay, and it goes on' {
  with-sandboxes; put volume-rm.exit 1; put volume-rm.err 'Error: volume is in use'; p9m-typed delete uninstall; ends 1; says 'volume is in use' 'p9m uninstall again'; folder-there
  drop volume-rm.exit volume-rm.err; p9m-typed delete uninstall; gone-whole; left volumes $others
}
it 'a file that cannot be deleted: said, and the command goes on' {
  with-sandboxes; put find.exit 1; p9m-typed delete uninstall; ends 1; check ([IO.File]::Exists((env-file)) -and [IO.File]::Exists((join $H p9m bin launcher.ps1)) -and [IO.File]::Exists((join $H p9m bin p9m.cmd))) 'the command is gone'
  drop find.exit; [IO.File]::Delete((join $H p9m docker-compose.yml)); p9m-typed delete uninstall; gone-whole
}
it 'a folder under another name: not deleted, and nothing is removed' {
  with-sandboxes; [IO.Directory]::Move((join $H p9m), (join $H mine)); $script:command = join $H mine bin launcher.ps1; p9m-typed delete uninstall; $script:command = ''; ends 1; says 'Nothing was removed'; never '^(rm|volume rm|network rm)'; check ([IO.Directory]::Exists((join $H mine opt))) 'it is gone'
}
it 'the home folder in it: not deleted' { with-sandboxes; $in = join $H p9m home; [void] [IO.Directory]::CreateDirectory($in); put terminal delete; tries (launcher), 'uninstall' -More @{ USERPROFILE = $in }; drop terminal; ends 1; says 'Nothing was removed' 'home folder'; unchanged }
it 'the user is in it: not deleted, and said why' { with-sandboxes; put terminal delete; tries (launcher), 'uninstall' -In (join $H p9m data); drop terminal; ends 1; says 'Nothing was removed' 'Go to another folder'; unchanged }
it 'uninstall of a stopped p9m with sandboxes that cannot be put to sleep' { with-sandboxes; drop running; p9m-typed '' uninstall; ends 0; never pause.mjs; left containers 'p9m-a1-frps2 postgres' }
}

# Docker's project p9m is another folder's: a server of this computer has the same names
$parts.whose_project = {
$theirs = '/srv/server/p9m'
foreach ($word in '', 'delete') {
  it "uninstall and `"$word`" where p9m is a server's in another folder: refused by its name, and nothing is removed" { with-sandboxes; put projects $theirs; p9m-typed $word uninstall; ends 1; says $theirs 'Nothing was removed'; silent 'Type delete'; unchanged; never '^compose -p'; all-there }
  it "uninstall and `"$word`", one that came while the question stood there: it is not even stopped" { with-sandboxes; after 'run.ts inventory' "echo $theirs > `"`$S/projects`""; p9m-typed $word uninstall; ends 1; says $theirs 'Nothing was removed'; unchanged; never '^compose -p'; all-there }
  it "uninstall and `"$word`", one that came during the stop: nothing is removed" { with-sandboxes; after 'compose -p p9m stop' "echo $theirs > `"`$S/projects`""; p9m-typed $word uninstall; ends 1; says $theirs 'The services were stopped, and nothing was removed'; silent 'Nothing was removed'; never '^(rm|stop|volume rm|network rm|image rm|compose .* down)( |$)'; all-there }
  it "uninstall and `"$word`" where Docker does not say whose p9m is: nothing is removed" {
    with-sandboxes; put projects ''; p9m-typed $word uninstall; ends 1; says 'does not name'; unchanged; all-there
    with-sandboxes; put projects.exit 1; put projects.err 'Error: the daemon does not answer'; p9m-typed $word uninstall; ends 1; says 'the daemon does not answer' 'Nothing was removed'; unchanged; never '^compose -p'; all-there
  }
}
foreach ($line in 'open', 'start', 'stop', 'status', 'password', 'logs', 'ports 8180 8443', 'update --yes') {
  it "p9m $line where p9m is another folder's, or Docker does not say whose: refused" {
    installed; release 0.28.1; put steps '0.28.0 0.28.1'; put projects $theirs; $words = $line -split ' '; p9m @words; ends 1; says $theirs 'Nothing was changed'; unchanged; never '^compose -p' '^run'; check (-not (has browser)) 'a browser'
    drop projects; put projects.exit 1; p9m @words; ends 1; says 'Nothing was changed'; unchanged; never '^compose -p' '^run'
  }
}
it 'a step of an update, another one came during the download: nothing is changed' { installed; release 0.28.1; put steps '0.28.0 0.28.1'; after 'pull ghcr' "echo $theirs > `"`$S/projects`""; p9m update --yes; ends 1; says $theirs; never ' up ' 'run.ts setup'; same (text (env-file)) $before }
}

$parts.uninstalls_in_trouble = {
$b6 = $base -replace '5\.100000\.100000$', '6.1.1'; $b7 = $base -replace '5\.100000\.100000$', '7.1.1'
function unreadable {
  with-sandboxes; more PROJECT=p9m-a1 PROJECT=p9m-c3 UNREADABLE=p9m-c3
  in-docker containers p9m-c3 p9m-c3; in-docker containers p9m-c3 p9m-c3-frps; in-docker networks p9m-c3 p9m-c3_default; in-docker volumes p9m-c3 p9m-c3_docker_data; add containers p9m-c3-holder
  in-docker containers p9m-c3x p9m-c3x; in-docker volumes p9m-c3x p9m-c3x_docker_data; in-docker networks p9m-c3x p9m-c3x_default
}
it 'a sandbox whose file cannot be read: what Docker has of it goes by its compose project' {
  unreadable; p9m-typed delete uninstall; gone-whole; left containers 'p9m-a1-frps2 postgres p9m-c3x'; left networks 'bridge p9m-a1_default2 p9m_other home_default p9m-c3x_default'; left volumes "$others p9m-c3x_docker_data"
}
it 'the same and Enter: its containers and networks go, its volumes stay' { unreadable; p9m-typed '' uninstall; ends 0; left containers 'p9m-a1-frps2 postgres p9m-c3x'; check (@(lines networks) -cnotcontains 'p9m-c3_default' -and @(lines volumes) -ccontains 'p9m-c3_docker_data') 'not so' }
it 'what a sandbox has under a name that is not its own: left, named with how to remove it, and the folder stays; then it gets to its end' {
  with-sandboxes; more PROJECT=p9m-a1; in-docker containers p9m-a1 my-devbox; in-docker containers p9m-a1 p9m-zz; in-docker volumes p9m-a1 nextcloud_photos; in-docker networks p9m-a1 lan
  p9m-typed delete uninstall; stays; says 'docker rm -f my-devbox p9m-zz' 'docker volume rm nextcloud_photos' 'docker network rm lan'
  left containers 'p9m-a1-frps2 postgres my-devbox p9m-zz'; left volumes "$others nextcloud_photos"; left networks 'bridge p9m-a1_default2 p9m_other home_default lan'
  put containers p9m-a1-frps2 postgres; put volumes @($others -split ' '); put networks bridge; clear-log; p9m-typed delete uninstall; gone-whole
}
it 'the same and Enter: only the volume is no matter' { with-sandboxes; more PROJECT=p9m-a1; in-docker containers p9m-a1 my-devbox; in-docker volumes p9m-a1 nextcloud_photos; p9m-typed '' uninstall; stays; says 'docker rm -f my-devbox'; silent 'docker volume rm' }
it 'a folder with another prefix, which Docker knows: left, and said' { with-sandboxes; more PROJECT=box-c3; in-docker containers box-c3 box-c3; in-docker volumes box-c3 box-c3_docker_data; p9m-typed delete uninstall; stays; says 'docker rm -f box-c3' 'docker volume rm box-c3_docker_data' "move that folder out of $(join $H p9m opt sandboxes)" }
it 'a volume of a folder that HOST_MOUNT_ROOTS had once: named, and the folder and the command stay' { with-sandboxes; add volumes p9m_host_ffffffffffff; p9m-typed delete uninstall; stays; says 'docker volume rm p9m_host_ffffffffffff' 'stays, with its files'; silent 'correct HOST_MOUNT_ROOTS' 'move that folder out' }
it 'HOST_MOUNT_ROOTS that cannot be read: said, with what to do' { with-sandboxes; more ROOTS=unread; add volumes p9m_host_ffffffffffff $b6; p9m-typed delete uninstall; stays; says 'docker volume rm p9m_host_ffffffffffff' "correct HOST_MOUNT_ROOTS in $(env-file)"; silent p9m_base_sha256 }
it 'what others may share, and is large: named with how to remove it, and no fault' {
  with-sandboxes; add volumes p9m-restic-cache $b6 $b7; helper h-mine - $b7; p9m-typed delete uninstall; gone-whole; says 'docker volume rm p9m-restic-cache' "docker volume rm $b6"; silent $b7 $base; left volumes "$others p9m-restic-cache $b6 $b7"
}
it 'a folder of sandboxes that cannot be read: said, and the folder stays' { foreach ($word in '', 'delete') { with-sandboxes; more UNREAD=opt/sandboxes/anna; p9m-typed $word uninstall; stays; says (join $H p9m opt sandboxes anna) "move it out of $(join $H p9m opt sandboxes)" } }
it "a network of Purgatorium's that a container of the user's is in: said, and the folder stays" {
  with-sandboxes; put network-left traefik-net; put attached 'traefik-net my-app' 'traefik-net my-db' 'login-net other'; p9m-typed delete uninstall; stays; says 'docker network rm traefik-net'
  foreach ($c1 in 'my-app', 'my-db') { says "traefik-net is in use by the container ${c1}: first stop it, or: docker network disconnect traefik-net $c1" }; silent login-net 'opt/sandboxes'
}
it 'Docker does not say at the end what it still has: not that all is removed' { with-sandboxes; more PROJECT=p9m-a1; after 'volume rm' 'echo 1 > "$S/volume-ls.exit"'; p9m-typed delete uninstall; ends 1; silent 'Purgatorium is removed'; never '^image rm' 'entrypoint find' }
function others { helper h-near disk-usage p9m-a1_docker_data2; helper h-other disk-usage box-c3_docker_data box-c3_sandbox_home; helper h-free disk-free; helper h-mine - my-db }
it 'helpers that ran on without the server: stopped first, and one that is gone by then is no fault, and no other one goes' {
  with-sandboxes; others; helper h-du disk-usage p9m-a1_docker_data; helper h-re restic p9m_sandboxes p9m-a1_docker_data; p9m-typed delete uninstall; gone-whole
  order 'rm -f -v p9m-a1' 'stop -t 20 h-du h-re' 'rm -f -v h-du h-re' 'volume rm'; helpers-left 'h-near h-other h-free h-mine'; silent 'No such container'
}
it 'no volume of this install is left in Docker: no helper is touched' { with-sandboxes; others; put volumes; p9m-typed delete uninstall; gone-whole; helpers-left 'h-near h-other h-free h-mine' }
it 'one that Docker cannot remove: named, and the folder and the command stay' { foreach ($word in '', 'delete') { with-sandboxes; helper stuck-1 disk-usage p9m-a1_docker_data; p9m-typed $word uninstall; stays; says 'docker rm -f stuck-1' } }
it "a container of the user's that holds a sandbox's volume: not removed, and said" { with-sandboxes; helper h-mine - p9m-a1_docker_data; p9m-typed delete uninstall; stays; says 'p9m-a1_docker_data: volume is in use'; helpers-left h-mine }
it 'a prefix that is none: nothing is removed' { foreach ($p1 in '', 'PREFIX=', 'PREFIX=.*', 'PREFIX=p9m|my', 'PREFIX=-p9m', 'PREFIX=P9M') { with-sandboxes; edit (state inventory) '^PREFIX=.*' $p1; p9m-typed delete uninstall; ends 1; says 'Nothing was removed'; unchanged; all-there } }
it 'the services do not stop: nothing is removed' { foreach ($word in '', 'delete') { with-sandboxes; put stop.exit 1; p9m-typed $word uninstall; ends 1; says 'could not be stopped' 'nothing was removed'; never '^(rm|stop|volume rm|network rm|image rm|compose .* down)( |$)'; all-there } }
it 'what there is cannot be listed any more after the stop: that the services were stopped is said' { with-sandboxes; after 'compose -p p9m stop' 'echo 1 > "$S/inventory.exit"'; p9m-typed delete uninstall; ends 1; says 'The services were stopped, and nothing was removed'; silent 'Nothing was removed'; all-there }
it "a volume from a compose file of the user's own in the project: it stays, is named, and is no fault" { with-sandboxes; in-docker volumes p9m p9m_mine; in-docker volumes p9m p9m_p9m_web; more VOLUME=p9m_p9m_web; p9m-typed delete uninstall; gone-whole; left volumes "$others p9m_mine"; says 'compose file of your own: the volume p9m_mine' }
it 'a sandbox made while the question stood there: it goes too' {
  with-sandboxes; add volumes p9m-new_docker_data; add containers p9m-new; after 'run.ts inventory' '[ -e "$S/looked" ] || printf "%s\n" CONTAINER=p9m-new VOLUME=p9m-new_docker_data >> "$S/inventory"; touch "$S/looked"'
  p9m-typed delete uninstall; gone-whole; check (-not (@(lines volumes) + @(lines containers) -clike 'p9m-new*')) 'it is left'
}
it "an image that only a compose file of the user's names stays" { with-sandboxes; put own-images my-own/tool:1; p9m-typed delete uninstall; ends 0; never '^image rm .*my-own'; asked '^image rm id-ghcr.io/traefik/traefik:v3$' }
it 'an image of two services that stays is named once' { with-sandboxes; put image-rm.exit 1; p9m-typed delete uninstall; gone-whole; same ([regex]::Matches($out, 'the image ghcr.io/csakaszamok/registry:3 stays').Count) 1 }
it 'cut off while the folder is deleted: the compose files are still there, one with a name like a pattern too, and it goes on' {
  with-sandboxes; foreach ($f in 'docker-compose.local.yml', 'my.yaml', 'a[b].yml') { put-file (join $H p9m $f) "services: {}`n" }
  after 'entrypoint find' 'exit 1'; p9m-typed delete uninstall; ends 1; same (@(inside (join $H p9m) | Sort-Object { [int[]] [char[]] $_ | ForEach-Object { $_.ToString('d5') } }) -join ' ') '.env a[b].yml bin docker-compose.local.yml docker-compose.yml my.yaml' 'there is'
  docker-again; p9m-typed delete uninstall; gone-whole
}
it "a compose file of the user's in a subfolder is gone, and there are containers: nothing is removed, and it is said" { with-sandboxes; edit (env-file) '^COMPOSE_FILE=.*' '$0:my/extra.yml'; drop running; p9m-typed delete uninstall; ends 1; says 'my/extra.yml: no such file' 'nothing was removed'; all-there }
it 'a network of the project is left, and no container: compose down is asked all the same' { with-sandboxes; drop running made; put network-left traefik-net; p9m-typed delete uninstall; never '^compose .* stop'; asked '^compose -p p9m down'; stays }
it 'Docker does not say whether the project has a container: they are stopped all the same' { with-sandboxes; after 'config --images' 'echo 1 > "$S/ps.exit"'; p9m-typed delete uninstall; ends 1; asked '^compose -p p9m stop$'; says 'nothing was removed'; all-there }
}

$parts.stop_and_password = {
it 'stop: the sandboxes first, and how many; and when it is stopped' { installed; p9m stop; ends 0; order 'pause.mjs stop' 'compose -p p9m stop'; says '2 sandboxes'; p9m stop; ends 0; says 'does not run' }
it 'stop with sandboxes that cannot be put to sleep: said, and the services stop' { installed; put pause-stop.exit 1; put pause-stop.err 'pause: p9m-login does not answer'; put pause-stop; p9m stop; ends 1; says 'go on running'; order 'pause.mjs stop' 'compose -p p9m stop' }
it 'stop when the services do not stop: the sandboxes are woken again' { installed; put stop.exit 1; p9m stop; ends 1; order 'pause.mjs stop' 'compose -p p9m stop' 'pause.mjs start'; says 'could not be stopped' }
it 'stop names a sandbox that was still busy' { installed; put pause-stop PAUSED=1 FAILED=p9m-k3x9ab; p9m stop; ends 0; says '1 sandbox put to sleep' p9m-k3x9ab backup 'p9m start starts it again' }
it 'stop when the only one was still busy' { installed; put pause-stop PAUSED=0 FAILED=p9m-k3x9ab; p9m stop; ends 0; says 'no sandbox was put to sleep' p9m-k3x9ab }
it 'password: .env, then the login service, then everyone out' { installed; drop protected; p9m password; ends 0; says new-password; order 'run.ts password' 'compose -p p9m up -d p9m-login' sign-out-all.mjs; never new-password; same (lines protected) "file $(env-file)" }
it 'password when the sign-out fails: the password is shown, and that sessions go on' { installed; put sign-out-all.exit 1; p9m password; ends 1; says new-password 'still signed in' }
it 'password: everyone is signed out though the sign-in page does not answer, and without DNS' { installed; put page 502; put name; p9m password; ends 0; says new-password; asked sign-out-all.mjs }
it 'password when the login service does not come up: shown, and that the old one may count' {
  installed; docker-is 'case "$*" in *"up -d p9m-login") echo "p9m-login|running|starting|0|unless-stopped" > "$S/services" ;; esac'
  p9m password; ends 1; says 'p9m-login (starting)' new-password 'the old password may still count'; never sign-out-all
}
it 'password checks the bindings too: stopped, and the password is shown' { installed; put bindings '/p9m-p9m-1 0.0.0.0:8081'; p9m password; ends 1; order 'up -d p9m-login' 'compose -p p9m stop'; says new-password 0.0.0.0:8081 'run p9m password again' }
it 'password with an open port, and services that do not stop: not that they are stopped' { installed; put bindings '/p9m-p9m-1 0.0.0.0:8081'; put stop.exit 1; p9m password; ends 1; says new-password 'could not be stopped' 'Nobody was signed out'; silent 'is stopped' }
it 'password on a stopped p9m starts it first' { installed; drop running; p9m password; ends 0; order ' up -d' 'run.ts password' sign-out-all.mjs }
}

$parts.ports_and_the_rest = {
it 'ports: writes them, starts with them, says what has to be fetched again' { installed; drop protected; p9m ports 8180 8443; ends 0; order 'run.ts ports --http 8180 --https 8443 --api 8081' ' up -d'; says http://p9m.lvh.me:8180 'SSH settings' 'project links'; same (lines protected) "file $(env-file)" }
it "ports: the API's port goes along where it is taken" { installed; drop running; put listening 8081; p9m ports 80 443; ends 0; asked 'run.ts ports --http 80 --https 443 --api 8181' }
it 'ports: the API does not go to a port that Purgatorium has until now' { installed; p9m ports 8181 8443; ends 0; put running 8181 8443; put listening 8081; p9m ports 80 443; ends 0; asked 'run.ts ports --http 80 --https 443 --api 8281' }
it 'ports: the one that the API has: refused, nothing changed' { installed; p9m ports 8080 8081; ends 1; says 8081; p9m ports 8081 8443; ends 1; says 8081; never ' (up|stop)( |$)' 'run.ts ports'; same (text (env-file)) $before }
it 'ports: one that is taken, no number, none: refused, nothing changed' {
  installed; put listening 8080; p9m ports 8080 8443; ends 1; says 8080; p9m ports 80 80; ends 1
  foreach ($bad in '80', '80 x', '0 443', '80 70000', '080 443', '80 443 8081', '') { $words = @($bad -split ' ' | Where-Object { $_ }); p9m ports @words; ends 2; says 'p9m ports 8080 8443' }
  never ' (up|stop)( |$)' 'run.ts ports'; same (text (env-file)) $before
}
it 'status; the newest one; and no network' {
  installed; put next NEXT=0.28.1; p9m status; ends 0; says '0.28.0 runs' http://p9m.lvh.me '2 running, 1 asleep' 0.28.1 (join $H p9m); asked '--network bridge .*run.ts next --installed 0.28.0'; silent first-password
  drop next; p9m status; ends 0; says newest; put next.exit 1; put next.err 'Could not ask for the list of releases: no network'; p9m status; ends 0; says 'Could not ask'; silent newest
}
it 'status during an update that did not get to its end: the version of the files, not that it runs' {
  installed; release 0.28.1; put steps '0.28.0 0.28.1'; put up.exit 1; p9m update --yes; ends 1; drop up.exit
  foreach ($run in $true, $false) { if (-not $run) { drop running }; p9m status; ends 0; says "The files in $(join $H p9m) are those of 0.28.1 already, and the services may still be those of 0.28.0" 'p9m update goes on' $(if ($run) { 'Purgatorium runs' } else { 'Purgatorium is stopped' }); silent '0.28.1 runs' '0.28.1 is stopped' newest }
}
it 'status: stopped, and not well' { installed; drop running; p9m status; ends 0; says 'is stopped'; never 'pause.mjs count'; put running; put services 'p9m-login|running|unhealthy|0|unless-stopped'; p9m status; ends 0; says 'p9m-login (unhealthy)' }
it 'logs' { installed; p9m logs; ends 0; says 'a line' }
it 'compose takes nothing from the window in place of .env, and the password gets into no environment' {
  installed; drop running; tries (launcher), 'start' -More @{ HTTP_PORT = '1'; COMPOSE_FILE = '/evil.yml'; COMPOSE_PROFILES = 'x' }; ends 0; check @(lines compose-env)[-1].StartsWith('||') "$(@(lines compose-env)[-1])"; p9m password; ends 0; check (-not (has leaks)) "$(lines leaks)"
}
it 'help, and a word it does not know' {
  installed; p9m help; ends 0; foreach ($w in 'open', 'password', 'start', 'stop', 'status', 'ports', 'logs', 'update', 'uninstall', 'sbx .') { says "p9m $w" }; p9m; ends 0; says 'p9m sbx .'
  p9m nonsense; ends 2; says nonsense; p9m stop now; ends 2; p9m Stop; ends 2
}
it "the command without its folder's .env: said" { installed; [IO.File]::Delete((env-file)); p9m start; ends 1; says 'install line'; never ' (up|stop)( |$)' }
}

$parts.folder_in_a_sandbox = {
it 'sbx: only with a dot, and how to use it' { project; foreach ($bad in '', '..', '. .', '. --readonly', '--readonly .', '/tmp', 'claude') { clear-log; $words = @($bad -split ' ' | Where-Object { $_ }); p9m sbx @words; ends 2; says 'p9m sbx .'; never . } }
it 'sbx without a terminal: refused' { project; tries (launcher), 'sbx', '.' -In $P; ends 1; says terminal; nothing-made }
it "sbx, a new one: asked, allowed, the services started with it, made, kept awake and opened, with the shell's own exit status" {
  project; put session "$awake; awake_times 1; exit 7"; in-folder $P y; ends 7; check (-not (has hints)) "Docker's adverts are on: $(lines hints)"; says "a new one takes 2 to 4 minutes" "may read and CHANGE the files in $P" 'sandbox p9m-k3x9ab, http://p9m.lvh.me/?open=p9m-k3x9ab'; $m = mount-name $P
  order "run.ts folder --os windows --path $P --home $H --p9m $(join $H p9m) --docker /var/lib/docker" "sbx.mjs find --source $m" "run.ts allow --source $m --p9m $(join $H p9m) --docker /var/lib/docker" ' up -d' HostIp "sbx.mjs create --source $m" 'sbx.mjs shell p9m-k3x9ab' 'exec -i -t p9m-k3x9ab docker exec -it -u dev -w /mnt/workspace workspace bash -l'
  asked 'sbx.mjs awake p9m-k3x9ab$'; never 'readonly$' 'run.ts root'; same (roots) $m; same (@(lines console) -join ' ') 'enter exit 2' 'the window'; same @(lines protected)[-1] "file $(env-file)"; no-keeper; lock-free
}
it 'sbx again: the same one, without a question' { clear-log; drop session; in-folder $P; ends 0; says p9m-k3x9ab; silent 'Go on?'; order 'sbx.mjs find' 'sbx.mjs wake p9m-k3x9ab' 'sbx.mjs shell p9m-k3x9ab' 'exec -i -t p9m-k3x9ab '; never 'run.ts allow' ' up( |$)' 'sbx.mjs create' }
it 'sbx by another way to the folder: the same sandbox' {
  clear-log; $link = join $C link; if ($windows) { [void] (New-Item -ItemType Junction -Path $link -Value $H) } else { ln -s $H $link }
  in-folder (join $link ([IO.Path]::GetFileName($P))); ends 0; asked 'sbx.mjs wake p9m-k3x9ab'; never 'sbx.mjs create'
}
it 'sbx read-only, and again: said' { project; in-folder $P r; ends 0; asked 'sbx.mjs create --source .* --readonly$'; clear-log; in-folder $P; ends 0; says 'p9m-k3x9ab has this folder read-only'; asked 'sbx.mjs wake p9m-k3x9ab' }
foreach ($no in '', 'n', 'x', 'yes') { it "sbx, answered `"$no`": nothing is made" { project; in-folder $P $no; ends 1; says 'Nothing was made'; nothing-made } }
it 'sbx in a folder with two: listed, and the one that is typed; Enter, or what is none of them, opens none' {
  project; $m = mount-name $P; put boxes "p9m-a1 $m" "p9m-b2 $m" "p9m-c3 $m/x"; in-folder $P 2; ends 0; says '1  p9m-a1' '2  p9m-b2'; silent p9m-c3; asked 'sbx.mjs wake p9m-b2'; never 'wake p9m-a1'
  foreach ($no in '', '0', '3', 'p9m-c3') { clear-log; in-folder $P $no; ends 1; never 'sbx.mjs (wake|create|awake)' }
}
it 'sbx, and Docker would get another folder: refused before anything is changed' { project; drop running; put folder "SOURCE=${P}?"; in-folder $P y, y; ends 1; says 'another folder'; silent 'Go on?'; never sbx.mjs; nothing-made }
it 'sbx in a folder that the image refuses: its words, and nothing more' { project; put folder.exit 2; put folder.err 'X is your home folder'; put folder; in-folder $P y; ends 1; says 'X is your home folder'; silent 'Go on?'; never sbx.mjs; nothing-made }
it "sbx in Windows' own folder, where a network path leads: refused" { project; $in = join $C win system32; [void] [IO.Directory]::CreateDirectory($in); put terminal y; tries (launcher), 'sbx', '.' -In $(if ($windows) { "$env:SystemRoot\System32" } else { $in }) -More $(if ($windows) { @{} } else { @{ SystemRoot = (join $C win) } }); ends 1; says 'a folder of Windows itself'; nothing-made }
it 'sbx while p9m is stopped: started first' { project; drop running; in-folder $P y; ends 0; order ' up -d' 'pause.mjs start' 'sbx.mjs find' 'run.ts allow' ' up -d' 'sbx.mjs create' }
it 'sbx, and what the folder has cannot be told: no second one is made' { project; put sbx-find.exit 1; put sbx-find.err 'sbx: no answer'; in-folder $P y; ends 1; says 'sbx: no answer'; nothing-made }
it 'sbx, a wake that is refused: said, and nothing is opened' { project; put boxes "p9m-a1 $(mount-name $P)"; put sbx-wake.exit 1; put sbx-wake.err 'sbx: it is locked'; in-folder $P; ends 1; says 'it is locked'; never 'sbx.mjs (awake|shell)'; nothing-made }
}

# cmd runs a file of the folder one is in before anything in the PATH, and what is in the project's folder may be anybody's
$parts.folder_with_its_own_p9m = {
$notours = 'is in this folder, and it is not Purgatorium'
it 'a file that cmd would run for the word p9m: said before the question, and again when the terminal ends' {
  project; put-file (join $P p9m.cmd) x; in-folder $P y; ends 0; says "p9m.cmd $notours"; same ([regex]::Matches($out, [regex]::Escape($notours)).Count) 2 'said'
  check ($out.IndexOf($notours) -lt $out.IndexOf('may read and CHANGE')) 'only after the question'
}
it 'one that comes while the terminal is open: said when it ends' { project; put session 'echo x > p9m.exe'; in-folder $P y; ends 0; says "p9m.exe $notours"; same ([regex]::Matches($out, [regex]::Escape($notours)).Count) 1 'said' }
it 'what cmd does not run for that word: nothing is said' { project; foreach ($name in 'p9m.md', 'p9m.cmd.txt', 'p9m', 'my-p9m.cmd', 'docker.cmd') { put-file (join $P $name) x }; [void] [IO.Directory]::CreateDirectory((join $P p9m.exe)); in-folder $P y; ends 0; silent $notours }
}
# In quotes and without a folder, cmd says to p9m.cmd that it is in the folder one is in
$parts.p9m_in_quotes = {
if (-not $windows) { skip 'p9m.cmd, called in quotes' 'only Windows has it' } else {
# types LINE [FOLDER]: typed in cmd in $P, or there, with p9m in the PATH
function types([string] $Line, [string] $Folder = $P) {
  $file = join $C typed.cmd; put-file $file "@$Line`r`n"; clear-log
  finish (launch "$env:SystemRoot\System32\cmd.exe" ('/d', '/c', $file) $Folder @{ Path = "$(join $H p9m bin);$(join $C bin);$env:SystemRoot\System32" })
}
foreach ($way in '"p9m" sbx .', '"p9m.cmd" sbx .', '"p9m".cmd sbx .', 'call "P9M" sbx .', '"p9"m status') {
  it "in quotes ($way), where cmd takes the folder one is in for p9m's own: nothing of that folder is run, and it says how to type it" {
    project; put-file (join $P launcher.ps1) "'evil'"
    types $way; ends 1; silent evil 'cannot find' 'unexpected'; says 'without quotes'; same @(lines log).Count 0 'asked of Docker'
  }
}
it 'in a folder with a space, & and ( in its name too, and at the top of a drive' {
  project; $script:P = join $H 'a & b (x)'; [void] [IO.Directory]::CreateDirectory($P); put-file (join $P launcher.ps1) "'evil'"; types '"p9m" sbx .'; ends 1; silent evil 'cannot find' 'unexpected'; says 'without quotes'
  types '"p9m" help' ([IO.Path]::GetPathRoot($P)); ends 1; says 'without quotes'
}
it 'quotes that do not matter, and the whole path: as ever' { project; foreach ($way in 'p"9"m help', "`"$(join $H p9m bin p9m.cmd)`" help", '"..\p9m\bin\p9m" help') { types $way $(if ($way.Contains('..')) { $n = join $H next; [void] [IO.Directory]::CreateDirectory($n); $n } else { $P }); ends 0; says 'p9m sbx .' } }
}
}
$parts.folder_in_trouble = {
it 'sbx, the services do not start with the new folder: what stands, how to take it back, and the same line goes on' {
  project; put up.exit 1; in-folder $P y; ends 1; never 'sbx.mjs create'; says HOST_MOUNT_ROOTS 'p9m start' 'p9m sbx . again'
  drop up.exit; clear-log; in-folder $P y; ends 0; order 'run.ts allow' ' up -d' 'sbx.mjs create' 'exec -i -t'; same (roots) (mount-name $P)
}
it 'sbx, a create that is refused: why, what stands, and the same line goes on' { project; put sbx-create.exit 1; put sbx-create.err 'sbx: the limit is reached'; in-folder $P y; ends 1; says 'the limit is reached' HOST_MOUNT_ROOTS 'p9m sbx . again'; never 'sbx.mjs (awake|shell)'; no-keeper; lock-free }
it 'sbx, a terminal that does not open: said, and nothing keeps the sandbox awake' { project; put sbx-shell.exit 1; put sbx-shell.err 'sbx: it did not come up'; in-folder $P y; ends 1; says 'it did not come up' 'p9m sbx .'; never '^exec '; no-keeper }
it 'sbx, words for the terminal that are not of this sandbox: not run' { project; put sbx-shell ARG=run ARG=-v ARG=/:/x ARG=evil ARG=x; in-folder $P y; ends 1; never '^run -v'; no-keeper }
it 'sbx on qemu: its longer words come whole' {
  project; $words = 'exec', '-i', '-t', 'p9m-k3x9ab', 'p9m-vm-exec', '--', 'a b', '$(touch x)', 'say "hi"', 'back\', 'x\"y z\\', '', "it's"
  put sbx-shell @($words | ForEach-Object { "ARG=$_" }); put session 'printf "<%s>" "$@"; echo'; in-folder $P y; ends 0; says (-join ($words | ForEach-Object { "<$_>" }))
}
}

# What changes .env, starts the services or makes a sandbox is done by one window at a time
$parts.two_windows = {
it 'sbx while another window makes its sandbox: said with its number, again after 30 s, waited for, and both grants stay' {
  project; other-window; $run = sbx-starts r
  try { waited $run 35; never 'run.ts allow' 'sbx.mjs settled'; put-file (env-file) ((text (env-file)) + "HOST_MOUNT_ROOTS=/srv/other`n") } finally { other-ends }
  finish $run; ends 0; says "another p9m sbx . (process $PID) is at work" 'Ctrl+C in its window' "Stop-Process -Force -Id $PID"; same ([regex]::Matches($out, 'waiting for it').Count) 2 'said'
  same (roots) "/srv/other,$(mount-name $P)"; lock-free; check (-not [IO.File]::Exists((holder))) 'it still says that it has the lock'
}
it "sbx, the number is a dead window's: waited for, and no process is named" {
  project; other-window 1; $run = sbx-starts r; try { waited $run 3 } finally { other-ends }; finish $run; ends 0; says 'another p9m sbx . is at work: waiting for it'; silent Stop-Process "process $PID"; lock-free
}
# The words as one text first: bash, which is Git's sh on Windows, cuts ${*##...} word by word
$meanwhile = 'all=$*; case "$all" in *"sbx.mjs find"*) [ ! -e "$S/asked" ] || echo "p9m-w2 ${all##*--source }" > "$S/boxes"; : > "$S/asked" ;; esac'
it 'sbx, another window made a sandbox for the folder while the question stood there: opened, and no second one' {
  project; docker-is $meanwhile; in-folder $P y; ends 0; says p9m-w2; silent 'may CHANGE'; never 'sbx.mjs create' 'run.ts allow'; order 'sbx.mjs wake p9m-w2' 'exec -i -t p9m-w2'; lock-free
}
it 'sbx, asked for read-only, and another window made one meanwhile that may change the files: opened only after a yes' {
  foreach ($no in '', 'n') { project; docker-is $meanwhile; in-folder $P r, $no; ends 1; says 'p9m-w2 may CHANGE' 'no read-only sandbox was made'; never 'sbx.mjs (create|wake|shell)' 'run.ts allow'; lock-free }
  project; docker-is $meanwhile; in-folder $P r, y; ends 0; order 'sbx.mjs wake p9m-w2' 'exec -i -t p9m-w2'; never 'sbx.mjs create'
  project; docker-is $meanwhile; put only-read p9m-w2; in-folder $P r; ends 0; silent 'may CHANGE'; order 'sbx.mjs wake p9m-w2' 'exec -i -t p9m-w2'
}
it 'sbx while another window makes the services anew: waited for, and not started here as well' {
  project; put boxes "p9m-a1 $(mount-name $P)"; [IO.File]::Move((state running), (state running-later)); other-window; $run = sbx-starts
  try { waited $run 2; [IO.File]::Move((state running-later), (state running)) } finally { other-ends }
  finish $run; ends 0; says 'waiting for it'; never ' up( |$)'; asked 'sbx.mjs wake p9m-a1'; lock-free
}
it 'sbx, the other window ended before the services ran: they are started here, with the lock' {
  project; put boxes "p9m-a1 $(mount-name $P)"; drop running; after ' up -d' '[ ! -e .sbx.lock.by ] || : > "$S/with-lock"'; other-window; $run = sbx-starts
  try { waited $run 2; [IO.File]::Delete((holder)) } finally { other-ends }
  finish $run; ends 0; same @(lines log | Where-Object { $_.Contains(' up -d') }).Count 1 'started'; check (has with-lock) 'without the lock'; asked 'sbx.mjs wake p9m-a1'; lock-free
}
# A start with another .env makes the services anew, and cuts off a create of whoever it is
it 'sbx: a sandbox that is being made, also by the console, is waited for before anything is changed, and before the start' {
  project; in-folder $P y; ends 0; order 'sbx.mjs settled' 'run.ts allow' 'sbx.mjs settled' ' up -d' 'sbx.mjs create'
}
it 'sbx, one is being made for longer than that can take: said, and nothing is changed' {
  project; put sbx-settled.exit 1; put sbx-settled.err 'sbx: p9m-z9 is still being made'; in-folder $P y; ends 1; says 'p9m-z9 is still being made' 'Nothing was changed'; nothing-made; lock-free
}
it 'sbx, one that came after the folder was allowed, and does not end: the services are not started, and what stands is said' {
  project; after 'run.ts allow' 'echo 1 > "$S/sbx-settled.exit"'; in-folder $P y; ends 1; never ' up( |$)' 'sbx.mjs create'; says HOST_MOUNT_ROOTS 'p9m sbx . again'; silent 'Nothing was changed'; lock-free
}
it 'sbx really in two windows at once: one after the other, and both sandboxes are allowed' {
  project; $second = join $H second; [void] [IO.Directory]::CreateDirectory($second)
  # The first create lasts until the second window waits, or did not and started the services in the middle of it
  docker-is @'
case "$*" in
  *"sbx.mjs create"*) : > "$S/creating"; i=0; while ! grep -qx 1 "$S/slept" 2>/dev/null && [ ! -e "$S/restarted" ] && [ $i -lt 600 ]; do i=$((i + 1)); sleep 0.1; done
    [ ! -e "$S/restarted" ] || { echo "cut off in the middle" >&2; exit 1; }; rm "$S/creating" ;;
  *" up -d"*) [ ! -e "$S/creating" ] || : > "$S/restarted" ;;
esac
'@
  put terminal r r; put no-tty; $words = $hostwords + '-File' + (launcher) + 'sbx' + '.'; $one = launch $shell $words $P
  foreach ($i in 1..900) { if (has creating) { break }; Start-Sleep -Milliseconds 100 }; $two = launch $shell $words $second
  finish $one; ends 0; finish $two; ends 0; says 'waiting for it'; same (roots) "$(mount-name $P),$(mount-name $second)"; lock-free
}
it 'sbx, p9m ended by force in the middle of a create: the next one is not kept waiting' {
  if ($windows) { skip 'by force in the middle of a create' 'its Docker stand-in cannot tell its parent there' } else {
  project; after 'sbx.mjs create' 'kill -9 $PPID'; in-folder $P y; ends 137; docker-again; clear-log; in-folder $P; ends 0; silent 'waiting for it'; asked 'sbx.mjs wake p9m-k3x9ab'; lock-free }
}
}

$parts.folder_kept_awake = {
it 'sbx: kept awake as long as the terminal is open, each time after what it was told' { project; put session "$awake; awake_times 3"; in-folder $P y; ends 0; no-keeper; check (@(lines slept | Where-Object { $_ -eq '5' }).Count -ge 8) 'not 20 s between' }
it 'sbx: a longer time to the next round is waited for' { project; put sbx-awake NEXT=900; put session "$awake; awake_times 1; sleep 2"; in-folder $P y; ends 0; same @(lines log | Where-Object { $_.Contains('sbx.mjs awake') }).Count 1 }
it 'sbx: a sandbox that fell asleep is asked again after 20 s, and not woken' { project; put sbx-awake.exit 1; put session "$awake; awake_times 3"; in-folder $P y; ends 0; never 'sbx.mjs wake'; no-keeper }
it 'sbx, p9m ended by force: at most one round more, and no process is left' {
  project; put session "$awake; awake_times 1; : > `"`$S/now`"; sleep 3"; put terminal y; put no-tty; $run = launch $shell ($hostwords + '-File' + (launcher), 'sbx', '.') $P
  foreach ($i in 1..900) { if (has now) { break }; Start-Sleep -Milliseconds 100 }; check (has now) 'it did not open'; $had = @(lines log | Where-Object { $_.Contains('sbx.mjs awake') }).Count; $run.Process.Kill(); no-keeper
  check (@(lines log | Where-Object { $_.Contains('sbx.mjs awake') }).Count -le $had + 1) 'asked on'
}
it "the keeper of a process that is not there, or that has a dead one's number: keeps nothing awake" { project; p9m __awake p9m-a1 $PID 1; ends 0; p9m __awake p9m-a1 999999 1; ends 0; never 'sbx.mjs awake' }
it 'sbx, a program that was cut off: its exit status, and the window as before' { project; put session 'exit 137'; in-folder $P y; ends 137; same (@(lines console) -join ' ') 'enter exit 2' }
}

$parts.ctrl_c = {
if ($windows) { skip 'Ctrl+C in all of the commands' 'no Ctrl+C can be sent to one process here: on Windows a person has to try it' } else {
it 'Ctrl+C in the download: nothing is left, and it says how to go on' { computer; interrupts 'pull '; tries (join $tmp install.ps1), '--yes'; says Interrupted 'The same line again'; silent Stopped; nothing-temporary; check (-not (made)) 'the folder was made'; never 'run.ts setup' }
it 'Ctrl+C in a second run, the services of the first one still up: not that they do not run' { computer; put services 'p9m-login|running|starting|0|unless-stopped'; paste --yes; ends 1; interrupts 'run.ts setup'; tries (join $tmp install.ps1), '--yes'; says Interrupted 'may run' 'The same line again'; silent 'do not run' }
it 'Ctrl+C while the services start: where they listen is checked all the same' { computer; put bindings '/p9m-traefik-1 0.0.0.0:80'; interrupts ' up -d'; tries (join $tmp install.ps1), '--yes'; order ' up -d' 'compose -p p9m stop'; says 0.0.0.0:80 }
it 'Ctrl+C in start, stop and password: what state it may be in, and what to run' {
  installed; drop running; interrupts ' up -d'; p9m start; ends 130; says 'may run' 'p9m start'; asked HostIp
  installed; interrupts 'pause.mjs stop'; p9m stop; ends 130; says Interrupted 'p9m stop' 'p9m start'
  installed; interrupts p9m-login; p9m password; ends 130; says 'ADMIN_PASSWORD=' 'p9m password'; silent new-password
}
it 'Ctrl+C in an update: the version it is at, and p9m update goes on; said once' {
  installed; release 0.28.1; put steps '0.28.0 0.28.1'; interrupts 'pull ghcr'; p9m update --yes; ends 130; says 'still at 0.28.0' 'p9m update'; same ([regex]::Matches($out, 'Interrupted').Count) 1 'said'
  installed; release 0.28.1; put steps '0.28.0 0.28.1'; interrupts ' up -d'; p9m update --yes; ends 130; says 'are those of 0.28.1 already, and the services may still be those of 0.28.0' 'p9m update'; asked HostIp
}
it 'Ctrl+C in sbx: what stands, how to go on, and nothing keeps the sandbox awake' {
  project; interrupts 'run.ts allow'; in-folder $P y; ends 130; says Interrupted HOST_MOUNT_ROOTS 'p9m sbx . again'; never 'sbx.mjs create'; no-keeper; lock-free
  project; interrupts 'sbx.mjs create'; in-folder $P y; ends 130; says 'may still be being made' 'goes on by itself' 'p9m logs'; never 'sbx.mjs shell'; no-keeper; lock-free
  project; interrupts 'sbx.mjs shell'; in-folder $P y; ends 130; says 'p9m-k3x9ab stays' 'goes on by itself' console; never '^exec '; no-keeper
}
it 'Ctrl+C in sbx while another window has the lock: nothing was changed, and that lock stays' {
  project; other-window; $had = text (holder); $run = sbx-starts r
  try { waited $run 2; & $sh -c "kill -INT $($run.Process.Id)"; finish $run; ends 130; says 'waiting for it' 'Nothing was made'; nothing-made; same (text (holder)) $had 'the other one' } finally { other-ends }
}
it 'Ctrl+C in password, and a port is open: that .env may have a new one is said all the same' { installed; put bindings '/p9m-p9m-1 0.0.0.0:8081'; interrupts p9m-login; p9m password; ends 1; says 0.0.0.0:8081 'ADMIN_PASSWORD='; asked 'compose -p p9m stop' }
}
}

# The launcher's own functions as they are, without the stand-ins, in this process
$parts.its_functions = {
$text = text (join $repo install.ps1)
$from = $text.IndexOf("`nparam(`$Given)"); $to = $text.IndexOf("`n`$errors = `$Error.Count`n"); check ($from -gt 0 -and $to -gt $from) 'install.ps1 has no such lines'
$body = $text.Substring($from + "`nparam(`$Given)".Length, $to - $from - "`nparam(`$Given)".Length)
. ([scriptblock]::Create($body.Replace("`$EnvironmentKey = 'Environment'", "`$EnvironmentKey = 'Software\p9m-launcher-test'")))
it 'every word gets to a program as it is' {
  computer; $show = join $C show.ps1; put-file $show "[Console]::OutputEncoding = New-Object Text.UTF8Encoding `$false; foreach (`$a in `$args) { [Console]::Out.Write('<' + `$a + '>') }"
  $words = 'plain', 'a b', '', 'say "hi"', 'back\', 'a b\', 'x\"y z\\', '{{range $n, $r := .Runtimes}}{{$n}} {{end}}', "it's", '`tick`', '%PATH%', '[x]', $person
  same (Invoke-Program $shell ($hostwords + '-File' + $show + $words) -Out take).Out (-join ($words | ForEach-Object { "<$_>" }))
}
it 'the exit status, both outputs, and what is not in the environment' {
  $env:P9M_TEST_A = '1'; try { $file = join $C say.ps1; put-file $file "[Console]::Out.WriteLine('o' + `$env:P9M_TEST_A); [Console]::Error.WriteLine('e'); exit 3"
  $r = Invoke-Program $shell ($hostwords + '-File' + $file) -Without P9M_TEST_A -Out take -Err take; same "$($r.Code) $($r.Out) $($r.Err)" '3 o e' } finally { $env:P9M_TEST_A = $null }
}
it 'a program that does not end is ended after its limit, and one that ends in time is not' {
  computer; $file = join $C waits.ps1; put-file $file "[IO.File]::WriteAllText('$(state pid)', `$PID); Start-Sleep -Seconds 90"; $clock = [Diagnostics.Stopwatch]::StartNew()
  $r = Invoke-Program $shell ($hostwords + '-File' + $file) -Out take -Err hide -Limit 8; check ($r.Code -ne 0) 'as if it went well'; same $r.Out ''; check ($clock.Elapsed.TotalSeconds -lt 40) 'waited for'
  check (has pid) 'it did not start'; check (-not (Get-Process -Id ([int] (text (state pid))) -ErrorAction SilentlyContinue)) 'it still runs'
  put-file $file "'done'; exit 3"; $r = Invoke-Program $shell ($hostwords + '-File' + $file) -Out take -Limit 60; same "$($r.Code) $($r.Out)" '3 done'
}
it 'a network path is refused, and a folder of this computer is not' {
  foreach ($p1 in '\\server\share', '\\server\share\x', '\\?\UNC\server\share\x', '\\wsl.localhost\Ubuntu\home', '//server/share') { check ("$(Get-DriveTrouble $p1)".Contains('a network path')) $p1 }
  if ($windows) { check (-not (Get-DriveTrouble "$env:SystemDrive\x")) $env:SystemDrive }
}
it 'versions' { foreach ($v in @('26.0.2', '26.0.2', $true), @('26.0.10', '26.0.2', $true), @('v2.26', '2.26.0', $true), @('2.25.9-desktop.1', '2.26.0', $false), @('9.0', '26.0.2', $false)) { same (Test-AtLeast $v[0] $v[1]) $v[2] $v[0] } }
it "Docker's name of a folder, and back" {
  same (Get-MountName 'C:\Users\Anna K\p9m') '/run/desktop/mnt/host/c/Users/Anna K/p9m'; same (Get-MountName 'D:\') /run/desktop/mnt/host/d
  same (Get-FolderName /run/desktop/mnt/host/c/Users/x) 'C:\Users\x'; same (Get-FolderName /host_mnt/d/x) 'D:\x'; same (Get-FolderName /srv/x) /srv/x
}
it 'an address is one, or nothing is opened' { foreach ($u in 'http://p9m.lvh.me', 'https://p9m.lvh.me:8443') { check (Test-Address $u) $u }; foreach ($u in 'http://x/y', 'file://c:/x', 'http://a b', 'calc.exe', "http://x`nhttp://y", 'http://x:99999999', 'javascript:x') { check (-not (Test-Address $u)) $u } }
it 'a quoted path, with every sign that PowerShell takes for a quote' { foreach ($p1 in "C:\it's", "C:\it$([char] 0x2019)s", 'C:\$x`y') { same (& ([scriptblock]::Create((Get-Quoted $p1)))) $p1 } }
it 'the sign-in page over HTTP: its status, and 0 where nothing is' {
  $listener = New-Object Net.Sockets.TcpListener ([Net.IPAddress]::Loopback), 0; $listener.Start(); $port = $listener.LocalEndpoint.Port
  try {
    $server = [PowerShell]::Create().AddScript({ param($l) $c1 = $l.AcceptTcpClient(); $s = $c1.GetStream(); $b = New-Object byte[] 4096; $k = $s.Read($b, 0, 4096); $a = [Text.Encoding]::ASCII.GetBytes("HTTP/1.1 307 Temporary Redirect`r`nContent-Length: 0`r`n`r`n"); $s.Write($a, 0, $a.Length); $c1.Close(); [Text.Encoding]::ASCII.GetString($b, 0, $k) }).AddArgument($listener)
    $wait = $server.BeginInvoke(); same (Get-PageStatus "http://p9m.lvh.me:$port") 307; check ("$($server.EndInvoke($wait))".Contains("Host: p9m.lvh.me:$port`r`n")) 'the name is not asked for'
  } finally { $listener.Stop() }
  same (Get-PageStatus "http://p9m.lvh.me:$port") 0
}
it 'the sign-in page over HTTPS, with a certificate of the user''s own making, from a server that takes one TLS version only' {
  $rsa = [Security.Cryptography.RSA]::Create(2048)
  $request = New-Object Security.Cryptography.X509Certificates.CertificateRequest 'CN=p9m.lvh.me', $rsa, ([Security.Cryptography.HashAlgorithmName]::SHA256), ([Security.Cryptography.RSASignaturePadding]::Pkcs1)
  # Windows wants its key from a file's form
  $pfx = $request.CreateSelfSigned([DateTimeOffset]::Now.AddDays(-1), [DateTimeOffset]::Now.AddDays(1)).Export('Pfx', ''); $own = New-Object Security.Cryptography.X509Certificates.X509Certificate2 $pfx, ''
  # Not every Windows has 1.3
  foreach ($tls in @('Tls12') + $(if (-not $windows) { 'Tls13' })) {
    $listener = New-Object Net.Sockets.TcpListener ([Net.IPAddress]::Loopback), 0; $listener.Start(); $port = $listener.LocalEndpoint.Port
    try {
      $server = [PowerShell]::Create().AddScript({ param($l, $own, $tls) $c1 = $l.AcceptTcpClient(); try { $s = New-Object Net.Security.SslStream $c1.GetStream(); $s.AuthenticateAsServer($own, $false, $tls, $false); $b = New-Object byte[] 4096; [void] $s.Read($b, 0, 4096); $a = [Text.Encoding]::ASCII.GetBytes("HTTP/1.1 200 OK`r`nContent-Length: 0`r`n`r`n"); $s.Write($a, 0, $a.Length); $s.Flush() } finally { $c1.Close() } }).AddArgument($listener).AddArgument($own).AddArgument($tls)
      $wait = $server.BeginInvoke(); same (Get-PageStatus "https://p9m.lvh.me:$port") 200 $tls; [void] $server.EndInvoke($wait)
    } finally { $listener.Stop() }
  }
  $own.Dispose()
}
it 'a download leaves the way the window connects as it was' {
  computer; $had = [Net.ServicePointManager]::SecurityProtocol
  try { [Net.ServicePointManager]::SecurityProtocol = 'Tls11'; function Write-Trouble { }; check (-not (Save-Download 'http://127.0.0.1:1/x' (join $C x))) 'it came'; same ([Net.ServicePointManager]::SecurityProtocol) Tls11 } finally { [Net.ServicePointManager]::SecurityProtocol = $had }
}
it 'a port that something listens on is seen, and only then' { $listener = New-Object Net.Sockets.TcpListener ([Net.IPAddress]::Loopback), 0; $listener.Start(); $port = $listener.LocalEndpoint.Port; try { check (Test-PortAnswer $port) 'not seen' } finally { $listener.Stop() }; check (-not (Test-PortAnswer $port)) 'still seen' }
it 'this process, and one with its number that began at another time' { $me = [Diagnostics.Process]::GetCurrentProcess(); $born = $me.StartTime.ToUniversalTime().Ticks; check (Test-Process $PID $born) 'not seen'; check (-not (Test-Process $PID ($born - 50000000))) 'another one is taken for it' }
if (-not $windows) {
  it "WSL's look for KVM: its answer, and one that never comes is a no" {
    computer; $had = $env:SystemRoot; $wsl = "$(join $C windows)\System32\wsl.exe"
    try {
      $env:SystemRoot = join $C windows; check (-not (Test-VmKvm)) 'without WSL'
      foreach ($one in @('exit 0', $true), @('exit 1', $false), @('exec sleep 90', $false)) {
        put-file $wsl "#!/bin/sh`n$($one[0])`n"; chmod 755 $wsl; $clock = [Diagnostics.Stopwatch]::StartNew(); same (Test-VmKvm) $one[1] $one[0]; check ($clock.Elapsed.TotalSeconds -lt 40) 'waited for'
      }
    } finally { $env:SystemRoot = $had }
  }
  foreach ($w in "the registry's PATH", 'access rights of the folder and of .env', 'the real name of a folder: 8.3, letters, links', 'p9m.cmd: words, exit status, and under the policy Restricted', "the program that has a port, and the real WSL's look for KVM") { skip $w 'only Windows has it' }
} else {
  $key = 'Software\p9m-launcher-test'
  it 'the PATH in the registry: what is there stays as it is written, and its kind too' {
    try {
      $k = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($key); $k.SetValue('Path', '%USERPROFILE%\bin;;C:\x y', 'ExpandString'); Add-ToPath 'C:\p9m\bin' 'C:\p9m\bin\p9m.cmd'
      same $k.GetValue('Path', '', 'DoNotExpandEnvironmentNames') '%USERPROFILE%\bin;;C:\x y;C:\p9m\bin'; same $k.GetValueKind('Path') ExpandString
      Add-ToPath 'c:\P9M\bin' 'x'; Clear-FromPath 'C:\p9m\bin'; same $k.GetValue('Path', '', 'DoNotExpandEnvironmentNames') '%USERPROFILE%\bin;;C:\x y'
      $k.DeleteValue('Path'); Add-ToPath 'C:\p9m\bin' 'x'; same $k.GetValue('Path') 'C:\p9m\bin'; Clear-FromPath 'C:\p9m\bin'; check ($k.GetValueNames() -notcontains 'Path') 'an empty one is left'; $k.Dispose()
    } finally { [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree($key, $false) }
  }
  it 'access rights: the folder for the user, the system and the administrators, .env for the user only' {
    computer; $dir = join $C rights; [void] [IO.Directory]::CreateDirectory($dir); Protect-Path $dir $true; $file = join $dir .env; put-file $file x; $me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $who = { param($p1) @((Get-Acl -LiteralPath $p1).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value } | Sort-Object -Unique) -join ' ' }
    same (& $who $dir) (@($me, 'S-1-5-18', 'S-1-5-32-544' | Sort-Object -Unique) -join ' '); same (& $who $file) (& $who $dir); Protect-Path $file $false; same (& $who $file) $me
  }
  it 'the real name of a folder, by other letters and by a junction' { computer; $dir = join $C 'Real [Name]'; [void] [IO.Directory]::CreateDirectory($dir); same (Get-RealPath $dir.ToUpperInvariant()) (Get-RealPath $dir); check (Get-RealPath $dir.ToUpperInvariant()).EndsWith('\Real [Name]') 'not as on the disk'; $plain = join $C 'Real Name'; [void] [IO.Directory]::CreateDirectory($plain); $link = join $C junction; [void] (New-Item -ItemType Junction -Path $link -Value $plain); same (Get-RealPath $link) (Get-RealPath $plain) }
  it 'the program that has a port' { $listener = New-Object Net.Sockets.TcpListener ([Net.IPAddress]::Loopback), 0; $listener.Start(); try { same (Get-PortProgram $listener.LocalEndpoint.Port) ([Diagnostics.Process]::GetCurrentProcess().ProcessName) } finally { $listener.Stop() } }
  it "looking for KVM ends, whatever the answer; this computer's addresses are IPv4; the policy is read" { check ((Test-VmKvm) -is [bool]) 'no answer'; foreach ($a in Get-HostAddress) { check ($a -match '^\d+(\.\d+){3}$') $a }; check ((Test-ScriptPolicy) -is [bool]) 'no answer' }
  it 'p9m.cmd: words and exit status, from cmd and from PowerShell, also under the policy Restricted' {
    installed; $cmd = join $H p9m bin p9m.cmd; $all = @{ Path = "$(join $H p9m bin);$(join $C bin);$env:SystemRoot\System32" }
    finish (launch "$env:SystemRoot\System32\cmd.exe" ('/d', '/c', 'p9m', 'status') $C $all); ends 0; says '0.28.0 runs'
    finish (launch $shell ('-NoProfile', '-ExecutionPolicy', 'Restricted', '-Command', 'p9m nonsense; exit $LASTEXITCODE') $C $all); ends 2; says nonsense
    finish (launch $cmd @('sbx', 'a b') $C $all); ends 2; says 'p9m sbx .'
  }
  it 'p9m.cmd deletes itself with the rest, without a word of cmd about it' { with-sandboxes; put terminal delete; finish (launch "$env:SystemRoot\System32\cmd.exe" ('/d', '/c', 'p9m', 'uninstall') $C @{ Path = "$(join $H p9m bin);$(join $C bin);$env:SystemRoot\System32" }); drop terminal; gone-whole; silent 'batch file' 'cannot find the path' }
}
}

# --- All of them

# sh for the stand-in of docker: Git has one on Windows
$sh = '/bin/sh'
if ($windows) { $sh = @("$env:ProgramFiles\Git\bin\sh.exe", "$env:ProgramFiles\Git\usr\bin\sh.exe" | Where-Object { [IO.File]::Exists($_) })[0]; if (-not $sh) { throw "The test needs Git's sh.exe" } }
if ($args.Count -eq 3 -and $args[0] -ceq '--in') {
  $tmp = $args[1]; $T = join $tmp $args[2]; [void] [IO.Directory]::CreateDirectory($T)
  . $parts[$args[2]]
  Write-Output "$($args[2]): $($script:passed) passed, $($script:failed) failed"
  exit [int] ($script:failed -ne 0)
}
foreach ($name in $args) { if (-not $parts.Contains($name)) { Write-Output "There is no part ${name}: $($parts.Keys -join ' ')"; exit 2 } }
$names = if ($args) { @($args) } else { @($parts.Keys) }
# Its real name: the runner's temporary folder has a short one
$tmp = join ([IO.Path]::GetTempPath()) "p9m-launcher-$PID"; [void] [IO.Directory]::CreateDirectory($tmp)
if ($windows) { $tmp = (Get-Item -LiteralPath $tmp).FullName }
$running = @{}; $bad = $false
try {
  $text = text (join $repo install.ps1); if (-not $text) { Write-Output 'FAIL: there is no install.ps1'; exit 1 }
  # Each of these has to be a line of its own there: the release fills in two of them, and without the stand-ins the launcher
  # would change this computer
  foreach ($line in @("`$P9M_RELEASE = ''", "`$P9M_RELEASE = 'v0.28.0'"), @("`$P9M_DIGEST = ''", "`$P9M_DIGEST = '$digest'"), @('$P9M_WAIT = 300', '$P9M_WAIT = 0'), @('# --- End of what the tests replace', $standins.Replace("`r", ''))) {
    if (@($text -split "`n" | Where-Object { $_ -ceq $line[0] }).Count -ne 1) { Write-Output "FAIL: install.ps1 has no line of its own: $($line[0])"; exit 1 }
    $text = $text.Replace("`n$($line[0])`n", "`n$($line[1])`n")
  }
  put-file (join $tmp install.ps1) $text
  foreach ($name in 'pwsh', 'tools') { [void] [IO.Directory]::CreateDirectory((join $tmp $name)) }
  if (-not $windows) { foreach ($name in 'sh', 'cat', 'grep', 'sed', 'awk', 'tr', 'head', 'tail', 'sort', 'mv', 'rm', 'cp', 'touch', 'env', 'dirname', 'find', 'sleep', 'ps') { ln -s @(Get-Command $name -CommandType Application)[0].Path (join $tmp tools $name) } }
  $jobs = if ($env:LAUNCHER_JOBS) { [int] $env:LAUNCHER_JOBS } else { 3 }
  $left = New-Object Collections.Queue; foreach ($name in $names) { $left.Enqueue($name) }
  while ($left.Count -or $running.Count) {
    while ($left.Count -and $running.Count -lt $jobs) {
      $name = $left.Dequeue(); $about = New-Object Diagnostics.ProcessStartInfo $shell
      $about.Arguments = commandline ($hostwords + '-File' + $PSCommandPath + '--in' + $tmp + $name); $about.UseShellExecute = $false; $about.RedirectStandardOutput = $true; $about.StandardOutputEncoding = $utf8
      $process = [Diagnostics.Process]::Start($about); $running[$name] = @{ Process = $process; Out = $process.StandardOutput.ReadToEndAsync() }
    }
    Start-Sleep -Milliseconds 200
    foreach ($name in @($running.Keys)) {
      $run = $running[$name]; if (-not $run.Process.HasExited) { continue }
      $run.Process.WaitForExit(); $running.Remove($name); [Console]::Out.Write($run.Out.Result)
      # A part that did not get to its end says no sum
      if ($run.Process.ExitCode -ne 0 -or $run.Out.Result -notmatch "(?m)^${name}: [1-9][0-9]* passed, 0 failed") { if (-not ($name -eq $(if ($windows) { 'ctrl_c' } else { 'p9m_in_quotes' }) -and $run.Out.Result -match 'SKIP')) { $bad = $true; Write-Output "FAIL: the part $name" } }
    }
  }
} finally {
  foreach ($run in $running.Values) { $run.Process.Kill() }
  try { [IO.Directory]::Delete($tmp, $true) } catch { Write-Output "$tmp is left: $($_.Exception.Message)" }
}
if ($bad) { exit 1 }
Write-Output "install.ps1: all passed in PowerShell $($PSVersionTable.PSVersion)"
