# Backups

A sandbox can be backed up on a schedule, to storage off the server, and restored from the browser: in place, or as a new sandbox. **Whoever owns the sandbox decides** whether it is backed up and when. The backups are made with [restic](https://restic.net): encrypted, and storing only what changed since the last one.

A consistent backup needs the sandbox stopped, so the owner picks a time when that is fine. Most of the data is uploaded in the two hours before, while the sandbox runs; at the chosen time it stops, the rest goes up, and it starts again, usually within a minute or two. A sandbox that is asleep is backed up without being started.

Backups are off until the admin sets up the storage, and off for each sandbox until its owner turns them on. They are not the [archive](https://csakaszamok.github.io/p9m/0.29/archive/index.md) made when a sandbox is deleted, nor a [copy](https://csakaszamok.github.io/p9m/0.29/copy-sandbox/index.md): those stay as they are.

**Not for `qemu` sandboxes yet** (the [VM runtime for Docker Desktop on Windows](https://csakaszamok.github.io/p9m/0.29/runtimes-templates/#the-qemu-runtime)): turning their backups on, *Back up now* and a restore in place are refused with *Backups of qemu sandboxes are not available yet*, and the Overview lists them as not backed up for that reason. Archive on delete and copying work for them.

## For owners

The **Backups** page is on the users' address: `https://sbx.<domain>/backups` (`USER_HOST`). Sign in there in the browser. Ask Claude Code about backups and it gives the link. Where the admin [lets users use the web UI](https://csakaszamok.github.io/p9m/0.29/web-ui/#the-console-for-users), the same is in the sandbox's panel there. Only the owner, signed in in the browser, can turn backups on or restore one: no token and no coding agent can. Agents can read the state (see [API](#api)).

The page lists your sandboxes, each with its backups:

```
shop    On   Every day at 03:00 Europe/Budapest   about 1.2 GB in storage   [Change…]
Last    9 Dec 03:04, stopped for 1 min 10 s          [Back up now]
Backups 9 Dec 03:04   4.8 GB, 35 MB new              [Restore…]
        8 Dec 03:03   4.8 GB, 52 MB new              [Restore…]
```

Each backup shows how much data it holds (what a restore brings back) and how much it added to the storage. Since restic stores only what changed, most backups add little: what is the same as in the backup before, or in another sandbox's, is stored once. What the upload before a backup added counts for that backup. *About … in storage*, next to the schedule, adds up what the sandbox's backups added: an estimate, since data its backups share with another sandbox's counts only for the backup that uploaded it first, and the space a backup frees when it goes comes back only at the next weekly upkeep. A backup's size shows once the list of backups was read after it, usually within minutes; one made by a restic older than 0.17 shows none.

**Turn on…** offers *every day* at a time, *every week* on a day at a time, or *cron* (five fields: minute, hour, day, month, weekday). The time zone is your browser's when you save, and is shown with the schedule. Turning backups on says what it means:

> At this time the sandbox stops, usually for a minute or two. What was only in memory is lost, and a container without a restart policy does not start again by itself. Its data goes, encrypted, to the storage the administrator set up.

Turning them on is also your permission for the data to go to that storage. The first upload starts at once, while the sandbox runs; the first stop is at the chosen time. **Back up now** makes the first backup at once instead.

- **Turn off** stops new backups. The backups it has are kept.
- **Back up now** makes one at once, whatever the time and the schedule.
- The administrator limits how often (`BACKUP_MIN_INTERVAL`, a day by default): a schedule that fires more often is refused. **Back up now** is not limited.
- A failed or missed backup shows ⚠ with the reason. *Missed* means its stop could not begin within an hour of the chosen time (the upload was not done, the queue was too long, or Purgatorium was down); the upload goes on, so the next one is quicker. *Nothing new*: it was not started since its last backup.
- A visit to one of its addresses while it is backed up gets a waiting page (*being backed up*), and the app once that is done. A sandbox that was asleep and visited meanwhile is woken afterwards.
- A backup gives up after `BACKUP_MAX_STOP` (30 minutes by default) and starts the sandbox again; what was uploaded counts for the next one.

### Restoring

**Restore…** next to a backup offers two ways:

- **As a new sandbox** (the default, since it loses nothing): Purgatorium names it, as it names every new sandbox, and the page says which name it got. Nobody types one, so nobody can take a misleading address with a restore. It is made with the backup's data, and left stopped. It needs a free running place while it is made, as any new sandbox does. Host folders it had mounted are only listed beside the result: the admin adds them again under Mounts, since this server's folders may differ. Before you start it, check its apps' settings: they may write to the same outside database, or send the same mail, as the original. A disk limit an admin gave the original goes with it only when an admin restores it; for anyone else the new one has the server's (`SANDBOX_DISK`), and the page says so. Its panel shows the passwords its template generated (Portainer's, say), since they are the ones in its data; if the backup does not hold them, the page says so.
- **In place:** the sandbox goes back to that moment. Type its name to confirm. What it holds now is backed up first, and that backup is kept for seven days in addition to the others; it is listed with the date it is kept until. Its name, addresses, certificates, keys, tokens and settings stay as they are now, and so do secrets brought with `/p9m:teleport`. It is started again if it was running.

A restore goes before every backup that waits. While it runs, the sandbox cannot be started. **If it fails half way, the sandbox stays stopped**: the page says so, and offers the same or another backup to restore. A visit then gets *Sandbox is stopped*.

Where the server has [hard disk limits](https://csakaszamok.github.io/p9m/0.29/resources/#the-hard-disk-limit), a backup that does not fit into the sandbox's limit fails, and the page says why.

**If Purgatorium is restarted during a restore as a new sandbox**, that restore does not go on (it is not resumed):

- before the new sandbox was made, nothing is made: restore again;
- while it was being made (a short moment: it is held only once it is made), it may be left as an ordinary new sandbox, empty, without any mark of the restore. Delete it, then restore again;
- once it is made and before its data is in, it stays held, as failed (*Purgatorium was stopped meanwhile*), and does not start. Purgatorium never deletes it by itself: delete it, then restore again;
- once its data is in and it is let go, it is a whole sandbox like any other, even if the page did not say so yet. Its data in but not let go yet: it stays held, as failed, like the case above.

A backup can be restored only onto the same runtime, and only if this server's sandbox image is the backup's or newer. A sandbox made from a template Purgatorium has removed since can be restored like any other: its apps and data come from the backup, and the new sandbox shows the `empty` template. One made from a template of your own that the server no longer has cannot be restored as new until the administrator puts the template back.

To get a single file back, restore as a new sandbox and take the file from there.

### Deleted sandboxes

When you delete a sandbox that has backups, they are kept for `BACKUP_KEEP_DELETED` (30 days by default). They are listed below your other sandboxes, under *Deleted sandboxes*, with the date they are kept until, and can be restored as a new sandbox: under a new name, or, with **Under its old name** ticked, under the deleted sandbox's own, so that its addresses are the same again. That works only while the name is free; the name of a removed sandbox stays its owner's. A new sandbox with the deleted one's name sees none of its backups.

## For the admin

### Setting up the storage

One storage for the whole server, in `.env`, then `docker compose up -d`:

| Variable              | Default      | Description                                                                                                                                                                                                                                                      |
| --------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BACKUP_REPOSITORY`   | (empty: off) | Where the backups go, as restic names it: `s3:https://<host>/<bucket>`, `sftp:<user>@<host>:/<folder>`, another of restic's storages (`b2:`, `azure:`, `gs:`, `rest:`, `swift:`), or the full path of a folder on the host. Empty: backups are off and not shown |
| `BACKUP_PASSWORD`     | (empty)      | The key the backups are encrypted with. With a repository but no password backups stay off, and Purgatorium warns at start                                                                                                                                       |
| `BACKUP_MIN_INTERVAL` | `24h`        | How close together two scheduled backups of a user's sandbox may be. The admin's own sandboxes are not limited                                                                                                                                                   |
| `BACKUP_KEEP`         | `7`          | Backups kept per sandbox                                                                                                                                                                                                                                         |
| `BACKUP_KEEP_DELETED` | `30d`        | How long a deleted sandbox's backups are kept                                                                                                                                                                                                                    |
| `BACKUP_MAX_STOP`     | `30m`        | The longest a backup may keep a sandbox stopped                                                                                                                                                                                                                  |

The storage's own credentials go in `backup/storage.env`, next to `docker-compose.yml`, as `KEY=value` lines. They are given to restic's container as its environment, and to nothing else. A name that could choose a program to run is refused, and with it every backup and restore, until you remove it (`docker compose logs p9m-executor` names it): `PATH`, `HOME`, `ENV`, `BASH_ENV`, `LD_*`, `RESTIC_PASSWORD_COMMAND`, `RESTIC_FROM_PASSWORD_COMMAND`, `RESTIC_REPOSITORY_FILE`, `RCLONE_*`, `AWS_CONFIG_FILE`, `AWS_SHARED_CREDENTIALS_FILE`, `GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES`, `SSH_ASKPASS*`, `SSH_SK_HELPER`, `SSH_PKCS11_HELPER`, `OPENSSL_*`. For SFTP, put the private key and a `known_hosts` file in `backup/ssh/` (mounted as restic's `~/.ssh`).

An S3 example:

```
# .env
BACKUP_REPOSITORY=s3:https://s3.eu-central-1.amazonaws.com/acme-p9m-backups
BACKUP_PASSWORD=<a long random string>
```

```
# backup/storage.env (chmod 600)
AWS_ACCESS_KEY_ID=<access key>
AWS_SECRET_ACCESS_KEY=<secret key>
```

**The host's Docker needs seccomp** (Docker's own packages have it): without it no backup, restore or copy is made, and the error says so ([Security](https://csakaszamok.github.io/p9m/0.29/security/index.md)).

**Make the bucket first**: restic waits for a bucket that does not exist, and Purgatorium gives up on the storage after five minutes. In an existing bucket Purgatorium makes the repository itself, with the first backup.

Keep `BACKUP_PASSWORD` somewhere other than this server

**Without it the backups are unreadable**, by you as well. If the server is lost, `.env` is lost with it. Keep a copy in a password manager or a safe, together with the storage's credentials.

**Use storage the server cannot erase.** Whoever takes over the server has `storage.env`, and could delete the backups with it. Turn on S3 versioning with a lifecycle rule that removes old versions after a while, or S3 Object Lock, so that deleted backups can be brought back; give the server's key no right to delete versions. A folder on the server's own disk is lost with the server: use it only for another machine's disk mounted there.

Purgatorium remembers, in `data/executor/backup-repositories.json`, every repository it has reached (as a hash: `BACKUP_REPOSITORY` may hold a password). If one of them is later empty or missing (a disk that is not mounted, an emptied bucket), backups fail instead of starting a fresh repository there. To start a new one on purpose, delete that file: **it forgets every remembered repository**.

`check-host.sh`, run in the Purgatorium folder, warns while backups are off.

### What is backed up, and what is not

A backup holds every volume of the sandbox's compose project (its own Docker's images, containers and volumes, and `/root`, `/home`, `/srv`, `/opt`), and the files of its folder in `opt/sandboxes` (its compose file, certificates, keys and settings), with a manifest of its owner, runtime, template, limits (the disk limit too, if an admin gave it one of its own) and sleep times.

Not in it:

- `claude_secrets`, the secrets a project brought with `/p9m:teleport`: never backed up, emptied or loaded. Teleport again into a sandbox restored elsewhere.
- The sandbox's SSH host keys: a sandbox made from a backup gets new ones.
- Host folders the admin mounted into it (Mounts): the page says *Not backed up: the server's folders mounted into it*.
- What was only in memory.
- **Purgatorium's own folders**: `data/` (the [audit log](https://csakaszamok.github.io/p9m/0.29/audit-log/#backups) too), `.env`, `certs/`, `backup/`, `dynamic/`, `opt/archive/` and the registry's images (the `registry_data` volume). A saved `data/` that is put back is held to [the rule for upgrades](https://csakaszamok.github.io/p9m/0.29/upgrading/index.md) too: keep `data/executor` with it. Save them by other means, if you need more than the sandboxes after losing the server: the [restore below](#after-losing-the-server) needs only the backups and the settings. The key the registry's tokens are signed with (the volumes `p9m_registry_key` and `p9m_registry_cert`) needs no backup: without it a new one is made at the start, and `docker login`s, passwords and images go on.

### When they run

- The **upload ahead** of a running sandbox starts two hours before its chosen time; for a first backup, as soon as backups are turned on. At most two at once.
- The **stop** begins at the chosen time, at the latest an hour after it; at most two at once. It stops the sandbox, uploads what changed since the upload ahead, and starts it again. A sandbox that is asleep or in deep sleep is not started afterwards, and is backed up whenever its turn comes.
- While stopped for a backup, a sandbox keeps its running place, so starting it again cannot be refused.
- If it is started meanwhile (a visit that came just as it stopped), that backup is void and is made again.
- **If Purgatorium stops during a backup**, at its next start it removes restic's leftover container and starts the sandboxes it had stopped. A sandbox being restored stays stopped, as a failed restore.
- Deleting a sandbox ends its backup or restore first.

After each backup the older ones go: `BACKUP_KEEP` per sandbox, and a deleted sandbox's after `BACKUP_KEEP_DELETED`. Deleted means that this Purgatorium recorded its deletion (in `data/executor/backups-deleted.json`): the backups of a sandbox that merely is not on this server are never removed. Weekly, when no backup is due for three hours, the **upkeep** frees space (`restic prune`) and checks the repository and 5% of its data (`restic check`). One that failed is tried again after a day; after 14 days without one that went well it waits only for 30 quiet minutes. How the last one went is in `data/executor/backup-upkeep.json`. After each upkeep that went well, and once when none is known yet (after the first backup, or after upgrading), the size of the whole storage is measured (`restic stats --mode raw-data`) and kept there too, with its time: a measurement that fails keeps the last size and is logged, and fails neither the upkeep nor a backup.

### The admin's panel and overview

On a sandbox panel's **Details** tab, the admin has the same **Backups** section as the owner's page. The admin turns on backups only for the admin's own sandboxes (a user turns on theirs on their page), and can turn anyone's off, back one up now, and restore one in place. A user's sandbox is restored as a new one only with its owner's permission, as for [copying](https://csakaszamok.github.io/p9m/0.29/copy-sandbox/#the-owners-permission); a user's deleted sandbox only by its owner. The admin's own deleted sandboxes are restored on `/backups`, which the admin's session reaches too.

The **Overview** page has a **Backups** section: every sandbox, whether its backups are on, its last success and its problem, the deleted sandboxes whose backups are kept and until when, how the last upkeep went, and what the whole storage takes as last measured (*Storage: 3.4 GB (measured 12 Dec 15:10)*). The Overview never runs restic: the size is from the last measurement. A sandbox's *about … in storage* is an estimate (see [For owners](#for-owners)); the storage's size is what the repository really takes, so the sandboxes' estimates need not add up to it. A card at the top says how many sandboxes have a problem, and when the upkeep failed. The sandbox list shows ⚠ after the status of one whose backups have a problem.

### API

| Method | Path                                   | Description                                                                                                                                                                                                                                                                                                                                                                                    |
| ------ | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`  | `/sandboxes/:name/backups`             | On or off, the schedule (`cron`, `time_zone`, `text`), the last backup and restore, the backups (each with `size`, its data in bytes, and `added`, what it added to the storage; `null` when unknown), `stored`: about what the sandbox's backups take in the storage, and `can`: what the caller may do now. Anyone who sees the sandbox, tokens too; 404 while backups are off on the server |
| `PUT`  | `/sandboxes/:name/backups`             | `{"enabled": true, "cron": "0 3 * * *", "time_zone": "Europe/Budapest"}` turns them on or changes when, from now on; `{"enabled": false}` turns them off. Admin: on only for its own sandboxes                                                                                                                                                                                                 |
| `POST` | `/sandboxes/:name/backups`             | Back up now (admin); 202                                                                                                                                                                                                                                                                                                                                                                       |
| `POST` | `/sandboxes/:name/backups/:id/restore` | `{"in_place": true, "confirm": "<its name>"}`: in place; `confirm` is checked when given. `{"as_new": true}`: as a new sandbox, which Purgatorium names; the answer has the name. A name (`as`) is refused (400). Admin; 202. Another's as new without its owner's permission: 403 `consent_required` with the `url` to send them                                                              |

The changing ones are the admin's, with `ADMIN_TOKEN` or signed in: a personal access token only reads, even one the admin made; owners use their page. The sandbox list and record get a short `backup` field (`enabled`, `last_success`, `problem`), and the admin's `GET /sandboxes/summary` a `backups` field (`upkeep`, `storage`: `{ size, measured_at }` or `null`, `deleted`, `problem`). Of the four routes, only `GET` is an MCP tool, `get_sandbox_backups`. Deleted sandboxes have no route: they are restored on `/backups`.

## After losing the server

On a new server, set up Purgatorium with the old one's `BACKUP_REPOSITORY`, `BACKUP_PASSWORD`, `backup/storage.env` (and `backup/ssh/`) and `SANDBOX_PREFIX`, and your own templates the sandboxes were made from. Then, in the folder of `docker-compose.yml`:

```
docker compose exec p9m-executor node /app/scripts/restore-backups.mjs list
```

lists the sandboxes the repository has backups of: name, owner, newest backup, backup id, and whether something of it is here already. It never makes a repository.

```
docker compose exec p9m-executor node /app/scripts/restore-backups.mjs restore p9m-shop p9m-blog
docker compose exec p9m-executor node /app/scripts/restore-backups.mjs restore --all
```

restores the newest backup of each one named (by name, name without the prefix, or backup id), or of all of them. Each comes back under its former name and owner, without the owner's permission (it is the same sandbox in its own place), and is left stopped; the owner's sandbox quota is not applied. It refuses a name that exists here. An owner who cannot sign in to this server is refused: add them to `OIDC_ALLOWED_*` first. A name that several sandboxes had (one deleted, then the name used again) needs the backup id from `list`. One whose owner is recorded with `$$` needs `--owner='<address>'` ([why](https://csakaszamok.github.io/p9m/0.29/upgrading/#to-0260-the-login-service)). The exit code is 0 when all were restored, 1 when any was not, 2 for a wrong command line.

**A backup is restored whatever version of Purgatorium made it**: [one minor version at a time](https://csakaszamok.github.io/p9m/0.29/upgrading/index.md) is for `data/`, not for backups, since a sandbox is made new around its data. If the backup is more than one minor version older, from a newer version, or from before 0.26.0 (those do not name theirs), the script says so among its notes. If something in an old one does not work, restore it on a new install of the version the note names, then upgrade that.

What comes back: the data, the disk limit an admin gave it (a higher one if its data may not fit, and the script says so), the backup id and schedule, the app names it was granted (one that clashes here is listed, not active), the SSH keys it was made with, the passwords its template generated, and its template's stack. What is new: its certificates, SSH host keys, generated SSH key (download it again), tokens and registry password. A project tied to it with `/p9m:init` needs `/p9m:init` again. The keys an owner has under **Settings → SSH keys** are in no backup: each owner adds theirs again there. If you saved the old server's `data/login/ssh-keys.json` (before 0.26.0 `data/ssh-keys.json`), you can bring all of them back instead, **before you restore the sandboxes**: put it into the new server's `data/` (not `data/login/`) as `ssh-keys.json` before its first start. Once it has started it has a list of its own: `docker compose stop p9m-login`, move `data/login/ssh-keys.json` away, put the old one into `data/`, then `docker compose up -d`. Keys added on the new server since then are lost, and a sandbox that is here already gets the old ones only when its owner next adds or deletes a key. Host folders it had mounted are only listed: add them again under Mounts, since this server's folders may differ.

**`--all` also brings back sandboxes deleted on the old server** whose backups were still kept: the repository does not know of a deletion. Delete them again. `list` shows them like the others, usually with an older newest backup.

### The old server must be gone

**Two servers must never write for one sandbox.** So, without more, a sandbox restored by the script is marked as another server's (`foreign` in its `backup.json`): this server makes and forgets none of its backups, and its backups cannot be turned on, nor can it be restored in place (that begins with a backup; only a restore that failed can be done again), until you confirm that the old server will never run again:

```
docker compose exec p9m-executor node /app/scripts/restore-backups.mjs old-server-is-gone p9m-shop
docker compose exec p9m-executor node /app/scripts/restore-backups.mjs old-server-is-gone --all
```

That takes the mark off, and turns its backups on if they were on at its last backup, with the same schedule. If you already know the old server is gone, restore with the flag instead:

```
docker compose exec p9m-executor node /app/scripts/restore-backups.mjs restore --all --old-server-is-gone
```

The repository shows how backups were set at the last backup, not later: if the owner turned them off after it, they come back on. Its owner can turn them off on the page.

A marked sandbox that is deleted here leaves its backups in the storage: this server records no deletion for it, so they are never removed. Confirm with `old-server-is-gone` before deleting one, or remove its backups by hand.

### If a restore stops half way

While the script restores a sandbox, its page shows it as failed: do not delete it then. If a restore fails, or the script is stopped (Ctrl-C), the sandbox stays held, as failed, and does not start. Restore it again in place, on its Backups page (or with the API), or delete it and run the script again. If the script was killed outright, so that it could not note the failure, restoring in place is refused: delete the sandbox and run the script again.
