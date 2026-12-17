# Sleep and wake

A sandbox is **running**, **asleep** (containers stopped, data intact), in **deep sleep** (containers and network removed, data intact) or **archived** (after an explicit delete). There is no fixed-time expiry: a sandbox only sleeps when nobody uses it, and only a person deleting it removes it.

Handled entirely by [Sablier](https://github.com/sablierapp/sablier). The sandbox's outer containers (DinD, frps, socat) form one Sablier group and its Traefik router carries the Sablier middleware. After `idle_timeout` without HTTP traffic the group is stopped — which stops everything inside the sandbox too. The sandbox's router exists only while it runs, so the next request reaches Purgatorium's catch-all `/wake`, which wakes it within the owner's limits (see [Web UI and sign-in](https://csakaszamok.github.io/p9m/0.22/web-ui/index.md)) and shows a waiting page until the router is back; the socat healthcheck only passes once the FRP tunnel is online (an app's HTTP proxy, or for a stack that publishes no port, frpc's readiness marker for 15 seconds). Sablier still measures the idle time and puts the sandbox to sleep. **Reset** next to *Sleeps in* in the panel (`POST /sandboxes/:name/keep-awake`) starts the countdown over, as a visit would; it does not wake a sleeping sandbox.

> **Apps must set a restart policy to come back after sleep.** When the sandbox wakes, its inner Docker daemon only restarts containers with `restart: unless-stopped` or `restart: always`. Without one, the app stays stopped and has to be started by hand (`docker start`, or from Portainer):
>
> ```
> services:
>   web:
>     image: my-app
>     restart: unless-stopped
>   db:
>     image: postgres:16
>     restart: unless-stopped
> ```

HTTP traffic through Traefik counts as activity, and so does traffic on a Docker connection (`DOCKER_HOST=tcp://<raw>-docker.<domain>:443`): Purgatorium renews the session once a minute while bytes go through it. SSH into the sandbox (`<name>-shell-tcp.<domain>`) counts the same way, from the moment it connects, and wakes a sleeping one. An SSH client that sends keep-alives (`ServerAliveInterval`) keeps the sandbox awake for as long as it stays connected; a session with nothing going through it does not. A Docker connection that is only open does not count, and a Docker connection never wakes a sleeping sandbox: Docker Desktop keeps every context connected for its Builds view and reconnects at once, so it would wake the sandbox each time it fell asleep. Wake it first (**Wake**, `POST /sandboxes/:name/start`, or open one of its apps); until then `docker` cannot connect. Sablier persists its sessions (`--storage.file`), so restarting Sablier does not put running sandboxes to sleep. A sandbox started without Purgatorium (Docker restarting it, `docker compose start` by hand, or Purgatorium restarted while it was starting one) has no session at first; Purgatorium notices within two minutes and opens one, so it still sleeps after its `idle_timeout`. After a host reboot, sandboxes that were asleep stay asleep.

## What keeps waking my sandbox?

Nearly every wake is in the [audit log](https://csakaszamok.github.io/p9m/0.22/audit-log/index.md) (Settings, **Audit log**; a sandbox's owner reads theirs with a personal token, `GET /sandboxes/:name/audit`). Filter on the sandbox and on these actions:

- `action=sandbox.wake`: a web request to one of its addresses (`by: web`, with the host asked for, the browser's user agent and, for an app that is not public, the signed-in visitor), an SSH or TCP connection (`by: ssh` or `tcp`, with the name asked for), or Purgatorium starting a sandbox that never sleeps (`by: session watch`);
- `action=sandbox.claude_code.start`: the Claude desktop app, before each connection (`woke: true` when that one woke it);
- `action=sandbox.start` (and `sandbox.restart`): **Wake** in the panel, the API or an agent over MCP;
- `action=terminal.open`: a browser terminal opened into it;
- `action=sandbox.export`: a zip or `p9m.env` with a Portainer token (making the token wakes it);
- `action=backup.`: a backup or a restore, which starts it again when it is done (`backup.taken`, `backup.restore.finished`).

One wake is not recorded: for a moment after a sandbox is put to sleep Traefik still has its router, and a request in that moment makes Sablier start it again by itself, without a `sandbox.wake`.

A browser tab left open on one of its apps (Portainer, say) is the usual cause: its requests wake the sandbox each time it falls asleep, and each wake is one `sandbox.wake` with the same user agent. A Docker connection never wakes a sandbox (see above).

If it must not wake at all, whoever asks, [lock it](#locking-a-sandbox): the visits it then refuses are `sandbox.wake` events with the outcome `denied`.

## Locking a sandbox

A locked sandbox stays asleep once it sleeps, until it is unlocked. The admin locks it with **Lock…** in its panel, and so does its owner where they [may use the web UI](https://csakaszamok.github.io/p9m/0.22/web-ui/#the-console-for-users); otherwise its owner does on a page of their own, `https://sbx.<domain>/sandboxes/<name>/lock-page` (`USER_HOST`), signed in in the browser (`GET /sandboxes/:name` gives the link as `lock_page`, so an agent can hand it over). Locking and unlocking need a browser session: no token can do either, not even `ADMIN_TOKEN`, so an agent cannot lift a lock. What an admin locked, only an admin unlocks; the owner reads *Locked by an admin*, without a name (the sandbox's audit log, which its owner can read, does name who locked it, as for everything an admin does).

|                                                                                     | While it runs                                | Once it sleeps                                                                         |
| ----------------------------------------------------------------------------------- | -------------------------------------------- | -------------------------------------------------------------------------------------- |
| Visits, SSH, TCP                                                                    | work as ever                                 | refused: a visitor reads *This sandbox is locked* (status 423), a connection is closed |
| **Sleep**, idle sleep, deep sleep                                                   | as ever                                      | it goes into deep sleep at once (its containers are removed, its data stays)           |
| **Restart**, changing its settings                                                  | as ever                                      | a restart is refused; settings are changed, and it stays asleep                        |
| **Wake**, the API, MCP, a terminal, the Claude desktop app                          | as ever                                      | refused: 423 with `reason: "locked"`                                                   |
| A backup                                                                            | stops it and starts it again, as ever        | is made; it stays asleep                                                               |
| A [copy](https://csakaszamok.github.io/p9m/0.22/copy-sandbox/index.md) by the admin | refused: it needs a stop, so unlock it first | is made; it stays asleep                                                               |
| **Archive…**                                                                        | as ever                                      | as ever                                                                                |

Locking does not put a running sandbox to sleep: choose **Sleep** too for that. Unlocking does not start it; the first wake afterwards makes its containers anew, which can take up to a minute. Purgatorium looks every five seconds: a sandbox that fell asleep by itself is locked in within about ten seconds, and one that something then starts past Purgatorium (Sablier) is taken down again and recorded as `sandbox.lock.enforced`. After an *idle* sleep those first seconds are open: a request that reaches Sablier in them starts it as before, and it runs until it next falls asleep. **Sleep** and **Deep sleep** lock it in at once. The lock is a file in the sandbox's directory (`lock.json`); it is not in the archive, in backups or in a copy. A `lock.json` that cannot be read counts as an admin's lock.

## Cleaning when a sandbox falls asleep

Unused data piles up in a sandbox's inner Docker, and a sleeping sandbox keeps all of it, so the sandbox cleans up as it stops, while its inner Docker still knows every container: `docker image prune -f` removes the *dangling* images (the ones that lost their tag, typically the earlier build of an image you rebuilt) that no container uses, and `docker builder prune -af` removes the whole build cache (the next build is slower). Images with a tag, containers (running or stopped, with their own files) and volumes are never touched, and neither is an image a container still uses. It happens at every stop, whether Sablier stopped an idle sandbox or you put it into deep sleep from the panel.

After the cleaning the inner Docker stops its containers, each with its own stop timeout: Docker's 10 seconds, or what your compose file asks for with `stop_grace_period` (a database that needs longer to write its data out). It gets up to 60 seconds for all of them; a container that needs more is cut short.

To make room for both, the sandbox container gets 3 minutes to stop (4 minutes under `qemu`). Most stops take a few seconds; one with a lot to clean can take up to 90 seconds longer. The container's log has one line about it, which the panel's **Details** tab shows as *Last cleaned when it stopped*, and `GET /sandboxes/:name` as `last_prune` (`at` and `line`; `null` before the first stop). The line stays through deep sleep. Below it, *Freed by cleaning in total* adds up what every stop freed (`prune_total`: `bytes` and `since`, the first stop counted; `null` when no cleaning ran), as one stop with nothing to clean says `0B` whatever the earlier ones freed. Counting starts with Purgatorium 0.22.6; an older sandbox starts from its last line:

```
[p9m-prune] freed 1.2GB (images 300MB, build cache 900MB)
```

It can also say `off`, `skipped: <reason>` or `failed: <reason>`; a failed cleaning never stops the sandbox from stopping. `SLEEP_PRUNE=off` in `.env` ([Configuration](https://csakaszamok.github.io/p9m/0.22/configuration/index.md)) switches the cleaning off for the sandboxes of that server. A change of it reaches the existing sandboxes when Purgatorium next starts (`docker compose up -d` after editing `.env`): the compose file of each one gets the new value; an asleep sandbox's container is recreated, still asleep (it is not started), and one in deep sleep takes it with the file. A sandbox running then keeps the old value until it next sleeps and wakes: the stop before that wake still cleans (or not) as before, and the wake recreates its container with the new value (its data stays). New sandboxes take the value they are made with. Under `qemu` the freed space returns to the host: the inner Docker's disk image is sparse, and the guest trims it (`fstrim`) as it stops. A sandbox made before this existed moves to the new image, and is recreated once, when Purgatorium starts (see [Upgrading](https://csakaszamok.github.io/p9m/0.22/upgrading/#to-the-sleep-cleaning)). A sandbox brought back on a new server from its backups (`restore-backups`, [Backups](https://csakaszamok.github.io/p9m/0.22/backups/index.md)) is made anew there, so it has that server's image, stop time and `SLEEP_PRUNE` from the start: its backed-up compose file is read only for its host mounts.

The sandbox list (`GET /sandboxes` adds `stops_at`, `deep_sleep_at` and `deep_sleep_after` to each row) and the details panel show **Sleeps in** (time until Sablier stops a running sandbox; every request resets it — read from Sablier's `/metrics`, which Purgatorium reaches on `sablier-net`) and **Deep sleep in** (time until an asleep sandbox is taken down, whether Docker says it is exited or, made anew while asleep by an upgrade, created).

Both times can be changed after creation — **Change…** next to *Sleep* on the panel's **Details** tab, or `PATCH /sandboxes/<name>` with `{"idle_timeout": "45m", "deep_sleep_after": "14d"}` (either field; same formats as at creation; owner or admin). The values are written into the sandbox's `docker-compose.yml`. A new `idle_timeout` recreates only the socat container, which carries the Sablier middleware labels: a running sandbox's apps are unreachable for a few seconds, an asleep one stays asleep, and the DinD container and its inner stack are not touched; it applies from the next request's Sablier session. A new `deep_sleep_after` applies immediately — Purgatorium reads it from the compose file.

`idle_timeout` takes seconds, minutes, hours or days (`30s`, `30m`, `2h`, `1d`); days are kept as hours (`1d` becomes `24h`), because Sablier's durations have no days. `deep_sleep_after` takes `m`, `h` or `d`. The server can set a ceiling for users' sandboxes: `SANDBOX_MAX_IDLE_TIMEOUT` and `SANDBOX_MAX_DEEP_SLEEP_AFTER` ([Configuration](https://csakaszamok.github.io/p9m/0.22/configuration/index.md)); a value above it, or never, is refused (*at most 2h on this server*). `0` or `off` means never, for both — at creation and when changing them. `deep_sleep_after: off` never takes the sandbox down. Sablier has no "never", so `idle_timeout: off` is written as a 10-year session (`87600h`): the sandbox keeps running, and if it is put to sleep by hand (**Sleep**, `POST /sandboxes/:name/stop`) it stays asleep until it is woken (the next request through its address, or **Wake**). Stopped any other way (Docker, a host restart, an upgrade that made its container anew without starting it), Purgatorium starts it again within about two minutes, within its owner's limits, and the server log says so: an address routed to it past Sablier (a domain of its own, written by hand in `dynamic/`) would otherwise answer 502, as nothing there wakes it. A Sleep leaves `slept-by-hand.json` in the sandbox's directory; any start removes it. The panel and the list show "never" for either.
