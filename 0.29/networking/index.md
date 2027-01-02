# Isolation and TCP addresses

## Isolation between sandboxes

An app in one sandbox must not reach another sandbox's apps. Today:

- inner containers' private addresses are only reachable inside their own sandbox;
- Sablier's API is on its own network (`sablier-net`) shared only with Traefik;
- a sandbox container is on its own network only, with its frps, its socat and its egress gateway, so no other sandbox reaches it or its ports directly. Everything into it goes through its frp tunnel: its web addresses, its TLS TCP addresses, SSH and Docker access (frpc connects out of the sandbox to its frps, which is on `traefik-net` under the sandbox's name);
- a port an inner container *publishes* on all interfaces (`9000:9000`) gets a link (its tunnel), and a TLS TCP address if its app is public or asks for one (`p9m.tcp: "true"`, below); a port published on `127.0.0.1` (`127.0.0.1:9000:9000`) is private to the sandbox: no link, no TCP address. A link whose app does not answer is marked ⚠ in the panel — usually the app listens on 127.0.0.1 inside its container; make it listen on 0.0.0.0.

What a sandbox sends **out** goes through its egress gateway, which lets out only what its rules allow: see [Outgoing traffic](https://csakaszamok.github.io/p9m/0.29/egress/index.md).

The Purgatorium API itself requires authentication (see [Web UI and sign-in](https://csakaszamok.github.io/p9m/0.29/web-ui/index.md)). What a sandbox needs of Purgatorium's services it reaches through its own socat, under their usual names: the Docker Hub cache (`registry-cache:5000`, dockerd's mirror), the ghcr.io cache (`registry-cache:5001`: Purgatorium's own images, such as the claude container `/p9m:teleport` starts, pulled by that name), the registry and the UI (through Traefik). frps's own ports are high (65000 for frpc, 65080 for the web addresses, 65075 for its API, which has a per-sandbox password kept in `frps.toml`), because frps also listens on every port the sandbox publishes, and on 22 and 2376.

Who may open an app's **web address** can be limited per app with `p9m.access` ([App access](https://csakaszamok.github.io/p9m/0.29/app-access/index.md)). A TCP address passes no sign-in, so an app that is not public has none, unless its container asks for one with `p9m.tcp: "true"` (below).

## App web addresses

Each TCP port an inner container publishes on all interfaces gets a web address, `<sandbox>-<project>-<container>-port<host port>.<domain>` (`shop-inner-web-port8080.<domain>`). A label on the container gives it a short one instead:

| Label                                                      | What it does                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `p9m.subdomain: web`                                       | The app's address becomes `<sandbox>-web.<domain>`. No other label does (`frpc.subdomain` and the labels of versions before 0.12.0 are ignored). `shell` gets no TCP address: that name is the sandbox's own SSH ([Shell and logs](https://csakaszamok.github.io/p9m/0.29/shell-and-logs/index.md)). |
| `p9m.access`                                               | Who may open the address ([App access](https://csakaszamok.github.io/p9m/0.29/app-access/index.md)).                                                                                                                                                                                                 |
| `p9m.connect.user`                                         | The login the **Connect…** recipes use (below).                                                                                                                                                                                                                                                      |
| `p9m.publish`, `p9m.title`, `p9m.description`, `p9m.image` | Lists the app on the [Hub](https://csakaszamok.github.io/p9m/0.29/hub/index.md).                                                                                                                                                                                                                     |

```
services:
  web:
    build: .
    ports: ["8080:8080"]
    labels:
      p9m.subdomain: web
```

A container with `p9m.subdomain` that publishes several ports has one web address for all of them; each port's TCP address (below) gets `-port<N>` too.

## Declared ports (VM sandboxes)

A sandbox of the **VM (no Docker)** runtime (`sysbox-vm`, [Runtimes](https://csakaszamok.github.io/p9m/0.29/runtimes-templates/index.md)) has no containers to read labels from. Its owner lists the ports that get addresses instead: on the **App ports** tab (**Ports**), with `PUT /sandboxes/<name>/ports` ([API](https://csakaszamok.github.io/p9m/0.29/api/index.md)), or with the MCP tool `set_ports`.

| Field             | What it does                                                                                                                                                                                                     |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `port`            | The port the app listens on in the machine (1 to 64999; not 22, the machine's SSH, which has its own address, nor 7400, its tunnel client's own).                                                                |
| `name`            | The address: `<sandbox>-<name>.<domain>`. A DNS label, as `p9m.subdomain`; not `shell`, `docker`, `p9m-wake` or `claude-code`, and not ending in `-tcp` or `-docker`.                                            |
| `type`            | `http`, or `tcp` for a TCP address too, `<sandbox>-<name>-tcp.<domain>` (as `p9m.tcp: "true"`). A TCP address is reachable without signing in.                                                                   |
| `access`, `allow` | Who may open the web address, as `p9m.access` and `p9m.allow` ([App access](https://csakaszamok.github.io/p9m/0.29/app-access/index.md)). A `public` port gets a TCP address too, as a public labelled app does. |

A running machine takes a new list at once; an asleep one at its next start (saving does not wake it). Who may open each app applies at once in both cases: lowering `access` closes the address within seconds. The list is kept in the sandbox's folder: backups, a restore on another server or as a new sandbox, and a copy bring it back with the disk. A port that a later Purgatorium no longer accepts is left out on its own; the others stay. A port nothing listens on gives the usual *the app is not answering* page. The admin's [names without the prefix](#names-without-the-sandbox-prefix) cover a port by its `name`, as they cover a `p9m.subdomain`.

## Names without the sandbox prefix

Every app address starts with its sandbox's name (`shop-web.example.com`). For an address to give customers, the **admin** can grant a sandbox extra names without the prefix, on its panel's **Details** tab (**App names**) or with `PUT /sandboxes/:name/app-names`. Two kinds:

- **A name:** `shop`.
- **A pattern:** `shop-*`, which covers `shop-api`, `shop-admin` and the like, all within one label.

An app answers at a granted name when its `p9m.subdomain` label is one the sandbox holds:

```
labels:
  p9m.subdomain: shop        # with "shop" granted: https://shop.example.com, and still https://<sandbox>-shop.example.com
```

- **Both addresses work:** the prefixed one always stays. The app keeps its own [access level](https://csakaszamok.github.io/p9m/0.29/app-access/index.md), sign-in, sleep and wake on either address, and the browser, its cookie and an installed app stay on the short name.
- **Who decides:** the owner sees the names on the **Details** tab and in the API (`app_names`), but only the admin grants them. A sandbox token cannot either.
- **What may not be granted:**
- Purgatorium's own names (the UI, the users' address, the Hub, the registry, `invite`, and `p9m`, `hub`, `sbx`, `www`, `api`, `admin`, `login`, `auth`, `mail`, `registry`, `traefik`, `portainer`);
- names ending in `-tcp` or `-docker`;
- anything that overlaps another sandbox's addresses or names.

This is strict: `shop-*` cannot be granted while a sandbox `shop` or `shop-…` exists, and once granted, no such sandbox can be created (nor suggested). A name that comes to clash later (a host setting changed) stops answering, and the **Details** tab says why.

- **What the app sees:** `Host` is the prefixed address and `X-Forwarded-Host` the short one. An app that builds absolute links from `Host` links to the long address; relative links stay on the short one.
- **A granted name no app uses yet:** asleep, it wakes the sandbox (after the access check); awake, it answers 404.
- **No TCP addresses:** granted names are web addresses only.
- **The Hub:** **Open** goes to the short name.

## A separate domain for the apps

By default the apps are under `HOST_DOMAIN`, beside the UI. A server whose sandboxes run apps of people you do not fully trust should put them under a domain of their own, as GitHub Pages (`github.io`) and Vercel (`vercel.app`) do: set `APPS_DOMAIN=example.app` beside `HOST_DOMAIN=example.dev`.

- **What moves:** every sandbox address, `<sandbox>-<…>.example.app`: the apps, the TCP and SSH addresses, Docker access. The UI, the registry and the Hub stay under `example.dev`.
- **Why:** a phishing app reported to a blocklist (Google Safe Browsing, a company proxy) takes its domain with it; under its own domain, the UI and its sign-in stay reachable. To the browser, an app is then another site: it cannot set cookies for the UI's domain, nor send it same-site requests.
- **What it needs:** a wildcard DNS record `*.example.app` pointing to the server, and the certificate covering `*.example.app` as well as `*.example.dev` ([HTTPS](https://csakaszamok.github.io/p9m/0.29/https/index.md): one certificate with both names).
- **The sandboxes made before:** at the next start (`docker compose up -d`) Purgatorium moves them to the new domain, restarting those that run. Their old web addresses redirect to the new ones (308). A TCP, SSH or Docker client has to use the new address; Docker access needs its certificates made again (**Docker access…** says so).
- **The Public Suffix List:** with the apps domain on the [Public Suffix List](https://publicsuffix.org/) (its private section; you request it), browsers and blocklists treat each app's address as a site of its own, so one bad app does not take the others with it. Purgatorium needs nothing for it: its app cookies are each app's own.

## TLS TCP addresses

A port an inner container publishes on all interfaces (`"5432:5432"`) can also get a TCP address, its HTTP name plus `-tcp`, on port 443, TLS only: `shop-inner-db-port5432-tcp.<domain>:443`. Ports published on `127.0.0.1` stay private: no TCP address and no link.

Raw TCP passes no sign-in: anyone who knows the address reaches the service, and only its own password protects it. So a container gets TCP addresses only when its app is `public` ([App access](https://csakaszamok.github.io/p9m/0.29/app-access/index.md)), or when it asks with the label `p9m.tcp: "true"`: a database, Redis or an SSH server, each with a password of its own. A web app that is `owner` or `domain` (the default) has its protected web address only. (Before 0.18.11 every published port had one, and an `owner` app answered anyone at its TCP address.)

`p9m.tcp` opens the container to anyone who can reach the address

A TCP address passes no sign-in, and the label overrides `p9m.access`: an `owner` container with `p9m.tcp: "true"` answers anyone at its TCP address. Only its own password protects it. Use the label only for a service with a login of its own (a database, Redis, an SSH server), with a strong password. Never put it on a web app: it would bypass the sign-in in front of it.

```
services:
  db:
    image: postgres:16-alpine
    environment:
      POSTGRES_PASSWORD: ${DB_PASSWORD}
    ports: ["5432:5432"]
    labels:
      p9m.subdomain: db
      p9m.tcp: "true"
```

- Postgres: `psql "host=shop-inner-db-port5432-tcp.<domain> port=443 sslmode=require …"`
- Any client that speaks TLS (Redis `--tls`, MQTTS): connect with that name as SNI.
- SSH through TLS: `ProxyCommand openssl s_client -quiet -connect %h:443 -servername %h` (on Windows: [SSH into a sandbox](https://csakaszamok.github.io/p9m/0.29/shell-and-logs/#ssh-into-a-sandbox)).

Traefik passes these names through to Purgatorium's TCP gateway, `p9m-gateway`, which terminates TLS (with `certs/tls.crt`, or a self-signed `*.<domain>` kept in `data/`), has the sandbox woken if needed and connects to the sandbox's frps over `traefik-net` (the port's tcp proxy, through the tunnel to the sandbox). There is no extra authentication: the service's own login protects it. Only in the [strict mode](https://csakaszamok.github.io/p9m/0.29/security/#strict-tcp) of the client certificates does `p9m-gateway` ask for one first: the sandbox owner's, an admin's, or one for a program in that sandbox. **Connect…** then has it in the commands (`-cert ~/client.pem` for `openssl`, `sslcert` and `sslkey` for `psql`). A restart of the web service (`p9m`) ends none of these connections; until it is back, new ones do not get in. Traffic on these addresses does not keep a sandbox awake, except on its own SSH (`<name>-shell-tcp`, [Sleep and wake](https://csakaszamok.github.io/p9m/0.29/sleep-wake/index.md)): without web traffic the sandbox sleeps after its idle timeout even with an open TCP connection, which then drops; the next connection wakes it. Right after a wake the service itself may still be starting (Postgres answers `the database system is starting up`), so let the client retry. The details panel lists the addresses with ready-made commands (**Connect…**), picked by the container's own port (5432 Postgres, 6379 Redis, 22 or 2222 SSH; anything else gets the generic TLS recipe). A `p9m.connect.user` label on the container puts its login into those commands. The API gives the same as `tcp_addresses` (`address`, `port`, `user`) next to `tcp_urls`.

[`docs/examples/tcp-demo/compose.yaml`](https://csakaszamok.github.io/p9m/0.29/examples/tcp-demo/compose.yaml) shows it end to end: a Postgres with a sample `orders` table (`<name>-db-tcp`), a Redis (`<name>-redis-tcp`), an SSH server with the user `demo` (`<name>-ssh-tcp`) and pgweb in the browser (`https://<name>-pgweb.<domain>`, user `demo`), all behind one password of yours. In the terminal of an `empty` sandbox:

```
mkdir -p ~/tcp-demo && cd ~/tcp-demo
curl -fsSLO https://raw.githubusercontent.com/csakaszamok/p9m/v<version>/docs/examples/tcp-demo/compose.yaml
read -rsp 'Password: ' DEMO_PASSWORD && export DEMO_PASSWORD
docker compose up -d
```

Insert a row with psql and it shows up in pgweb:

```
psql "host=<name>-db-tcp.<domain> port=443 sslmode=require user=postgres dbname=postgres" -c "insert into orders (customer, item, amount) values ('me', 'espresso', 3)"
redis-cli -h <name>-redis-tcp.<domain> -p 443 --tls --sni <name>-redis-tcp.<domain> -a <password> ping   # add --insecure with the self-signed certificate
ssh -o ProxyCommand="openssl s_client -quiet -connect %h:443 -servername %h" demo@<name>-ssh-tcp.<domain>
```

The three TCP containers also get an HTTP link in **App ports** (frpc tunnels every published port); those links do not lead anywhere useful.
