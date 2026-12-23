# API

<video controls preload="none" playsinline poster="../media/api-curl-poster.webp" src="../media/api-curl.mp4" aria-label="Creating a sandbox with curl and calling its app, in real time: about 7 seconds" style="width:100%;max-width:960px;border-radius:8px"></video>

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/sandboxes` | Create a sandbox (`name`, or none for a generated one like `k3x9q2`; optional `runtime` like `sysbox`, `template` like `starter` (its starter stack as it is: a `compose` text is refused), `idle_timeout` like `30m`, `deep_sleep_after` like `7d` or `off`, `ssh_keys` (extra SSH public keys for this sandbox only), `cpus` like `2`, `memory` like `4g`, `create_inner_stack: false` for no template stack) |
| `GET` | `/sandboxes` | List all sandboxes; each has `docker` (false: a [VM sandbox](runtimes-templates.md#the-sysbox-vm-runtime-vm-no-docker)) and `app_source` (`labels`, or `declared` for one whose apps are its [declared ports](networking.md#declared-ports-vm-sandboxes)); while [backups](backups.md) are set up on the server each has `backup`: `enabled`, `last_success`, `problem`; `wake_s` once a wake was measured: `sleep` and `deep_sleep`, how long its last wakes (up to 5) from each took on average, in seconds; `disk`: `limit`, `used` (all it keeps on the host, in bytes: its volumes and its containers' writable layers), `parts` (the same by volume, under its name in the compose file, and `containers`), `paths` (where the sandbox sees each volume), `measured_at`, `over` (see [Disk](resources.md#disk)) |
| `GET` | `/sandboxes/summary` | How many sandboxes: `quota`, `total`, `free`, `running`, `asleep`, `deep_sleep`, `archived`; your own (and `server_full`), or for the admin the whole server, `by_owner`, `server_limit` / `server_used` and `resources` (CPU in cores and memory in bytes: `used` by running sandboxes, `reserved` by their limits, `host`, and `server`, the whole host's use now, missing where it cannot be read; not with a token limited to one sandbox); for the admin while backups are set up also `backups`: the last `upkeep`, the `deleted` sandboxes whose backups are kept, and a `problem` |
| `GET` | `/sandboxes/:name` | Get sandbox details (with `docker` and `app_source`, as in the list); the Docker client certificates and key (`ca_cert`, `client_cert`, `client_key`) only with `?include_keys=true`; `claude_code`: the SSH `address` (`<raw>-claude-code-tcp.<domain>:443`), `user` (`agent`) and `host_keys` of its [claude-code container](claude-desktop.md#the-claude-code-container), or null before the Claude desktop app opened it; `locked` while it is (`role`, `at`, `by`), and `lock_page`, where its owner locks and unlocks it; `wake_s` as in the list (a wake is timed until its containers run: its apps may take a little longer) |
| `GET` | `/sandboxes/:name/compose` | The starter stack deployed into the sandbox (compose YAML), secrets masked (**Starter stack…** in the UI) |
| `PATCH` | `/sandboxes/:name` | Change `idle_timeout` and/or `deep_sleep_after` (see [Sleep and wake](sleep-wake.md)), `cpus` and/or `memory` (see [CPU and memory](resources.md#cpu-and-memory)) |
| `GET` | `/sandbox-name` | A free name for a new sandbox (`{"name": "k3x9q2"}`): what **New sandbox** fills in |
| `POST` | `/sandboxes/:name/start` | Wake a sandbox, also from deep sleep (**Wake** in the UI); 409 at the owner's limit with `reason` and `running`; `{"sleep": "<name>"}` puts that running one to sleep first; 423 with `reason: "locked"` while it is [locked](sleep-wake.md#locking-a-sandbox) and asleep |
| `POST` | `/sandboxes/:name/stop` | Put a sandbox to sleep now (**Sleep** in the UI) |
| `POST` | `/sandboxes/:name/deep-sleep` | Put a sandbox into deep sleep now, also a running one (**Deep sleep now** on the panel's **Details** tab) |
| `POST` | `/sandboxes/:name/keep-awake` | Start a running sandbox's sleep countdown over (**Reset** next to *Sleeps in*); 409 if it is not running |
| `POST`, `DELETE` | `/sandboxes/:name/lock` | Lock and unlock a sandbox ([Locking a sandbox](sleep-wake.md#locking-a-sandbox)): from a browser session in the web UI only; 403 for every token. An owner without the web UI does it on `/sandboxes/:name/lock-page` |
| `GET` | `/sandboxes/:name/egress` | The sandbox's [outgoing traffic](egress.md): `filtered` (`yes`, or why not: `no-gateway`, `off`, `not-yet`, `runtime`; with `off` an admin also gets `off_why`), `mode` (`block` or `monitor`), `private_open`, `base_list`, `entries` (what is allowed), `waiting` (what was refused, newest first; `needs`: `owner` or `admin`; `was`: `removed` or `expired` for one that was allowed before), `destinations` (where it talked to, 30 days), `dropped` (what the gateway dropped by its own rules in the last 24 hours, newest first: `protocol` `icmp` (ping), `udp` (other than DNS, with its `port`) or `other`; `address`, `names` the sandbox looked up for it, `count`, `last`; nothing allows these; left out when the gateway cannot be read), `may` (what the caller may change). Tokens too; MCP `get_sandbox_egress` |
| `POST` | `/sandboxes/:name/egress/requests` | Ask for an address, with a reason: `{"host": "registry.example.org", "port": 443, "reason": "npm install"}` (no port: 80 and 443). Opens nothing: it waits for the owner. `201` `asked` or `allowed`; `429` with 20 requests open; `409` for a sandbox that is not filtered. Tokens too; MCP `request_sandbox_egress` |
| `POST`, `DELETE` | `/sandboxes/:name/egress/entries` | Allow addresses (`{"entries": [{"host": "api.example.com", "port": 443}], "for": "1h"}`, `for` optional), or remove one (`{"host", "port"}`). A private address or one of the host's: only an admin (`403`). What is on the never list nobody can allow: `403` for an owner, `400` for an admin (take it off the never list first). From a browser session only: `403` for every token, `ADMIN_TOKEN` included |
| `POST` | `/sandboxes/:name/egress/refuse` | Take a waiting address off the list until it is asked for again (`{"host", "port"}`). Browser session only |
| `PATCH` | `/sandboxes/:name/egress` | `{"mode": "block" \| "monitor", "base_list": true \| false, "private_open": true \| false}`, each optional (`private_open` an admin's only), or `{"gateway": false \| true}` alone, an admin's only: **No gateway**, or back behind one (its containers are made anew). Browser session only |
| `GET`, `PUT` | `/egress/settings` | The admin's limits for outgoing traffic (Settings → **Outgoing traffic**): `base`, `never`, `new_mode`, `owners_may_monitor`, and the `fixed_never` ranges; `PUT` takes all four. `firewall` says whether the firewall works this run: `status` `active`, `off` (nothing is filtered, none of it is in force) or `pending`, and `why` when not active. The admin's browser session only |
| `GET` | `/egress/waiting` | What waits for an admin, from every sandbox, newest first (the admin's browser session only) |
| `POST` | `/sandboxes/:name/copy-claim` | Record a copy or an export and use up the owner's permission (admin, for [copying a sandbox](copy-sandbox.md) and [exporting an app](export-app.md)): `no_consent: true` with a `reason` goes without it; 403 `consent_required` gives the page to send the owner |
| `POST` | `/sandboxes/:name/export` | A zip for coding agents: a new token for the sandbox, its Docker client keys, a README (owner/admin; not with a token limited to one sandbox); `docker: false` without the keys, `format: "env"` the p9m.env text |
| `POST` | `/sandboxes/:name/project-link` | A single-use link (5 minutes) to the project's `.p9m` folder with the Docker client keys, checked first; answers `url`, `command` (`curl … \| tar -x`) and `context_commands`, never the keys |
| `GET` | `/project-dir/:token` | The `.p9m` folder as a tar, once (no token: the link is the authorization); `410` when used, expired, approved before everyone was signed out, or when the sandbox was deleted since (also when there is a new one of its name) |
| `POST` | `/device/code` | Start a device approval for `/p9m:init` (no token): `sandbox` for one of the user's, or none for a new one, from `template` (or the default; not with `sandbox`; an unknown one is `400`; `"desktop": true` alone, for the [Claude desktop app](claude-desktop.md): a creator token, see below). Answers `device_code` (the agent's secret), `user_code`, `verification_uri_complete` and `expires_in` (600) |
| `POST` | `/device/token` | Hand in the confirmation code the approval page showed (no token; `device_code` and `code` in the body): `approved` with the same answer as `project-link` and `name`, the sandbox as the user knows it (`shop` for `p9m-shop`), once; `400` `{"status": "wrong", "tries_left"}` (5 wrong ones end it), `403` `denied`, `409` `pending`, `410` `expired` (also used or ended, approved before everyone was signed out, or for a sandbox deleted since). The approval resets the 10 minutes. For a desktop request the answer is `{status: "approved", token, expires_at, name}`, once; an optional `previous_token` (the desktop's old token, the same user's) is revoked and its sandboxes go to the new one. For a desktop request that names a sandbox `previous_token` is required (`400` without it, `409` when its list of sandboxes is full; the approval can still be used), and an optional `ssh_key` gets into that sandbox; should that fail, the answer is `approved` with the token all the same, which works, and says why in `ssh_key_error` (the key is not valid, it could not be added now, the sandbox has no owner, or it was deleted since; in the last case without `sandbox`). The old token is replaced by then, so keep the new one |
| `GET` | `/activate` | The page where a signed-in user approves or denies a code (`?code=`): access to the named sandbox, or a new one; `POST` sends the decision, creates the new sandbox (as `POST /sandboxes`) and shows the confirmation code |
| `GET` | `/desktop/choose` | The page where a signed-in user picks the sandbox of a [Claude desktop](claude-desktop.md) session request (`?id=`): **New sandbox** or one of their own; only the owner of the token that asked sees it (anyone else: `403`, a page saying who is signed in, with a **Sign out** that comes back to it after the next sign-in; nothing of the request). `POST` sends the pick (see [Desktop tokens](#desktop-tokens)) |
| `POST` | `/sandboxes/:name/claude-code` | Wake the sandbox if it sleeps and start its claude-code container if it is not running (the Claude desktop app's SSH proxy, before each connection): `{ claude_code }`, with a `note` when its image could not be pulled and the container that runs goes on with the one it has ([Claude desktop app](claude-desktop.md#the-claude-code-container)); `409` at the owner's limit, `500` with the last lines when the container does not start |
| `DELETE` | `/sandboxes/:name/claude-login` | Remove the long-lived Claude login stored in a running sandbox (`claude_login` in its details says whether there is one): `{ claude_login: { stored, checked_at } }`; `409` if it is not running |
| `GET` | `/sandboxes/:name/ports` | A VM sandbox's declared ports (runtime `sysbox-vm`, [Declared ports](networking.md#declared-ports-vm-sandboxes)): `{ name, ports }`; `409` for a sandbox whose apps come from its containers' labels |
| `PUT` | `/sandboxes/:name/ports` | Replace a VM sandbox's declared ports: `{"ports": [{"port": 8080, "name": "web", "type": "http", "access": "public"}]}`; answers `{ name, ports, applied }`, where `applied` is false while it sleeps (saving does not wake it: the list applies at its next start); `400` naming a bad entry, `409` as above |
| `POST` | `/sandboxes/:name/docker-keys` | New Docker access certificates (**Enable** / **Rotate Docker keys…**); restarts the sandbox |
| `GET` | `/sandboxes/:name/registry` | The sandbox's images in the registry, with secret-scan results |
| `DELETE` | `/sandboxes/:name/registry/:app/:digest` | Delete one version of an image |
| `POST` | `/sandboxes/:name/restart` | Restart a sandbox |
| `GET` | `/sandboxes/:name/files` | List a folder of the sandbox's files (`path`, default `/root`): `/root`, `/home`, `/srv` and `/opt`, the folders kept over a deep sleep, and the apps' volumes (a VM sandbox: `/etc` too, and no volumes; `roots` in the answer lists them); the sandbox must be running (409 `not_running` otherwise). See [Files](files.md) |
| `GET` | `/sandboxes/:name/files/content` | Download a file (`path`), or a folder as a tar |
| `PUT` | `/sandboxes/:name/files/content` | Upload a file to `path` (the body is the file; missing folders on the path are made), up to `FILES_MAX_UPLOAD` |
| `GET` | `/sandboxes/:name/files/text` | A text file's content as JSON (UTF-8, up to 1 MB): for agents |
| `POST` | `/sandboxes/:name/files/mkdir` | Create a folder (`{"path": "/srv/data"}`) |
| `DELETE` | `/sandboxes/:name/files` | Delete a file or a folder (`path`), not the four folders themselves (nor a volume's folder) |
| `GET` | `/sandboxes/:name/volumes` | The volumes of the apps in the sandbox's own Docker: `name`, `path` (for the routes above), `project`, `containers` that use it |
| `GET` | `/sandboxes/:name/mounts` | The host folders mounted into the sandbox: `mounts` (`host`, `target`, `readonly`), `enabled` (`HOST_MOUNT_ROOTS` is set); the admin also gets `roots`. Owner, admin, and a token limited to the sandbox. See [Host folders](web-ui.md#host-folders) |
| `POST` | `/sandboxes/:name/mounts` | Mount a host folder (admin only, `HOST_MOUNT_ROOTS` set, else 403 / 409): `{"host": "/srv/shared/team", "target": "/mnt/team", "readonly": true}`, `target` defaulting to `/mnt/<last part of host>`. The sandbox container is recreated (a running one restarts). 400 for a path outside the roots, one with Purgatorium's or Docker's own files, or a target that is not allowed; 409 with Docker's words when Docker refuses it (e.g. the host folder does not exist), the mounts as they were |
| `DELETE` | `/sandboxes/:name/mounts?target=/mnt/team` | Unmount it (admin only; also with `HOST_MOUNT_ROOTS` unset); the sandbox container is recreated. Its other mounts that are no longer allowed (with Purgatorium's or Docker's own files) go with it: `also_removed` lists them |
| `GET` | `/sandboxes/:name/backups` | The sandbox's [backups](backups.md#api): on or off, the schedule, the last backup and restore, the backups, and `can` (what the caller may do now); tokens too. 404 while backups are off on the server |
| `PUT` | `/sandboxes/:name/backups` | Turn its backups on or change when (`enabled: true`, `cron`, `time_zone`: the admin's own sandboxes only), or off (`enabled: false`, anyone's) (admin) |
| `POST` | `/sandboxes/:name/backups` | Back up now (admin); 202 |
| `POST` | `/sandboxes/:name/backups/:id/restore` | Restore one of its backups (admin): `{"in_place": true, "confirm": "<its name>"}`, or `{"as": "<new name>"}` for a new sandbox, left stopped (another's with its owner's permission: 403 `consent_required` with the `url` otherwise); 202 |
| `DELETE` | `/sandboxes/:name` | Archive the sandbox, then remove it (**Archive…** in the UI; see [Delete = archive](archive.md)) |
| `GET` | `/runtimes` | List the runtimes new sandboxes may use (`name`, `description`, `default`, and `missing`: why it cannot run on this host, or null; only those in `ALLOWED_RUNTIMES` when it is set) |
| `GET` | `/templates` | List the templates (`name`, `description`, `default`) |
| `GET` | `/ssh-keys` | Your SSH public keys (`id`, `name`, `type`, `fingerprint`, `created_at`) |
| `POST` | `/ssh-keys` | Add a public key (`key`, optional `name`); it lets you into all your sandboxes with SSH |
| `GET` | `/sandboxes/:name/ssh-key` | The sandbox's generated SSH private key (download) |
| `POST` | `/sandboxes/:name/ssh-key` | Generate it for an SSH sandbox that has none yet |
| `GET` | `/sandboxes/:name/containers` | The containers in the sandbox's own Docker: `name`, `project`, `service`, `image`, `state`, `status`, running ones first; the sandbox must be running (409 `not_running` otherwise) |
| `GET` | `/sandboxes/:name/terminal` | The browser terminal (page; the same path as a websocket: the shell; `?container=<name>`: in that container of the sandbox's own Docker) |
| `GET` | `/sandboxes/:name/logs` | The logs page (signed-in browsers) |
| `GET` | `/sandboxes/:name/logs/stream` | The sandbox's app logs as Server-Sent Events: the last 100 lines of every container, then live (token too) |
| `DELETE` | `/ssh-keys/:id` | Delete one of your keys (it stops working at once) |
| `GET` | `/templates/:name` | A template's `compose.yaml` as written (`compose`), to show before a create |
| `GET` | `/me` | Who you are signed in as, Purgatorium's own address (`url`), your running sandboxes and limit, and `server_places`: the sandbox places on the server, `used` and `limit` (`null` without a server limit) |
| `PUT` | `/me/view` | The web UI's view for this account: `{"view": "simple"}` or `"advanced"` (`GET /me` returns it as `view`, and whether the account may switch as `view_switch`); only the admin switches: a user gets 403 |
| `PUT` | `/me/theme` | The web UI's theme for this account: `{"theme": "light"}`, `"dark"`, or `"system"` to follow the device again (`GET /me` returns it as `theme`, `null` when the device decides); any account may set it |
| `GET` | `/tokens` | List your personal access tokens (`hint`: the token's start and end, e.g. `p9m_aB3x…9fQz`; null for tokens made before hints) |
| `POST` | `/tokens` | Mint a personal access token (`name`, optional `expires_in` like `30d`/`90d`/`never`) |
| `DELETE` | `/tokens/:id` | Revoke a personal access token (a Claude desktop item's: its SSH key leaves its sandboxes' claude-code containers at once) |
| `DELETE` | `/tokens/self` | Revoke the access token that makes the call (the desktop app signing out, its SSH key out of the claude-code containers); 400 for a session or the admin token |
| `GET` | `/users` | Accounts (admin): first and last seen, last sign-in, sign-ins, sandboxes now and created, last API use |
| `POST` | `/users/sign-out-all` | Sign everyone out of Purgatorium, the Hub and the apps, the caller too (admin, signed in with a browser; no token can call it): `{ at }`, when, in ms. Access tokens keep working, and terminals already open stay open until they are closed. `500`: done, but for the apps it could not be saved, so a restart would bring their old sign-ins back |
| `DELETE` | `/users/:account` | Forget an account's stats row (admin); the account and its sandboxes stay |
| `GET` | `/audit` | The [audit log](audit-log.md) (admin), newest first: `{ events, next_before, head }`; filters `from`, `to`, `actor`, `action` (`token.` for a prefix), `target`, `owner`, `outcome`, `ip`; `match=contains` for any part of a value, `views=hide` without the looks at the log itself; `before` and `limit` (up to 500) page it |
| `GET` | `/audit/export` | The filtered set as a file, oldest first (admin): `format=jsonl` (default) or `csv` |
| `GET` | `/audit/verify` | Check the audit log's hash chain (admin): `ok`, `first_seq`, `last_seq`, `last_hash`, `after_prune`, or where it is `broken` |
| `POST` | `/audit/events` | An event from a script beside the server (`restore-backups.mjs`, `clone-sandbox.mjs`): only with `ADMIN_TOKEN` or as those scripts, which ask as the admin, and only the actions scripts report; `503` while the log is off or cannot be written |
| `GET` | `/sandboxes/:name/audit` | A sandbox's audit events: the admin, or its owner with a personal token (the events of the time it was theirs, without other people's addresses); not a token limited to one sandbox |

All endpoints require `Authorization: Bearer <ADMIN_TOKEN | personal token>` or a signed-in browser session. Users only see their own sandboxes.

A request may take several steps, and who asks is checked at each. When its user signs out, or its token is revoked, between two of them, the rest is refused: the answer is `401` `{"error": "Unauthorized"}` (a page sends the browser to the sign-in page), and what was done by then stays done. So after a `401` in the middle of your work, look at how things are before you send the request again. A sign-out may take up to a minute to reach a request already at work. A restore that has begun goes to its end.

`503` with `Sign-in is not available just now. Try again in a moment.` means that the [login service](security.md#the-login-service) does not answer.

## Desktop tokens

The Claude desktop app's installer gets a creator token through the device flow (`POST /device/code` with `desktop`, the user approves in the browser, `POST /device/token`). It lasts 90 days and is named `Claude desktop <date>`; the admin's Access tokens page shows it with how many sandboxes it made. It may call only:

- `POST /sandboxes` and `GET /sandboxes`: create one, list its own;
- `GET /sandboxes/:name` and `DELETE /sandboxes/:name`, `POST /sandboxes/:name/start`, `/stop` and `/deep-sleep`: for the sandboxes it made;
- `GET /me`, and `DELETE /tokens/self`;
- `POST /desktop/sessions` (`{"ssh_key": "<the menu item's public key>"}`): a session request, `201 { id, url, expires_in }` (`400` for a missing key, one that is not a public key, or one over 8192 bytes; for a missing key with `claude_code_subdomain`, `claude-code`, which the install line checks); the owner opens `url` (`/desktop/choose`) signed in and picks **New sandbox** or one of their own; the token's list gains it, the key gets into its claude-code container, which is started in the background (woken first if it sleeps);
- `GET /desktop/sessions/:id`: the request, with the token that started it only (any other: `404`): `{ status: pending | preparing | ready | failed }`, `ready` with `sandbox`, `name` and `claude_code`, `failed` with `error`; `410` once expired (10 minutes);
- `POST /sandboxes/:name/claude-code`: for a sandbox it reaches, wake it if needed and bring the claude-code container back: `{ claude_code }`, and a `note` when its image could not be pulled.

Anything else is `403`. Its owner's other sandboxes are out of its reach.

## OpenAPI and clients

The whole API is described as OpenAPI 3.0 at `/swagger.json` (no token needed to read it), and you can try it in Swagger UI at `/swagger`. There is no official SDK yet; generate a client in your language from that document instead, for example typed TypeScript:

```bash
curl -s https://p9m.example.com/swagger.json -o p9m.json
npx openapi-typescript p9m.json -o p9m.d.ts   # use it with openapi-fetch
```

or any language [openapi-generator](https://openapi-generator.tech/) supports (`openapi-generator-cli generate -i p9m.json -g python -o p9m-client`). The document's version is Purgatorium's own, so regenerate after an upgrade.

More reading: [architecture diagrams](architecture.html), [how agents deploy](agent-guide.md), [comparison with other sandbox platforms](comparison.md), [roadmap](roadmap.md).
