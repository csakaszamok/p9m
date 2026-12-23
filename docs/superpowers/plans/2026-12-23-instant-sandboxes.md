# Instant sandboxes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** a new sandbox whose name Purgatorium picks is there in under a second: one that already runs is given to its user.

**Architecture:** the executor keeps `SANDBOX_POOL` ready sandboxes of the default runtime. Each has its own random name, folder, keys and network from the start, but no owner. `sandbox.create` without a name writes the owner and the SSH keys into the files of a ready one and removes its marker file; that removal is the commit. Nothing is renamed, moved or made anew.

**Tech Stack:** TypeScript on tsx, Docker Compose, vitest, bash end-to-end scripts.

**Spec:** Design 1 of `.claudecode-temp/design-instant-and-windows.md` (2026-12-22, not in git).

**Built on:** `next/0.26` after the Docker keys (`2026-12-22-inner-docker-keys.md`, plan A) and the subpaths (`2026-12-22-sandbox-subpaths.md`, plan B) are merged into it; the login service is in it. Merged names win over those below. For 0.26.0.

## What was measured

Four runs of the mended `tests/measure-pool.sh` (branch `measure/pool`, 68f44a80) on 4-CPU GitHub runners. Medians in seconds, the worst in brackets. Purgatorium's own request handling is not in the hand-out's times.

| | sysbox | sysbox-vm | kata | qemu |
|---|---|---|---|---|
| Today: the API answers | 0.98 | 1.16 | 2.66 | 1.25 |
| Today: SSH answers | 4.47 (4.94) | 2.86 (3.30) | 7.57 (7.98) | 7.27 (7.85) |
| Ready one: SSH login with the owner's new key | 0.18 (0.23) | 0.17 (0.20) | 0.21 (0.27) | 0.25 (0.28) |
| The same while two others are made | 0.17 (0.29) | 0.17 (0.32) | 0.23 (0.83) | 0.38 (1.41) |
| Today: a first app's address answers, from the request | 5.3 | 5.6 | 12.2 | 11.4 |
| Ready one: the same, from the app's start | 1.0 | 0.2 | 3.6 | 2.4 |
| Until socat is healthy, so until a new ready one counts | 19.4 | 17.5 | 22.8 | 22.3 |
| Memory of one ready one, MiB | 79 | 35 | 506 | 489 |
| CPU of one, % of a core | 3.6 | 4.3 | 0.8 (noisy host) | 12.0 |

- Pausing saves no memory, and after it socat is not healthy until its next check, 10 s later.
- **An access rule that is missing costs up to 2 s**, until Traefik's next poll. So ready ones stay in Traefik's list, closed.
- **A changed owner label makes the container anew at the next `compose up`.** So the owner is written elsewhere in the file.
- **A VM shows a file it has just read as it was for up to 1 s**: 0.99 s on kata and 0.97 s on qemu; 0.06 and 0.23 s if it was not read lately. `sysbox` and `sysbox-vm`: 0.05 s. So `keysSeen` (Task 10) stays.
- **First apps that took 9-30 s came from the script**, not from the pool: 9 s after its own unpause (above), 11-30 s after a plain `docker compose up -d` had made frps or socat anew. Compose does that under a temporary name, and Sablier shows its waiting page until it reads the names again, every 30 s. `composeUpService` removes the old container first for this reason. A ready one is neither paused nor made anew.
- SSH host keys, tokens, passwords, certificates and Docker's ID differ in each sandbox; none was in a log. `/etc/machine-id` of `sysbox-vm` is the image's in every sandbox, today too. `boot_id` is the host's on `sysbox` and `sysbox-vm`, as in any container.

**Other than in the spec:** the owner is in an `x-p9m` block; limits, idle and deep sleep time must be the defaults; the SSH key pair and registry password are made at the hand-out; "ready" is socat's health; the folder is `Pool`.

## Global Constraints

- `SANDBOX_POOL=0..3` in `.env`; **default 0, which is off**. With 0 a create is as before.
- It is for the server's default runtime only, if that is in `POOL_RUNTIMES`.
- **All four runtimes are meant for 0.26, each switched on by itself.** Tasks 1-7 make `sysbox` whole and shippable. Tasks 9, 10 and 11 each add one name to `POOL_RUNTIMES`, in a commit that is merged only when `tests/pool.sh` was green for it on a runner. One is left out of the release by leaving out that commit. The docs advise 1 for `sysbox` and `sysbox-vm` (2 if sandboxes are often made within 20 s of each other), and 0 for `kata` and `qemu`, or 1 where 500 MiB can be spared.
- **Only names Purgatorium gives.** A ready one is given only when: no name in the request; the default runtime; a template with neither services nor a `before_script` (`empty`); CPU, memory, idle time and deep sleep time equal to those it was made with; no restore job. Extra `ssh_keys` are allowed. Anything else, or an empty pool: an ordinary create, never an error.
- A ready one belongs to nobody. For users, tokens **and the admin** every operation on it is "not found".
- A user's create, start or wake never waits for a refill, and is never refused because of the pool.
- Ready ones are never paused, renamed or moved. `docker-filter` gets no new right. One that was claimed, given or failed never goes back to the pool.
- Speed, on the runners of the measurement: without a name and with a ready one, the API answers in at most 0.5 s and an SSH login is done within 1 s of the request (medians). With an empty pool a create is at most 50 ms slower than before.
- Unit tests and `npm run typecheck` run on p9m.dev only (`bash .claudecode-temp/remote-test.sh <files>`); `tests/*.sh` on CI runners, started by the controller.
- Plain English everywhere. The old project name appears nowhere. Commits end with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`. Only the controller pushes.

## Review Focus

1. **Two creates and the pool's round at the same moment.** One sandbox must never get two owners' files. Test in Task 4.
2. **Power is lost during a hand-out.** No sandbox may come back without a marker and without its owner, or with half of its keys. Test in Task 4.
3. **Somebody learns a ready one's name** and opens its app address, SSH address, details or shell, the admin too. All say "not found", and nothing wakes. Tests in Tasks 1 and 7.
4. **Docker, Sablier or the host restarts; `SANDBOX_POOL` goes back to 0; Purgatorium is updated; Docker refuses a removal.** No dead one is given, and none without an owner runs for ever. Tests in Tasks 4 and 5.
5. **A given sandbox goes through its whole life:** idle time changed, sleep, deep sleep, image move, backup and restore as new, copy, delete. Its owner stays right, and its container is not made anew. Tests in Tasks 2 and 7.

## How it works

**Folder.** `opt/sandboxes/Pool/<name>/`, for life, also after it was given. No owner's folder has a capital letter. No dot, because `check-host.sh`, the tests and admins look for `opt/sandboxes/*/<name>`. Plan B's subpaths and the filter's `ownFolder` take this `<owner>/<name>` form.

**Marker.** `pool.json` in it: `{ "state": "filling" | "ready" | "claimed" | "dropping", "key": "<hash>", "madeAt": "<ISO time>", "failures": 0, "error": "" }`. Only forwards: `filling`, `ready`, `claimed`, then the marker goes; from each of them to `dropping`; never back. While the marker is there the sandbox is nobody's. A folder without one whose file names no owner (label `p9m-pool` and no `x-p9m`) is nobody's too, and is dropped.

| At the hand-out | |
|---|---|
| Written | owner and creation time (`x-p9m`), a new incarnation, `ssh-extra-keys`, `authorized_keys` in place |
| Made then | the generated SSH key pair, the registry password and its hash |
| Kept | SSH host keys, tokens, certificates, network, addresses: its own, seen by nobody. 100 to 230 log lines from before the owner, scanned for its secrets by `tests/pool.sh` |

**When Purgatorium stops or changes**

| What happens | Ready ones |
|---|---|
| `docker compose down`, `stop` or a crash | They run on, as all sandboxes do |
| Start, same key | `ready` ones are kept and checked; all others with a marker are removed |
| Start after an update, a new image or another setting | The key differs: all are removed, then made anew one at a time |
| `SANDBOX_POOL=0` or a smaller number | The surplus is removed at the start |
| Sablier, Docker or the host restarts and stops them | The round, once a minute, starts them again; after two failed starts one is removed |
| Docker refuses a part of a removal | Tried again with growing pauses, and named on the admin's Overview until it is gone |
| Rollback to a release without the pool | The admin runs `scripts/leave-pool.mjs` first (Task 6); else only the admin sees given ones there |

Order: 1 to 7 (`sysbox` whole), then 8 and 9, then 10, then 11.

---

### Task 1: Folders that are nobody's

**Files:**
- Modify: `services/sandboxPaths.ts`, `services/appAccess/{hosts,traefik}.ts`, `services/{sandboxNames,sandboxSubnet,appNames,otherPrefix}.ts`, `services/egress/gateways.ts`, `services/executor/{systemBase,list}.ts`, `services/docker.ts`, `services/summary.ts`
- Test: `tests/services/poolFolders.test.ts`

**Interfaces:**

```ts
export const POOL_DIR = 'Pool'
export const POOL_MARKER = 'pool.json'
/** Every sandbox somebody has. As today, but without those with a marker */
export function listSandboxDirs(): SandboxDirEntry[]
/** Those without an owner too: for what is taken (names, addresses, bases), never for what is shown or done */
export function allSandboxDirs(): Array<{ name: string; dir: string; nobodys: boolean }>
/** Where it is; of a ready one too */
export function sandboxDir(name: string): string | null
/** null for a ready one, as for one that is not there */
export function ownerOfSandbox(name: string): string | null
```

Decisions:
- **Uses `allSandboxDirs`:** `existingRawNames`, `problemNow` and the middlewares of `appAccess/traefik.ts`, name conflicts in `appNames.ts`, `freeSubnet`, `freeEgressIp` and the gateways' rules at the start in `egress/gateways.ts`, `basesInUse` and `otherPrefix`, plan B's `ensureHolder` round and `foldersMissing`. **Everything else keeps `listSandboxDirs`:** lists, summary, quota, owners, audit, backups, locks, keys, wake, deep sleep, egress actions and ping, app names of a sandbox, all migrations (a ready one is replaced, not migrated).
- Traefik's middleware of a ready one is always the `forwardAuth` one. `ownerOf` in `hosts.ts` falls back to `'admin'` today; it now returns null and `accessOfHost` returns null with it; `decide` answers 404.
- `listManagedContainers` leaves out containers of ready ones, so list, usage, quota and disk samples follow; the create's name check asks with `{ nobodys: true }`.

- [ ] **Step 1: Write the failing tests**

```ts
// a tree with alice/k3x9q2, Pool/a1b2c3 with a marker, Pool/d4e5f6 without one (given to bob), Pool/g7h8i9 with neither marker nor owner
it('listSandboxDirs gives k3x9q2 and d4e5f6 (bob\'s), not a1b2c3 or g7h8i9', () => {})
it('ownerOfSandbox: null for a1b2c3, and its owner as soon as the marker is gone (nothing cached)', () => {})
it('its name, its /28 and its egress address are taken; its base is in use', () => {})
it('Traefik gets access-a1b2c3 with forwardAuth, also when its remembered access is public', () => {})
it('decide for an app host of a1b2c3: 404 for no cookie, a user and the admin', async () => {})
it.each(EVERY_NAMED_OP)('%s on a1b2c3 as the admin: 404, the operation is not called', async op => {}) // from ACCESS in checks.ts
it('wake, the TCP gateway and /activate say "not found" for a1b2c3 and start nothing', async () => {})
it('Docker\'s list without its four containers; with { nobodys: true } all are there', async () => {})
it('only the files above call allSandboxDirs', () => {})
```

- [ ] **Steps 2-4:** Run: FAIL. Implement. Whole suite and type check: PASS. **Step 5:** Commit: `Sandboxes that belong to nobody are in no list`

---

### Task 2: The owner is read from the file, in one place

**Files:**
- Create: `services/sandboxIdentity.ts`
- Modify: `services/sandboxPaths.ts` (`ownerOfCompose` goes), `services/docker.ts`, `services/deepSleeping.ts`, `services/sandboxSsh.ts`, `services/backup/serverRestore.ts`, `scripts/clone-sandbox.mjs`
- Test: `tests/services/sandboxIdentity.test.ts`

**Interfaces:**

```ts
export interface Identity { owner: string; createdAt: string }
/** From x-p9m when it is there, else from the labels p9m.owner and p9m.created_at */
export function identityOf(composeText: string): Identity
/** The text with the block x-p9m: { owner, created_at }; every other line as it was */
export function withIdentity(composeText: string, id: Identity): string
export const NOBODY = 'p9m-pool'   // the owner label of a sandbox made for the pool
```

Decisions:
- `x-p9m` is a top-level block of the compose file. Compose does not compare it, so a later `compose up` does not make the container anew (Task 7 shows it). The label stays `p9m-pool` for life.
- The owner is written as the create writes the label today (JSON, `$` as `$$`).
- `listManagedContainers` takes both from the folder when there is one, else from Docker's labels. An ordinary create writes no `x-p9m`.

- [ ] **Step 1: Write the failing tests**

```ts
it.each(['a@b.c', 'a$b@c.d', 'o\'neil@x.y', 'admin'])('withIdentity then identityOf gives back %s', o => {})
it('without the block: the labels, as today, for the recorded files', () => {})
it('written twice: there once, and every other byte as it was', () => {})
it('the list says the owner of the file when Docker\'s label says p9m-pool', async () => {})
it('deep sleep, sandboxSsh, a restore and a copy of a given one name its owner, never p9m-pool', async () => {})
it('no other source file reads the labels p9m.owner and p9m.created_at', () => {}) // reads the sources
```

- [ ] **Steps 2-4:** Run: FAIL. Implement. Whole suite and type check: PASS. **Step 5:** Commit: `A sandbox's owner is read from its file, not from Docker's label`

---

### Task 3: The create in two halves, and a sandbox made for nobody

**Files:**
- Create: `services/executor/pool/marker.ts`
- Modify: `services/executor/sandboxOps.ts`, `services/executor/events.ts`, `services/executor/{ops,schema}.ts`, `services/sandboxCreate.ts`, `services/sandbox.ts`
- Test: `tests/services/executor/pool/make.test.ts`, `tests/services/executor/sandboxCreate.test.ts`

**Interfaces:**

```ts
// sandboxOps.ts
export interface MakeArgs { rawName: string; dir: string; owner: string; template: string; runtime: string; limits: Limits; idleTimeout?: string; deepSleepAfter?: string; innerStack: boolean }
export function makeSandbox(a: MakeArgs, beforeUp: () => Promise<void>): Promise<Made>             // checks to compose up
export function makeItTheirs(dir: string, o: { name: string; ownerKeys: string[]; sshKeys?: string[] }):
  Promise<{ incarnation: string; registryPassword: string; sshPrivateKey?: string }>
// marker.ts
export interface Marker { state: 'filling' | 'ready' | 'claimed' | 'dropping'; key: string; madeAt: string; failures?: number; error?: string }
export function newPoolDir(name: string, key: string): string      // Pool/.new-<name> with its marker, then renamed
export function readMarker(dir: string): Marker | null
export function writeMarker(dir: string, m: Marker): void          // writeFileDurable: synchronous, on the disk when it returns
export function dropPoolSandbox(name: string): Promise<void>       // can be called again after any failure
export function makeReady(key: string): Promise<string>            // makes one, waits until ready; its name
```

Decisions:
- `makeItTheirs` is the owner's part of today's create: extra keys, generated key pair, `authorized_keys`, `registry.hash`, incarnation. An ordinary create runs it as `beforeUp`, in today's order. `makeReady` only writes an empty `authorized_keys` there.
- **`rawName` of `sandbox.create` becomes optional.** Without it the executor draws the name after its own list, and draws again up to three times when the name was taken or is being cleaned up. This loop leaves `sandboxCreate.ts`.
- A pool folder never exists without its marker under its real name: it is made as `.new-<name>` and renamed. A removal writes `dropping`, takes down the containers, the networks, the volumes and plan B's holder and `<project>_system`, and only when Docker has none of them left renames the folder to `.gone-<name>` and deletes it. So its name, its /28 and its address stay taken as long as anything of it is there. An error is counted and kept in the marker, and thrown.
- **Ready** means: every container of the project runs and socat is `healthy`, asked from Docker every second for at most 120 s. The executor has no network to try SSH itself; socat is healthy only once the tunnel is up, 16-22 s after the start (15 s of it on purpose; that stays).
- `announceStarted` and the start events are not sent for a folder with a marker, and the web's snapshot leaves it out. A fill is logged, not audited.

- [ ] **Step 1: Write the failing tests**

```ts
it('an ordinary create: the same calls in the same order, and the same files, as recorded before', async () => {})
it('no rawName: one is drawn; taken twice, the third is made; taken three times: 503', async () => {})
it('makeReady: owner label p9m-pool, no x-p9m, empty authorized_keys, no ssh-key, no registry.hash, no incarnation', async () => {})
it('the marker says filling until socat is healthy, then ready', async () => {})
it('socat is not healthy in 120 s: containers, volumes, network and folder are gone, and the error says why', async () => {})
it('killed at each step: there is never a folder in Pool with a sandbox\'s name and without a marker', async () => {})
it.each(['a container', 'a network', 'a volume', 'the holder', 'the folder'])('%s cannot be removed: dropping, failures 1, the error kept, the /28 still taken; the second call ends it', async w => {})
it('no started event and no line in the journal for a ready one', async () => {})
it('the filter takes the recorded bodies of a pool sandbox of each runtime, and refuses one that mounts another\'s subpath in Pool', () => {})
```

- [ ] **Steps 2-4:** Run: FAIL. Implement. Whole suite and type check: PASS. **Step 5:** Commit: `The create is split: what is made, and what is its owner's`

---

### Task 4: The hand-out

**Files:**
- Create: `services/executor/pool/give.ts`
- Modify: `services/executor/sandboxOps.ts` (`createSandbox` asks the pool first), `services/executor/checks.ts`
- Test: `tests/services/executor/pool/give.test.ts`

**Interfaces:**

```ts
/** What a create must be to take a ready one; the text says why not, for the log */
export function whyNotReady(a: CreateArgs, made: PoolSpec): string | null
/** null: none could be given; the ordinary create goes on */
export function giveReady(a: CreateArgs, ownerKeys: string[]): Promise<CreatedSandbox | null>
export function addReady(name: string): void        // Task 5 calls it when one is ready
export const readyNow: () => readonly string[]
export interface PoolSpec { runtime: string; template: string; limits: Limits; idleTimeout: string; deepSleepAfter: string }
```

The steps of `giveReady`, in this order:
1. In one go, without an `await`: take the oldest name out of the list, put it into the set `claimed`, and `writeMarker` with `claimed`. From here on a crash removes it.
2. Read its key again and inspect its containers, all at once: all run. Else it is dropped, and the next one is tried.
3. `makeItTheirs`, and the compose file through `withIdentity`.
4. The runtime's own wait, if it has one (Task 10).
5. Everything is on the disk: each file is synced, then the folder.
6. **Delete the marker and sync the folder: the commit.** Then `forgetSandboxDir(name)`, `announceStarted`, the answer, and a refill is asked for.

Decisions:
- **Nobody is claimed twice.** A name never leaves `claimed` while the process lives, and `addReady` refuses a name in it or whose marker does not say `ready`.
- **How the files are written.** The compose file, `registry.hash`, `incarnation` and `ssh-key` go through `writeFileDurable`, with the mode each has today. `authorized_keys` is written in place and synced: the sandbox has that file itself mounted, so a rename would leave it with the old keys.
- An error before step 6: that one is dropped in the background, and the ordinary create goes on, as if the pool had been empty. After it, the sandbox is whole and in its owner's list.
- **An answer lost on its way to the web** ends as it does today for every create: it is in its owner's list, the request fails, a creator token's list lacks it, and a retry makes another one. The pool does not make this worse, so no receipt is built here.
- A login is never tried: a few refused ones shut out all clients.
- Checks, proof, quota, audit event and creator token's list stay where they are.
- Idle and deep sleep times are compared as they would be written for this owner (after `cappedSleepDefault`).
- Log: `[create] k3x9q2 given in 0.21 s: …`, or `[create] … made in …, not from the pool: <why>`.

- [ ] **Step 1: Write the failing tests**

```ts
it('gives a ready one: owner, creation time, keys, a new incarnation; the marker is gone; the same answer fields as an ordinary create', async () => {})
it('two creates at once, two ready: two different names; one ready: one given, one made', async () => {})
it('the inspect is held; poolRound and addReady run, then a second create: it gets another one, and the first\'s files have one owner', async () => {})
it.each(['a name', 'another runtime', 'the starter template', 'other cpus', 'other memory', 'another idle_timeout', 'another deep_sleep_after', 'a restore job'])('%s: an ordinary create', async w => {})
it('ssh_keys given: they and the owner\'s keys are in authorized_keys, and nothing else but the generated one', async () => {})
it.each([1, 2, 3, 4, 5])('an error in step %i: the create still answers 201 with another name, and that one is dropped', async n => {})
// a file system that forgets what was not synced; cut before and after every fsync, rename and unlink
it.each(CUTS)('power lost at %s, then a start: gone, or an ordinary sandbox with owner, keys and incarnation whole', async c => {})
it('authorized_keys keeps its inode', async () => {})
it('the answer is lost after the commit: it is in its owner\'s list, whole, and the next create gives another one', async () => {})
it('a container of it does not run: it is dropped, the next one is given; none runs: an ordinary create', async () => {})
it('no proof, or a statement of another owner\'s keys: 401 or 403, and the ready one is untouched', async () => {})
it('a creator token gets one, on its list; over the quota: refused, and nothing is taken', async () => {})
```

- [ ] **Steps 2-4:** Run: FAIL. Implement. Whole suite and type check: PASS. **Step 5:** Commit: `A create without a name gets a sandbox that already runs`

---

### Task 5: Keeping them ready

**Files:**
- Create: `services/executor/pool/keep.ts`
- Modify: `services/executor/background.ts`, `services/startClaim.ts` and `sandboxOps.ts` (say when a create or start is under way), `services/configWarnings.ts`
- Test: `tests/services/executor/pool/keep.test.ts`

**Interfaces:**

```ts
export function poolSize(env?: NodeJS.ProcessEnv): number             // 0-3; anything else: 0 and a warning
export const POOL_RUNTIMES: readonly string[]                        // ['sysbox'] at the end of Task 7
export function poolKey(): Promise<string>                           // sha256, 16 hex digits
export function whyNoRefill(now: RefillState): string | null          // pure
export function startPool(): Promise<void>                            // after the migrations
export function poolRound(): Promise<void>                            // every 60 s, and after each hand-out
export function poolState(): { wanted: number; ready: number; filling: boolean; why?: string; stuck: Array<{ name: string; failures: number; error: string }> }
```

Decisions:
- **The key is made from content, not from names:** every file a create would write (compose, `frps.toml`, `Corefile`, `daemon.json`, `envoy.yaml`), rendered with fixed stand-ins for name, tokens, addresses and date; the bytes of the template's files; the runtime file's bytes; the ID of every image in the compose file; `HOST_ADDRESS`, which is in the certificates; `PoolSpec`; Purgatorium's version.
- A default runtime that is not in `POOL_RUNTIMES`: size 0, and the log says so.
- **One round at a time**, under one lock with the start's clean-up and the refill; a call meanwhile asks for one more round after it.
- **At the start**, after the migrations and plan B's `startRefused`: `.new-…` and `.gone-…` folders go; everything of the pool's is dropped but `ready` ones with this key, up to `SANDBOX_POOL`. Those are started if they do not run, and join the list when Task 3's "ready" holds. With `SANDBOX_POOL=0` this runs too: then all are dropped. When plan B's `foldersMissing` holds, nothing is removed.
- **A refill** makes one at a time and does not start while: a create, start or wake is under way; the running sandboxes plus ready ones would pass `SANDBOX_MAX_TOTAL` (if set); available memory less one default memory limit would be under 2 GiB; the disk has less than one `SANDBOX_DISK` free; a backup, an archive, a restore or a migration runs; the last three fills failed less than 10 minutes ago. CPU load is no reason: a busy server is where a create takes longest, and a refill costs one create.
- Over `SANDBOX_MAX_TOTAL` because users started theirs: each round drops one. Users' limits never count them.
- **The round** inspects the ready ones: one that does not run is started again with a plain start; after the second failure in a row it is dropped. A new key (an image pulled, a template edited) drops the old ones.
- **A removal that failed** is tried again after 1, 2, 4 … at most 60 minutes, also with `SANDBOX_POOL=0`, and at each start. It is in `stuck` until it is gone, counts as a ready one towards `SANDBOX_POOL`, and never stops a user's create.

- [ ] **Step 1: Write the failing tests**

```ts
it.each([['', 0], ['0', 0], ['1', 1], ['3', 3], ['4', 0], ['-1', 0], ['x', 0]])('SANDBOX_POOL=%s is %i', () => {})
it.each(KEY_INPUTS)('%s changed by one byte: another key', async i => {}) // each file, each image, HOST_ADDRESS, each of PoolSpec, the version
it('each environment variable that the create\'s modules read changes the key, or is on a short list with its reason', async () => {}) // reads the sources
it('other names, tokens, addresses and dates: the same key', async () => {})
it.each(REFILL_CASES)('%s: no refill, and why', () => {})
it('a start with a filling, a claimed, a dropping, an old-key and a good one: only the good one is left', async () => {})
it('a volume cannot be removed: tried again after 1, 2 and 4 minutes, in stuck meanwhile; then it is gone, also with SANDBOX_POOL=0', async () => {})
it('SANDBOX_POOL=0 at the start: none is left; sandboxes once given from the pool are untouched', async () => {})
it('2 wanted, 1 given: one refill, not two, and not before the create that took it has answered', async () => {})
it('Sablier stopped them: the next round starts them; twice in vain: dropped', async () => {})
it('users fill the server: ready ones go, no user is refused', async () => {})
it('the sandboxes\' folder is empty while Docker has sandboxes: nothing is removed', async () => {})
```

- [ ] **Steps 2-4:** Run: FAIL. Implement. Whole suite and type check: PASS. **Step 5:** Commit: `SANDBOX_POOL: ready sandboxes are kept, renewed and give way`

---

### Task 6: The setting, the dialog, the Overview, the way back

**Files:**
- Modify: `docker-compose.yml` (`SANDBOX_POOL` for `p9m-executor`), `.env.example`, `ui/app.js`, `ui/panel.js`, `routes/sandboxes/POST.ts`, `services/executor/ops.ts` (`host.info` with `want: ['pool']`, the admin's only), `tests/rollback.sh`
- Create: `scripts/leave-pool.mjs`
- Docs: `docs/{configuration,resources,sleep-wake,security,comparison,api,agent-guide,upgrading,roadmap}.md`
- Test: `tests/compose.test.ts`, `tests/ui/newDialog.test.ts`, `tests/services/leavePool.test.ts`, `tests/browser.sh`

Decisions:
- **The New dialog leaves the name empty**, with the placeholder `p9m picks a name` and the hint `leave it empty: it is there at once`. The second half shows only when a ready one could be given (`GET /runtimes` says `instant: true` for the default runtime while `SANDBOX_POOL` is over 0). A name can still be typed. Decided by the owner.
- Overview, admin only, under Host resources: `Ready sandboxes: 1 of 1 · 100 MiB`, or `0 of 1 · waiting: <why>`. What they use is shown there only, not in the owners' table. Below it, one line for each of `stuck`: its name, how often, the last error.
- The docs promise no time. They give the measured figures, with the machine they come from, and what one costs per runtime.
- **Rollback:** `leave-pool.mjs` runs in the executor's container (`docker compose exec p9m-executor`), after `SANDBOX_POOL=0` and a restart have removed the ready ones; it refuses while one is left. It puts `x-p9m`'s owner and creation time into the labels of the compose files, removes the block, and makes those containers anew with `compose up` where they run. `docs/upgrading.md` has the commands in one block; `tests/rollback.sh` runs them.

- [ ] **Step 1: Write the failing tests:** the dialog sends no `name` when the field is empty and sends a typed one; the hint in both cases; `instant` for the default runtime only; `host.info` pool refused to a user; the Overview's lines, a stuck one's too; the compose file gives the variable to the executor and to no other service; `leave-pool.mjs` refuses with a ready one left; on a tree with a given and an ordinary sandbox the first has its owner in the label and no block, the second is byte for byte the same.
- [ ] **Steps 2-4:** Run: FAIL. Implement, docs too. Whole suite and type check: PASS. **Step 5:** Commit: `SANDBOX_POOL in the settings, the New dialog, the Overview and the docs`

---

### Task 7: `sysbox`, end to end and measured

**Files:**
- Create: `tests/pool.sh`
- Modify: `.github/workflows/sysbox.yml`, `tests/e2e-pick.mjs`, `tests/e2eWorkflows.test.ts`, `services/executor/pool/keep.ts` (`POOL_RUNTIMES`: `sysbox`)

Decisions:
- `tests/pool.sh` takes `RUNTIME`, sets `SANDBOX_POOL=1`, restarts the executor and puts the setting back at its end. Tasks 9-11 run the same script.
- Red only for an answer over 3 s, a login over 5 s, or a first app that answers later than 10 s after its start (measured: 3.8 s at worst). The limits of Global Constraints are compared by hand over ten creates.

- [ ] **Step 1: Write the script.** It checks, in this order:
  1. a ready one is there within 90 s, and is in neither `GET /sandboxes` nor the Overview's counts;
  2. as the admin, its details, shell, start, delete and app address are 404, and Docker without a client certificate is refused;
  3. a create without a name gives that name; the owner's key logs in, another user's does not; the generated key and the registry password work;
  4. another ready one comes. **Identity:** two from the pool and one ordinary create are compared: SSH host keys, `/etc/machine-id`, `/var/lib/dbus/machine-id`, systemd's random seed, the journal's folder name, cloud-init's instance id, DHCP leases, host name, Docker's ID, every token, password and certificate. What is there must differ in all three;
     **logs:** before the hand-out, no log of its containers or of Purgatorium's has one of its secrets;
  5. a create with a name, and two at once, all succeed;
  6. the given one: first app and its address; idle time changed, then a `docker compose up -d` of its project, with the sandbox container's ID unchanged after both; sleep and wake; deep sleep and wake; backup and restore as new; delete. After each, the owner is right;
  7. `docker compose restart p9m-executor`: the ready one has the same name. Sablier restarted: it runs again within 90 s. `docker compose down` and `up -d`: the same name;
  8. the executor killed (`docker kill`) during a create without a name, ten times at random moments: no sandbox has two owners' keys, and none is left without a marker and without an owner;
  9. `SANDBOX_POOL=0`: `Pool` holds only given sandboxes, and no container has the label `p9m-pool` but theirs.
- [ ] **Step 2:** The controller starts it for `sysbox`. Expected: green.
- [ ] **Step 3:** Ten creates with and without the pool; the medians go into `docs/resources.md`. Over the limits of Global Constraints: stop and report, do not release.
- [ ] **Step 4:** Commit: `Ready sandboxes on sysbox`. **Up to here it can be released.**

---

### Task 8: A machine-id for every `sysbox-vm`

Worth having without the pool too: all `sysbox-vm` sandboxes have the image's `/etc/machine-id` today.

**Files:**
- In the foxglove repository: the `-sysbox-vm` image's Dockerfile and its test
- Modify here: `runtimes/sysbox-vm.yaml` (the new image), `tests/vm-runtime.sh`, `docs/runtimes-templates.md`

Decisions:
- The image ships an **empty** `/etc/machine-id`, with `/var/lib/dbus/machine-id` as a link to it. systemd then writes a random one at the first boot into the sandbox's own overlay, where it stays through sleep, deep sleep and backups. The test must show that systemd does this under Sysbox; if not, the task stops and reports.
- Existing sandboxes keep their old id, and copies and restores as new keep the original's. The docs say so, and how to change it: `rm /etc/machine-id && systemd-machine-id-setup`, then restart.

- [ ] **Step 1: Write the failing test** in `tests/vm-runtime.sh`: two new sandboxes have different ids of 32 hex digits, neither is the image's, and each is the same after sleep and after deep sleep; `systemctl is-system-running` as before.
- [ ] **Step 2:** The controller runs it on the old image. Expected: FAIL (the same id).
- [ ] **Step 3:** Make the image and move the runtime to it. **Step 4:** Run again. Expected: PASS.
- [ ] **Step 5:** Commit: `Each sysbox-vm has a machine-id of its own`

---

### Tasks 9, 10 and 11: `sysbox-vm`, `kata`, `qemu`

The switch of each is one commit of its own. Task 9 needs Task 8. Task 10 has a commit before its switch, `keysSeen`; Task 11 needs that one, not the switch.

**Files, for each:** `services/executor/pool/keep.ts` (its name into `POOL_RUNTIMES`), its workflow (`sysbox.yml`, `kata.yml`, `qemu.yml`) with `tests/pool.sh`, `docs/resources.md` (its numbers), `tests/services/executor/pool/keep.test.ts`.

**Task 10's first commit** (`The answer waits until the VM sees the keys`):

```ts
// give.ts, step 4: null for sysbox and sysbox-vm
export function keysSeen(name: string, runtime: string, text: string): Promise<void> | null
```

- The guest may show a file as it was up to a second ago (measured). `keysSeen` reads `/etc/instance/authorized_keys` in the sandbox with `execRun` every 0.2 s until it is the text just written. After 3 s it is an error before the commit: that one is dropped, and an ordinary create goes on.

- [ ] **Step 1: Write the failing tests:** the runtime is in `POOL_RUNTIMES`; for `keysSeen`: the guest shows the old keys for 0.8 s and the answer comes after it shows the new ones; for 4 s and the create answers with another name; `sysbox` makes no exec.
- [ ] **Steps 2-4:** Run: FAIL. Implement. Run: PASS.
- [ ] **Step 5:** The controller runs `tests/pool.sh` for this runtime, and the ten creates of Task 7's Step 3. Expected: green and within the limits. **Red or too slow: the switch is not merged, and the release goes on without this runtime.**
- [ ] **Step 6:** Commit: `Ready sandboxes on <runtime>`

---

## Not in this plan

- A pool for typed names, a second runtime or the starter template; pausing; snapshots; hiding the first log lines; a create that can be repeated after a lost answer.
- sshd's shut-out: all SSH clients of a sandbox come from 127.0.0.1, so a few refused logins by anybody keep its owner out for 15 s and more, today too.
