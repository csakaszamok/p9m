# Puts "Create local p9m sbx" into the Claude desktop app's environment menu (Windows). One line, in PowerShell:
#   irm https://raw.githubusercontent.com/csakaszamok/p9m/main/scripts/p9m-desktop.ps1 | iex
# For a Purgatorium elsewhere; each address is a menu item of its own:
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/csakaszamok/p9m/main/scripts/p9m-desktop.ps1))) -Url https://p9m.example.com
# Actions:
#   install    asks for a Purgatorium token, then adds the menu item
#   create     what the menu item runs: makes a sandbox, prints root@<its SSH address> and nothing else
#   uninstall  takes the menu item of that address out again; its sandboxes stay
param(
  [ValidateSet('install', 'create', 'uninstall')][string]$Action = 'install',
  [string]$Url = 'http://localhost:8081',
  # In the menu; the app puts "Create" in front of it
  [string]$Name,
  # Where the SSH proxy comes from when this script is not run from a checkout
  [string]$Source = 'https://raw.githubusercontent.com/csakaszamok/p9m/main'
)
# A scope of its own: run through iex, nothing of this (the token) stays in the user's session
& {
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

function Invoke-P9m([string]$Method, [string]$Path, $Body) {
  $call = @{ Method = $Method; Uri = "$Server$Path"; Headers = @{ Authorization = "Bearer $Token" }; TimeoutSec = 480; UseBasicParsing = $true }
  if ($Body) { $call.Body = ConvertTo-Json $Body -Depth 5; $call.ContentType = 'application/json' }
  try { Invoke-RestMethod @call } catch {
    $message = $_.Exception.Message
    # Purgatorium's own reason, when it gave one
    try {
      $body = $_.ErrorDetails.Message
      if (-not $body) {
        $stream = $_.Exception.Response.GetResponseStream()
        if ($stream.CanSeek) { $stream.Position = 0 }
        $body = (New-Object IO.StreamReader $stream).ReadToEnd()
      }
      $told = (ConvertFrom-Json $body).error
      if ($told) { $message = $told }
    } catch { }
    throw "Purgatorium ($Server): $message"
  }
}

# The settings with our menu item replaced by $Entry, or taken out when there is none
function Set-MenuItem($Entry) {
  $text = Read-Text $Settings
  if ($text.Trim()) {
    try { $all = ConvertFrom-Json $text } catch { throw "$Settings is not valid JSON: repair it first (nothing was changed there)" }
  } else { $all = New-Object PSObject }
  $items = @($all.sshHostCommands | Where-Object { $_ -and $_.id -ne $Id })
  if ($Entry) { $items += $Entry }
  elseif (-not $all.sshHostCommands) { return }
  $all.PSObject.Properties.Remove('sshHostCommands')
  if ($items.Count) { $all | Add-Member -NotePropertyName sshHostCommands -NotePropertyValue $items }
  if ($text) { Write-Text "$Settings.p9m-backup" $text }
  Write-Text $Settings (ConvertTo-Json -InputObject $all -Depth 100)
}

function Install-P9m {
  # What the app takes as a program's path, in quotes
  if ($Dir -notmatch '^[A-Za-z]:[A-Za-z0-9 ()+,\-./:=@_~\\]+$') { throw "the app cannot run a program from $Dir (a character it does not take)" }
  foreach ($tool in 'ssh.exe', 'ssh-keygen.exe') { if (-not (Test-Path (Join-Path $OpenSsh $tool))) { throw "$tool is missing: add Windows' OpenSSH Client (Settings > Optional features)" } }
  $plain = $env:P9M_TOKEN
  if ($plain) { $secret = ConvertTo-SecureString $plain -AsPlainText -Force }
  else { $secret = Read-Host "A token for $Server (Purgatorium: Settings > Access tokens)" -AsSecureString }
  $Token = (New-Object Net.NetworkCredential '', $secret).Password
  Invoke-P9m GET '/me' | Out-Null

  New-Item -ItemType Directory -Force $Dir | Out-Null
  foreach ($file in 'scripts/p9m-desktop.ps1', 'ui/p9m-ssh.ps1') {
    $to = Join-Path $Dir (Split-Path $file -Leaf)
    # $PSScriptRoot: run from a checkout
    if ($PSScriptRoot) { Copy-Item -LiteralPath (Join-Path (Split-Path $PSScriptRoot) $file) $to -Force }
    else { Invoke-WebRequest -UseBasicParsing "$Source/$file" -OutFile $to }
  }
  # Encrypted by Windows for this user on this computer
  Write-Text (Join-Path $Dir 'token') (ConvertFrom-SecureString $secret)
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
}

# For the agent in the sandbox (~/CLAUDE.md, above ~/project): nothing else tells it where it is, and it would send the
# user to localhost. $Address: the sandbox's SSH address, <sandbox>-shell-tcp.<domain>
function Get-AgentNotes([string]$Address, [string]$Scheme) {
  $sandbox, $domain = $Address -split '-shell-tcp\.', 2
  $notes = @'
# You are in a p9m (Purgatorium) sandbox

This machine is the sandbox "SANDBOX", with a Docker of its own. The user is not on it: never give them a localhost or 127.0.0.1 address. Those are only for your own tests in here.

What the user opens is the app's web address. Every port a container publishes on all interfaces (`8080:8080`, not `127.0.0.1:8080:8080`) has one, with no port number in it:

- with the label `p9m.subdomain: shop` on the container: SCHEME://SANDBOX-shop.DOMAIN
- without it: SCHEME://SANDBOX-<compose project>-<container name>-port<published port>.DOMAIN (a container not started by compose: no project part). Lower case, `_` and `/` become `-`. Example: container `http-echo` of the project `inner`, published on 5678: SCHEME://SANDBOX-inner-http-echo-port5678.DOMAIN

When you start an app for the user:

- Run it in a container: a process started outside one has no address.
- Let it listen on 0.0.0.0, and set `restart: unless-stopped`: the sandbox sleeps when nobody uses it, and only such containers start again when it wakes.
- Test it on localhost from in here: its web address may not answer you. As a rule only the sandbox's owner can open it, signed in. The label `p9m.access: public` opens it to everyone: only if the user asks for that.

More: https://csakaszamok.github.io/p9m/latest/agent-guide/index.md
'@
  $notes.Replace("`r`n", "`n").Replace('SANDBOX', $sandbox).Replace('DOMAIN', $domain).Replace('SCHEME', $Scheme) + "`n"
}

function New-P9mSandbox {
  if (-not (Test-Path -LiteralPath (Join-Path $Dir 'token'))) { throw 'not installed: run p9m-desktop.ps1 install first' }
  # The app reads UTF-8 (Windows' own messages are in the user's language)
  try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false } catch { }
  $Token = (New-Object Net.NetworkCredential '', (ConvertTo-SecureString (Read-Text (Join-Path $Dir 'token')).Trim())).Password
  $public = (Read-Text (Join-Path $Dir 'id_ed25519.pub')).Trim()
  $made = Invoke-P9m POST '/sandboxes' @{ ssh_keys = @($public) }
  try {
    # sshd makes its host keys when it first starts
    $until = (Get-Date).AddSeconds(90)
    do {
      $ssh = (Invoke-P9m GET "/sandboxes/$($made.name)").ssh
      if (-not $ssh) { throw 'it has no SSH' }
      if ($ssh.host_keys) { break }
      Start-Sleep 2
    } while ((Get-Date) -lt $until)
    if (-not $ssh.host_keys) { throw 'Purgatorium does not say its SSH host key (an older version?)' }
    $address = $ssh.address -replace ':443$', ''
    # These go into ssh's files: nothing but a host name and keys
    if ($address -notmatch '^[a-z0-9][a-z0-9.-]*$') { throw 'its SSH address is not a host name' }
    foreach ($k in $ssh.host_keys) { if ($k -notmatch '^[a-z0-9@.-]+ [A-Za-z0-9+/]+=*$') { throw 'its SSH host key is not a key' } }

    $here = $Dir -replace '\\', '/'
    $known = Join-Path $Dir 'known_hosts'
    $config = Join-Path $Dir 'ssh_config'
    # A name used before: the old sandbox's keys go
    $kept = @((Read-Text $known) -split "`n" | Where-Object { $_ -and -not $_.StartsWith("$address ") })
    Write-Text $known ((($kept + @($ssh.host_keys | ForEach-Object { "$address $_" })) -join "`n") + "`n")
    if (-not (Read-Text $config).Contains("Host $address`n")) {
      Add-Text $config (@"
Host $address
  User root
  IdentityFile "$here/id_ed25519"
  IdentitiesOnly yes
  UserKnownHostsFile "$here/known_hosts"
  StrictHostKeyChecking yes
  ProxyCommand powershell -NoProfile -InputFormat None -ExecutionPolicy Bypass -Command "& '$here/p9m-ssh.ps1' %h"

"@ -replace "`r`n", "`n")
    }
    if ($Local) { $scheme = 'http' } else { $scheme = 'https' }
    # In base64: the text passes two shells
    $notes = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((Get-AgentNotes $address $scheme)))
    $log = Join-Path $Dir 'ssh.log'
    $until = (Get-Date).AddSeconds(150)
    do {
      Write-Text $log ''
      & (Join-Path $OpenSsh 'ssh.exe') -n -E $log -F $config -o BatchMode=yes -o ConnectTimeout=45 "root@$address" "mkdir -p ~/project && echo $notes | base64 -d > ~/CLAUDE.md" | Out-Null
      if ($LASTEXITCODE -eq 0) { break }
      Start-Sleep 2
    } while ((Get-Date) -lt $until)
    if ($LASTEXITCODE) { throw "SSH does not answer: $((Read-Text $log).Trim() -replace '\s+', ' ')" }
  } catch { throw "the sandbox $($made.name) was made, but: $($_.Exception.Message). Delete it in Purgatorium if you do not need it" }
  [Console]::Out.WriteLine("root@$address")
}

function Uninstall-P9m {
  Set-MenuItem $null
  $own = Read-Text $SshConfig
  if ($own.Contains($Include)) { Write-Text $SshConfig ($own.Replace($Include, '')) }
  if (Test-Path -LiteralPath $Dir) { Remove-Item -LiteralPath $Dir -Recurse -Force }
  if ((Test-Path -LiteralPath $Root) -and -not (Get-ChildItem -LiteralPath $Root -Force)) { Remove-Item -LiteralPath $Root }
  Write-Host "Removed the menu item for $Server. Its sandboxes are still in Purgatorium, and so is the token: delete it there."
}

# The app shows the last line of stderr
try {
  if ($PSVersionTable.PSVersion.Major -ge 6 -and -not $IsWindows) { throw 'this is for Windows only' }
  if ($Server -notmatch '^https?://[a-z0-9][a-z0-9.-]*(:[0-9]+)?$' -or $Id.Length -gt 64) { throw 'give your Purgatorium''s address: -Url https://p9m.example.com' }
  if ($Server -match '^http:' -and -not $Local) { throw 'http:// only for localhost: the token would go unencrypted' }
  switch ($Action) { install { Install-P9m } create { New-P9mSandbox } uninstall { Uninstall-P9m } }
} catch {
  # Through iex, exit would close the user's window
  if (-not $PSScriptRoot) { Write-Host "Failed: $($_.Exception.Message)" -ForegroundColor Red; return }
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
}
