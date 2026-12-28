# SSH's ProxyCommand on Windows: carries a connection to a sandbox over TLS on port 443 (-Port: another), with nothing to install.
# From ~/.ssh/config:
#   ProxyCommand powershell -NoProfile -InputFormat None -ExecutionPolicy Bypass -Command "& ~/.ssh/p9m-ssh.ps1 %h"
# As with openssl s_client, the TLS certificate is not checked: SSH's own host key says who answers. A server that lets
# nobody in without a client certificate gets yours from Windows' own list (open its .p12 file once to put it there); with
# more than one that it may take (two accounts on this computer) they are tried in turn. -Sandbox: the
# sandbox's full name, which a Claude desktop menu item's entries pass on to its hostkeys action.
param([Parameter(Mandatory = $true)][string]$HostName, [int]$Port = 443, [string]$Sandbox)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.IO;
using System.Net.Security;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.Authentication;
using System.Security.Cryptography.X509Certificates;
using System.Text.RegularExpressions;
using System.Threading;

public static class P9mSsh {
  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int which);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool PeekNamedPipe(IntPtr pipe, IntPtr buffer, int size, IntPtr read, out int available, IntPtr left);

  // Not read before the server has answered, while another certificate may be tried: ssh says each thing once
  static readonly IntPtr Input = GetStdHandle(-10);
  static bool InputOpen(out int available) { return PeekNamedPipe(Input, IntPtr.Zero, 0, IntPtr.Zero, out available, IntPtr.Zero); }

  // This Windows user's certificates of a Purgatorium, in their dates: a user's before one named after a sandbox, the newest first
  static List<X509Certificate2> Mine() {
    var store = new X509Store(StoreName.My, StoreLocation.CurrentUser);
    store.Open(OpenFlags.ReadOnly);
    var mine = new List<X509Certificate2>();
    foreach (X509Certificate2 c in store.Certificates)
      if (c.HasPrivateKey && c.Issuer.StartsWith("CN=Purgatorium ") && c.NotBefore <= DateTime.Now && c.NotAfter > DateTime.Now) mine.Add(c);
    var user = new Regex("(^|, )CN=(\"?[^,]*@|admin(,|$))");
    mine.Sort((a, b) => {
      int first = user.IsMatch(b.Subject).CompareTo(user.IsMatch(a.Subject));
      return first != 0 ? first : b.NotAfter.CompareTo(a.NotAfter);
    });
    return mine;
  }

  public static void Run(string host, int port) {
    // Looked up once a server asks for one
    List<X509Certificate2> left = null;
    var refused = new List<string>();
    while (true) {
      var tcp = new TcpClient(host, port);
      tcp.NoDelay = true;
      bool asked = false;
      X509Certificate2 shown = null;
      // Called once before the server has said anything, and again, with the names of the CAs it takes, when it asks for one
      var tls = new SslStream(tcp.GetStream(), false, (sender, cert, chain, errors) => true, (sender, name, local, remote, issuers) => {
        if (issuers == null || issuers.Length == 0) return null;
        if (left == null) left = Mine();
        asked = true;
        left.RemoveAll(c => Array.IndexOf(issuers, c.Issuer) < 0);
        if (left.Count > 0) shown = left[0];
        return shown;
      });
      bool ended = false;
      try { tls.AuthenticateAsClient(host, null, SslProtocols.Tls12, false); }
      catch (Exception) { if (!asked) throw; ended = true; }
      if (shown != null) { left.Remove(shown); refused.Add(shown.Subject); }
      // A certificate that opens nothing here: the server closes without a word, where an SSH server speaks first
      if (!ended && !Carry(tls, asked, asked && left.Count > 0)) return;
      tcp.Close();
      if (left.Count > 0) continue;
      Console.Error.WriteLine(refused.Count == 0
        ? "p9m: this server lets nobody in without a client certificate, and Windows' list has none that it takes: open the .p12 file of yours on this computer (web UI: mTLS certificates, or an invitation link)"
        : "p9m: the server closed the connection before the sandbox answered. Either the client certificate shown does not open it (" + String.Join("; ", refused.ToArray()) + "): it has to be the one of the sandbox's owner, and not revoked. Or the sandbox is not there, or did not start: see it in the web UI");
      Environment.Exit(1);
    }
  }

  // ssh's connection, until one side ends it. true: the server ended it before it said anything, though it asked for a
  // certificate; nothing of ssh's was read then if another one can be tried (more)
  static bool Carry(SslStream tls, bool asked, bool more) {
    bool said = false;
    var over = new ManualResetEvent(false);
    var answered = new ManualResetEvent(false);
    var down = new Thread(() => {
      try { Copy(tls, Console.OpenStandardOutput(), () => { said = true; answered.Set(); }); } catch { }
      if (said || !asked) Environment.Exit(0);
      over.Set();
    });
    down.IsBackground = true;
    down.Start();
    int available;
    if (more) {
      while (WaitHandle.WaitAny(new WaitHandle[] { answered, over }, 100) == WaitHandle.WaitTimeout) if (!InputOpen(out available)) return false;
      if (!said) return true;
    }

    // Windows' ssh gives its proxy one pipe for both directions, where a read that waits for input also holds up every
    // write (openssl s_client hangs on it): read only what is already there.
    var stdin = Console.OpenStandardInput();
    var buffer = new byte[65536];
    while (InputOpen(out available)) {
      if (over.WaitOne(0)) return true;
      if (available == 0) { Thread.Sleep(5); continue; }
      int n = stdin.Read(buffer, 0, Math.Min(available, buffer.Length));
      if (n == 0) break;
      // Closed by the server: what it was is said by the thread above, which sees the end too
      try { tls.Write(buffer, 0, n); } catch (IOException) { return over.WaitOne(5000); }
    }
    return false;
  }

  static void Copy(Stream from, Stream to, Action first) {
    var buffer = new byte[65536];
    int n;
    while ((n = from.Read(buffer, 0, buffer.Length)) > 0) {
      if (first != null) { first(); first = null; }
      to.Write(buffer, 0, n);
      to.Flush();
    }
  }
}
'@
# Run from a Claude desktop menu item's folder (p9m-desktop.ps1 put it there): the SSH host keys come from Purgatorium
# into that item's known_hosts first, so a sandbox put back from an archive is not refused for a changed key. For a
# claude-code container (<raw>-claude-code-tcp.<domain>) Purgatorium first wakes the sandbox and brings the container back
# when it is not running. Nothing of it reaches stdout, which is ssh's connection; when it fails (Purgatorium refuses
# the wake, does not answer), its reason goes to stderr, which ssh shows, the connection is tried all the same and ssh
# checks the keys it has
$desktop = Join-Path $PSScriptRoot 'p9m-desktop.ps1'
$server = Join-Path $PSScriptRoot 'server'
if ($PSScriptRoot -and (Test-Path -LiteralPath $desktop) -and (Test-Path -LiteralPath $server)) {
  $named = @{}
  if ($Sandbox) { $named.Sandbox = $Sandbox }
  try { & $desktop -Action hostkeys -Url ([IO.File]::ReadAllText($server).Trim()) -SshHost $HostName @named *> $null } catch { }
}
[P9mSsh]::Run($HostName, $Port)
