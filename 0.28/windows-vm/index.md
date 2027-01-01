# Windows without KVM: a Linux VM

Not yet tried on a real Windows machine: tell us in an [issue](https://github.com/csakaszamok/p9m/issues) how it went.

Purgatorium runs on [Docker Desktop](https://csakaszamok.github.io/p9m/0.28/install/#windows-docker-desktop) without KVM too, on gVisor: start there. This page is the other way, for when you do not want a [service that is root in Docker Desktop's VM](https://csakaszamok.github.io/p9m/0.28/security/#p9m-gvisor-on-docker-desktop), or gVisor's [limits](https://csakaszamok.github.io/p9m/0.28/runtimes-templates/#gvisor-known-limits) are in your way. Purgatorium then runs in an Ubuntu VM on your PC, with sandboxes on [gVisor](https://csakaszamok.github.io/p9m/0.28/runtimes-templates/#the-gvisor-runtime) (`gvisor`), and [sysbox](https://github.com/nestybox/sysbox) beside it for a sandbox with a busy database or one that meets those limits; neither needs KVM. [Multipass](https://canonical.com/multipass), Canonical's free program, makes the VM; a cloud-init file from the release puts Docker, gVisor, sysbox and Purgatorium's files in it.

It is for one person's own work on their own PC. Where Docker Desktop has KVM, its [`qemu` runtime](https://csakaszamok.github.io/p9m/0.28/runtimes-templates/#the-qemu-runtime) gives each sandbox a VM of its own, which this does not. If you have a Linux server, install Purgatorium [there](https://csakaszamok.github.io/p9m/0.28/install/index.md): nothing then has to run on the PC.

## What you need

- **Windows 10 (1809 or newer) or 11, on x86_64:** Home, Pro or Enterprise.
- **An administrator's password**, to install Multipass (and to turn a Windows feature on, if it is off).
- **Virtualization turned on in the firmware** (BIOS or UEFI: Intel VT-x or AMD-V). Without it no VM starts: see [below](#virtualization-is-off).
- **Memory:** 16 GB in the PC; the VM takes 8 GB of it. Docker Desktop has a VM of its own beside it, which can take as much again: with 16 GB, quit Docker Desktop while you use this one.
- **Disk:** up to 60 GB for the VM.
- **Ports 80 and 443 free on the PC.** A Purgatorium on Docker Desktop holds them: stop it first (`docker compose down` in its folder).

Is virtualization on? In PowerShell; one `True` is enough (the second one can be `False` while Windows itself uses it):

```
(Get-CimInstance Win32_ComputerSystem).HypervisorPresent
(Get-CimInstance Win32_Processor).VirtualizationFirmwareEnabled
```

Multipass needs the Windows feature *Virtual Machine Platform*. With Docker Desktop on WSL 2 it is on already. If not, in PowerShell **as administrator**, then restart Windows:

```
Enable-WindowsOptionalFeature -Online -FeatureName VirtualMachinePlatform
```

## Make the VM

Install Multipass with the installer from [its site](https://canonical.com/multipass/install), version 1.17 or newer. Then open a **new** PowerShell window (one from before does not know the `multipass` command yet), an ordinary one, not as administrator. Everything from here on goes there, one block at a time:

```
multipass version
```

Download the cloud-init file, and read it if you like:

```
curl.exe -fsSLO https://github.com/csakaszamok/p9m/releases/download/v0.28.1/windows-vm-cloud-init.yaml
notepad windows-vm-cloud-init.yaml
```

Make the VM. It takes some minutes; `--cpus`, `--memory` and `--disk` are yours to change (Multipass's own defaults are far too small):

```
multipass launch 24.04 --name p9m --cpus 4 --memory 8G --disk 60G --timeout 1800 --cloud-init windows-vm-cloud-init.yaml
```

Did everything in it work? The last line must be `p9m VM setup: done`:

```
multipass exec p9m -- cloud-init status --wait
multipass exec p9m -- tail -n 5 /var/log/p9m-vm-setup.log
```

If it says `FAILED`, or there is no such file, see [When something fails](#when-something-fails).

## Set up Purgatorium

`setup.sh` makes the settings with random secrets, and prints the admin password:

```
multipass exec p9m -d /home/ubuntu/p9m -- bash setup.sh
```

The password works only with `ADMIN_LOGIN=on`. That is off by default, for servers; this one is reached from your PC only:

```
multipass exec p9m -d /home/ubuntu/p9m -- sed -i 's/^ADMIN_LOGIN=.*/ADMIN_LOGIN=on/' .env
```

Start it, then check the VM (lines marked ✘ must be fixed; ⚠ and **!** are worth reading, but those about the domain, the size of the VM, backups that are off and `ADMIN_LOGIN` being on are expected here):

```
multipass exec p9m -d /home/ubuntu/p9m -- docker compose up -d
multipass exec p9m -d /home/ubuntu/p9m -- bash check-host.sh
```

To see the password again:

```
multipass exec p9m -d /home/ubuntu/p9m -- grep ^ADMIN_PASSWORD= .env
```

## Open it from Windows

The VM's address can change each time Windows starts, so nothing here depends on it. An SSH tunnel brings the VM's ports 80 and 443 to your PC's own `127.0.0.1`, where every `*.lvh.me` name points. Only your PC reaches them.

Once: a key for the tunnel (press Enter at both questions about a passphrase), and its public half into the VM:

```
New-Item -ItemType Directory -Force "$HOME\.ssh" | Out-Null
ssh-keygen -t ed25519 -f "$HOME\.ssh\p9m-vm"
```

```
multipass transfer "$HOME\.ssh\p9m-vm.pub" p9m:/home/ubuntu/p9m-vm.pub
multipass exec p9m -- bash -c 'cat /home/ubuntu/p9m-vm.pub >> /home/ubuntu/.ssh/authorized_keys'
```

**Each time you use it**, also after Windows was restarted or slept: start the VM, look up its address and open the tunnel. The first time `ssh` asks whether to trust the VM: answer `yes`. It then prints nothing more; leave the window open, Ctrl+C ends it.

```
multipass start p9m
$vm = (multipass info p9m --format json | Out-String | ConvertFrom-Json).info.p9m.ipv4[0]
ssh -N -i "$HOME\.ssh\p9m-vm" -o IdentitiesOnly=yes -o HostKeyAlias=p9m-vm -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -L 127.0.0.1:80:127.0.0.1:80 -L 127.0.0.1:443:127.0.0.1:443 "ubuntu@$vm"
```

Now open **http://p9m.lvh.me**, sign in as administrator with the password, and make a sandbox. The first one takes a few minutes, while its images are pulled. Its apps open at their own `http://<name>-….lvh.me` addresses.

**SSH to a sandbox** goes through the same tunnel, by name, so the VM's address does not matter there either. Follow [SSH into a sandbox](https://csakaszamok.github.io/p9m/0.28/shell-and-logs/#ssh-into-a-sandbox) with `http://p9m.lvh.me` as your Purgatorium's address and `lvh.me` as the domain. After that, for a sandbox called `shop`:

```
ssh shop-shell-tcp.lvh.me
```

## Update

Purgatorium: open a shell in the VM, then run in `~/p9m` the commands of [Upgrading](https://csakaszamok.github.io/p9m/0.28/upgrading/index.md), and read there what the new version asks for:

```
multipass shell p9m
```

Ubuntu, in the same shell now and then. It leaves Docker, gVisor and sysbox as they are:

```
sudo apt-get update && sudo apt-get upgrade
```

Docker, when you choose to: its update stops every container, and the running sandboxes with them.

```
sudo apt-get install --only-upgrade --allow-change-held-packages docker-ce docker-ce-cli containerd.io docker-compose-plugin
sudo apt-mark hold docker-ce docker-ce-cli containerd.io docker-compose-plugin
```

gVisor: a newer release's `install-gvisor.sh` upgrades it, run as on a [Linux server](https://csakaszamok.github.io/p9m/0.28/install/#gvisor-on-a-linux-server).

sysbox, when a newer one is recommended in [Install](https://csakaszamok.github.io/p9m/0.28/install/#update-sysbox) (the version below is the one a new VM gets). In `~/p9m`; every sandbox is down meanwhile, and wakes at its next visit.

**1. Get ready.** Everything still runs. This downloads the package, checks it, and writes into Docker's settings the address its bridge has now (`bip`), if it is not there; Docker is not restarted, and nothing changes for it:

```
curl -fsSLO https://github.com/nestybox/sysbox/releases/download/v0.7.2/sysbox-ce_0.7.2.linux_amd64.deb
echo "50cde0e1124c2f028792ca66ab6b3949730ec38768dca1ef93d669802275ddd9  sysbox-ce_0.7.2.linux_amd64.deb" | sha256sum -c -
sudo cp /etc/docker/daemon.json /etc/docker/daemon.json.before-sysbox
sudo jq --indent 4 --arg bip "$(ip -4 -o addr show docker0 | awk '{print $4; exit}')" '{bip: $bip} + .' /etc/docker/daemon.json > daemon.json.new && sudo cp daemon.json.new /etc/docker/daemon.json
grep -E '^ +"(bip": "[0-9]|default-address-pools")' /etc/docker/daemon.json
```

Go on only if the second line said `OK` and the last one shows **two** lines, `bip` and `default-address-pools`. With one of them missing, sysbox's installer wants to restart Docker, and refuses to install while there is any container at all, stopped ones too.

**2. Stop** Purgatorium, then the sandboxes. Nothing is removed. A sandbox may take up to 3 minutes to stop, all of them at about the same time. In the second line `p9m-` is what their names begin with: put your `SANDBOX_PREFIX` there if you set one.

```
docker compose stop
docker ps --format '{{.ID}} {{.Label "com.docker.compose.project"}}' | awk '$2 ~ /^p9m-/ {print $1}' | xargs -r docker stop
docker ps -q | xargs -r docker inspect -f '{{.HostConfig.Runtime}} {{.Name}}' | grep sysbox-runc
```

The last line must show nothing: a container it names still runs on sysbox, so stop it too (`docker stop <name>`).

**3. Replace sysbox** and start Purgatorium:

```
sudo NEEDRESTART_MODE=l apt-get remove -y sysbox-ce
sudo NEEDRESTART_MODE=l apt-get install -y ./sysbox-ce_0.7.2.linux_amd64.deb
sysbox-runc --version
systemctl is-active sysbox-mgr sysbox-fs
docker compose up -d
```

It must say version 0.7.2 and `active` twice. If one is not active: `sudo systemctl restart sysbox`, and look again.

The cloud-init file works at the VM's first boot only: a newer one changes nothing in a VM you have.

## Stop it, remove it

Stopping gives the VM's memory back; everything in it stays:

```
multipass stop p9m
```

Removing the VM deletes **every sandbox and all data in it, for good**. First take out what you want to keep ([export an app](https://csakaszamok.github.io/p9m/0.28/export-app/index.md)):

```
multipass delete --purge p9m
Remove-Item "$HOME\.ssh\p9m-vm", "$HOME\.ssh\p9m-vm.pub"
ssh-keygen -R p9m-vm
```

Then uninstall Multipass in Windows' *Settings → Apps*, if you use it for nothing else. If you turned *Virtual Machine Platform* on for this and do not use WSL 2 or Docker Desktop, turn it off in *Turn Windows features on or off*.

## What it protects, and what it does not

|                           | Docker Desktop with KVM (`qemu`)            | This VM (`gvisor`)                                                                                     |
| ------------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Between two sandboxes     | each has a kernel of its own, in its own VM | each has gVisor's kernel, in user space, on the VM's one kernel; `sysbox` sandboxes **share the VM's** |
| From a sandbox to Windows | its VM, then Docker Desktop's               | gVisor (or sysbox), then the VM                                                                        |

So a bug in gVisor, or in the Linux kernel or sysbox under a `sysbox` sandbox, that lets code out of its sandbox gives it the whole VM: every other sandbox, and Purgatorium with its secrets. It is still in a VM, not in Windows: this page shares no Windows folder with it (Multipass has [folder mounts](https://canonical.com/multipass/docs/latest/explanation/platform/) off by default on Windows; leave them off), though it can reach the network as any program on your PC can. That is good enough for your own code and your own agents, not for code from strangers. More in [Security](https://csakaszamok.github.io/p9m/0.28/security/#where-to-run-it).

The [egress firewall](https://csakaszamok.github.io/p9m/0.28/egress/index.md) works as on a server: a sandbox reaches your PC or your home network only where you, as the admin, allow it.

## Virtualization is off

- **Turn it on in the firmware:** restart the PC into its BIOS or UEFI settings (often F2, F10 or Del at the start) and turn on *Intel Virtualization Technology* (VT-x) or *SVM Mode* (AMD-V).
- **You cannot** (a company PC, or a Windows that is itself a VM without nested virtualization): no local way is left, as Docker Desktop, WSL 2 and every VM program need it. Use a remote Linux server: any small VPS does, no KVM needed. Follow [Install](https://csakaszamok.github.io/p9m/0.28/install/index.md) there, and use it from this PC in the browser.

## When something fails

- **`multipass launch` says it timed out:** the VM may still be working. Run the two commands under *Did everything in it work?* again.

- **The log ends with neither `done` nor `FAILED`:** it is still at work, or stuck. Look again after some minutes. If the same line is still the last one after half an hour, restart the VM (`multipass restart p9m`) and run the steps again with the second command below.

- **The log ends with `FAILED`:** the line names the command, the lines above it say why; most often a download did not get through. The whole log, and the same steps once more (what is done already is left):

  ```
  multipass exec p9m -- cat /var/log/p9m-vm-setup.log
  multipass exec p9m -- sudo /usr/local/sbin/p9m-vm-setup
  ```

- **There is no `p9m-vm-setup.log`:** cloud-init did not get that far. `multipass exec p9m -- cloud-init status --long` says why.

- **The VM has no internet, or `multipass` cannot reach it:** a VPN, an antivirus or a firewall on the PC may be in the way ([Multipass's own list](https://canonical.com/multipass/docs/latest/how-to-guides/troubleshoot/troubleshoot-networking/)).

- **`ssh` says it cannot listen on port 80 or 443:** another program on the PC holds it, often a Purgatorium on Docker Desktop, or IIS.

- **The page does not open:** is the tunnel's window still open, and does `multipass exec p9m -d /home/ubuntu/p9m -- docker compose ps` list the services as running?

- **`check-host.sh` says `HOST_ADDRESSES` differs from this host's addresses:** the VM's address changed. Nothing to do: such private addresses are the admin's to allow, whatever that setting says.
