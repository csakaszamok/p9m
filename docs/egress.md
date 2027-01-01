# Outgoing traffic

Everything a sandbox sends out goes through a **gateway**, a small container beside it that root in the sandbox cannot go round. Purgatorium decides, for every new connection and every name the sandbox looks up, whether it may go out. In **block** mode only what is allowed gets out; in **monitor** mode most of it gets out, and it is listed (at most 1000 places a sandbox). What the gateway drops by its own rules, such as ping and UDP, is listed apart, in either mode; an admin can allow ping to a name or an address, nothing allows UDP. The sandbox's owner sees what was refused on its panel's **Outgoing** tab and can allow it there, on the fly; an agent in the sandbox can see it too, and ask.

It does not look inside TLS, and it has no rules for URLs, methods, single containers or programs. It does not limit what comes **in**: web addresses, SSH, Docker access and TCP addresses stay as they are. See [What it does not protect from](security.md#outgoing-traffic-what-it-does-not-protect-from).

## The gateway

Each sandbox has its own gateway, the container `<sandbox>-egress`, made from Purgatorium's `p9m-egress` image (Envoy, with firewall rules set at its start). It sleeps and wakes with the sandbox.

The image has a version of its own, apart from Purgatorium's (`images/egress/VERSION`, now `0.3.2`; the release pushes `ghcr.io/csakaszamok/p9m-egress:<version>` once, when that tag is new, so a gateway's image never changes under it). A release that names a new one makes every gateway anew on it at Purgatorium's first start, and the sandbox's `frps` and `socat` when their settings changed (as from 0.26.0 to 0.26.1, and to 0.27.0, there also without a gateway): connections open through them drop, to the sandbox too; the sandbox runs on. Those of a sleeping sandbox are made anew stopped, a deep-sleeping one only gets its compose file rewritten. This holds for a locked sandbox too: its own container is neither stopped nor woken by it. A sandbox held for a backup or a restore, or one with something in the way, is made anew at its next start through Purgatorium, or at Purgatorium's next start. Purgatorium gets the new image before it touches any sandbox: if that fails, all of them stay as they are until its next start. One in deep sleep has no containers to stay with, and is never started on an older gateway: until the image is there its start ends with an error that names the image (the API answers `503` with the reason `no_image`, a visitor sees that it cannot start yet), and it starts at the first visit or **Wake** after that. If a later step fails, the sandbox is not taken down; what is missing is made at the end of the same start, then tried every minute or so while the sandbox runs (`docker compose logs p9m-executor` has a line when that fails, and one more only when the reason changes), or at its next start; without its `frps` or `socat` it is out of reach meanwhile, and without its gateway the sandbox reaches nothing outside meanwhile. At the end of its migrations each start of Purgatorium writes one line (none with `EGRESS_FIREWALL=off`): `docker compose logs p9m-executor | grep 'gateway check'`. `done`: every sandbox behind a gateway has this release's. `WARNING: not finished for`: those named have the older gateway, `frps` or `socat`, or none in their place, and why. `WARNING: every sandbox behind a gateway has this release's …, but`: this host's Docker Engine leaves a gap all the same, and the line says what to do. `WARNING: not done in this start`: the migrations did not run, and why, so nothing was looked at. No line yet: they still run, which takes long with many sandboxes. After a restart the last line counts. The line is written only then: one that was put right since is `done` after the next `docker compose restart p9m-executor`.

- The sandbox, its `frps` and its `socat` are on a network of their own (a `/28` from `SANDBOX_SUBNET_POOL`). The host has no address on it: on `sysbox`, `sysbox-vm`, `gvisor` and `kata` it is an internal `macvlan` network, on a Linux server and on Docker Desktop alike; on `qemu` a bridge without an address of the host. The sandbox's only way out is the gateway.
- `frps` and `socat` are on `traefik-net` too, so they must not become a way round it. They forward nothing, and they take from the sandbox's network only packets whose source is on it (strict reverse path filtering, whatever the host's own setting; Docker Engine 26.0.2 to 26.1 has [a limit](security.md#outgoing-traffic-what-it-does-not-protect-from)). `socat` has the fourth address of the `/28`, `frps` the fifth.
- The gateway passes TCP to Envoy, and DNS (port 53, whatever server is asked) to Purgatorium. Other UDP is refused at once (so QUIC falls back to TCP); every other protocol is dropped, and ping too, but to the addresses an admin allowed ping to ([Ping](#ping-the-admin)). What is dropped is noted per destination (address, protocol, and the port for UDP), with a count: an entry goes 24 hours after its last packet, and at 100 nothing new is noted until one goes (what comes is dropped all the same). The notes start empty at each start of the gateway (a wake, a change of mode). Purgatorium reads them when the **Outgoing** tab or `GET /sandboxes/:name/egress` asks, at most every 10 seconds, by running `nft -j list set inet egress dropped` in the gateway (the Docker filter lets that run there, and the ping set's commands, word for word, and nothing else). If the gateway does not answer within 3 seconds, the list is left out. A packet from the sandbox side with a source outside the sandbox's own network (or with the gateway's own address) is dropped, so root in the sandbox cannot have an answer, or a refusal, sent to another host; and the gateway sends nothing out on `egress-net` with a source other than its own address there. The cloud's metadata range (`169.254.0.0/16`) is dropped whatever Purgatorium says.
- IPv6 is off on the sandbox's network and in the gateway.
- Envoy asks Purgatorium about each new connection over a network of its own, `egress-net`, where Purgatorium has a fixed address. The gateway's address there says which sandbox asks. If Purgatorium does not answer within 2 seconds, the connection is refused. While Purgatorium restarts, no sandbox opens a new connection, and no name is resolved.
- A gateway that is stopped lets nothing out: the sandbox has no other route.

## Block and monitor

| | Block | Monitor |
|---|---|---|
| What gets out | What the sandbox's list or the base list allows | Everything, but private addresses and the never list |
| A name that is not allowed | The lookup is refused (`could not resolve host`); nothing is asked outside | Resolved |
| What is listed | What was refused waits on the **Outgoing** tab | Where it talked to |
| New sandboxes | The default (the admin can change it) | |

A connection is judged in this order:

1. On the **never** list, or in the metadata range: refused, in monitor mode too.
2. A private address (`10/8`, `172.16/12`, `192.168/16`, `100.64/10`, link-local, loopback and the other reserved ranges) or one of the host's own: allowed only by an entry an admin made (the address, a range, or a name that resolves to it), or in monitor mode when an admin marked the sandbox **private addresses open**. Otherwise refused, in monitor mode too.
3. Monitor mode: passes, and is listed.
4. The address itself is allowed on that port: passes.
5. With a TLS name (SNI): passes when the name is allowed on that port and the address is one the name resolves to.
6. Without one: passes when a name the sandbox looked up for that address is allowed on that port.
7. Anything else is refused, and waits on the **Outgoing** tab.

An entry is a name (`api.example.com`), every name under a domain (`*.example.com`: not `example.com` itself), or an IPv4 address or range (`203.0.113.7`, `203.0.113.0/24`), with an optional port. Without a port it means 80 and 443; with one, exactly that port. A name in another letter case, with a trailing dot, or international (`bücher.example`) matches its entry.

A refusal is at once: nothing waits for a click. Once the address is allowed, the next try works. A change holds from the next connection on; a connection already open stays open when its entry is removed or runs out. Switching the mode restarts the gateway, which cuts open connections.

Purgatorium's own names (the web UI, the users' address, the registry, the Hub, and every sandbox's app, Docker and TCP addresses) always resolve, to the sandbox's own `socat`, which passes them to Traefik: the same checks apply as from outside (app access, Docker's client certificates).

## The admin's limits: Settings → Outgoing traffic

The admin's page **Outgoing traffic** holds:

- **The base list**: allowed for every sandbox in block mode. It ships with the npm and PyPI registries, the Debian, Ubuntu and Alpine package servers, GitHub (its downloads and SSH on port 22, and `ghcr.io`), `lscr.io`, and what Claude Code needs. An owner can turn it off for one sandbox. It never opens a private address.
- **The never list**: names, addresses and ranges nobody can allow, an admin included, in either mode. It always holds the metadata range, `SANDBOX_SUBNET_POOL`, `egress-net` and Purgatorium's own networks, whatever the list says. A name on it covers that name only, not the names under it: write `*.example.com` for those. A never name is refused at its lookup, and so is a name whose answer leads to a never name through its aliases (CNAME).
- **Mode for new sandboxes**: block.
- **Owners may use monitor mode**: on. Off, only an admin switches a sandbox to monitor; those already in it stay until an admin changes them. A copy or a restore as a new sandbox made by an owner then gets the mode for new sandboxes instead of monitor mode.
- **Waiting for an admin**: what was refused in any sandbox that only an admin can allow, newest first, with a mark in the menu. Under it **Refused**: those of them that an admin or the sandbox's owner refused by hand, with **Allow** and **Remove**.

Only an admin allows a private address, an address of the host's own, or a range that holds one; only an admin marks a sandbox **private addresses open** (in monitor mode only: switching to block ends it). An owner who allows a name still cannot reach a private address it resolves to; once the sandbox has seen the name resolve to one, its line says *needs an admin*, and an owner's entry for it is refused. An admin's entry for a name opens whatever private address the name resolves to, now or later, on that port: the admin's **Allow** on such a line says so before it is saved. What is on the never list nobody allows: take it off the list first.

A change to the never list holds from the next connection. When its addresses or ranges change, every running gateway of a sandbox in monitor mode is restarted with the new list (open connections are cut); block mode needs no restart.

**Firewall off.** For a sandbox that needs UDP, or ping beyond what an admin allows ([Ping](#ping-the-admin)), an admin can take it off its gateway: **Firewall off** on its **Outgoing** tab (`PATCH /sandboxes/:name/egress` with `{"gateway": false}`). Nothing it sends out is then filtered, and its tab says so. **Firewall on** brings it back, with the rules it had. Either way its containers are made anew: running programs stop, and a running sandbox starts again at once. On `gvisor`, make the networks inside it anew after **Firewall off** ([why](runtimes-templates.md#the-gvisor-runtime)). Not while it is locked, held or being created or deleted.

## Ping: the admin

Ping passes the firewall only where an admin allowed it, per sandbox: an entry `ping prog.hu` on its **Allowed here** list (to a name, `*.name`, or one public IPv4 address; no port), until removed or for 1 hour. It opens no connection, and a connection entry opens no ping. Only an admin adds or removes one; the owner sees it, *by an admin*. On the admin's tab a dropped ping line has **Allow ping**, which allows ping to the names the sandbox looked up for its address (to the address when there are none); **+ Add** has **Ping only**. Over the API: `{"host": "prog.hu", "ping": true}` in `POST /sandboxes/:name/egress/entries`, and the same body to `DELETE` it; anyone but an admin gets `403`.

- The gateway forwards an echo request (and lets its answers back) only to an address in its set `ping_ok`, out as itself, as its connections go: at most 50 a second (bursts of 100), at most 1500 bytes each; more, or larger, is dropped and listed as any other dropped ping. Purgatorium fills the set: an address entry's address; for a name, the public addresses the sandbox's own lookups of it give, each for an hour after the lookup (renewed by the next), so ping works as soon as the sandbox has looked the name up, and follows the name's addresses.
- **A ping entry for a name lets the sandbox look the name up in block mode**, its `A` records only (ping needs the address): any other question about it (`TXT`, `MX`...) gets an empty answer and is not asked further. A refused lookup of the name still waits on the tab, as its connections are not allowed. With `*.example.com` the sandbox may look up any name under it, and whoever runs that domain's name servers sees the questions: a sandbox can send data out in the names it asks about, as with any `*.name` entry. Allow ping to a wildcard only for a domain you trust.
- Never to a private address, the host's or one on the never list, whatever the entry: Purgatorium puts none in the set, and the gateway drops the private ranges itself. An address entry for one is refused. When the admin's settings are saved, every set is made anew from the never list.
- An entry that is removed or runs out takes its addresses out right after: the answer to the removal does not wait for the gateway. When the gateway cannot be told (Docker does not answer), ping to them may go on until it can: Purgatorium tries again within 20 seconds, then about once a minute, and its log says so. The set is empty at each start of the gateway: Purgatorium sees the new start within 20 seconds and fills it again.
- The gateway forwards nothing until its rules are in: forwarding is off when it starts (`net.ipv4.ip_forward` stays `0`), and it turns it on itself only for its two network devices once its rules are loaded.
- The answers to an allowed ping include the errors about it, so `traceroute -I` to an allowed address shows the routers on the way (their "time exceeded" comes back).
- What lookups give is bounded per sandbox: at most 64 addresses wait to be put in, at most 240 are put in a minute, the set holds at most 1000; more is left out (said once in Purgatorium's log) until there is room.
- The same in block and monitor mode.
- Everything else ICMP is dropped, and UDP other than DNS never passes: give a sandbox that needs it **Firewall off**.

## Allowing an address: the owner

The **Outgoing** tab of a sandbox's panel shows its mode (**Block | Monitor**), what waits, what is allowed, where it talked to in the last 30 days, with connections and bytes, and what the firewall dropped in the last 24 hours. The sandbox list shows a mark with the number of waiting addresses, and while the web UI is open a notice says when something new waits, with **Open its Outgoing tab**.

- **Where it talked to (30 days)**: one line per name or address and port, with its connections and bytes. A connection is listed when it connects, and its bytes are added every minute while it is open, so one that stays open for hours (Claude Code to `api.anthropic.com`) is there from the start.
- A waiting line has **Allow** (until removed), **1 hour**, and **Refuse**. Allowing a waiting name asks for the port: **443** unless you choose 80, both, or another; a line with a port opens exactly that port, unasked. If the program then uses another port, that shows as a line of its own. A name without a port is a refused name lookup, and says so: allowing it lets connections to that name out, on the port you choose, never ping.
- Some refused lookups do not wait, as there is nothing to allow: a name whose last part is never a public one (`db.shop_default`, `app.my-net`, `x.invalid`), which the sandbox's own Docker passes on while that container is not running, and `_http._tcp.` names, which `apt` asks before the real one. They are still refused, and in the audit log. Should such a name be a server of your own, add it with **+ Add**. Traffic between the containers in a sandbox never passes the gateway.
- **Dropped by the firewall (24 hours)**, after where it talked to: what the gateway dropped by its own rules, one line per destination, such as `ping → prog.hu (94.199.48.135) · 12× · 3 min ago` or `UDP port 9999 → 198.51.100.2`, with the names the sandbox itself looked up for the address. These do not pass the firewall, in either mode: an owner has no **Allow** there. An admin's tab has **Allow ping** on a ping line ([Ping](#ping-the-admin)), and points at **Firewall off** for a sandbox that needs UDP. Left out when nothing was dropped, or when the gateway could not be read (`dropped` in `GET /sandboxes/:name/egress`).
- **+ Add** allows an address, a range or a name by hand, until removed or for 1 hour; its port is 443 unless you choose another.
- **Remove** takes an entry away. An entry an admin made only an admin removes. Its address then waits again, marked *removed*, to be allowed again or taken off with **Refuse**; so does one whose hour is over, within 20 seconds. Neither counts in the sandbox list's mark until the sandbox tries it again. It does not wait while something else still allows it (another entry, the base list, monitor mode), and a ping entry never does.
- **Refuse** takes a line off the waiting list and puts it under **Refused**, until it is asked for again with a reason. It stays refused, is not counted in the sandbox list's mark, and makes no notice.
- **Refused**, under what waits (left out when there is none): when each was refused, and how often and when the sandbox tried it since. **Allow** and **1 hour** as on a waiting line (one only an admin can allow says *needs an admin*; a folded one has neither). **Remove** forgets the refusal and opens nothing: the next time the sandbox tries it, it waits again. Allowing an address takes it off this list. In monitor mode a refusal holds nothing back: those addresses get out, but private ones.
- A line only an admin can allow says *needs an admin*, and has **Ask**: it then waits in the admin's list.
- In monitor mode, **Make these the allow list** shows the places the sandbox talked to, allows each on its port and switches to block mode. What was refused by hand is left out, and stays refused.

Changing anything needs a browser session: the owner's or an admin's, signed in. No token can, `ADMIN_TOKEN` included, and no MCP tool, so an agent cannot allow itself an address. An owner without the web UI uses a page of their own, `https://<USER_HOST>/sandboxes/<name>/egress-page` (`egress_page` in `GET /sandboxes/:name`), signed in in the browser.

## Asking for an address: the agent

A refused connection fails at once, with "could not resolve host" or a closed connection. Inside the sandbox, `http://egress.p9m` answers without a login, for that sandbox only: what was refused lately (the last 50), and how to ask. `POST http://egress.p9m/requests` with `{"host": "registry.example.org", "port": 443, "reason": "npm install"}` asks; the port is optional (80 and 443). From outside, the same over the API and MCP: `get_sandbox_egress` (`GET /sandboxes/:name/egress`) and `request_sandbox_egress` (`POST /sandboxes/:name/egress/requests`).

Asking opens nothing: the request waits on the **Outgoing** tab, with its reason, for the owner (or, for what only an admin can allow, an admin). A sandbox can have at most 20 requests waiting; more get `429` until some are answered. The reason is shown as plain text, cut at 200 characters. The [agent guide](agent-guide.md#when-an-outgoing-connection-fails) tells agents to look there, ask once, and tell the user.

## What is kept, and what is recorded

- `egress.json` in the sandbox's folder: its mode, its entries, who made each and when. It goes into backups, archives and copies. A copy, or a restore as a new sandbox, leaves out what an admin gave: the admin's entries, **private addresses open** and **Firewall off**; and monitor mode, when its new owner is not an admin and **Owners may use monitor mode** is off (it gets the mode for new sandboxes). A file that cannot be read closes that sandbox: block mode, nothing allowed, until it is written again.
- `data/egress/<sandbox>.json`: per name and port, the first and last time, connections and bytes; at most 1000 places, for 30 days. No single connections, no URLs. The waiting list holds at most 200 lines; when more than 20 names under one domain wait, they fold into one line (`*.example.com`), so a program cannot flood it. The refused list holds at most 200 lines as well, and only a person's **Refuse** adds one; past that, the one neither refused nor tried for the longest is forgotten, and waits again if it is tried.
- `data/egress.json`: the admin's settings.
- The [audit log](audit-log.md): `egress.allow`, `egress.remove` (a ping entry as `ping prog.hu`), `egress.refuse`, `egress.unrefuse`, `egress.mode`, `egress.gateway`, `egress.request` (a new request only, at most 50 a day per sandbox), `egress.settings`, and `egress.blocked` (the first refusal of a place a day, at most 50 a day per sandbox).

**A damaged settings file.** While `data/egress.json` cannot be read, the settings read last stay in force, and the sandboxes' rules cannot be changed (allowing, removing, refusing, the mode and asking answer `503`) until an admin saves the settings again, which repairs the file. Only an admin's browser session is told what is wrong with the file; an owner, a token and an agent in the sandbox get a plain text that names no file. **Firewall off** and **Firewall on** still work meanwhile. If Purgatorium starts with a damaged file, there are no settings read before: every connection of every sandbox is refused until an admin saves them. A file that is missing after it was read counts as damaged; but if Purgatorium restarts with the file deleted, that is a fresh install, with the default settings.

## Settings

| Variable | Default | Description |
|---|---|---|
| `EGRESS_FIREWALL` | `on` | `off`: no sandbox gets a gateway. New ones are made without; at the next start those that have one are put back without it (their rules are kept). The way back for the whole feature |
| `EGRESS_NET` | `10.214` | The first two numbers of `egress-net`'s `/16`; Purgatorium takes `.0.2`, `p9m-keys` `.0.3`, the gateways `.1.0` and up. Not `192.168`. It must not overlap a network the host reaches (`check-host.sh` checks). Set it before Purgatorium's first start of 0.23.0; changing it later is not supported (every gateway's address is fixed in its sandbox's compose file). Purgatorium warns at start when a gateway's address is outside it |
| `HOST_ADDRESSES` | (empty) | The host's own IPv4 addresses or ranges, comma-separated: only an admin lets a sandbox reach them. **Purgatorium learns the host's addresses only from this setting**: it cannot list them from its container, and does not look up `HOST_DOMAIN`. `setup.sh` fills it in from the host's interfaces when it is empty (a public address only when an interface has it: behind NAT, add it yourself); `check-host.sh` warns when it is missing or no longer matches the host, and Purgatorium warns at each start while the firewall is on and it is empty |

`check-host.sh` checks that the host can make the sandboxes' `macvlan` networks. With a `docker-compose.yml` that has no `egress-net`, Purgatorium works as before, without the firewall, and says so in its log at each start.

At its start Purgatorium asks Docker about its own container, to learn its address on `egress-net` (each try waits at most 5 seconds; it tries 4 times). The firewall is then off, pending (starting, or wanted but not ready) or on:

- **Off**: `EGRESS_FIREWALL=off`, no `egress-net`, or Purgatorium not in a container (Docker says it has no such container). New sandboxes are made without a gateway.
- **Starting**: until Docker has answered. A sandbox made meanwhile waits for the answer (at most 40 seconds), then is made with its gateway, or refused with `503`.
- **Wanted but not ready**: Docker did not answer at all. The firewall is not taken as off: no sandbox is made (`503`), and **Firewall off** and **Firewall on** answer `503`, until Purgatorium is restarted once Docker answers. Its log says why.
- **On**: everything above.

## Limits

- **Connections**: at most 10000 open at once through one gateway. Purgatorium follows at most 10000 open connections a sandbox, 100000 in all, for their bytes every minute; one over that is listed when it closes. One not heard of for 2.5 minutes (its gateway gone) is no longer followed.
- **DNS**: a question of at most 512 bytes; Purgatorium waits 2 seconds for its own resolver. At most 1000 answers in progress, 50 of them for one gateway. Over TCP: 256 connections, 8 per gateway, closed after 10 seconds idle or 60 seconds in all. `AAAA` and `HTTPS` questions get an empty answer (the sandbox has no IPv6, and `HTTPS` records would hide the name from the check). Names without a dot are refused, and so are reverse lookups of private addresses. A name whose answer points into the never list's ranges (Purgatorium's own networks, the sandboxes', `egress-net`, the metadata range) gets the same answer as a name that does not exist, so a sandbox cannot learn which names resolve there.
- **The inside page**: 256 connections, 4 per gateway; a body of at most 4 KB.
- **Ping**: at most 1000 addresses in a gateway's set; a name's addresses at most 16 from one lookup, each for an hour; at most 240 put in a minute; 50 pings a second (bursts of 100), 1500 bytes each.
- **Dropped by the firewall**: at most 100 destinations a sandbox, each for 24 hours after its last packet, since its gateway's last start; when full, a new one is not noted (its packets are dropped all the same) until an old one goes.
- **The API**: a sandbox's route takes a body of at most 64 KB, at most 200 entries at once, 500 in a sandbox; a reason of at most 1000 characters. The settings: a body of at most 1 MB, at most 1000 entries in each list.

## What applies when

- Purgatorium writes each gateway's configuration from the sandbox's rules before every start and wake it makes, and at each of its own starts. The configuration holds the mode (and, in monitor mode, the ranges that wait for the decision); what is allowed is read by Purgatorium at every connection. A gateway started some other way (Sablier's own start of the group, Docker's restart policy, a start by hand) runs the configuration from the last time Purgatorium wrote it, so it follows the rules but may keep an earlier mode's way of connecting; a change of mode through Purgatorium writes it again and restarts the gateway.
- **In block mode a server that speaks first is heard only after the client's first bytes**: the gateway connects only once it has decided, and it decides on the client's first bytes. A protocol where the server speaks first (MySQL, SMTP, FTP) hangs, even when allowed. SSH, PostgreSQL, Redis and HTTP speak first from the client and work. Such a sandbox needs monitor mode.
- In monitor mode the gateway connects at once, so a server's greeting comes through before the decision. Where the decision could still be a refusal (private addresses and the host's own, unless private addresses are open; the never list's ranges; the metadata range), it waits for the decision as in block mode. Those ranges are addresses only: a connection whose TLS name is on the never list is refused only after the gateway has opened its TCP connection to the server.
- What the gateway drops by its own rules (ping and other protocols, UDP other than DNS, its own addresses) never reaches Purgatorium's check, in monitor mode too: it is not listed as refused, nor as a place the sandbox talked to. Ping, other protocols and UDP other than DNS are listed under **Dropped by the firewall** (24 hours, since the gateway's last start); what goes to the gateway's own addresses on `egress-net` or loopback, or comes with another source than the sandbox's, is dropped without a note.
- UDP other than DNS does not pass; ping only to what an admin allowed ping to. Give a sandbox that needs more **Firewall off**.
- IPv6 is off on the sandbox's network.

## Load

Measured on a GitHub runner (4 CPUs, 16 GB, `sysbox`, the `starter` template), 20 sandboxes, the same ones first with their gateways (block mode) and then with **Firewall off**: `tests/egress-load.sh`, run by the Sysbox workflow with `only: egress-load.sh`. A server of your own will give other numbers; the difference between the columns is what the gateway costs.

| | Without the gateway | With the gateway |
|---|---|---|
| Memory per sandbox | 91 MiB | 114 MiB (the gateway itself 15 MiB) |
| Time of a wake (median, max of 5) | 4.3 s, 4.5 s | 4.5 s, 4.6 s |
| Purgatorium's CPU, 20 sandboxes, 20 new connections a second each (% of one CPU) | 1.2% average, 6.6% peak | 23.5% average, 47.4% peak |
| A new connection, connect to first answer (p50, p95) | 0.6 ms, 0.7 ms | 2.5 ms, 2.9 ms |

All 400 connections a second were answered in both columns. At rest Purgatorium used 3.1% of one CPU with the gateways and 0.3% without. If the firewall weighs too much on a host, `EGRESS_FIREWALL=off` in `.env` and a restart put every sandbox back without its gateway (each is made anew once, as at the upgrade; its files, volumes and rules are kept).
