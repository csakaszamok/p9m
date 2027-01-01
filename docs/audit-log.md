# Audit log

Purgatorium records who did what on the server: who got access and who lost it, who moved data out of a sandbox or into it, who changed a sandbox, and the attempts that were refused. Each event is one line of JSON in `data/audit/`, and each line carries the hash of the line before it, so a changed, removed or reordered line shows when the chain is checked. The admin reads, filters and exports it; a sandbox's owner reads the events about their sandbox.

It is on by default (`AUDIT_LOG`). It is evidence you can show in an audit (ISO 27001, SOC 2, NIS2, a customer's questionnaire, see [For an audit](#for-an-audit)); it does not make the server or your company compliant with anything by itself.

## What it is for

- Showing an auditor who had access to what, and when it was given and taken away: tokens made and revoked, SSH keys added, Docker keys rotated, host folders mounted, sign-ins and refused sign-ins.
- Showing who took data out of a sandbox: files downloaded or read, logs, the starter stack, an export or a copy, a backup restored.
- Seeing what the admin did on someone else's sandbox.
- Finding out afterwards what happened, from which address, with which token.

## What is recorded

Every API call and every MCP tool call that changes something (aside from a few that touch neither access nor data, such as display preferences), and the calls that give out a sandbox's data or a secret, are recorded with their result, refused and failed ones too. An MCP tool call is recorded under the same action as the API call it stands for, with `channel` `mcp`. Purgatorium's own background work that moves or removes data (scheduled backups, their pruning, the registry's garbage collection) is recorded as `system`. The scripts that run beside the server (`restore-backups.mjs`, `clone-sandbox.mjs`) report their work through the server, as `script`; what `pause.mjs` and `sign-out-all.mjs` ask of the server is recorded as the admin's.

Every route is listed in `services/audit/actions.ts`, either with the action it records or with the reason it records nothing; a test fails for a route that is in neither.

**A limit for what anyone can cause.** An event of a caller nobody identified (`actor.sub` `anonymous`: a refused or failed request without credentials, `device.code.create`, `terminal.refused`, `registry.login`, a refused `login.admin` or `login.oidc`) is written at most 30 times per address and action in 10 minutes, and 600 times from all addresses together; the rest are counted, and when the 10 minutes are over an `audit.limited` event says how many were left out, also when the flood just stopped. The first refused sign-in of an address is written at once, whatever the other addresses do, as long as fewer than 2000 addresses are counted in the window; beyond that, it counts with all addresses together. Sign-ins that work and everything a signed-in caller or a token does are never limited. So a flood from the internet cannot fill the disk, and the log still shows that it happened. Counts not yet written when Purgatorium stops are lost.

| Action | Recorded when |
|---|---|
| `login.admin` | Someone signs in with `ADMIN_USER` / `ADMIN_PASSWORD`, as `admin` like everything the admin does then, or is refused (`detail.why`: `bad password`, `unknown user`, `throttled`, `off`, `certificate`: [no valid client certificate](web-ui.md#certificates)). What was typed is never kept: a refused sign-in with `ADMIN_USER` is `admin` without a `role`, with any other name `anonymous` |
| `login.oidc` | Someone signs in with OIDC (the portal or the Hub), or a sign-in fails (`detail.why`) |
| `logout` | Someone signs out of the web UI or the Hub |
| `session.end_all` | The admin signs everyone out (`POST /users/sign-out-all`, or `sign-out-all.mjs` beside the server) |
| `server.pause` | All running sandboxes are put to sleep before the whole server is stopped (`pause.mjs stop`; `paused`: how many, `failed`: the names of those that could not be) |
| `server.resume` | `pause.mjs start` wakes those again (`started`: how many, `failed`: which could not be). When the server's own start does it, only the executor's log says so |
| `token.create` | A personal access token is made (its `name`, `expires`, `scope`), never the token itself. Tokens are also made by `sandbox.export`, `sandbox.project_dir.download` and `device.token.redeem`, each naming the new token's id (`token_id`, or the `target`) |
| `token.revoke` | A token is revoked, by its id or by itself (`DELETE /tokens/self`); the `target` names whose it was (`not_updated`: the sandboxes whose claude-code container its SSH key could not be taken out of yet) |
| `token.list` | Someone lists their tokens (or the admin, everyone's) |
| `ssh_key.add` | An SSH public key is added (`name`, `type`, `fingerprint`) |
| `ssh_key.remove` | An SSH key is removed (`not_updated`: the sandboxes it could not be taken out of yet) |
| `certificate.create` | A client certificate is made (the device's `name`, the `sandbox` when it is only for that one, `program` when it is for a program there, `expires_at`), never the certificate, its key or its password; the `target` names whose it is |
| `certificate.invite` | An invitation link to a client certificate is made (`name`, `sandbox`, `program`, `expires_at`, as above), never the link. Using it is a `certificate.create` with `invitation`, by its user `via` `one-time` (in the [strict mode](security.md#strict) written some seconds later, with the time of the use as `used_at`); a link that gives nothing is a refused one, by `anonymous` (in the strict mode only in the log of `p9m-invite`) |
| `certificate.invite_cancel` | An open invitation link is cancelled (`name`); the `target` names whose it was |
| `certificate.revoke` | A client certificate is revoked (`name`); the `target` names whose it was |
| `certificate.require` | The admin turned on or off that the console asks for a client certificate (`required`) |
| `user.list` | The admin lists the accounts |
| `user.remove` | The admin forgets an account's stats row (`DELETE /users/:account`) |
| `name.list` | The admin lists the names of deleted sandboxes, with their owners |
| `name.free` | The admin frees a deleted sandbox's name (`DELETE /names/:name`; `target`: the sandbox that was): its images are deleted, and anybody may use it |
| `device.code.create` | A device approval starts (`/p9m:init`, the Claude desktop app's installer); nobody is identified yet |
| `device.approve` | A signed-in user approves or denies a device code (`decision`; `new` when the approval created the sandbox) |
| `device.token.redeem` | The code from the approval page is handed in, and the token or the `.p9m` folder goes out (`token_id` of a token it made for a sandbox) |
| `desktop.session.request` | The Claude desktop app asks for a session |
| `desktop.session.approve` | Its owner picks the sandbox for it in the browser (`new`: a new sandbox) |
| `sandbox.create` | A sandbox is created (`template`, `runtime`; `mounts`: the host folders asked for with it, each as `host:target:ro` or `rw`; the target is the name it got). A sandbox is also created by `device.approve` and `desktop.session.approve` (with `new`) and by `backup.restore` as a new sandbox (with `as`) |
| `sandbox.delete` | A sandbox is archived and removed (`archived`) |
| `archive.delete` | An archived sandbox is deleted for good (`size` in bytes; `images`: also those in the registry under its name; `backups`: how many of its backups went too). By `system` when `ARCHIVE_KEEP` did it (`archived_at`) |
| `sandbox.update` | Its sleep times or limits are changed (the new values) |
| `sandbox.start` | It is woken through the API or the UI (`sleep`: the sandbox put to sleep first) |
| `sandbox.stop` | It is put to sleep through the API or the UI |
| `sandbox.restart` | It is restarted |
| `sandbox.deep_sleep` | It is put into deep sleep through the API or the UI |
| `sandbox.lock` | It is locked, in the panel or on its owner's page: once it sleeps, nothing wakes it |
| `sandbox.unlock` | It is unlocked |
| `sandbox.lock.enforced` | A locked, sleeping sandbox was started by something other than Purgatorium, and was taken down again (recorded as `system`) |
| `egress.allow` | Outgoing addresses are allowed for a sandbox, in the web UI (`entries`: how many, then the list, cut at 512 characters; `for`: `1h` for an hour). An admin's egress events, and their `sandbox.lock` and `sandbox.unlock`, show the sandbox's owner only that an admin did it (`actor` `{ role: admin }`, no address) |
| `egress.remove` | An allowed address is removed (`host`) |
| `egress.refuse` | A waiting address is refused (`host`). The owner may refuse a line only an admin could open: it then leaves the admin's waiting list too |
| `egress.unrefuse` | A refusal is taken back with **Remove** (`host`): nothing is opened, the address waits again when it is next tried |
| `egress.mode` | Its outgoing mode, base list or private open is changed (`mode`, `base_list`, `private_open`) |
| `egress.gateway` | An admin takes a sandbox off its gateway (**Firewall off**) or puts it back behind one (`gateway`: `false` or `true`); its containers are made anew. Every refused one is recorded under it too: an owner's, and a token's (only an admin's browser session may) |
| `egress.request` | An address is asked for, over the API or MCP (`by`: `api`) or from inside the sandbox (`by`: `inside`, recorded as `system`): only a new request, not one asked again before anyone acted on it, at most 50 a day per sandbox (`host`, `reason`: as the waiting list keeps it, at most 200 characters) |
| `egress.settings` | The admin saves Settings → Outgoing traffic (`base`: how many; `never`: how many, then the list, cut at 512 characters; `new_mode`, `owners_may_monitor`) |
| `egress.blocked` | A sandbox's gateway refused a destination (`host`, `port`, `reason`), recorded as `system`: the first refusal of a destination a day, at most 50 a day per sandbox |
| `keys.github.set` | The owner gives a sandbox the use of a [GitHub token](keys.md), or changes what it is for (`repositories`, and `write`: those it may push to, each with the count first; `new_token`: `false` when only the list changed). Never the token |
| `keys.github.remove` | The owner or an admin removes it |
| `keys.server.set` | The owner gives a sandbox the use of a token for a sandbox on [another Purgatorium](keys.md#another-purgatorium-server), or tries to (`entry`, its name here; `address`; `sandbox`, the one there; `certificate`: with a client certificate). Never the token |
| `keys.server.remove` | The owner or an admin removes it (`entry`) |
| `keys.github.push` | A sandbox pushes with that token, recorded as `system` (`repository`, `result`): `sent` (GitHub took it; a protected branch or a workflow file in it can still be refused, which git alone says), `broken off` (no answer came: it may have arrived), `refused` (not given for writing) or `GitHub 403` and the like (refused there). At most 1000 pushes a day per sandbox, and the last one says so; refusals once a day for each repository, at most 50 |
| `sandbox.title` | The owner or the admin gives it a [title](web-ui.md#titles), or takes it away (`title`) |
| `sandbox.app_names.update` | The admin grants or changes its app names (`names`) |
| `sandbox.ports.update` | A VM sandbox's declared ports are replaced (`ports`: how many at each level, then each as `name:port/type` and who may open it, `public`, `certificate`, `domain`, `owner` or `invited(n)` with the number invited, the most open first, e.g. `1 public, 2 owner: web:8080/http public, …`; `none` for an empty list) |
| `sandbox.app_ticket.create` | A one-time link to one of its non-public apps is made (`app`) |
| `sandbox.project_link.create` | A single-use link to the project's `.p9m` folder is made |
| `sandbox.project_command.create` | In the [strict mode](security.md#strict): a command is made that gives a project its `.p9m` folder, once. Using it is a `certificate.create` and a `token.create`, both with `invitation`, by the sandbox's owner `via` `one-time` |
| `sandbox.project_dir.download` | That link is used: the `.p9m` folder with the Docker keys and a new token goes out (`token_id`) |
| `sandbox.export` | The zip or `p9m.env` for coding agents is made (`kind`, `docker`, and the new token's `name`, `expires` and `token_id`) |
| `sandbox.docker_keys.read` | The sandbox's Docker client keys are read (`GET /sandboxes/:name?include_keys=true`) |
| `sandbox.docker_keys.rotate` | Its Docker keys are made anew (**Enable** / **Rotate Docker keys…**) |
| `sandbox.ssh_key.read` | Its generated SSH private key is downloaded |
| `sandbox.ssh_key.create` | Its SSH key is generated |
| `sandbox.claude_code.start` | Its claude-code container is started for the Claude desktop app (`woke`: this call woke the sandbox first) |
| `sandbox.claude_login.remove` | The long-lived Claude login stored in it is removed |
| `sandbox.wake` | A sleeping sandbox is woken by something other than the calls above: a web request to one of its addresses (`by` `web`; the signed-in visitor when its app is not public, else `anonymous`; `address` the host asked for, `from` `asleep` or `deep_sleep`, `user_agent` cut to 200 characters), an SSH or TCP connection (`by` `ssh` or `tcp`, `address` the name asked for), or Purgatorium starting a never-sleeping sandbox that something else stopped (`by` `session watch`, as `system`). Once per wake that starts, written when the start has ended, and only by whoever started it first: a wake under way by any path (a request, a connection, **Wake** in the panel, the session watch, a backup's resume), a waiting page's reloads, a running sandbox, a limit or a backup's hold write nothing. A start that keeps failing is `failed` at most once per sandbox every 10 minutes; the next one, failed or ok, says how many failed attempts were left out (`attempts`). Never the path, the query or a cookie. See [What keeps waking my sandbox?](sleep-wake.md#what-keeps-waking-my-sandbox). A wake a [lock](sleep-wake.md#locking-a-sandbox) refused is `denied`, at most one per sandbox in 10 minutes (`attempts`: how many were left out) |
| `sandbox.mount.add` | The admin mounts a host folder into it (`host`, `target`, `mode`) |
| `sandbox.mount.remove` | The admin unmounts one (`target`; `also`: the targets of the others that went with it, no longer allowed) |
| `sandbox.registry.delete` | A version of one of its images is deleted from the registry (`repository`, `digest`) |
| `sandbox.compose.read` | Its starter stack (compose text, secrets masked) is read |
| `sandbox.logs.open` | Its logs page is opened |
| `sandbox.logs.stream` | Its app logs are streamed |
| `sandbox.files.list` | A folder of its files is listed (`path`) |
| `sandbox.files.download` | A file or a folder is downloaded (`path`) |
| `sandbox.files.read` | A text file is read (`path`) |
| `sandbox.files.write` | A file is uploaded (`path`, `size`) |
| `sandbox.files.mkdir` | A folder is made (`path`) |
| `sandbox.files.delete` | A file or folder is deleted (`path`) |
| `sandbox.copy.claim` | The admin records a copy or an export of it and uses up its owner's permission (`via`, `reason`, `what`); see [Copy a sandbox](copy-sandbox.md) |
| `sandbox.copy.consent` | Its owner gives or refuses that permission (`decision`) |
| `sandbox.copy.pack` | `clone-sandbox.mjs` packed a copy of it, or failed to (`why`) |
| `sandbox.copy.unpack` | `clone-sandbox.mjs` loaded a copy into a sandbox (`source`), or failed to (`why`) |
| `sandbox.audit.read` | A sandbox's audit events are read (`filter`); paging through them is not recorded again |
| `terminal.open` | A browser terminal into it is opened (`container`, when it is one of its containers) |
| `terminal.close` | That terminal is closed (`seconds` it was open) |
| `terminal.refused` | A terminal is refused (`why`) |
| `backup.run` | The admin backs it up now |
| `backup.schedule` | Its backups are turned on or off, or their time changed (`enabled`, `cron`, `time_zone`) |
| `backup.restore` | A backup of it is restored (`backup_id`, `how`; `as`: the new sandbox, for a restore as a new one): by the admin in the UI or the API, or by `restore-backups.mjs` |
| `backup.request` | The owner does something on the Backups page: turn on or off, back up now, restore (`do`, `how`, `backup_id`; `refused` when it was not allowed) |
| `backup.taken` | A backup finished or failed (`backup_id`, `trigger`) |
| `backup.deferred` | A scheduled or requested backup was put off without stopping the sandbox: the web did not stop its session probes in time, or does not follow the executor's events (`trigger`, `next`, `reason`) |
| `backup.restore.finished` | A restore finished or failed |
| `backup.pruned` | Older backups of it were removed (`removed`) |
| `server.restore.started` | `restore-backups.mjs` starts restoring sandboxes after a lost server |
| `server.restore.finished` | It is done (`restored`, `failed`) |
| `registry.login` | A login to the registry is refused (status `429`: too many wrong passwords for that sandbox) |
| `registry.push_token` | The registry gives out a token that may push (`repository`); with status `413` it is refused, for the sandbox has as much there as it may. Tokens for pulls are not recorded |
| `registry.push` | The registry reports a pushed image (`repository`, `digest`), with who pushed it when the registry names them |
| `registry.gc` | The registry's weekly garbage collection ran |
| `registry.expired` | The images of a removed sandbox are deleted by `system`, `REGISTRY_KEEP_DELETED` after the removal (`removed_at`) |
| `hub.feed_key.create` | The admin makes a new Hub feed link (the old one stops working) |
| `audit.read` | The admin reads the audit log (`filter`); paging through the same query is not recorded again |
| `audit.export` | The admin exports it (`filter`, `format`) |
| `audit.verify` | The admin checks the chain |
| `audit.head` | With forwarding on: the newest `seq` and `hash`, at start and once a day (see [Checking the chain](#checking-the-chain)) |
| `audit.gap` | Events could not be written for a while (`from`, `to`, `lost`: how many) |
| `audit.recovered` | A half-written last line was moved aside, at start or before the next write after a failed one (`file`, `torn`: the `torn-<time>.txt` it went to) |
| `audit.pruned` | A month file was removed by `AUDIT_KEEP` (`file`, `first_seq`, `last_seq`, `last_hash`) |
| `audit.forward_gap` | Events were not sent to the syslog collector: dropped from a full queue, or too big for a UDP datagram (`from_seq`, `to_seq`, `partial`) |
| `audit.executor_gap` | The web cannot tell that it fetched all of the executor's events: the executor started again, the web's cursor was too old, or it could not be read (`from_boot`, `from_seq`, `boot`, `cursor`). Those not fetched are in the executor's own log ([The executor's own log](#the-executors-own-log)) |
| `audit.limited` | Events of nobody identified were left out by the limit below (`action`, `count`, `since`: when the 10 minutes began); with `ip` when one address went over its limit, without when all addresses together did |

## What is not recorded

- **What happens inside a sandbox**: what an agent or a person runs there, its apps, its own Docker. That is the sandbox's business.
- **Pulls from the registry.** A pull asks for several tokens and changes nothing; pushes and refused logins are recorded.
- **Sleep on its own**: sleep after idle time, deep sleep by the timer. Putting a sandbox to sleep through the UI, the API or MCP is recorded, and so is every wake (`sandbox.wake` and the calls above), with one exception: for a moment after a sandbox is put to sleep Traefik still has its router, and a request in that moment makes Sablier start it again by itself, without a `sandbox.wake`.
- **Connections through the TCP gateway**: SSH into a sandbox, its Docker API from outside, other TCP addresses. The sandbox's own keys let them in; Purgatorium does not know the person. Handing out those keys is recorded, and a connection that wakes a sleeping sandbox is recorded as `sandbox.wake`.
- **The Docker filter's refusals.** They are in `docker compose logs docker-filter`. A request that fails because of one is recorded as failed, like any other.
- Opening a sandbox's apps, page views, polls, display preferences and lists that hold no secret. `services/audit/actions.ts` gives the reason for each route left out.

## The fields

One JSON object per line:

| Field | Content |
|---|---|
| `v` | `1`, the format's version |
| `seq` | Counts up from 1 for the life of the log, across files |
| `at` | When, in UTC, ISO 8601 with milliseconds, by the server's clock |
| `action` | What, from the table above |
| `outcome` | `ok`; `denied` for 401, 403 and 423 (the sandbox is locked); `failed` for any other status of 400 or more, or an error |
| `status` | The HTTP status, when the event is a request that answered |
| `channel` | `api` (the web UI, the API, the browser terminal), `mcp`, `script` or `system` |
| `actor` | Who: `{ sub, role, via, token_id, scope }`. `sub` is an e-mail address, `admin`, `system` (Purgatorium's own work) or `anonymous` (nobody identified); `via` is `session`, `token`, `admin-token`, `user-session` (the owner's browser session on the pages users have), `one-time` (a code or a single-use link) or `registry-password`; `token_id` is the token's id, never the token; `scope` the sandbox a token is limited to |
| `ip` | The client's address, as the connection shows it: the address Traefik saw when the request came through Traefik (its `X-Forwarded-For` is believed only from Traefik itself), else the connection's own; an `X-Real-Ip` or `X-Forwarded-For` a client sends is never taken. A call from the server itself (`curl` to the published port `8081`) shows the Docker network's gateway address (such as `172.18.0.1`). For a `sandbox.wake` by `ssh` or `tcp` it is Traefik's address on the Docker network: Traefik passes those connections through without the client's address. None for system events |
| `target` | On what: `{ kind, name, owner }`, e.g. a sandbox with its owner at that moment, a token's or an SSH key's id |
| `request` | The id of the web request that caused it (a new one for each request). The executor's events for that request have the same id, so the two logs can be joined |
| `detail` | Only the keys listed for the action (in the table above). Strings are cut at 512 characters (`…` marks the cut). Never a request body, a token, a password, a cookie or the environment |
| `prev` | The `hash` of the line before (64 zeros for the first line ever) |
| `hash` | SHA-256 of `prev`, a newline, and the line's JSON without `hash` (so with `prev` in it), its keys sorted at every level, no spaces |

The files are `data/audit/YYYY-MM.jsonl`, one per UTC month (`/app/data/audit` in the container), readable and writable only by the user the web service runs as (`0600`; [`10001`](security.md#the-web-service)) and by root. The first line of a month continues the chain of the month before.

## Reading and exporting

**The admin, in the web UI:** Settings → **Audit log** (`/settings/audit`, in the Advanced view). A filter row (from, to, who, action, target, IP, outcome), a table of ID (the event's `seq`), time, who, action, target and outcome, newest first; a row opens the whole event. Who, action, target and IP find any part of the value, case ignored (`delete`, `anna`); in quotes the whole value (`"p9m-shop"`). Successful looks at the log itself (`audit.read`, `audit.verify`, `sandbox.audit.read`) are left out until **Show views of the audit log** is checked or the action field names `audit`; they are recorded all the same, and refused ones and exports always show. IDs run without gaps, so one missing between two rows is filtered out. **Clear filter** empties the filter only; nothing in the UI or the API deletes events. **Log integrity** at the top says whether the [chain](#checking-the-chain) is whole, and up to which ID. **Export** gives the filtered events as JSONL or CSV, with the same ones left out: for a file with every event, check the box first. On a sandbox's panel, the **Details** tab has an **Activity** list of its latest events, with a link to the rest.

**The admin, over the API** (with `ADMIN_TOKEN`, or as MCP tools `read_audit_log` and `verify_audit_log`):

```bash
# newest first, 100 a page (limit up to 500); the next page: before=<next_before of the answer>
curl -H "Authorization: Bearer $ADMIN_TOKEN" "https://p9m.example.com/audit?action=token.&from=2026-12-01"
# the whole filtered set as a file, oldest first: format=jsonl (the default) or csv
curl -H "Authorization: Bearer $ADMIN_TOKEN" -o audit.jsonl "https://p9m.example.com/audit/export?format=jsonl"
```

The filters are `from` and `to` (a date, or an ISO time; dates are UTC days), `actor`, `action` (exact, or a prefix ending with a dot: `token.`), `target`, `owner`, `outcome` and `ip`. With `match=contains`, `actor`, `action`, `target`, `owner` and `ip` match any part of the value, case ignored, and a value in double quotes the whole; `views=hide` leaves out the successful looks at the log itself, unless `action` names `audit`. Without these two every filter is exact and nothing is left out. Over MCP a page holds at most 100 events (a tool's answer is cut beyond 100 000 bytes); `next_before` gives the next. The export has no MCP tool. If reading the files fails midway, the download fails instead of ending short, and `[audit] export failed: …` is in the container's log.

The JSONL export holds the events field for field as they are in the file. The CSV is for reading in a spreadsheet: a value that starts with `=`, `+`, `-`, `@`, a tab or a carriage return gets a `'` in front so that a spreadsheet does not run it as a formula, and it leaves out `v`, `prev` and the actor's `role` and `scope`. Only the JSONL can be checked against the chain.

**A sandbox's owner** reads the events about their sandbox with a personal access token (the web UI does not show them to users), over the API or as the MCP tool `get_sandbox_audit`:

```bash
curl -H "Authorization: Bearer $P9M_TOKEN" "https://p9m.example.com/sandboxes/p9m-shop/audit?limit=20"
```

They get the events recorded while the sandbox was theirs (`target.owner`), also after it was deleted, not those of an earlier owner of the same name. Other people's addresses are left out, and the `ip` filter is refused for them. A token limited to one sandbox, or the Claude desktop app's token, cannot read it. The admin gets every event of the name from the same route.

## Checking the chain

`GET /audit/verify` (the admin; the MCP tool `verify_audit_log`; the line on the Audit log page) walks the files and answers whether the chain is whole, with its first and last `seq` and the last `hash`, or where it breaks. It runs `verify-audit.mjs` in a separate process, one check at a time, so a big log does not hold up the server; when the newest file's last line is not JSON (an event may be being written that moment) it checks once more before answering; a log with no file yet is whole with 0 events. When the check cannot run it answers 500.

An auditor can check a copy of the files without Purgatorium, with nothing but Node.js and `scripts/verify-audit.mjs` (in the repository, and in the image):

```bash
# on the server, inside the container
docker compose exec p9m node /app/scripts/verify-audit.mjs /app/data/audit
# on a copy of the folder
node scripts/verify-audit.mjs ./audit-copy
```

It reads every `YYYY-MM.jsonl` in the folder and prints one line of JSON and a sentence:

```
{"ok":true,"files":2,"events":4,"first_seq":1,"last_seq":4,"last_hash":"6ac5efef…","after_prune":false}
The chain is whole: 4 events in 2 files.
```

After older months were pruned, it adds `, starting after older events were pruned.` (`after_prune: true`, `first_seq` above 1). A break:

```
{"ok":false,…,"broken":{"file":"2026-12.jsonl","line":1,"reason":"hash"}}
The chain is broken in 2026-12.jsonl at line 1 (hash).
```

`reason` is `json` (not an event), `hash` (the line was changed), `prev` (a line before it is missing or was moved) or `seq` (a number skipped). The exit code is 0 when whole, 1 when broken, 2 for a wrong command line, a folder that is not there or one without a month file (`No such folder: …` or `No month file (YYYY-MM.jsonl) in …`, and `"error"` in the JSON): a mistyped path never reads as whole. To check a JSONL export, save it under a month file's name (e.g. `2026-12.jsonl`) in an empty folder; only an export without a filter verifies, since a filter leaves lines out.

**What the chain proves:** between its first and last line nothing was changed, removed, added or reordered, unless someone wrote the hashes anew.

**What it does not prove:** whoever is root on the host, or has broken into Purgatorium's container, can rewrite the files, compute every hash again, or cut lines off the end, and the check still passes. Removing the oldest files looks like a prune; each real prune leaves an `audit.pruned` event naming the file and its last hash, which must be the `prev` of the first line left. A rewrite shows only against a hash kept somewhere else:

- forwarding (`AUDIT_SYSLOG`): your collector has every event and, once a day, an `audit.head` event with the newest `seq` and `hash`;
- the line `[audit] head: seq … hash …` that Purgatorium writes to its own log at start and once a day (`docker compose logs p9m`; on the same host, and rotated);
- a `seq` and `hash` you note down from time to time, outside the server. To compare later, find that `seq` in the files (`grep '"seq":1234,' data/audit/*.jsonl`) and check that its hash is the one you noted.

The time in `at` is the server's clock: keep it synchronized (NTP). A file is never written to after a newer one: when the clock is set back across a month's end, the events go on into the newer month's file with their real time, so a file can hold times from before its month, and the chain stays whole. A clock set far ahead names a file ahead of time, and that file is pruned by its name.

## The executor's own log

The executor (the container that does Purgatorium's Docker and host work, `p9m-executor`) keeps a log of its own, in the same format and with its own hash chain: `data/executor/audit` (`/app/data/executor/audit` in its container). It records each call the web made that changed something or was refused (`executor.<operation>`, e.g. `executor.sandbox.stop`; a call that only read is recorded only when it was refused, with the rule it broke in `detail.rule`; `executor.registry.token` for each token that may push or delete, with `repository` and `actions`, and for each refused registry password), and its own work (backups, pruning, registry cleanup). Check it as the web's:

```bash
docker compose exec p9m-executor node /app/scripts/verify-audit.mjs /app/data/executor/audit
```

Every few seconds the web fetches the events the executor wrote and records them again in its own log, as they were, with the executor's `seq` in `detail.executor_seq`: so they are on the Audit page and forwarded with the rest. The web keeps how far it got in `data/audit-executor-cursor.json`, after each fetch (up to 500 events); after a restart of the web it goes on from there. What it guarantees and what it does not:

- **At least once.** An event is never skipped while the executor keeps it, but it may come twice: when the web stops between writing a fetch's events and keeping its cursor, or cannot keep the cursor, that whole fetch comes again. `executor_seq` with the executor's start (`boot` in `audit.executor_gap`) tells a repeat.
- **Nothing passed over unwritten.** When the web's log cannot write an event (a full disk), its cursor stays before that event and the fetch is tried again every few seconds; the executor's own log has it meanwhile. With `AUDIT_LOG=off` nothing is copied and nothing is waited for.
- **`audit.executor_gap`: continuity not known, not a loss proven.** It is written when the executor started again since the last fetch (events it wrote before that and the web had not fetched are in its own log only; when the web had fetched them all, nothing is missing), when the web's cursor was older than what the executor keeps, and when the cursor file could not be read or was damaged (`cursor`: `unreadable` or `damaged`; then the web goes on from the oldest event the executor keeps). No cursor file at all is a first start: no gap. The executor has no network: it never forwards anything itself.

## Forwarding

`AUDIT_SYSLOG` in `.env` sends a copy of each event to your own log collector, out of the server admin's reach: `udp://host:514`, `tcp://host:601` or `tls://host:6514` (`docker compose up -d` after changing it). Each event is one RFC 5424 message (facility log audit, app name `p9m`, message id `audit`) whose text is the event's JSON, as in the file; over TCP and TLS framed with octet counting (RFC 6587). A value that does not parse is named in Purgatorium's log at start, and nothing is forwarded.

- `tls://` always checks the collector's certificate and name against Node's built-in list of public certificate authorities; there is no setting to skip the check. `docker-compose.yml` does not pass `NODE_EXTRA_CA_CERTS`, so a certificate from your company's own CA is refused: use one from a public CA, or `tcp://` on a network you trust.
- `udp://` takes an IPv4 address, an IPv6 one in brackets (`udp://[2001:db8::1]:514`), or a name that has an IPv4 address. An event too big for one datagram is not sent, and an `audit.forward_gap` names it. Otherwise UDP confirms nothing: a collector whose port is closed may be noticed (and retried as above), but a line lost on the way, or by a collector that is down, is lost without anyone noticing. Use TCP or TLS if every line matters.
- Forwarding never holds up a request: events wait in a queue in memory (10 000 at most). While the collector cannot be reached, Purgatorium tries again (after 5 seconds, then longer, up to a minute) and logs it once (`[audit] syslog …: … (retrying, the file keeps every event)`). When the queue is full the oldest waiting events are dropped (they are still in the file), and once the collector takes events again an `audit.forward_gap` event names each range of `seq` not confirmed as sent. Beyond 32 ranges they are merged into one with `partial: true`: some events inside it were sent.
- After a reconnect an event may arrive twice: `seq` tells.
- Events still waiting when Purgatorium stops or restarts are not sent afterwards, and no event says so: a hole in `seq` at the collector does. The files on the server are the source of truth; old ranges are not sent again.
- With forwarding on, the `audit.head` event (the newest `seq` and `hash`) is written at start and once a day, and goes out with the rest. Without forwarding it is not written; the `[audit] head` line in the container's log is.

## Retention and personal data

`AUDIT_KEEP` (default `365d`) is how long the log is kept: a number of days (`730d`; `h`, `m` and `s` work too), or `forever`. Whole month files go: a month's file is removed once that month ended more than `AUDIT_KEEP` ago, so events are kept at least that long and at most a month longer. The newest file that holds an event is never removed, nor any file after it. Purgatorium looks at start and every 24 hours after, and records an `audit.pruned` event for each file it removes; the check then says the log starts at a later `seq`. A value that is not a duration counts as `365d`, with a warning at start.

The log holds e-mail addresses and IP addresses. Forgetting an account (`DELETE /users/:account`) or deleting a sandbox does not remove any line: a hash chain cannot lose a line without breaking. `AUDIT_KEEP` is the control: set it to what your privacy policy allows, and apply the same to your collector's copy.

## Backups

`data/` is not in the [backups](backups.md#what-is-backed-up-and-what-is-not), and neither is the audit log. To keep a copy off the server, forward it (`AUDIT_SYSLOG`), or copy `data/audit/` elsewhere regularly (the files only grow, so copying them again is cheap). Losing the server without either loses the log.

## When a write fails

A failed write (a full disk, a permissions problem) never stops a request: the work goes on, the event is lost, and `[audit] write failed: …` (or `[audit] cannot open the log: …`) goes to the container's log. When writing works again, the first line is an `audit.gap` event saying from when to when, and how many events were lost. A line left half-written by a crash or a failed write is moved into `data/audit/torn-<time>.txt` at the next start, or before the next write, and an `audit.recovered` event says so. While the disk stays full this is tried again once a second at most.

## Settings

| Variable | Default | |
|---|---|---|
| `AUDIT_LOG` | `on` | `off` writes nothing. Purgatorium warns at start, and `check-host.sh` lists it. The files already written stay |
| `AUDIT_KEEP` | `365d` | How long the month files are kept, or `forever` |
| `AUDIT_SYSLOG` | (empty) | `udp://host:514`, `tcp://host:601` or `tls://host:6514`: a copy of each event to that collector |

With a `docker-compose.yml` from before, without these lines, the defaults apply: the log is on, kept for a year, not forwarded. See also [Configuration](configuration.md).

## For an audit

How the log relates to the controls auditors usually ask about. It gives the records; the controls are met by what your company does with them.

| Control | What the log gives | What you still do |
|---|---|---|
| ISO 27001:2022 A 8.15, logging | Who did what, when, from where, with what result, for access and data events, refused attempts included; a hash chain that shows changes; retention by `AUDIT_KEEP` | Decide what must be logged and for how long; keep a copy out of the server admin's reach (forwarding, or copies); protect and back up that copy |
| ISO 27001:2022 A 8.16, monitoring | Filters by person, action, target, address and outcome; an export; forwarding to your own tools | Review the log, or have your collector alert on what matters (refused sign-ins, tokens made, mounts, copies); act on what you find |
| ISO 27001:2022 A 8.17, clock synchronization | Times in UTC from the server's clock | Keep the host's clock synchronized (NTP), and its collector's |
| SOC 2 CC6, logical access | Tokens, SSH keys, Docker keys, sign-ins, device approvals and the admin's work on users' sandboxes, each with its actor | Grant and review access by your own process; use the log as evidence of it |
| SOC 2 CC7, system operations | A trail of changes and data movements, failed and refused ones included; a write that failed, a torn line and a gap in forwarding are themselves recorded. A period with `AUDIT_LOG=off` is not: it shows only as a gap in time between two events, and the container's log has the warning from that start | Watch it, investigate and respond; keep evidence that you did |
| NIS2 (Directive (EU) 2022/2555) Article 21(2)(b), incident handling; for the entities under Implementing Regulation (EU) 2024/2690, its Annex, point 3.2, monitoring and logging | Of the events point 3.2.3 lists: access and sign-ins, permissions given out and taken back, the work of administrative accounts, changes to sandboxes and backups. Kept for a set period (`AUDIT_KEEP`), with a hash chain that shows changes | Everything else on that list (network traffic, the host, the stopping of a log: `AUDIT_LOG=off` is only in the container's log); review the log and set alarms; back it up and keep it from being changed; synchronize clocks; report significant incidents (Article 23) |

What it does not cover, for the same audit: what happens inside a sandbox, the host itself (its own logs, SSH, sudo), and the Docker filter's refusals (in `docker compose logs docker-filter`). A hostile admin, or an intruder with root on the host, can rewrite the files; only forwarding, or a hash kept elsewhere, shows that.
