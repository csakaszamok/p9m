# Upgrading

To a new version, in the install directory:

```
curl -fsSLO https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml
docker compose pull && docker compose up -d
```

If `.env` sets `P9M_VERSION`, change or remove it. Each release's notes are in the [changelog](https://github.com/csakaszamok/p9m/blob/main/CHANGELOG.md).

## To the Docker filter: Traefik and Sablier without the Docker socket

Until now Traefik and Sablier mounted the host's Docker socket, which is root on the host; Traefik is the container that faces the internet. The release that adds `docker-filter` takes it from both: they reach Docker through that new container, which lets each make only the few calls it needs and passes on no secrets (see [Security](https://csakaszamok.github.io/p9m/0.21/security/index.md)).

**The new `docker-compose.yml` is needed**: download it as above, then `docker compose pull && docker compose up -d`. If `.env` sets `P9M_VERSION`, it must name that release or a later one (or `0.21`, `latest`) before you use the new file: an older image has no filter in it, `docker-filter` would not start, and Traefik and Sablier wait for it. Nothing changes in `.env`, and no sandbox is recreated; Traefik and Sablier are recreated once (apps are unreachable for a few seconds).

With the old file everything works as before, without the protection: Purgatorium warns in its log at each start, and `check-host.sh` lists it.

## To the sleep cleaning

The release that adds [cleaning a sandbox's inner Docker when it falls asleep](https://csakaszamok.github.io/p9m/0.21/sleep-wake/#cleaning-when-a-sandbox-falls-asleep) moves every sandbox to foxglove 0.13.2 when Purgatorium starts, which **recreates each sandbox once** (its data stays; a running one's apps are down for a few seconds). A stop can then take up to 90 seconds longer while the inner Docker cleans itself. `SLEEP_PRUNE=off` in `.env` keeps the old behaviour (no cleaning), though the longer time to stop stays. Set it before that start and every sandbox is recreated with it. Changed later, it reaches the sandboxes at Purgatorium's next start: asleep ones are recreated without being started, ones in deep sleep take it with their compose file, and a running one takes it at its next wake, so the stop before that wake still cleans (or not) as before. A server restore from backups (`restore-backups`) makes each sandbox anew, with the current image, stop time and setting.

## To 0.21.10: a private registry

Until now anyone who reached `registry.<domain>` could pull, without a login, a sandbox's image that passed the secret scan. Now pulling needs a login, **but `.env` usually still says otherwise**: earlier versions wrote `REGISTRY_PUBLIC_PULL=true` into it. Set it to `false`, download the new `docker-compose.yml`, and run `docker compose up -d`. While it is on, Purgatorium warns at each start.

Machines that pulled without a login then need `docker login registry.<domain>`, with a Purgatorium token as the password. To keep it open, leave `REGISTRY_PUBLIC_PULL=true`.

## To 0.14.0: the secure defaults

Purgatorium 0.14.0 no longer starts with open defaults. Before `docker compose up -d`, check `.env`:

- **`ADMIN_TOKEN`** must be set: `docker compose` refuses to start without it (the compose file had `abc123` as a fallback). `./setup.sh` fills in a random one; scripts and agents using the old token need the new one.
- **The API port `8081` listens on the host only.** If something on another machine called `http://<server>:8081` (a script, or docker clients getting registry tokens while `PUBLIC_URL` is empty), point it at `PUBLIC_URL` instead, or set `P9M_API_BIND=0.0.0.0` on a trusted network.
- **With OIDC on, set `OIDC_ALLOWED_DOMAINS` or `OIDC_ALLOWED_EMAILS`**, or Purgatorium refuses to start (`docker compose logs p9m` says why). To keep letting anyone with an account at the provider in, set `OIDC_ALLOW_ANYONE=true`.

`./check-host.sh`, run in the install directory, lists what is still open.

## From Purgatory (p7y)

There is no upgrade from Purgatory (p7y), the project's former name: [install](https://csakaszamok.github.io/p9m/0.21/install/index.md) Purgatorium afresh, in a new directory called `p9m`. Nothing is carried over: sandboxes, archives, users, tokens and settings start empty, and `P7Y_*` settings and `p7y.*` labels are not read.
