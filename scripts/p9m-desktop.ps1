# Puts "Create local p9m sbx" into the Claude desktop app's environment menu (Windows). One line, in PowerShell:
#   irm https://raw.githubusercontent.com/csakaszamok/p9m/main/scripts/p9m-desktop.ps1 | iex
# For a Purgatorium elsewhere; each address is a menu item of its own:
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/csakaszamok/p9m/main/scripts/p9m-desktop.ps1))) -Url https://p9m.example.com
# Actions:
#   install    signs in through the browser (a code the page shows), then adds the menu item; for a local one, warns if a route
#              (a VPN's) overlaps Docker's address ranges
#   create     what the menu item runs: makes a sandbox, prints root@<its SSH address> and nothing else
#   list       the sandboxes this menu item made (and opened)
#   attach     opens one of your sandboxes that this item did not make, with -Sandbox <name>: you approve it in the browser,
#              its key gets into the sandbox, and the sandbox gets a menu item of its own ("p9m: <name>")
#   open       what that menu item runs: wakes the sandbox, prints root@<its SSH name>
#   sleep, wake, delete   one of them, with -Sandbox <name> (delete asks first; -Yes does not)
#   hostkeys   what the SSH proxy (p9m-ssh.ps1) runs first, with -SshHost <its SSH address>: the host keys Purgatorium has
#              for it go into known_hosts, so a sandbox put back from an archive connects without a changed-key error
#   uninstall  revokes the sign-in and takes the menu item of that address out again; its sandboxes stay
param(
  [ValidateSet('install', 'create', 'list', 'attach', 'open', 'sleep', 'wake', 'delete', 'hostkeys', 'uninstall')][string]$Action = 'install',
  # A sandbox of this menu item, by the name list shows (or its full name)
  [ValidatePattern('^[a-z0-9][a-z0-9_-]{0,62}$')][string]$Sandbox,
  # delete: do not ask
  [switch]$Yes,
  # hostkeys: the sandbox's SSH address, <name>-shell-tcp.<domain>
  [ValidatePattern('^[a-z0-9][a-z0-9.-]{0,252}$')][string]$SshHost,
  [string]$Url = 'http://localhost:8081',
  # In the menu; the app puts "Create" in front of it
  [string]$Name,
  # Where the SSH proxy comes from when this script is not run from a checkout
  [string]$Source = 'https://raw.githubusercontent.com/csakaszamok/p9m/main'
)
# A scope of its own: run through iex, nothing of this (the token) stays in the user's session
& {
# Not the caller's own $Token
$Token = $null
# Under iex the caller's $Error would keep a failed request, with what it sent; this run's records go at the end
$errorsBefore = $Error.Count
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$Server = "$Url".Trim().TrimEnd('/').ToLower()
# The menu item's id and its folder: one per address
$Address = $Server -replace '^https?://', ''
$Local = $Address -match '^(localhost|127\.0\.0\.1)(:|$)'
if ($Address -eq 'localhost:8081' -or $Address -eq '127.0.0.1:8081') { $Id = 'p9m-local' } else { $Id = 'p9m-' + ($Address -replace ':', '_') }
if ($Name) { $Label = $Name } elseif ($Id -eq 'p9m-local') { $Label = 'local p9m sbx' } else { $Label = "p9m sbx ($Address)" }
$Root = Join-Path $env:USERPROFILE '.p9m-desktop'
$Dir = Join-Path $Root $Id
$Settings = Join-Path $env:USERPROFILE '.claude\settings.json'
$SshConfig = Join-Path $env:USERPROFILE '.ssh\config'
# Windows' own, as the app uses: Git's may come first on the PATH
$OpenSsh = Join-Path $env:SystemRoot 'System32\OpenSSH'
$Include = "# p9m: sandboxes made from the Claude desktop app`nInclude ~/.p9m-desktop/$Id/ssh_config`n`n"

# Without a BOM: neither ssh nor JSON readers want one
function Write-Text([string]$Path, [string]$Text) {
  New-Item -ItemType Directory -Force (Split-Path $Path) | Out-Null
  [IO.File]::WriteAllText($Path, $Text)
}
function Read-Text([string]$Path) { if (Test-Path -LiteralPath $Path) { [IO.File]::ReadAllText($Path) } else { '' } }
function Add-Text([string]$Path, [string]$Text) { [IO.File]::AppendAllText($Path, $Text) }

# Docker's address ranges against Windows' routes. A VPN that routes Docker Desktop's own subnet (192.168.65.0/24)
# or a range of its address pools makes containers time out on addresses the browser reaches. Only warns.

# '10.0.0.0/8' or '10.0.0.0-10.63.255.255' as numbers
function ConvertTo-P9mNetRange([string]$Text) {
  $ip = { param($a) $o = $a.Split('.'); if ($o.Count -ne 4 -or ($o | Where-Object { $_ -notmatch '^\d{1,3}$' -or [int]$_ -gt 255 })) { throw "not an IPv4 address: $a" }
          ([int64]$o[0] -shl 24) + ([int64]$o[1] -shl 16) + ([int64]$o[2] -shl 8) + [int64]$o[3] }
  if ($Text -match '^([0-9.]+)-([0-9.]+)$') { return [pscustomobject]@{ Text = $Text; First = (& $ip $Matches[1]); Last = (& $ip $Matches[2]) } }
  if ($Text -notmatch '^([0-9.]+)/(\d{1,2})$' -or [int]$Matches[2] -gt 32) { throw "not an IPv4 range: $Text" }
  $size = [int64][math]::Pow(2, 32 - [int]$Matches[2])
  $first = (& $ip $Matches[1]) - ((& $ip $Matches[1]) % $size)
  [pscustomobject]@{ Text = $Text; First = $first; Last = $first + $size - 1 }
}

function ConvertTo-P9mNetCidr([int64]$First, [int]$Length) {
  "$((@(24, 16, 8, 0) | ForEach-Object { ($First -shr $_) -band 255 }) -join '.')/$Length"
}

# The routes that count: not the default route, loopback, link-local, multicast or broadcast; with -Own also those
# of Docker's, WSL's and Hyper-V's own interfaces
function Get-P9mNetRoute($Routes, [switch]$Own) {
  $seen = @{}
  foreach ($r in $Routes) {
    try { $range = ConvertTo-P9mNetRange $r.DestinationPrefix } catch { continue }
    if ($r.DestinationPrefix -match '/0$' -or $range.First -ge 3758096384 -or ($range.First -shr 24) -eq 127 -or ($range.First -shr 16) -eq 0xA9FE) { continue }
    if (-not $Own -and $r.InterfaceAlias -match '^Loopback|^vEthernet \((WSL|Default Switch|DockerNAT|nat)[ )]|Docker') { continue }
    $key = "$($r.DestinationPrefix) $($r.InterfaceAlias)"
    if ($seen[$key]) { continue }
    $seen[$key] = 1
    [pscustomobject]@{ Prefix = $r.DestinationPrefix; Interface = "$($r.InterfaceAlias)"; First = $range.First; Last = $range.Last }
  }
}

# The first block of /$Length in $Windows (in order) that overlaps none of $Taken
function Find-P9mNetFreeRange([int]$Length, [string[]]$Windows, $Taken) {
  $size = [int64][math]::Pow(2, 32 - $Length)
  foreach ($window in $Windows) {
    $w = ConvertTo-P9mNetRange $window
    $base = [int64]([math]::Ceiling($w.First / $size) * $size)
    while ($base + $size - 1 -le $w.Last) {
      $hit = @($Taken | Where-Object { $_.First -le $base + $size - 1 -and $base -le $_.Last } | Sort-Object Last -Descending)
      if (-not $hit) { return ConvertTo-P9mNetCidr $base $Length }
      $base = [int64]([math]::Ceiling(($hit[0].Last + 1) / $size) * $size)
    }
  }
}

# The warning's lines, none when nothing clashes. $Subnet: Docker Desktop's subnet; $Pools: the daemon's pool bases
# (-DefaultPools: Docker's own); $null for one that could not be read. $Routes: as Get-NetRoute gives them
function Get-P9mNetWarning([string]$Subnet, [string[]]$Pools, [switch]$DefaultPools, $Routes) {
  if ($DefaultPools) { $Pools = @(17..31 | ForEach-Object { "172.$_.0.0/16" }) + '192.168.0.0/16' }
  $counted = @(Get-P9mNetRoute $Routes)
  $lines = @()
  $clash = @{}
  foreach ($check in @(@{ Kind = 'subnet'; Ranges = @($Subnet | Where-Object { $_ }) }, @{ Kind = 'pools'; Ranges = @($Pools | Where-Object { $_ }) })) {
    foreach ($text in $check.Ranges) {
      $range = ConvertTo-P9mNetRange $text
      $hit = @($counted | Where-Object { $_.First -le $range.Last -and $range.First -le $_.Last })
      if (-not $hit) { continue }
      $clash[$check.Kind] = 1
      $by = @($hit | Sort-Object First | Group-Object Interface | ForEach-Object {
        # A route inside another of the same interface (its address, its broadcast) says nothing more
        $p = @(); $end = -1
        foreach ($r in ($_.Group | Sort-Object First, @{ Expression = 'Last'; Descending = $true })) { if ($r.Last -gt $end) { $p += $r.Prefix; $end = $r.Last } }
        $more = ''; if ($p.Count -gt 3) { $more = " and $($p.Count - 3) more" }
        "$(($p | Select-Object -First 3) -join ', ')$more of $($_.Name)"
      })
      if ($check.Kind -eq 'subnet') { $what = "Docker subnet $text" } elseif ($DefaultPools) { $what = "Docker's default address pool $text" } else { $what = "address pool $text" }
      $lines += "  $what overlaps $($by -join '; ')"
    }
  }
  if (-not $lines) { return }

  # Free ranges: none of the host's routes (Docker's, WSL's and Hyper-V's too), not each other, and never in
  # 192.168, which VPNs and home networks fill
  $taken = @(Get-P9mNetRoute $Routes -Own)
  $fix = @()
  $pool = $null
  if ($clash['pools']) {
    $pool = Find-P9mNetFreeRange 12 @('10.64.0.0-10.255.255.255', '10.0.0.0-10.63.255.255', '172.16.0.0-172.31.255.255') ($taken + @($Subnet | Where-Object { -not $clash['subnet'] -and $_ } | ForEach-Object { ConvertTo-P9mNetRange $_ }))
    if (-not $pool) { $pool = Find-P9mNetFreeRange 16 @('10.0.0.0/8', '172.16.0.0/12') $taken }
  }
  if ($clash['subnet']) {
    $others = if ($pool) { @(ConvertTo-P9mNetRange $pool) } else { @($Pools | Where-Object { $_ } | ForEach-Object { ConvertTo-P9mNetRange $_ }) }
    $free = Find-P9mNetFreeRange 24 @('10.80.0.0-10.255.255.255', '10.0.0.0-10.79.255.255', '172.16.0.0/12') ($taken + $others)
    if ($free) { $free = ": $free, for example" } else { $free = ': a /24 that no route of this computer covers' }
    $fix += "  Settings > Resources > Network > Docker subnet$free"
  }
  if ($clash['pools']) {
    if ($pool) { $pool = "[{`"base`": `"$pool`", `"size`": 28}]" } else { $pool = 'a range that no route of this computer covers' }
    $fix += "  Settings > Docker Engine: `"default-address-pools`": $pool (networks that exist keep their addresses)"
  }
  @("Warning: Docker's address ranges overlap this computer's routes (a VPN's, for example):") + $lines +
    "Containers and sandboxes time out on addresses there, though the browser reaches them. Nothing was changed; in Docker Desktop:" +
    $fix + '  then Apply & restart.'
}

# Never fails the setup: what it cannot read, it says in a line
function Test-P9mNetwork {
  # From Docker Desktop's files, not docker info: that can take minutes, and Docker need not be running
  $store = @("$env:APPDATA\Docker\settings-store.json", "$env:APPDATA\Docker\settings.json") | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
  if (-not $store) { Write-Host "Docker Desktop's settings are not in $env:APPDATA\Docker, so its address ranges were not checked against this computer's routes."; return }
  try {
    $warn = @{ Routes = @(Get-NetRoute -AddressFamily IPv4 -ErrorAction Stop) }
    # Docker Desktop keeps it as VpnkitCIDR, absent while it is the default; an administrator's locked value wins
    try {
      $user = (ConvertFrom-Json (Read-Text $store)).VpnkitCIDR
      $admin = $null
      $file = "$env:ProgramData\DockerDesktop\admin-settings.json"
      if (Test-Path -LiteralPath $file) { $admin = (ConvertFrom-Json (Read-Text $file)).vpnkitCIDR }
      if ($admin.locked -and $admin.value) { $subnet = $admin.value } elseif ($user) { $subnet = $user } elseif ($admin.value) { $subnet = $admin.value } else { $subnet = '192.168.65.0/24' }
      ConvertTo-P9mNetRange $subnet | Out-Null
      $warn.Subnet = $subnet
    } catch { Write-Host "Could not read Docker Desktop's subnet, so it was not checked against this computer's routes: $($_.Exception.Message)" }
    # Its Settings > Docker Engine; without default-address-pools, Docker's own
    try {
      $file = "$env:USERPROFILE\.docker\daemon.json"
      $pools = @()
      if ((Read-Text $file).Trim()) { $pools = @((ConvertFrom-Json (Read-Text $file)).'default-address-pools' | Where-Object { $_ } | ForEach-Object { $_.base }) }
      foreach ($p in $pools) { ConvertTo-P9mNetRange $p | Out-Null }
      if ($pools) { $warn.Pools = $pools } else { $warn.DefaultPools = $true }
    } catch { Write-Host "Could not read Docker's address pools from $file, so they were not checked against this computer's routes: $($_.Exception.Message)" }
    Get-P9mNetWarning @warn | ForEach-Object { Write-Host $_ -ForegroundColor Yellow }
  } catch { Write-Host "Could not check Docker's address ranges against this computer's routes: $($_.Exception.Message)" }
}

# hostkeys waits less: ssh waits for it
$TimeoutSec = 480
function Invoke-P9m([string]$Method, [string]$Path, $Body) {
  $call = @{ Method = $Method; Uri = "$Server$Path"; TimeoutSec = $TimeoutSec; UseBasicParsing = $true }
  if ($Token) { $call.Headers = @{ Authorization = "Bearer $Token" } }
  if ($Body) { $call.Body = ConvertTo-Json $Body -Depth 5; $call.ContentType = 'application/json' }
  try { Invoke-RestMethod @call } catch {
    $failure = $_
    $message = $failure.Exception.Message
    $status = 0; $json = $null
    try { $status = [int]$failure.Exception.Response.StatusCode } catch { }
    # Purgatorium's own reason, when it gave one
    try {
      $body = $failure.ErrorDetails.Message
      if (-not $body) {
        $stream = $failure.Exception.Response.GetResponseStream()
        if ($stream.CanSeek) { $stream.Position = 0 }
        $body = (New-Object IO.StreamReader $stream).ReadToEnd()
      }
      $json = ConvertFrom-Json $body
      if ($json.error) { $message = $json.error }
    } catch { }
    # The status and the body ride along for the callers that act on them
    $thrown = New-Object Exception "Purgatorium ($Server): $message"
    $thrown.Data['status'] = $status
    $thrown.Data['json'] = $json
    $thrown.Data['reason'] = $message
    throw $thrown
  }
}

# A line from the user: Read-Host does not read a pipe reliably
function Read-Line([string]$Prompt) {
  if ([Console]::IsInputRedirected) { Write-Host "${Prompt}: " -NoNewline; return [Console]::In.ReadLine() }
  Read-Host $Prompt
}

function Read-Token { (New-Object Net.NetworkCredential '', (ConvertTo-SecureString (Read-Text (Join-Path $Dir 'token')).Trim())).Password }

# The sign-in through the browser: a code the page shows, typed here. With $Open: a sandbox to open as well (the item's
# token, $Previous, goes on with it; $Key gets into it). Purgatorium's answer: token, and sandbox when one was opened
function Get-DeviceToken($Previous, [string]$Open, [string]$Key) {
  $ask = @{ desktop = $true }
  if ($Open) { $ask.sandbox = $Open }
  $started = Invoke-P9m POST '/device/code' $ask
  Write-Host "Open $($started.verification_uri_complete) and approve the code $($started.user_code)."
  if ($env:P9M_NO_BROWSER -ne '1') { try { Start-Process $started.verification_uri_complete } catch { } }
  while ($true) {
    $typed = Read-Line 'The code the page shows'
    if ($null -eq $typed) { throw 'no code was given' }
    $typed = $typed.Trim()
    if ($typed -notmatch '^[A-Za-z]{4}[- ]?[A-Za-z]{4}$') { Write-Host 'The code is two groups of four letters.'; continue }
    $ask = @{ device_code = $started.device_code; code = $typed }
    if ($Previous) { $ask.previous_token = $Previous }
    if ($Key) { $ask.ssh_key = $Key }
    try { $answer = Invoke-P9m POST '/device/token' $ask }
    catch {
      $told = $_.Exception.Data['json']
      $state = if ($told) { $told.status } else { $null }
      if ($state -eq 'wrong') { Write-Host "Not that code ($($told.tries_left) tries left)."; continue }
      if ($state -eq 'pending') { Write-Host 'Approve it in the browser first.'; continue }
      if ($state -eq 'denied' -or $state -eq 'expired') { throw "the sign-in was $state" }
      throw
    }
    if ($answer.status -eq 'approved') { return $answer }
    throw 'Purgatorium did not approve the sign-in'
  }
}

# <raw>-shell-tcp.<domain>[:443] into its raw name and domain
function Split-SshAddress([string]$Address) {
  if ("$Address" -match '^(.+)-shell-tcp\.(.+?)(:443)?$') { @{ Raw = $Matches[1]; Domain = $Matches[2] } }
}

# The name the app connects to: only in this item's ssh config, which sends it on to the sandbox's SSH address. No DNS
# answers it (.invalid): an app that does not go through that config fails instead of reaching what *.<domain> points
# at, the server itself. Items from before 0.21.19 used <raw>-claude-code.<domain>; those stay in the config
function Get-P9mAlias($Parts) { "$($Parts.Raw)-claude-code.$($Parts.Domain).invalid" }

# A sandbox's SSH host keys as Purgatorium says them, for its address, into known_hosts in place of what was there
# for it; checked first, since they go into ssh's file. Not written when they are the same
function Set-P9mKnownHosts([string]$Address, $Keys) {
  # These go into ssh's files: nothing but a host name and keys
  if ($Address -notmatch '^[a-z0-9][a-z0-9.-]*$') { throw 'its SSH address is not a host name' }
  $Keys = @($Keys | Where-Object { $_ })
  if (-not $Keys) { throw 'Purgatorium does not say its SSH host key' }
  foreach ($k in $Keys) { if ($k -notmatch '^[a-z0-9@.-]+ [A-Za-z0-9+/]+=*$') { throw 'its SSH host key is not a key' } }
  $known = Join-Path $Dir 'known_hosts'
  $was = Read-Text $known
  # A name used before: the old sandbox's keys go
  $kept = @($was -split "`n" | Where-Object { $_ -and -not $_.StartsWith("$Address ") })
  $now = (($kept + @($Keys | ForEach-Object { "$Address $_" })) -join "`n") + "`n"
  if ($now -ne $was) { Write-Text $known $now }
}

# What the SSH proxy runs before it connects: the keys Purgatorium has now for this SSH address. A sandbox put back by
# hand from an archive before 0.21.18, or made again, has new ones; ssh would refuse it. The keys come from Purgatorium
# over its own connection, with this item's sign-in: what the menu item's first connection trusted too
function Update-P9mHostKeys {
  if (-not $SshHost) { throw 'say which: -SshHost <its SSH address>' }
  $parts = Split-SshAddress $SshHost
  if (-not $parts) { throw 'not a sandbox SSH address (<name>-shell-tcp.<domain>)' }
  if (-not (Test-Path -LiteralPath (Join-Path $Dir 'token'))) { throw 'not installed: run p9m-desktop.ps1 install first' }
  $Token = Read-Token
  $script:TimeoutSec = 15
  # Its full name is p9m-<raw name> but for the oldest ones: only the one whose SSH address this is
  foreach ($name in @("p9m-$($parts.Raw)", $parts.Raw)) {
    try { $ssh = (Invoke-P9m GET "/sandboxes/$name").ssh } catch { if ($_.Exception.Data['status'] -eq 404) { continue }; throw }
    if ($ssh -and ("$($ssh.address)" -replace ':443$', '') -eq $SshHost) { Set-P9mKnownHosts $SshHost $ssh.host_keys; return }
  }
}

# This menu item's sandboxes: name (full), raw name, status
function Get-P9mSandboxes {
  # Windows PowerShell hands a JSON array over as one object: flatten it
  $got = @(Invoke-P9m GET '/sandboxes')
  foreach ($one in @($got | ForEach-Object { $_ })) {
    if (-not $one) { continue }
    $raw = $one.name; $alias = ''
    # The list only says whether it has SSH; the address is in its own record. One that cannot be read stays under its full name
    if ($one.ssh) {
      try {
        $parts = Split-SshAddress (Invoke-P9m GET "/sandboxes/$($one.name)").ssh.address
        if ($parts) { $raw = $parts.Raw; $alias = Get-P9mAlias $parts }
      } catch { }
    }
    [pscustomobject]@{ Name = $one.name; Raw = $raw; Status = $one.status; Alias = $alias }
  }
}

# The settings with our menu item ($ItemId: one of an opened sandbox) replaced by $Entry, or taken out when there is none;
# -Every: this address's items, its sandboxes' too
function Set-MenuItem($Entry, [string]$ItemId = $Id, [switch]$Every) {
  $text = Read-Text $Settings
  if ($text.Trim()) {
    try { $all = ConvertFrom-Json $text } catch { throw "$Settings is not valid JSON: repair it first (nothing was changed there)" }
  } else { $all = New-Object PSObject }
  $items = @($all.sshHostCommands | Where-Object { $_ -and $_.id -ne $ItemId -and -not ($Every -and "$($_.id)".StartsWith("$Id--")) })
  if ($Entry) { $items += $Entry }
  elseif (-not $all.sshHostCommands) { return }
  $all.PSObject.Properties.Remove('sshHostCommands')
  if ($items.Count) { $all | Add-Member -NotePropertyName sshHostCommands -NotePropertyValue $items }
  if ($text) { Write-Text "$Settings.p9m-backup" $text }
  Write-Text $Settings (ConvertTo-Json -InputObject $all -Depth 100)
}

function Install-P9m {
  $Token = $null
  # What the app takes as a program's path, in quotes
  if ($Dir -notmatch '^[A-Za-z]:[A-Za-z0-9 ()+,\-./:=@_~\\]+$') { throw "the app cannot run a program from $Dir (a character it does not take)" }
  foreach ($tool in 'ssh.exe', 'ssh-keygen.exe') { if (-not (Test-Path (Join-Path $OpenSsh $tool))) { throw "$tool is missing: add Windows' OpenSSH Client (Settings > Optional features)" } }
  $plain = $env:P9M_TOKEN
  if ($plain) {
    $secret = ConvertTo-SecureString $plain -AsPlainText -Force
    $Token = $plain
    Invoke-P9m GET '/me' | Out-Null
    # Not a sign-in of ours: uninstall leaves that token alone
    Remove-Item -LiteralPath (Join-Path $Dir 'signed-in') -Force -ErrorAction SilentlyContinue
    $signedIn = $false
  } else {
    # The token this item had: Purgatorium replaces it
    $previous = $null
    try { if (Test-Path -LiteralPath (Join-Path $Dir 'token')) { $previous = Read-Token } } catch { $previous = $null }
    $fresh = (Get-DeviceToken $previous).token
    $secret = ConvertTo-SecureString $fresh -AsPlainText -Force
    $fresh = $null
    $signedIn = $true
  }

  # At once: the sign-in cannot be repeated if a download below fails
  # Encrypted by Windows for this user on this computer
  Write-Text (Join-Path $Dir 'token') (ConvertFrom-SecureString $secret)
  # Whose sandboxes the SSH proxy asks about (hostkeys)
  Write-Text (Join-Path $Dir 'server') $Server
  # Uninstall signs this one out again; a P9M_TOKEN token is not ours to revoke
  if ($signedIn) { Write-Text (Join-Path $Dir 'signed-in') '' }
  foreach ($file in 'scripts/p9m-desktop.ps1', 'ui/p9m-ssh.ps1') {
    $to = Join-Path $Dir (Split-Path $file -Leaf)
    # $PSScriptRoot: run from a checkout
    if ($PSScriptRoot) { Copy-Item -LiteralPath (Join-Path (Split-Path $PSScriptRoot) $file) $to -Force }
    else { Invoke-WebRequest -UseBasicParsing "$Source/$file" -OutFile $to }
  }
  Write-Text (Join-Path $Dir 'create.cmd') "@powershell -NoProfile -ExecutionPolicy Bypass -File `"%~dp0p9m-desktop.ps1`" create -Url $Server`r`n"
  $key = Join-Path $Dir 'id_ed25519'
  if (-not (Test-Path -LiteralPath $key)) {
    # As one string: how an empty argument is passed differs between PowerShell 5 and 7
    $made = Start-Process (Join-Path $OpenSsh 'ssh-keygen.exe') -ArgumentList "-q -t ed25519 -N `"`" -C p9m-desktop -f `"$key`"" -NoNewWindow -Wait -PassThru
    if ($made.ExitCode) { throw 'ssh-keygen failed' }
  }
  $config = Join-Path $Dir 'ssh_config'
  if (-not (Test-Path -LiteralPath $config)) { Write-Text $config '' }
  # On top: below a Host line it would hold for that host only
  $own = Read-Text $SshConfig
  if (-not $own.Contains($Include)) { Write-Text $SshConfig ($Include + $own) }
  Set-MenuItem ([pscustomobject]@{ id = $Id; name = $Label; command = "'$(Join-Path $Dir 'create.cmd')'"; startDirectory = '~/project' })
  Write-Host "Done: 'Create $Label' is in the Claude desktop app's environment menu."
  # Its sandboxes run in this computer's Docker
  if ($Local) { Test-P9mNetwork }
}

# A sandbox of this item ready for the app: its host keys in known_hosts, its name in the ssh config, and (not -Quick)
# its CLAUDE.md, written over SSH, which also shows that SSH answers. Returns the name the app connects to
function Connect-P9mSandbox([string]$Name, [switch]$Quick) {
  # sshd makes its host keys when it first starts
  $until = (Get-Date).AddSeconds(90)
  do {
    $ssh = (Invoke-P9m GET "/sandboxes/$Name").ssh
    if (-not $ssh) { throw 'it has no SSH' }
    if ($ssh.host_keys) { break }
    Start-Sleep 2
  } while ((Get-Date) -lt $until)
  if (-not $ssh.host_keys) { throw 'Purgatorium does not say its SSH host key (an older version?)' }
  $address = $ssh.address -replace ':443$', ''
  Set-P9mKnownHosts $address $ssh.host_keys
  $parts = Split-SshAddress $address
  if (-not $parts) { throw 'its SSH address is not <name>-shell-tcp.<domain>' }
  $raw = $parts.Raw; $domain = $parts.Domain
  $alias = Get-P9mAlias $parts

  $here = $Dir -replace '\\', '/'
  $config = Join-Path $Dir 'ssh_config'
  if (-not (Read-Text $config).Contains("Host $alias $address`n")) {
    Add-Text $config (@"
Host $alias $address
  HostName $address
  User root
  IdentityFile "$here/id_ed25519"
  IdentitiesOnly yes
  UserKnownHostsFile "$here/known_hosts"
  StrictHostKeyChecking yes
  ProxyCommand powershell -NoProfile -InputFormat None -ExecutionPolicy Bypass -Command "& '$here/p9m-ssh.ps1' %h"

"@ -replace "`r`n", "`n")
  }
  if ($Quick) { return $alias }
  # What the agent in the sandbox should know: the user's browser cannot reach the sandbox's localhost.
  # Claude Code reads this file in every session, and nothing of the user's is there to overwrite.
  $scheme = if ($Server -match '^https:') { 'https' } else { 'http' }
  $memory = @"
# Purgatorium sandbox $raw

You run inside a Purgatorium (p9m) sandbox, a machine of its own with its own Docker; the user is on another computer.

- Never give the user a localhost or 127.0.0.1 address, nor a container's IP: their browser cannot reach them. Give the app's public address.
- An app gets a public address when its container publishes a port on all interfaces (``8080:8080``, not ``127.0.0.1:8080:8080``) and listens on 0.0.0.0 inside the container.
- The address, with a ``p9m.subdomain: <subdomain>`` label on the container: ``$scheme`://$raw-<subdomain>.$domain``
- Without the label: ``$scheme`://$raw-<project>-<container>-port<host port>.$domain`` (the container name is ``<project>-<service>-1`` unless ``container_name`` is set).
- An answer that is a "Sandbox is waking up" page means the app is not ready yet: retry after a few seconds.
"@ -replace "`r`n", "`n"
  $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($memory))
  $log = Join-Path $Dir 'ssh.log'
  # P9M_SSH_WAIT: the tests' shorter wait
  $until = (Get-Date).AddSeconds($(if ($env:P9M_SSH_WAIT) { [int]$env:P9M_SSH_WAIT } else { 150 }))
  do {
    Write-Text $log ''
    & (Join-Path $OpenSsh 'ssh.exe') -n -E $log -F $config -o BatchMode=yes -o ConnectTimeout=45 "root@$alias" "mkdir -p ~/project /etc/claude-code && echo $b64 | base64 -d > /etc/claude-code/CLAUDE.md" | Out-Null
    if ($LASTEXITCODE -eq 0) { break }
    Start-Sleep 2
  } while ((Get-Date) -lt $until)
  if ($LASTEXITCODE) { throw "SSH does not answer: $((Read-Text $log).Trim() -replace '\s+', ' ')" }
  $alias
}

function New-P9mSandbox {
  if (-not (Test-Path -LiteralPath (Join-Path $Dir 'token'))) { throw 'not installed: run p9m-desktop.ps1 install first' }
  # The app reads UTF-8 (Windows' own messages are in the user's language)
  try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false } catch { }
  $Token = Read-Token
  $public = (Read-Text (Join-Path $Dir 'id_ed25519.pub')).Trim()
  try { $made = Invoke-P9m POST '/sandboxes' @{ ssh_keys = @($public) } } catch {
    $status = $_.Exception.Data['status']
    if ($status -eq 401) { throw 'the sign-in for this menu item expired or was revoked: run the install line again' }
    if ($status -eq 409) { throw "$($_.Exception.Message) (put one to sleep: p9m-desktop.ps1 -Action sleep -Sandbox <name>; list them: -Action list)" }
    throw
  }
  try { $alias = Connect-P9mSandbox $made.name }
  catch { throw "the sandbox $($made.name) was made, but: $($_.Exception.Message). Delete it: p9m-desktop.ps1 -Action delete -Sandbox $($made.name)" }
  [Console]::Out.WriteLine("root@$alias")
}

# A sandbox of yours this item did not make: the browser approves it, then it is one of the item's, with a menu item
function Add-P9mSandbox {
  if (-not $Sandbox) { throw 'say which one: -Sandbox <name> (as the console shows it)' }
  if (-not (Test-Path -LiteralPath (Join-Path $Dir 'token'))) { throw 'not installed: run p9m-desktop.ps1 install first' }
  $public = (Read-Text (Join-Path $Dir 'id_ed25519.pub')).Trim()
  $answer = Get-DeviceToken (Read-Token) $Sandbox $public
  if (-not $answer.sandbox) { throw 'Purgatorium did not open the sandbox (an older version?)' }
  # The old token is revoked: the new one, at once
  $secret = ConvertTo-SecureString $answer.token -AsPlainText -Force
  Write-Text (Join-Path $Dir 'token') (ConvertFrom-SecureString $secret)
  $Token = $answer.token
  $full = $answer.sandbox
  $state = (Invoke-P9m GET "/sandboxes/$full").status
  if ($state -ne 'running') { Write-Host "Waking $Sandbox..."; Invoke-P9m POST "/sandboxes/$full/start" | Out-Null }
  $alias = Connect-P9mSandbox $full -Quick
  $raw = $alias -replace '-claude-code\..*$', ''
  Write-Text (Join-Path $Dir "open-$raw.cmd") "@powershell -NoProfile -ExecutionPolicy Bypass -File `"%~dp0p9m-desktop.ps1`" open -Sandbox $raw -Url $Server`r`n"
  $label = if ($Id -eq 'p9m-local') { "p9m: $raw" } else { "p9m: $raw ($Address)" }
  Set-MenuItem ([pscustomobject]@{ id = "$Id--$raw"; name = $label; command = "'$(Join-Path $Dir "open-$raw.cmd")'"; startDirectory = '~/project' }) "$Id--$raw"
  Write-Host "Done: '$label' is in the Claude desktop app's environment menu."
  # Its CLAUDE.md, which also shows that SSH answers; the menu item stays either way
  try { Connect-P9mSandbox $full | Out-Null } catch { Write-Host "It does not answer over SSH yet ($($_.Exception.Message)); choosing the menu item tries again." }
}

# What an opened sandbox's menu item runs: the sandbox awake and ready, then root@<its name>, and nothing else on stdout
function Open-P9mSandbox {
  if (-not $Sandbox) { throw 'say which one: -Sandbox <name>' }
  if (-not (Test-Path -LiteralPath (Join-Path $Dir 'token'))) { throw 'not installed: run p9m-desktop.ps1 install first' }
  try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false } catch { }
  $Token = Read-Token
  $full = $null
  foreach ($name in @("p9m-$Sandbox", $Sandbox)) {
    try { $one = Invoke-P9m GET "/sandboxes/$name"; $full = $name; break } catch {
      $status = $_.Exception.Data['status']
      if ($status -eq 401) { throw 'the sign-in for this menu item expired or was revoked: run the install line again, then attach again' }
      if ($status -ne 404 -and $status -ne 403) { throw }
    }
  }
  if (-not $full) { throw "this item cannot reach $Sandbox (deleted, or opened by another sign-in): p9m-desktop.ps1 -Action attach -Sandbox $Sandbox" }
  if ($one.status -ne 'running') { Invoke-P9m POST "/sandboxes/$full/start" | Out-Null }
  $alias = Connect-P9mSandbox $full -Quick
  [Console]::Out.WriteLine("root@$alias")
}

function Show-P9mSandboxes {
  if (-not (Test-Path -LiteralPath (Join-Path $Dir 'token'))) { throw 'not installed: run p9m-desktop.ps1 install first' }
  $Token = Read-Token
  foreach ($one in @(Get-P9mSandboxes)) { [Console]::Out.WriteLine("$($one.Raw)  $($one.Status)  $($one.Alias)") }
}

function Set-P9mSandbox {
  if (-not $Sandbox) { throw "say which one: -Sandbox <name> (the names: -Action list)" }
  if (-not (Test-Path -LiteralPath (Join-Path $Dir 'token'))) { throw 'not installed: run p9m-desktop.ps1 install first' }
  $Token = Read-Token
  # A full name is matched in the plain list: it works when the sandboxes' own records do not answer
  $plain = @(@(Invoke-P9m GET '/sandboxes') | ForEach-Object { $_ } | Where-Object { $_ -and $_.name -eq $Sandbox })
  if ($plain.Count -eq 1) { $found = @([pscustomobject]@{ Name = $Sandbox; Raw = $Sandbox }) }
  else { $found = @(Get-P9mSandboxes | Where-Object { $_.Raw -eq $Sandbox -or $_.Name -eq $Sandbox }) }
  if ($found.Count -ne 1) { throw "no sandbox $Sandbox of this menu item (the names: p9m-desktop.ps1 -Action list)" }
  $one = $found[0]
  $path = "/sandboxes/$($one.Name)"
  switch ($Action) {
    sleep { Invoke-P9m POST "$path/stop" | Out-Null; Write-Host "$($one.Raw) is going to sleep." }
    wake { Invoke-P9m POST "$path/start" | Out-Null; Write-Host "$($one.Raw) is awake." }
    delete {
      if (-not $Yes) {
        $answer = Read-Line "Delete $($one.Raw)? Archive the app's sessions in it first. [y/N]"
        if ($answer -notmatch '^\s*y(es)?\s*$') { Write-Host 'Not deleted.'; return }
      }
      Invoke-P9m DELETE $path | Out-Null
      # An opened one's menu item goes with it
      Set-MenuItem $null "$Id--$($one.Raw)"
      Remove-Item -LiteralPath (Join-Path $Dir "open-$($one.Raw).cmd") -Force -ErrorAction SilentlyContinue
      Write-Host "$($one.Raw) is deleted."
    }
  }
}

function Uninstall-P9m {
  $revoked = $false
  $mine = (Test-Path -LiteralPath (Join-Path $Dir 'token')) -and (Test-Path -LiteralPath (Join-Path $Dir 'signed-in'))
  if ($mine) {
    try { $Token = Read-Token; Invoke-P9m DELETE '/tokens/self' | Out-Null; $revoked = $true }
    catch { $why = $_.Exception.Data['reason']; if (-not $why) { $why = $_.Exception.Message }; Write-Host "could not revoke the token: $why" }
  }
  Set-MenuItem $null -Every
  $own = Read-Text $SshConfig
  if ($own.Contains($Include)) { Write-Text $SshConfig ($own.Replace($Include, '')) }
  if (Test-Path -LiteralPath $Dir) { Remove-Item -LiteralPath $Dir -Recurse -Force }
  if ((Test-Path -LiteralPath $Root) -and -not (Get-ChildItem -LiteralPath $Root -Force)) { Remove-Item -LiteralPath $Root }
  Write-Host "Removed the menu item for $Server. Its sandboxes are still in Purgatorium$(if (-not $revoked) { if ($mine) { ', and so is the token: ask your Purgatorium''s admin to delete it, or it expires by itself after 90 days' } else { ', and so is the token: delete it there' } })."
}

# The app shows the last line of stderr
try {
try {
  if ($PSVersionTable.PSVersion.Major -ge 6 -and -not $IsWindows) { throw 'this is for Windows only' }
  if ($Server -notmatch '^https?://[a-z0-9][a-z0-9.-]*(:[0-9]+)?$' -or $Id.Length -gt 64) { throw 'give your Purgatorium''s address: -Url https://p9m.example.com' }
  if ($Server -match '^http:' -and -not $Local) { throw 'http:// only for localhost: the token would go unencrypted' }
  switch ($Action) { install { Install-P9m } create { New-P9mSandbox } list { Show-P9mSandboxes } attach { Add-P9mSandbox } open { Open-P9mSandbox } sleep { Set-P9mSandbox } wake { Set-P9mSandbox } delete { Set-P9mSandbox } hostkeys { Update-P9mHostKeys } uninstall { Uninstall-P9m } }
} catch {
  # Through iex, exit would close the user's window
  if (-not $PSScriptRoot) { Write-Host "Failed: $($_.Exception.Message)" -ForegroundColor Red; return }
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
} finally {
  while ($Error.Count -gt $errorsBefore) { $Error.RemoveAt(0) }
}
}
