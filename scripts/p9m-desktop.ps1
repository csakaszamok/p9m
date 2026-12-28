# Puts "Create p9m session (local)" into the Claude desktop app's environment menu (Windows). One line, in PowerShell:
#   irm https://raw.githubusercontent.com/csakaszamok/p9m/main/scripts/p9m-desktop.ps1 | iex
# For a Purgatorium elsewhere; each address is a menu item of its own:
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/csakaszamok/p9m/main/scripts/p9m-desktop.ps1))) -Url https://p9m.example.com
# Actions:
#   install    signs in through the browser (a code the page shows), then adds the menu item (the one item of that address:
#              items an older install made for it go); for a local one, warns if a route (a VPN's) overlaps Docker's
#              address ranges. A Purgatorium older than this script (no session requests) keeps the item it has: the
#              install stops after the sign-in and names the install line of the server's own release
#   session    what the menu item runs: opens a page in the browser where you pick New sandbox or one of yours; the chosen
#              sandbox's claude-code container gets this item's key; prints agent@<its SSH name> and nothing else.
#              create: the same (the action of items installed before)
#   list       the sandboxes this menu item made or opened
#   sleep, wake, delete   one of them, with -Sandbox <name> (delete asks first; -Yes does not)
#   hostkeys   what the SSH proxy (p9m-ssh.ps1) runs first, with -SshHost <its SSH address> and -Sandbox <its full name>
#              (the entries session writes pass it; for an older entry the name is guessed): for a claude-code container,
#              Purgatorium wakes the sandbox and starts the container when it is not running; the host keys Purgatorium has
#              for it go into known_hosts, so a sandbox put back from an archive connects without a changed-key error
#   uninstall  revokes the sign-in and takes the menu item of that address out again; its sandboxes stay
param(
  [ValidateSet('install', 'session', 'create', 'list', 'sleep', 'wake', 'delete', 'hostkeys', 'uninstall')][string]$Action = 'install',
  # A sandbox of this menu item, by the name list shows (or its full name); hostkeys: its full name
  [string]$Sandbox,
  # delete: do not ask
  [switch]$Yes,
  # hostkeys: the SSH address, <name>-claude-code-tcp.<domain> (a claude-code container) or <name>-shell-tcp.<domain> (the sandbox)
  [string]$SshHost,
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
# This PowerShell's own (the stored token, Windows' certificate list): Windows PowerShell started from PowerShell 7 gets
# its module path too, finds the newer one there first and cannot load it
Import-Module (Join-Path $PSHOME 'Modules\Microsoft.PowerShell.Security') -ErrorAction SilentlyContinue
# Checked here, not as attributes on the parameters: irm ... | iex makes them variables, and an attribute on an empty one
# throws before anything runs
if ($Sandbox -and $Sandbox -notmatch '^[a-z0-9][a-z0-9_-]{0,62}$') { throw "-Sandbox: not a sandbox name: $Sandbox" }
if ($SshHost -and $SshHost -notmatch '^[a-z0-9][a-z0-9.-]{0,252}$') { throw "-SshHost: not an SSH address: $SshHost" }
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$Server = "$Url".Trim().TrimEnd('/').ToLower()
# The menu item's id and its folder: one per address
$Address = $Server -replace '^https?://', ''
$Local = $Address -match '^(localhost|127\.0\.0\.1)(:|$)'
if ($Address -eq 'localhost:8081' -or $Address -eq '127.0.0.1:8081') { $Id = 'p9m-local' } else { $Id = 'p9m-' + ($Address -replace ':', '_') }
if ($Name) { $Label = $Name } elseif ($Id -eq 'p9m-local') { $Label = 'p9m session (local)' } else { $Label = "p9m session ($Address)" }
# The name an install up to 0.21.20 gave it: an item of that name goes at install
if ($Id -eq 'p9m-local') { $OldLabel = 'local p9m sbx' } else { $OldLabel = "p9m sbx ($Address)" }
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

# The client certificates of this Windows user that may be for this server, for one that asks for them (Settings > mTLS
# certificates): those of a Purgatorium, in their dates, for everything a user may open (named after the user; one for a
# guest is named after a sandbox). This address's first, the newest first. Windows sends only one the server takes
function Get-P9mCertificate($Store = (Get-ChildItem Cert:\CurrentUser\My -ErrorAction SilentlyContinue)) {
  if ($Server -notmatch '^https://') { return }
  $now = Get-Date
  $here = 'CN=Purgatorium ' + ($Address -replace ':\d+$', '') + ' *'
  $Store | Where-Object {
    $_.HasPrivateKey -and $_.Issuer -like 'CN=Purgatorium *' -and $_.NotBefore -le $now -and $_.NotAfter -gt $now -and $_.Subject -match '(^|, )CN=("?[^,]*@|admin(,|$))'
  } | Sort-Object @{ Expression = { $_.Issuer -like $here }; Descending = $true }, @{ Expression = 'NotAfter'; Descending = $true }
}
# Looked up once a run. Good: the one the server took
$Certificates = @{ All = $null; Good = $null }

# A function that waits less sets its own $TimeoutSec: Invoke-P9m, called from it, sees that one
$TimeoutSec = 480
function Invoke-P9m([string]$Method, [string]$Path, $Body) {
  if ($null -eq $Certificates.All) { $Certificates.All = @(Get-P9mCertificate) }
  $try = @(@($Certificates.Good) + @($Certificates.All | Where-Object { $_ -ne $Certificates.Good }) | Where-Object { $_ })
  if (-not $try) { return Invoke-P9mOnce $Method $Path $Body $null }
  # With two users' on this computer, the server says so when it was the other one's: nothing was done then
  for ($i = 0; $i -lt $try.Count; $i++) {
    try { $answer = Invoke-P9mOnce $Method $Path $Body $try[$i] } catch {
      if ($_.Exception.Data['status'] -eq 'certificate' -and $i -lt $try.Count - 1) { continue }
      throw
    }
    if ($Token) { $Certificates.Good = $try[$i] }
    return $answer
  }
}

function Invoke-P9mOnce([string]$Method, [string]$Path, $Body, $Certificate) {
  $call = @{ Method = $Method; Uri = "$Server$Path"; TimeoutSec = $TimeoutSec; UseBasicParsing = $true }
  if ($Token) { $call.Headers = @{ Authorization = "Bearer $Token" } }
  if ($Certificate) { $call.Certificate = $Certificate }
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
    # Not a plain 401: the sign-in may be good, and installing again would not help. In the strict mode there is no answer
    # at all without one that the server takes: it ends the TLS, before anything was asked
    $ended = -not $status -and "$($failure.Exception.Status)" -eq 'SecureChannelFailure'
    if (($status -eq 401 -and $message -match 'certificate') -or $ended) {
      $status = 'certificate'
      $told = $message
      if ($Certificate) { $message = "this server asks for a client certificate of the user who signed in here, and none on this computer is one it takes, or the sign-in was revoked: get one from the server's admin (an invitation link), or run the install line again" }
      else { $message = "this server asks for a client certificate, and this computer has none of yours: make one in the web UI (mTLS certificates), or ask the server's admin for an invitation link, open it on this computer and install the file" }
      # The only sign of it, and another TLS fault looks the same
      if ($ended) { $message += " ($told)" }
    }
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

# The user's browser at $Address, an address Purgatorium gave; false when it was not opened (P9M_NO_BROWSER: the tests')
function Open-P9mBrowser([string]$Address) {
  if ($Address -notmatch '^https?://[^\s"]+$') { throw 'Purgatorium did not give a page to open' }
  if ($env:P9M_NO_BROWSER -eq '1') { return $false }
  try { Start-Process $Address; $true } catch { $false }
}

# The sign-in through the browser: a code the page shows, typed here. The item's token, $Previous, is replaced by the
# new one. Purgatorium's answer: token
function Get-DeviceToken($Previous) {
  $started = Invoke-P9m POST '/device/code' @{ desktop = $true }
  Write-Host "Open $($started.verification_uri_complete) and approve the code $($started.user_code)."
  Open-P9mBrowser $started.verification_uri_complete | Out-Null
  while ($true) {
    $typed = Read-Line 'The code the page shows'
    if ($null -eq $typed) { throw 'no code was given' }
    $typed = $typed.Trim()
    if ($typed -notmatch '^[A-Za-z]{4}[- ]?[A-Za-z]{4}$') { Write-Host 'The code is two groups of four letters.'; continue }
    $ask = @{ device_code = $started.device_code; code = $typed }
    if ($Previous) { $ask.previous_token = $Previous }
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

# <raw>-shell-tcp.<domain>[:<port>] into its raw name and domain
function Split-SshAddress([string]$Address) {
  if ("$Address" -match '^(.+)-shell-tcp\.(.+?)(:\d+)?$') { @{ Raw = $Matches[1]; Domain = $Matches[2] } }
}

# A claude-code container's: <raw>-claude-code-tcp.<domain>[:<port>] into its raw name and domain
function Split-ClaudeAddress([string]$Address) {
  if ("$Address" -match '^(.+)-claude-code-tcp\.(.+?)(:\d+)?$') { @{ Raw = $Matches[1]; Domain = $Matches[2] } }
}

# The name the app connects to is the container's SSH address itself. Sessions up to 0.21.20 ran on the sandbox's own
# SSH, as root, under <raw>-claude-code.<domain>.invalid (before 0.21.19 <raw>-claude-code.<domain>); 0.21.21's on the
# container, under <raw>-claude.<domain>.invalid. Their entries stay in the config, so those sessions still connect;
# without one such a name connects nowhere (Get-P9mSshTail)
function Get-P9mAlias($Parts) { "$($Parts.Raw)-claude-code.$($Parts.Domain).invalid" }

# The end of this item's ssh config, written again with each change of it
$TailMark = '# p9m: generated, keep last'
$OldLine = 'p9m: this saved session is from an older p9m install, or its sandbox is gone: start a new one from the p9m item in the environment menu of the Claude app'
$RemovedLine = 'p9m was removed from this computer: delete this saved session in the Claude app'
# After uninstall, in place of the item's Include: what the sessions it made end with
$Removed = Join-Path $env:USERPROFILE '.ssh\p9m-desktop-removed'
$RemovedInclude = "# p9m: sessions saved in the Claude desktop app, once p9m was removed`nInclude ~/.ssh/p9m-desktop-removed`n`n"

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
# over its own connection, with this item's sign-in: what the menu item's first connection trusted too. For a
# claude-code container Purgatorium first makes sure it runs: a sleeping sandbox is woken, a removed container (docker
# rm -f, a sandbox made again) comes back
function Update-P9mHostKeys {
  if (-not $SshHost) { throw 'say which: -SshHost <its SSH address>' }
  $claude = Split-ClaudeAddress $SshHost
  if ($claude) { $parts = $claude } else { $parts = Split-SshAddress $SshHost }
  if (-not $parts) { throw 'not a sandbox SSH address (<name>-claude-code-tcp.<domain> or <name>-shell-tcp.<domain>)' }
  if (-not (Test-Path -LiteralPath (Join-Path $Dir 'token'))) { throw 'not installed: run p9m-desktop.ps1 install first' }
  $Token = Read-Token
  # ssh waits for it: a wake and the container's start take a while, the keys alone do not
  if ($claude) { $TimeoutSec = 120 } else { $TimeoutSec = 15 }
  # Its full name, from the ssh config entry; for an entry written before that, guessed: p9m-<raw name> (a server's
  # default SANDBOX_PREFIX), but the oldest ones have none. Only the one whose SSH address this is
  $names = @("p9m-$($parts.Raw)", $parts.Raw)
  if ($Sandbox) { $names = @($Sandbox) + @($names | Where-Object { $_ -ne $Sandbox }) }
  foreach ($name in $names) {
    try {
      if ($claude) { $ssh = (Invoke-P9m POST "/sandboxes/$name/claude-code").claude_code }
      else { $ssh = (Invoke-P9m GET "/sandboxes/$name").ssh }
    } catch { if ($_.Exception.Data['status'] -eq 404) { continue }; throw }
    if ($ssh -and ("$($ssh.address)" -replace ':\d+$', '') -eq $SshHost) { Set-P9mKnownHosts $SshHost $ssh.host_keys; return }
  }
  # Neither (the item's catch-all entry, whose session lost its own, on a server with another SANDBOX_PREFIX): the one
  # of the token's sandboxes whose record has this address
  if (-not $claude -or $Sandbox) { return }
  foreach ($one in @(@(Invoke-P9m GET '/sandboxes') | ForEach-Object { $_ })) {
    $name = "$($one.name)"
    if (-not $name -or $names -contains $name) { continue }
    try { $record = Invoke-P9m GET "/sandboxes/$name" } catch { continue }
    if (("$($record.claude_code.address)" -replace ':\d+$', '') -ne $SshHost) { continue }
    $ssh = (Invoke-P9m POST "/sandboxes/$name/claude-code").claude_code
    if ($ssh -and ("$($ssh.address)" -replace ':\d+$', '') -eq $SshHost) { Set-P9mKnownHosts $SshHost $ssh.host_keys }
    return
  }
}

# This menu item's sandboxes: name (full), raw name, status
function Get-P9mSandboxes {
  # Windows PowerShell hands a JSON array over as one object: flatten it
  $got = @(Invoke-P9m GET '/sandboxes')
  foreach ($one in @($got | ForEach-Object { $_ })) {
    if (-not $one) { continue }
    $raw = $one.name; $alias = ''
    # The addresses are in its own record, not in the list: the claude-code container's name, else (a sandbox of an
    # item up to 0.21.20) its own SSH's. One that cannot be read stays under its full name
    try {
      $record = Invoke-P9m GET "/sandboxes/$($one.name)"
      $claude = Split-ClaudeAddress $record.claude_code.address
      $parts = Split-SshAddress $record.ssh.address
      if ($claude) { $raw = $claude.Raw; $alias = "$($claude.Raw)-claude-code-tcp.$($claude.Domain)" }
      elseif ($parts) { $raw = $parts.Raw; $alias = Get-P9mAlias $parts }
    } catch { }
    [pscustomobject]@{ Name = $one.name; Raw = $raw; Status = $one.status; Alias = $alias }
  }
}

# The settings with our menu item replaced by $Entry, or taken out when there is none; -Every: the items of this address's
# sandboxes too (<Id>--<name>, made by attach up to 0.21.20); $Names: items of these names as well
function Set-MenuItem($Entry, [string]$ItemId = $Id, [switch]$Every, [string[]]$Names) {
  $text = Read-Text $Settings
  if ($text.Trim()) {
    try { $all = ConvertFrom-Json $text } catch { throw "$Settings is not valid JSON: repair it first (nothing was changed there)" }
  } else { $all = New-Object PSObject }
  $items = @($all.sshHostCommands | Where-Object { $_ -and $_.id -ne $ItemId -and -not ($Every -and "$($_.id)".StartsWith("$Id--")) -and -not ($Names -and $Names -contains "$($_.name)") })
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
  # An older Purgatorium has no session requests: the item made here could not work there, so the one it has stays
  # as it is (its scripts and .cmd files, the settings; the token above is what it goes on with)
  Test-P9mSessions $secret
  foreach ($file in 'scripts/p9m-desktop.ps1', 'ui/p9m-ssh.ps1') {
    $to = Join-Path $Dir (Split-Path $file -Leaf)
    # $PSScriptRoot: run from a checkout
    if ($PSScriptRoot) { Copy-Item -LiteralPath (Join-Path (Split-Path $PSScriptRoot) $file) $to -Force }
    else { Invoke-WebRequest -UseBasicParsing "$Source/$file" -OutFile $to }
  }
  Write-Text (Join-Path $Dir 'session.cmd') "@powershell -NoProfile -ExecutionPolicy Bypass -File `"%~dp0p9m-desktop.ps1`" session -Url $Server`r`n"
  $key = Join-Path $Dir 'id_ed25519'
  if (-not (Test-Path -LiteralPath $key)) {
    # As one string: how an empty argument is passed differs between PowerShell 5 and 7
    $made = Start-Process (Join-Path $OpenSsh 'ssh-keygen.exe') -ArgumentList "-q -t ed25519 -N `"`" -C p9m-desktop -f `"$key`"" -NoNewWindow -Wait -PassThru
    if ($made.ExitCode) { throw 'ssh-keygen failed' }
  }
  $config = Join-Path $Dir 'ssh_config'
  if (-not (Test-Path -LiteralPath $config)) { Write-Text $config '' }
  # 0.21.21's entries on their container's new address, and the names no entry has any more closed off
  Write-P9mSshConfig $null ''
  Set-P9mInclude
  # The one item of this address: the old one, and those an older install made for its sandboxes, go
  Set-MenuItem ([pscustomobject]@{ id = $Id; name = $Label; command = "'$(Join-Path $Dir 'session.cmd')'"; startDirectory = '~/project' }) -Every -Names $OldLabel
  # What those ran (once the settings no longer point at them)
  Get-ChildItem -LiteralPath $Dir -Filter '*.cmd' | Where-Object { $_.Name -eq 'create.cmd' -or $_.Name -like 'open-*.cmd' } | ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force }
  Write-Host "Done: 'Create $Label' is in the Claude desktop app's environment menu."
  # Its sandboxes run in this computer's Docker
  if ($Local) { Test-P9mNetwork }
}

# POST /desktop/sessions with nothing in it: a Purgatorium that has session requests refuses the missing key (400),
# an older one has no such address (404). Its refusal names the subdomain of the claude-code container's address, from
# 0.21.23 (claude-code: <sandbox>-claude-code-tcp.<domain>); 0.21.21-0.21.22 say none, and their containers are at
# another address. A 404, or a 400 that says none, stops the install before anything of the item changes, with the
# install line of the server's own release (its version from its About page, when that says it)
function Test-P9mSessions($Secret) {
  $Token = (New-Object Net.NetworkCredential '', $Secret).Password
  $TimeoutSec = 30
  try { Invoke-P9m POST '/desktop/sessions' @{} | Out-Null } catch {
    $status = $_.Exception.Data['status']
    $told = $_.Exception.Data['json']
    if ($status -eq 404) { $needs = 'Claude desktop sessions on the server' }
    elseif ($status -eq 400 -and -not ($told -and $told.claude_code_subdomain -eq 'claude-code')) { $needs = 'the claude-code container''s address <sandbox>-claude-code-tcp.<domain> on the server' }
    else { return }
    $version = $null
    try {
      $about = Invoke-WebRequest -UseBasicParsing -TimeoutSec 15 "$Server/about"
      if ($about.Content -match 'version (\d+\.\d+\.\d+(-preview)?)') { $version = $Matches[1] }
    } catch { }
    if ($version) { $tag = "v$version" } else { $tag = 'v<its version>' }
    $line = "https://raw.githubusercontent.com/csakaszamok/p9m/$tag/scripts/p9m-desktop.ps1"
    if ($Id -eq 'p9m-local') { $line = "irm $line | iex" } else { $line = "& ([scriptblock]::Create((irm $line))) -Url $Server" }
    if ($version) { $which = "this Purgatorium ($version)"; $where = '' } else { $which = 'this Purgatorium'; $where = ' (<its version>: on its About page)' }
    throw "$which is older than this install line, which needs $($needs): nothing in the Claude desktop app was changed, but the sign-in token was saved for the item you have (-Action uninstall revokes it and takes the item out; otherwise it expires by itself after 90 days). Upgrade it, or use the install line of its own release$($where): $line"
  }
}

# The Include of this item's ssh config, on top of ~/.ssh/config: below a Host line it would hold for that host only
function Set-P9mInclude {
  $own = Read-Text $SshConfig
  if (-not $own.Contains($Include)) { Write-Text $SshConfig ($Include + $own) }
  Set-P9mRemoved $null
}

# This item's part of what ~/.ssh/config Includes once items are removed: its domains' sessions end with a line that
# says so. $null: taken out (installed again); the file and its Include go with the last part
function Set-P9mRemoved($Block) {
  $was = Read-Text $Removed
  $parts = @([regex]::Split($was, '(?m)^(?=# )') | Where-Object { $_ -and -not $_.StartsWith("# $Id`n") })
  if ($Block) { $parts += $Block }
  $text = $parts -join ''
  if ($text -eq $was) { return }
  $own = Read-Text $SshConfig
  if ($text) {
    Write-Text $Removed $text
    # Below the Includes of the items still here (on top, one after another): their own entries come first
    if (-not $own.Contains($RemovedInclude)) {
      $items = [regex]::Match($own, "^(# p9m: sandboxes made from the Claude desktop app`r?`nInclude ~/\.p9m-desktop/[^`r`n]+/ssh_config`r?`n`r?`n)*").Length
      Write-Text $SshConfig ($own.Substring(0, $items) + $RemovedInclude + $own.Substring($items))
    }
  } else {
    Remove-Item -LiteralPath $Removed -Force -ErrorAction SilentlyContinue
    if ($own.Contains($RemovedInclude)) { Write-Text $SshConfig ($own.Replace($RemovedInclude, '')) }
  }
}

# The domains of this item's sandboxes: those of the names in its ssh config (any p9m name, of any version), then the
# server's own name and the one above it (console.example.com: example.com), where its sandboxes usually are
function Get-P9mDomains([string]$Text) {
  $found = New-Object System.Collections.Generic.List[string]
  foreach ($line in [regex]::Matches($Text, '(?m)^[ \t]*(?:Host|HostName)[ \t]+(.+?)[ \t]*$')) {
    foreach ($name in ($line.Groups[1].Value -split '[ \t]+')) {
      if ($name -match '^[^ ]*?-(?:shell-tcp|claude-code-tcp|claude-tcp|claude-code|claude)\.([a-z0-9][a-z0-9.-]*?)(?:\.invalid)?$') { $found.Add($Matches[1]) }
    }
  }
  $serverName = ([uri]$Server).Host
  if ($serverName -notmatch '^[0-9.]+$' -and $serverName -notmatch ':') {
    $found.Add($serverName)
    $up = $serverName -replace '^[^.]+\.', ''
    if ($up -ne $serverName -and $up.Contains('.')) { $found.Add($up) }
  }
  @($found | Where-Object { $_ -match '^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$' } | Sort-Object -Unique)
}

# A ProxyCommand that connects nowhere: $Line is the last line of stderr, which the app shows (ssh says nothing more
# with LogLevel QUIET)
function Get-P9mRefusal([string]$Line) { "powershell -NoProfile -NonInteractive -InputFormat None -Command `"[Console]::Error.WriteLine('$Line'); exit 1`"" }
# The old names that still have an entry of their own: left out of what is closed off, so ssh says its own errors for
# them (the closing entry would make it quiet)
function Get-P9mKeptNames([string]$Entries) {
  @([regex]::Matches($Entries, '(?m)^Host[ \t]+(.+?)[ \t]*\r?$') | ForEach-Object { $_.Groups[1].Value -split '[ \t]+' } | Where-Object { $_ -match '^[a-z0-9][a-z0-9.-]*-(?:claude-code|claude)\.[a-z0-9.-]+$' } | Sort-Object -Unique)
}
function Get-P9mClosedNames([string[]]$Domains) { ($Domains | ForEach-Object { "*-claude-code.$_ *-claude-code.$_.invalid *-claude.$_.invalid" }) -join ' ' }

# After every entry (ssh takes each option from the first entry that has it, so an entry of its own comes first):
# any claude-code container of these domains, over TLS like the entries, for a session whose own entry is gone; then
# the names older installs saved, which connect nowhere. Never to what *.<domain> points at, the server itself, whose
# SSH would ask for its own sign-in
function Get-P9mSshTail([string[]]$Domains, [string]$Entries, [string]$PortArg) {
  if (-not $Domains) { return '' }
  $here = $Dir -replace '\\', '/'
  (@(
    $TailMark,
    "Host $(($Domains | ForEach-Object { "*-claude-code-tcp.$_" }) -join ' ')",
    '  User agent',
    "  IdentityFile `"$here/id_ed25519`"",
    '  IdentitiesOnly yes',
    "  UserKnownHostsFile `"$here/known_hosts`"",
    '  StrictHostKeyChecking yes',
    "  ProxyCommand powershell -NoProfile -InputFormat None -ExecutionPolicy Bypass -Command `"& '$here/p9m-ssh.ps1' %h$PortArg`"",
    '',
    "Host $(@(@(Get-P9mKeptNames $Entries | ForEach-Object { "!$_" }) + (Get-P9mClosedNames $Domains)) -join ' ')",
    '  LogLevel QUIET',
    "  ProxyCommand $(Get-P9mRefusal $OldLine)",
    '', '') -join "`n")
}

# This item's ssh config with $Entry in place of $Alias's entry (none: only what follows), 0.21.21's entries on their
# container's new address, and the tail after them; the other entries stay as they are
function Write-P9mSshConfig([string]$Alias, [string]$Entry) {
  $config = Join-Path $Dir 'ssh_config'
  $was = Read-Text $config
  $at = $was.IndexOf($TailMark)
  if ($at -ge 0) { $entries = $was.Substring(0, $at) } else { $entries = $was }
  # An entry runs from its Host line to the next one
  if ($Alias) { $entries = (@([regex]::Split($entries, '(?m)^(?=Host )') | Where-Object { $_ -and -not $_.StartsWith("Host $Alias`n") }) -join '') }
  if ($entries -and -not $entries.EndsWith("`n")) { $entries += "`n" }
  $entries += $Entry
  $entries = [regex]::Replace($entries, '(?m)^([ \t]+HostName[ \t]+[a-z0-9][a-z0-9-]*)-claude-tcp\.([a-z0-9][a-z0-9.-]*[ \t]*)$', '$1-claude-code-tcp.$2')
  # The server's port: as $Entry has it, without one as the tail that was here
  if ($Entry) { $from = $Entry } else { $from = $was }
  $portArg = ''
  if ($from -match '(?s).*p9m-ssh\.ps1'' %h( -Port \d+)?') { $portArg = "$($Matches[1])" }
  $text = $entries + (Get-P9mSshTail (Get-P9mDomains ($was + $Entry)) $entries $portArg)
  if ($text -ne $was) { Write-Text $config $text }
}

# This item's ssh config entry for $Alias, written again when it is not as it should be (a folder moved, an edit); the
# other entries stay as they are. $FullName: the sandbox's full name, which the proxy passes on (whatever the server's
# SANDBOX_PREFIX); left out when it is not a sandbox name. $Port: the server's https port
function Set-P9mSshEntry([string]$Alias, [string]$Address, [string]$User, [string]$FullName, [int]$Port = 443) {
  $here = $Dir -replace '\\', '/'
  $named = ''
  if ($FullName -match '^[a-z0-9][a-z0-9_-]{0,62}$') { $named = " -Sandbox $FullName" }
  $portArg = ''
  if ($Port -ne 443) { $portArg = " -Port $Port" }
  $entry = (@(
    "Host $Alias",
    "  HostName $Address",
    "  User $User",
    "  IdentityFile `"$here/id_ed25519`"",
    '  IdentitiesOnly yes',
    "  UserKnownHostsFile `"$here/known_hosts`"",
    '  StrictHostKeyChecking yes',
    "  ProxyCommand powershell -NoProfile -InputFormat None -ExecutionPolicy Bypass -Command `"& '$here/p9m-ssh.ps1' %h$portArg$named`"",
    '', '') -join "`n")
  Write-P9mSshConfig $Alias $entry
}

# What the menu item runs. A session request with this item's key: the browser opens Purgatorium's page, where the user
# picks New sandbox or one of theirs; the chosen sandbox's claude-code container gets the key. Then its host keys and
# its entry in the item's ssh config, and agent@<its name> on stdout, nothing else: what the app saves and connects to.
# The app gives this no stdin, stops it after 10 minutes and shows the last line of stderr when it fails
function Start-P9mSession {
  if (-not (Test-Path -LiteralPath (Join-Path $Dir 'token'))) { throw 'not installed: run p9m-desktop.ps1 install first' }
  # The app reads UTF-8 (Windows' own messages are in the user's language)
  try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false } catch { }
  $Token = Read-Token
  $public = (Read-Text (Join-Path $Dir 'id_ed25519.pub')).Trim()
  if (-not $public) { throw 'this menu item has no SSH key: run the install line again' }
  $TimeoutSec = 30
  try { $asked = Invoke-P9m POST '/desktop/sessions' @{ ssh_key = $public } } catch {
    $status = $_.Exception.Data['status']
    if ($status -eq 401) { throw 'the sign-in for this menu item expired or was revoked: run the install line again' }
    if ($status -eq 404) { throw "$($_.Exception.Message) (this Purgatorium has no session requests yet: upgrade it)" }
    throw
  }
  if ("$($asked.id)" -notmatch '^[A-Za-z0-9_-]{1,64}$') { throw 'Purgatorium did not start a session request' }
  # Without a browser (or when it cannot be opened), where to choose; on stderr, as stdout is the app's
  if (-not (Open-P9mBrowser "$($asked.url)")) { [Console]::Error.WriteLine("Open $($asked.url) to choose a sandbox.") }

  # Purgatorium keeps the request 10 minutes, the app waits 10 minutes for this: 9 at most (P9M_SESSION_WAIT: the tests')
  $wait = 540
  if ($env:P9M_SESSION_WAIT) { $wait = [int]$env:P9M_SESSION_WAIT }
  $until = (Get-Date).AddSeconds($wait)
  $TimeoutSec = 15
  while ($true) {
    $answer = $null
    try { $answer = Invoke-P9m GET "/desktop/sessions/$($asked.id)" } catch {
      $status = $_.Exception.Data['status']
      if ($status -eq 'certificate') { throw }
      if ($status -eq 401) { throw 'the sign-in for this menu item expired or was revoked: run the install line again' }
      # 404: pushed out by newer requests of this item
      if ($status -eq 404 -or $status -eq 410) { throw 'the session request expired before a sandbox was chosen: choose Create again' }
      # Not reached, or a server error (Purgatorium restarting): asked again
      if ($status -ge 400 -and $status -lt 500) { throw }
    }
    if ($answer.status -eq 'ready') { break }
    if ($answer.status -eq 'failed') {
      $why = ("$($answer.error)" -replace '\s+', ' ').Trim()
      if (-not $why) { $why = 'Purgatorium could not prepare the sandbox' }
      throw $why
    }
    if ((Get-Date).AddSeconds(2) -gt $until) { throw 'no sandbox was chosen in time: choose Create again, then pick one on the page it opens' }
    Start-Sleep 2
  }

  # Checked before anything goes into ssh's files
  $info = $answer.claude_code
  $address = "$($info.address)" -replace ':\d+$', ''
  $parts = Split-ClaudeAddress $address
  if (-not $parts -or $address -notmatch '^[a-z0-9][a-z0-9.-]*$') { throw 'Purgatorium did not give a claude-code SSH address (<name>-claude-code-tcp.<domain>): upgrade it' }
  $port = 443
  if ("$($info.address)" -match ':(\d+)$') { $port = [int]$Matches[1] }
  $user = "$($info.user)"
  if (-not $user) { $user = 'agent' }
  if ($user -notmatch '^[a-z_][a-z0-9_-]{0,31}$') { throw 'Purgatorium did not give an SSH user name' }
  Set-P9mKnownHosts $address $info.host_keys
  # Its entry under the address itself: no other name
  Set-P9mSshEntry $address $address $user "$($answer.sandbox)" $port
  # Repaired here too, should something have taken it out
  Set-P9mInclude
  [Console]::Out.WriteLine("$user@$address")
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
  # The app keeps the sessions it saved: with the item's config gone their names would be looked up in DNS, where
  # *.<domain> is the server itself. They end with a line that says what to do instead
  $domains = @(Get-P9mDomains (Read-Text (Join-Path $Dir 'ssh_config')))
  $own = Read-Text $SshConfig
  if ($own.Contains($Include)) { Write-Text $SshConfig ($own.Replace($Include, '')) }
  if ($domains) {
    Set-P9mRemoved (@(
      "# $Id",
      "Host $(($domains | ForEach-Object { "*-claude-code-tcp.$_" }) -join ' ') $(Get-P9mClosedNames $domains)",
      '  LogLevel QUIET',
      "  ProxyCommand $(Get-P9mRefusal $RemovedLine)",
      '', '') -join "`n")
  }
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
  switch ($Action) { install { Install-P9m } session { Start-P9mSession } create { Start-P9mSession } list { Show-P9mSandboxes } sleep { Set-P9mSandbox } wake { Set-P9mSandbox } delete { Set-P9mSandbox } hostkeys { Update-P9mHostKeys } uninstall { Uninstall-P9m } }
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
