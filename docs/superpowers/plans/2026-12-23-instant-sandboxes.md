# Instant sandboxes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** a new sandbox whose name Purgatorium picks is there in under a second, because one that already runs is given to its user.

**Architecture:** the executor keeps `SANDBOX_POOL` ready sandboxes of the default runtime. Each has its own random name, folder, keys and network from the start, but no owner. `sandbox.create` without a name writes the owner and the SSH keys into the files of a ready one and removes its marker file; that removal is the commit. Nothing is renamed, moved or made anew.

**Tech Stack:** TypeScript on tsx, Docker Compose, vitest, bash end-to-end scripts.

**Spec:** Design 1 of `.claudecode-temp/design-instant-and-windows.md` (2026-12-22, not in git). Where this plan differs, the measurement decided ("What was measured"); the differences are listed below it.

**Built on:** `main` after the login service (`2026-12-22-login-service.md`), the Docker keys (`2026-12-22-inner-docker-keys.md`, plan A) and the subpaths (`2026-12-22-sandbox-subpaths.md`, plan B) are merged. Names below are those of these plans; if a merged name differs, the merged one wins.

## What was measured

Run 51265815804 on 4-CPU GitHub runners, `tests/measure-pool.sh` on branch `measure/pool`. Medians, in seconds. The hand-out was done by the script, so Purgatorium's own request handling is not in it.

| | sysbox | sysbox-vm | kata | qemu |
|---|---|---|---|---|
| Today: the API answers | 1.22 | 0.79 | 2.42 | 0.88 |
| Today: the inner Docker (sysbox-vm: systemd) is ready | 4.85 | 2.68 | 6.84 | 6.45 |
| Ready one: SSH login with the owner's new key | 0.14-0.20 | same | same | same |
| Today: a first app's address answers | 6.5 | 3.5 | 11.1 | 8.3 |
| Ready one: the same (hand-out and app start added up) | about 1.6 | about 0.3 | about 3.2 | about 1.6 |
| Until socat is healthy, so until a new ready one counts | 19.8 | 16.0 | 21.7 | 20.9 |
| Memory of one ready one, MiB | 100 | 59 | 497 | 490 |
| CPU of one, % of a core | 3.0 | 0.7 | 2.1 | 3.1 |

- **No pausing:** it saves no memory, and `docker-filter` would need a new right.
- **An access rule that is missing costs up to 2 s.** Hidden from Purgatorium's lists, a sandbox's address was dead until Traefik's next poll (1.96-2.05 s, all runtimes). So ready ones stay in Traefik's list, closed.
- **The owner label changed in the compose file makes the sandbox container anew at the next `compose up`.** So the owner is written elsewhere in the file.
- **17-18 s in the worst hand-outs on kata and qemu** came from the script: it gave the same sandbox again and again, a login was refused, and sshd then shut out the tunnel's address (all clients come from 127.0.0.1). The refusals fit the VM's file cache of about one second; that cause is inferred, and the mended script measures it.
- Each sandbox already has its own SSH host keys, frp token, passwords, Docker certificates and Docker ID, and none was in a log. `/etc/machine-id` of `sysbox-vm` is the image's, the same in every sandbox, today too.

**Where this plan differs from the spec:** the owner goes into an `x-p9m` block, not into the label; limits, idle time and deep sleep time must be the defaults, so nothing else is rewritten; the SSH key pair and the registry password are made at the hand-out, not at the fill; "ready" is socat's health; all four runtimes come in one step, since the hand-out is the same for them.

## Global Constraints

- `SANDBOX_POOL` is a whole number from 0 to 3; **default 0, which is off**. With 0 a create behaves as before this plan.
- One number for the server, for its default runtime only. Docs recommend: `sysbox` and `sysbox-vm` 1, or 2 where sandboxes are often made within 20 s of each other; `kata` and `qemu` 0, or 1 where 500 MiB can be spared.
- **Only names Purgatorium gives.** A ready one is given only when: no name in the request; the default runtime; a template without services (`empty`); CPU, memory, idle time and deep sleep time equal to those it was made with; no restore job. Extra `ssh_keys` are allowed. Anything else, and an empty pool, is an ordinary create, never an error.
- A ready one belongs to nobody. For users, tokens **and the admin** every operation on it is "not found", as for a name that does not exist.
- A user's create, start or wake never waits for a refill, and is never refused because of the pool.
- Ready ones are never paused, renamed or moved. `docker-filter` gets no new right.
- Nothing of a user is written into a ready one before the hand-out. One that was touched and not given is thrown away, never given to somebody else.
- The hand-out needs the caller's proof and the owner's keys as the login service's signed statement, as every create does.
- Speed, on the runners of the measurement: without a name and with a ready one, the API answers in at most 0.5 s and an SSH login is done within 1 s of the request (medians). With an empty pool a create is at most 50 ms slower than before.
- Unit tests run on p9m.dev only: `bash .claudecode-temp/remote-test.sh <files>`; the type check is `npm run typecheck` in that container. `tests/*.sh` run on CI runners, started by the controller.
- Code, comments and docs in plain English. The old project name appears nowhere. Commits end with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`. Only the controller pushes.

## Review Focus

1. **The executor is killed between the owner's keys and the removal of the marker.** That sandbox must never go to another user. Test in Task 4.
2. **Somebody guesses or learns a ready one's name** and opens its app address, SSH address, details or shell, the admin too. All say "not found", nothing wakes, and no login page names an owner. Tests in Tasks 1 and 7.
3. **Docker, Sablier or the host restarts, so the ready ones are stopped.** A create a moment later must not give a dead one; it is made the ordinary way. Tests in Tasks 4 and 5.
4. **`SANDBOX_POOL` goes back to 0, or Purgatorium is updated or rolled back.** No sandbox without an owner is left running for ever. Test in Task 5.
5. **A given sandbox goes through its whole life:** idle time changed, sleep, deep sleep, image move, backup and restore as new, copy, delete. Its owner stays right and the running container is not restarted because of where it came from. Tests in Tasks 2 and 7.

## How it works

**Folder.** `opt/sandboxes/.Pool/<name>/`, for life, also after it was given. An owner's folder cannot have a capital letter, as with `.Bases`. It has the `<owner>/<name>` form that plan B's subpaths and the filter's `ownFolder` take, so mounts stay right.

**Marker.** `pool.json` in that folder: `{ "state": "filling" | "ready", "key": "<hash>", "madeAt": "<ISO time>" }`. The marker is there: nobody's. It is not there: an ordinary sandbox.

| At the hand-out | |
|---|---|
| Written | owner and creation time (`x-p9m`), a new incarnation, `ssh-extra-keys`, `authorized_keys` in place |
| Made then | the generated SSH key pair, the registry password and its hash |
| Kept | SSH host keys, frp token, frps password, Docker certificates, network, addresses: each sandbox's own, seen by nobody |
| Kept, and said in the docs | 100 to 230 log lines of the sandbox and frps from before it had an owner; nothing secret is in them |
| Not the pool's matter | machine-id: made right for every new `sysbox-vm` (Task 8) |

**When Purgatorium stops or changes**

| What happens | Ready ones |
|---|---|
| `docker compose down`, `stop` or a crash | They run on, as all sandboxes do. No refill and no hand-out meanwhile |
| Start, same key | `ready` ones are kept and checked; `filling` ones and touched ones are removed |
| Start after an update, a new image or another setting | The key differs: all are removed, then made anew one at a time |
| `SANDBOX_POOL=0` or a smaller number | The surplus is removed at the start |
| Sablier starts and stops everything without a session; Docker or the host restarts | The check, once a minute, starts them again. After two failed starts one is removed |
| Rollback to a release without the pool | the admin runs `scripts/leave-pool.mjs` first: it removes the ready ones and writes each given one's owner into its label (Task 6). Not run: given ones show as `p9m-pool`'s there, which only the admin sees |

## File Structure

| File | Responsibility |
|---|---|
| `services/sandboxPaths.ts` | which folders are sandboxes, which of them are nobody's |
| `services/sandboxIdentity.ts` (new) | owner and creation time in a compose file |
| `services/executor/pool/marker.ts` (new) | `pool.json`, the key, making and removing a pool folder |
| `services/executor/pool/give.ts` (new) | the hand-out |
| `services/executor/pool/keep.ts` (new) | the start's clean-up, the refill, the one-minute check |
| `services/executor/sandboxOps.ts` | create, split in two: what is made, and what is its owner's |

Order: 1, 2, 3, 4, 5, 6, 7. Task 8 is on its own and can be done at any time.

---

### Task 1: Folders that are nobody's

**Files:**
- Modify: `services/sandboxPaths.ts`, `services/appAccess/{hosts,traefik}.ts`, `services/{sandboxNames,sandboxSubnet,appNames}.ts`, `services/egress/gateways.ts`, `services/executor/{systemBase,list}.ts`, `services/docker.ts`, `services/summary.ts`
- Test: `tests/services/poolFolders.test.ts`

**Interfaces:**

```ts
export const POOL_DIR = '.Pool'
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
- `allSandboxDirs` has no `owner` field, so code that needs one cannot use it by mistake. The marker is looked at before the owner is read, and an owner is never cached for a folder with a marker.
- **Uses `allSandboxDirs`:** `existingRawNames`, `problemNow` and the middlewares of `appAccess/traefik.ts`, name conflicts in `appNames.ts`, `freeSubnet`, `freeEgressIp` and the gateways' rules at the start in `egress/gateways.ts`, `basesInUse` and plan B's `ensureHolder` round, plan B's `foldersMissing`. **Everything else keeps `listSandboxDirs`:** lists, summary, quota, owners, audit, backups, locks, keys, wake, deep sleep, egress actions and ping, app names of a sandbox, all migrations (a ready one is replaced, not migrated).
- Traefik's middleware of a ready one is always the `forwardAuth` one. `ownerOf` in `hosts.ts` falls back to `'admin'` today; it now returns null and `accessOfHost` returns null with it, so `decide` answers 404.
- `listManagedContainers` leaves out containers of ready ones, so list, usage, quota and disk samples follow. A caller that needs all of them says `{ nobodys: true }`: the create's name check does.
- `subdirs` gives names in `.Pool` that `SANDBOX_NAME` refuses (`.new-…`, `.gone-…`, Task 3) to no one.

- [ ] **Step 1: Write the failing tests**

```ts
// a tree with alice/k3x9q2, .Pool/a1b2c3 with a marker, .Pool/d4e5f6 without one (given to bob)
it('listSandboxDirs gives k3x9q2 and d4e5f6 (bob\'s), not a1b2c3', () => {})
it('ownerOfSandbox: null for a1b2c3, and bob\'s name as soon as marker and x-p9m say so (nothing cached)', () => {})
it('its name, its /28 and its egress address are taken; its base is in use', () => {})
it('Traefik gets access-a1b2c3 with forwardAuth, also when its remembered access is public', () => {})
it('decide for an app host of a1b2c3: 404 for no cookie, a user and the admin', async () => {})
it.each(EVERY_NAMED_OP)('%s on a1b2c3 as the admin: 404, the operation is not called', async op => {}) // from ACCESS in checks.ts
it('wake, the TCP gateway and /activate say "not found" for a1b2c3 and start nothing', async () => {})
it('Docker\'s list without its four containers; with { nobodys: true } all are there', async () => {})
it('no file outside the list above calls allSandboxDirs', () => {}) // reads the sources
```

- [ ] **Step 2:** Run. Expected: FAIL. **Step 3:** Implement. **Step 4:** The whole suite and the type check. Expected: PASS.
- [ ] **Step 5:** Commit: `Sandboxes that belong to nobody are in no list`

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
- `x-p9m` is a top-level block of the compose file. Compose leaves such blocks out of what it compares, so a given sandbox's container is not made anew by a later `compose up`. The label stays `p9m-pool` for life and nothing reads it as an owner.
- The owner is written as JSON, with `$` as `$$`, as the create writes the label today, and read back undone.
- `listManagedContainers` takes owner and creation time from the folder when there is one, else from Docker's labels.
- Only the four runtimes' own files have `p9m.owner`; a sandbox with an ordinary create gets no `x-p9m`.

- [ ] **Step 1: Write the failing tests**

```ts
it.each(['a@b.c', 'a$b@c.d', 'o\'neil@x.y', 'admin'])('withIdentity then identityOf gives back %s', o => {})
it('without the block: the labels, as today, for the recorded files of 0.21 to 0.26', () => {})
it('only lines are added: the services\' text is the same byte for byte', () => {})
it('the block written twice is there once', () => {})
it('the list says the owner of the file when Docker\'s label says p9m-pool', async () => {})
it('deep sleep, sandboxSsh, a restore and a copy of a given one name its owner, never p9m-pool', async () => {})
it('no other source file reads the labels p9m.owner and p9m.created_at', () => {}) // reads the sources
```

- [ ] **Step 2:** Run. Expected: FAIL. **Step 3:** Implement. **Step 4:** The whole suite and the type check. Expected: PASS.
- [ ] **Step 5:** Commit: `A sandbox's owner is read from its file, not from Docker's label`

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
export interface Marker { state: 'filling' | 'ready'; key: string; madeAt: string }
export function newPoolDir(name: string, key: string): string      // .Pool/.new-<name> with its marker, then renamed
export function readMarker(dir: string): Marker | null
export function writeMarker(dir: string, m: Marker): void          // durable
export function dropPoolSandbox(name: string): Promise<void>
export function makeReady(key: string): Promise<string>            // makes one, waits until ready; its name
```

Decisions:
- `makeItTheirs` is the owner's part of today's create: extra keys, generated key pair, `authorized_keys`, `registry.hash`, incarnation. An ordinary create runs it as `beforeUp`, so its order stays as it is. `makeReady` gives `beforeUp` an empty `authorized_keys`, which must be there before `compose up`.
- **`rawName` of `sandbox.create` becomes optional.** Without it the executor draws the name after its own list, and draws again up to three times when the name was taken or is being cleaned up. This loop leaves `sandboxCreate.ts`; `GET /sandbox-name` stays.
- A pool folder never exists without its marker under its real name: it is made as `.new-<name>` and renamed. A removal takes the containers, volumes and plan B's holder and `<project>_system` down first, renames the folder to `.gone-<name>`, then deletes it.
- **Ready** means: every container of the project runs and socat is `healthy`, asked from Docker every second for at most 120 s. The executor has no network, so it does not try SSH itself; socat's health is only there once frpc has registered through the tunnel. It comes 16-22 s after the start, because it waits on purpose for 15 s without an app. That time stays as it is: it holds back no first app today, and a shorter interval would gain about 0.5 s at most.
- `announceStarted` and the start events are not sent for a folder with a marker. The snapshot the web gets at its connect leaves it out.
- A fill has no audit event; it logs `[pool] <name> ready in 19.8 s`.

- [ ] **Step 1: Write the failing tests**

```ts
it('an ordinary create: the same calls in the same order, and the same files, as recorded before', async () => {})
it('no rawName: one is drawn; taken twice, the third is made; taken three times: 503', async () => {})
it('makeReady: owner label p9m-pool, no x-p9m, empty authorized_keys, no ssh-key, no registry.hash, no incarnation', async () => {})
it('the marker says filling until socat is healthy, then ready', async () => {})
it('socat is not healthy in 120 s: containers, volumes, network and folder are gone, and the error says why', async () => {})
it('killed at each step: there is never a folder in .Pool with a sandbox\'s name and without a marker', async () => {})
it('dropPoolSandbox stopped half way: what is left is .gone-<name>, or still has its marker', async () => {})
it('no started event and no line in the journal for a ready one', async () => {})
it('the filter takes the recorded bodies of a pool sandbox of each runtime, and refuses one that mounts another\'s subpath in .Pool', () => {})
```

- [ ] **Step 2:** Run. Expected: FAIL. **Step 3:** Implement. **Step 4:** The whole suite and the type check. Expected: PASS.
- [ ] **Step 5:** Commit: `The create is split: what is made, and what is its owner's`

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
1. Take the oldest name out of the in-memory list, before the first `await`.
2. Read its marker (`ready`, the current key) and inspect its containers, all at once: all run. Else it goes to Task 5's check, and the next one is tried.
3. `writeMarker` with `state: 'filling'`: from here on a crash removes it.
4. `makeItTheirs`, then the compose file through `withIdentity`, written beside it and renamed.
5. On `kata` and `qemu`: read `/etc/instance/authorized_keys` in the sandbox with `execRun` every 0.2 s until it is the text just written, at most 3 s.
6. **Delete the marker: the commit.** Then `forgetSandboxDir(name)`, `announceStarted`, the answer, and a refill is asked for.

Decisions:
- An error or a timeout before step 6: that one is dropped in the background, and the ordinary create goes on, as if the pool had been empty. The user sees no error.
- An error after step 6 is an error of an ordinary sandbox of that owner: it is in their list, whole.
- Step 5 never tries a login. sshd shuts an address out after a few refused ones, and all clients of a sandbox share one.
- Checks, quota (`reserveSandboxSlot`), the creator token's list, `sandbox.created` and the audit event `sandbox.create` stay where they are and see an ordinary answer. Owner's keys changed meanwhile: the comparison after the create handles it, as today.
- Idle and deep sleep times are compared as they would be written for this owner (after `cappedSleepDefault`). An admin whose default differs from a user's gets an ordinary create.
- Log: `[create] k3x9q2 given in 0.21 s: check 0.03 s, theirs 0.08 s, keys seen 0.09 s`, or `[create] … made in …, not from the pool: <why>`.

- [ ] **Step 1: Write the failing tests**

```ts
it('gives a ready one: owner, creation time, keys, a new incarnation; the marker is gone; the same answer fields as an ordinary create', async () => {})
it('two creates at once, two ready: two different names; one ready: one given, one made', async () => {})
it.each(['a name', 'another runtime', 'the starter template', 'other cpus', 'other memory', 'another idle_timeout', 'another deep_sleep_after', 'a restore job'])('%s: an ordinary create', async w => {})
it('ssh_keys given: they and the owner\'s keys are in authorized_keys, and nothing else but the generated one', async () => {})
it.each([1, 2, 3, 4, 5])('an error in step %i: the create still answers 201 with another name, and that one is dropped', async n => {})
it('killed after step 3, 4 or 5, then a start: that one is removed and never given', async () => {})
it('killed after step 6: an ordinary sandbox of its owner', async () => {})
it('a container of it does not run: the next one is given; none runs: an ordinary create', async () => {})
it('kata: the guest shows the old keys for 0.8 s: the answer comes after it shows the new ones; sysbox makes no exec', async () => {})
it('no proof, or a statement of another owner\'s keys: 401 or 403, and the ready one is untouched', async () => {})
it('a creator token gets one, and it is on its list', async () => {})
it('over the quota: refused, and nothing is taken', async () => {})
```

- [ ] **Step 2:** Run. Expected: FAIL. **Step 3:** Implement. **Step 4:** The whole suite and the type check. Expected: PASS.
- [ ] **Step 5:** Commit: `A create without a name gets a sandbox that already runs`

---

### Task 5: Keeping them ready

**Files:**
- Create: `services/executor/pool/keep.ts`
- Modify: `services/executor/background.ts`, `services/startClaim.ts` and `sandboxOps.ts` (say when a create or start is under way), `services/configWarnings.ts`
- Test: `tests/services/executor/pool/keep.test.ts`

**Interfaces:**

```ts
export function poolSize(env?: NodeJS.ProcessEnv): number             // 0-3; anything else: 0 and a warning
export function poolKey(s: PoolSpec & KeyParts): string              // sha256, 16 hex digits
export function whyNoRefill(now: RefillState): string | null          // pure
export function startPool(): Promise<void>                            // after the migrations
export function poolRound(): Promise<void>                            // every 60 s, and after each hand-out
export function poolState(): { wanted: number; ready: number; filling: boolean; pausedUntil?: string; why?: string }
```

Decisions:
- **`KeyParts`:** image digest, the runtime file's text, template, host and apps domain, UI, user and registry host, firewall on or off with its mode for new sandboxes, `SLEEP_PRUNE`, `SANDBOX_DISK`, log limits, Purgatorium's version. With `PoolSpec` that is all a create writes from settings.
- **At the start**, after the migrations and plan B's `startRefused`: `.new-…` and `.gone-…` folders go; every pool sandbox that is `filling`, has another key, has an `x-p9m` block or is one too many is dropped; the others are started if they do not run, and join the list when Task 3's "ready" holds. It runs with `SANDBOX_POOL=0` too: then all are dropped. When plan B's `foldersMissing` holds, nothing is removed.
- **A refill** makes one at a time and does not start while: a create, start or wake is under way; the running sandboxes plus ready ones would pass `SANDBOX_MAX_TOTAL` (if set); available memory less one default memory limit would be under 2 GiB; the last three fills failed less than 10 minutes ago. One that has begun is finished.
- Ready ones over `SANDBOX_MAX_TOTAL` because users started theirs: one is dropped in each round. Users' limits never count ready ones.
- **The round** inspects the ready ones: one that does not run is started again with a plain start; after the second failure in a row it is dropped. Its folder's key is compared too, so a setting changed while running takes effect.
- Sleep has no meaning for them: no session, no idle time, no lock, no backup.
- The one-minute round does nothing with `SANDBOX_POOL=0` after its first clean-up.

- [ ] **Step 1: Write the failing tests**

```ts
it.each([['', 0], ['0', 0], ['1', 1], ['3', 3], ['4', 0], ['-1', 0], ['x', 0]])('SANDBOX_POOL=%s is %i', () => {})
it('each part of the key changes it; the same parts in another order do not', () => {})
it.each(REFILL_CASES)('%s: no refill, and why', () => {})
it('a start with a filling, an old-key, a touched and a good one: only the good one is left', async () => {})
it('SANDBOX_POOL=0 at the start: none is left; sandboxes once given from the pool are untouched', async () => {})
it('2 wanted, 1 given: one refill, not two, and not before the create that took it has answered', async () => {})
it('three failures: 10 minutes of quiet, one line in the log, then a try', async () => {})
it('Sablier stopped them: the next round starts them; twice in vain: dropped', async () => {})
it('users fill the server: ready ones go, no user is refused', async () => {})
it('the sandboxes\' folder is empty while Docker has sandboxes: nothing is removed', async () => {})
```

- [ ] **Step 2:** Run. Expected: FAIL. **Step 3:** Implement. **Step 4:** The whole suite and the type check. Expected: PASS.
- [ ] **Step 5:** Commit: `SANDBOX_POOL: ready sandboxes are kept, renewed and give way`

---

### Task 6: The setting, the dialog, the Overview, the way back

**Files:**
- Modify: `docker-compose.yml` (`SANDBOX_POOL` for `p9m-executor`), `.env.example`, `ui/app.js`, `ui/panel.js`, `routes/sandboxes/POST.ts`, `services/executor/ops.ts` (`host.info` with `want: ['pool']`, the admin's only), `tests/rollback.sh`
- Create: `scripts/leave-pool.mjs`
- Docs: `docs/{configuration,resources,sleep-wake,security,comparison,api,agent-guide,upgrading,roadmap}.md`
- Test: `tests/compose.test.ts`, `tests/ui/newDialog.test.ts`, `tests/services/leavePool.test.ts`, `tests/browser.sh`

Decisions:
- **The New dialog leaves the name empty**, with the placeholder `a name is picked` and the hint `leave it empty: it is there at once`. The second half shows only when a ready one could be given (`GET /runtimes` says `instant: true` for the default runtime while `SANDBOX_POOL` is over 0). A name can still be typed. **This changes what people see today; the owner has to say yes to it.** Without it the pool serves only the API, agents and the desktop app.
- The sandbox's name in the answer opens its panel, as today.
- Overview, admin only, under Host resources: `Ready sandboxes: 1 of 1 · 100 MiB`, or `0 of 1 · waiting: <why>`.
- The promise in the docs is "under a second", with the table of memory per runtime from this plan. `comparison.md` no longer says that there is no warm pool.
- `security.md`: what is made at the hand-out, what was made before, and that a ready one answers nobody.
- **Rollback:** a release without the pool would show given sandboxes as `p9m-pool`'s. `leave-pool.mjs` runs in the executor's container (`docker compose exec p9m-executor`), after `SANDBOX_POOL=0` and a restart have removed the ready ones; it refuses while one is left. It puts `x-p9m`'s owner and creation time into the labels of the compose files, removes the block, and makes those containers anew with `compose up` where they run, because an older release also reads Docker's own label. `docs/upgrading.md` has the commands in one block; `tests/rollback.sh` goes through it with one given sandbox.

- [ ] **Step 1: Write the failing tests:** the dialog sends no `name` when the field is empty and sends a typed one; the hint in both cases; `instant` for the default runtime only; `host.info` pool refused to a user; the Overview's two lines; the compose file gives the variable to the executor and to no other service; `leave-pool.mjs` refuses with a ready one left; on a tree with a given and an ordinary sandbox the first has its owner in the label and no block, the second is byte for byte the same.
- [ ] **Step 2:** Run. Expected: FAIL. **Step 3:** Implement, docs too. **Step 4:** The whole suite and the type check. Expected: PASS.
- [ ] **Step 5:** Commit: `SANDBOX_POOL in the settings, the New dialog, the Overview and the docs`

---

### Task 7: End to end, and measured

**Files:**
- Create: `tests/pool.sh`
- Modify: `.github/workflows/{sysbox,kata,qemu}.yml`, the runtimes' own scripts' lists, `tests/e2e-pick.mjs`, `tests/e2eWorkflows.test.ts`

Decisions:
- `tests/pool.sh` sets `SANDBOX_POOL=1`, restarts the executor and puts the setting back at its end. It runs for `sysbox` and `sysbox-vm` in the sysbox workflow and once in each of kata's and qemu's.
- Times are printed for every run. Only gross failures are red: the answer over 3 s, a login over 5 s. The limits of Global Constraints are compared by hand over ten runs on a calm runner, against the table above.

- [ ] **Step 1: Write the script.** It checks, in this order:
  1. a ready one is there within 90 s, and is in neither `GET /sandboxes` nor the Overview's counts;
  2. as the admin, its details, shell, start, delete and app address are 404, and Docker without a client certificate is refused;
  3. a create without a name gives that name; the owner's key logs in, another user's does not; the generated key and the registry password work;
  4. another ready one comes, with another name and other host keys;
  5. a create with a name, and two at once, all succeed;
  6. the given one: first app and its address; idle time changed, then a `docker compose up -d` of its project, with the sandbox container's ID unchanged after both (the measurement showed a changed label makes it anew; that `x-p9m` does not is shown here); sleep and wake; deep sleep and wake; backup and restore as new; delete. After each, the owner is right;
  7. `docker compose restart p9m-executor`: the ready one has the same name. Sablier restarted: it runs again within 90 s. `docker compose down` and `up -d`: the same name;
  8. the executor killed (`docker kill`) during a create without a name, ten times at random moments: no sandbox has two owners' keys, and none is left without a marker and without an owner;
  9. `SANDBOX_POOL=0`: `.Pool` holds only given sandboxes, and no container has the label `p9m-pool` but theirs.
- [ ] **Step 2:** The controller starts it on all four runtimes. Expected: green.
- [ ] **Step 3:** Ten creates with and without the pool for each runtime; the medians go into `docs/resources.md`. Over the limits of Global Constraints: stop and report, do not release.
- [ ] **Step 4:** Commit: `tests/pool.sh: a ready sandbox from its fill to its delete`

---

### Task 8: A machine-id for every `sysbox-vm`

Not part of the pool, and worth having without it: all `sysbox-vm` sandboxes have the image's `/etc/machine-id` today. Programs take it for a machine's identity (journal, DHCP, licences, agents that count hosts).

**Files:**
- In the foxglove repository: the `-sysbox-vm` image's Dockerfile and its test
- Modify here: `runtimes/sysbox-vm.yaml` (the new image), `tests/vm-runtime.sh`, `docs/runtimes-templates.md`

Decisions:
- The image ships an **empty** `/etc/machine-id`, with `/var/lib/dbus/machine-id` as a link to it. systemd then writes a random one at the first boot into the sandbox's own overlay, where it stays through sleep, deep sleep and backups. No secret or helper of Purgatorium is needed. That systemd does this under Sysbox is to be shown by the test, not assumed; if it does not, the task stops and comes back with what it does.
- Existing sandboxes keep their base and so their old id. The docs say how to change it: `rm /etc/machine-id && systemd-machine-id-setup`, then restart.
- Restore as new and copies keep the id of the original, as a disk image would; the docs say it.

- [ ] **Step 1: Write the failing test** in `tests/vm-runtime.sh`: two new sandboxes have different ids of 32 hex digits, neither is the image's, and each is the same after sleep and after deep sleep; `systemctl is-system-running` as before.
- [ ] **Step 2:** The controller runs it on the old image. Expected: FAIL (the same id).
- [ ] **Step 3:** Make the image and move the runtime to it. **Step 4:** Run again. Expected: PASS.
- [ ] **Step 5:** Commit: `Each sysbox-vm has a machine-id of its own`

---

## Not in this plan

- A pool for typed names, a second runtime or the starter template; pausing; snapshots.
- sshd's shut-out: every client of a sandbox's SSH comes from 127.0.0.1, so a few refused logins by anybody keep its owner out for 15 s and more, with or without a pool. Seen in the measurement; needs a decision of its own.
- Why a first app's address sometimes took 9 s and more in the first ready sandbox, and 9-29 s after frps was made anew. The mended script records what the address answers meanwhile; run it before Task 7 sets its limits for a first app.

## For the owner to decide before Task 6

1. The New dialog without a filled-in name: yes or no.
2. "Under a second" as the promise in the docs, or no promise at all.
