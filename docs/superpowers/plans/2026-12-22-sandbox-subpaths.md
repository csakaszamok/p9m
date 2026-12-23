# Sandbox folders as subpaths of a volume (stages 1b and 1c) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** whoever controls the executor cannot make Docker mount a host folder outside `opt/sandboxes` into a container, not even by swapping a folder for a link after `docker-filter` looked.

**Architecture:** the sandboxes' files, the folders under `HOST_MOUNT_ROOTS` and the helpers' folders are mounted as subpaths of volumes that only `docker-filter` makes; Docker resolves a subpath inside its volume at every start, so a link that leads out fails the start. `sysbox-vm`'s overlay folders move into plain volumes under Docker's own folder, where the executor cannot write. Every sandbox is made anew once at the upgrade, and from then on the filter refuses the old form.

**Tech Stack:** TypeScript on tsx, Docker Engine 26 volume subpaths, Docker Compose 2.26, restic, vitest, bash end-to-end scripts.

**Design:** Part 1 (stages 1b and 1c) of the design of stages 3b and 4, and the report of the subpath trial, which wins where they differ. Stage 1a (tighter filter rules, branch `feat/filter-rules`) is taken as there. The other plan of the release: `2026-12-22-inner-docker-keys.md`, called A here; this one is B.

## What two engineers can do at the same time

| At the same time | Why it works |
|---|---|
| B2 and B3 | `check-host.sh` and the executor's start against the filter's volumes |
| B6 and B7 after B4 | host mounts against the helpers. Both add a rule to `p9mRules.ts`: the second to finish rebases it |
| B9 and B8 after B5 | the filter's overlay rules and the two new helpers against the migration of the files |
| B2-B7 and A1-A7 | A works in `services/executor/inner/`, `services/login/` and the web's modules |

Not at the same time, whoever does them: B5 and A8 (`sandboxOps.ts`, `webUser.ts`); B2 or B3 and A9 (`docker-compose.yml`, `STACK_NAMES`); B8, B8a, B10 and B11 (`background.ts`, `systemBase.ts`); B12 and A11 (`sysbox.yml`, `e2e-pick.mjs`); B13 and A12 (docs, `rollback.sh`). B8a comes after B8, and before B12 runs. B1 is done.

## Global Constraints

- For 0.26.0, in one release with the login service and plan A.
- **Least versions:** Docker Engine 26.0 (API 1.45), Docker Compose 2.26.0. Compose 2.25.0 ignores `subpath` without a word and mounts the whole volume, so the version is checked, not tried out. Below them nothing of a sandbox is rewritten.
- **Volumes the filter makes, and nobody else:** `<stack>_sandboxes` (`type=none`, `o=bind,slave`, `device=<host's opt/sandboxes>`); one per root of `HOST_MOUNT_ROOTS`, `<stack>_host_<first 12 hex digits of the root's sha256>` (`type=none`, `o=rbind,rslave`). `<stack>` is p9m's own compose project. **Never without `slave`/`rslave`:** Docker's unmount when the last container ends would go on to the host, and take a disk below the folder away from it.
- **A mount of them** always has a non-empty `Subpath` (one exception: a host mount of the root itself), always `NoCopy: true`, and no `DriverConfig` and no labels. In `Binds` these volumes are refused.
- **The only subpaths of a sandbox's containers**, each below `<owner>/<name>/`:

| Service | Read-only | Writable |
|---|---|---|
| `sandbox` on sysbox, kata, qemu | `certs/server`, `instance-name`, `authorized_keys`, `inner`, `daemon.json` | `ssh-host-keys` |
| `sandbox` on sysbox-vm | `instance-name`, `authorized_keys`, `ports` | `ssh-host-keys` |
| `frps` | `frps.toml` | |
| `dns` (kata) | `Corefile` | |
| `egress` (the gateway) | `envoy.yaml` | |

- On qemu the targets are below `/vm/rootfs`, as today. `socat` mounts nothing.
- **No in-between way:** after Task 8 the filter refuses plain binds of `opt/sandboxes` and of host roots, `OLD_SANDBOX_BINDS` is gone, and there is no switch. `DOCKER_RULES=report` and `off` stay what they are.
- A sandbox that was running runs again after the migration, a stopped one stays stopped, a deep-sleeping one gets only its new file. One at a time. A failure of one never stops the next and leaves that one as it was.
- **Speed**, medians on one host against 0.25.0: create, wake from sleep and wake from deep sleep at most 200 ms slower on sysbox, kata, qemu; a `sysbox-vm` create at most 1.5 s slower (today about 3 s). Measured with `scripts/measure-events.mjs` and the create and wake rounds of `tests/measure-executor.sh` (branch `measure/stage2`).
- Unit tests run on p9m.dev only: `bash .claudecode-temp/remote-test.sh <files>`; the type check is `npm run typecheck` in that same container. Never on the user's machine. `tests/*.sh` run on CI runners, dispatched by the controller.
- Code, comments and docs in plain English. The old project name appears nowhere. Commits end with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`. Only the controller pushes.

## Review Focus

1. **`ssh-host-keys` swapped for a link to a folder outside after the container was made**, then a start, a restart, Docker's own restart, a wake by Sablier. The marker outside must never show, and p9m's own Start works once the folder is back (Sablier alone does not start it again). Tests in Tasks 8a and 12.
2. **The migration stopped between the new file and the new containers.** The next start must see that the containers are old and finish, not take the new file as proof. Test in Task 8.
3. **A wake from deep sleep during the upgrade, of a sandbox not moved yet.** Its old file has binds the filter now refuses; the wake must move it first, not fail. Test in Task 8.
4. **An image whose `/usr` is a link to `/`.** Its base must not become the host's root as the overlay's lower folder. Test in Task 9.
5. **`HOST_SANDBOXES_DIR` or the install folder changed.** Docker keeps an existing volume with its old device and says nothing; the filter must notice, and must not take a volume away under containers. Test in Task 3.

## Decisions that hold for all tasks

- **The filter makes the volumes**, at its start before it listens, through its own way to Docker. For the executor making or removing one of these names is refused, whatever labels it gives. A compose file names it as external, so `compose down` never removes it.
- **The subpath's text is checked, the folder is not.** The filter no longer looks for links on a sandbox's paths (`sandboxPath`): Docker does, at the only moment that counts.
- **What this does not stop:** a link that stays inside `opt/sandboxes` is followed. So a broken executor can give one sandbox another one's files, as it can anyway by writing them. It is not the host.
- **An error a user sees.** Docker's text for a swapped folder (`path concatenation escapes the base directory`) is translated in the executor to "a file of the sandbox was replaced by a link: <subpath>", and logged.
- **Helpers of p9m** never get a subpath of the user's choice: the kind of helper says which one it may have.
- **Order of the tasks.** Until Task 8 the filter takes both forms, so that every commit works; Task 8 takes the old one away. No release has both.
- `.Mounts[].Source` in Docker's answers shows only the volume's folder. Code that needs the subpath reads `.HostConfig.Mounts`; no code may take `Source` for a sandbox's folder any more.

---

### Task 1: The gate: what the trial showed (done 2026-12-23)

`tests/measure-subpath.sh` on the branch `measure/subpath`, never merged; the last run on Docker 28.0.4, Compose 2.38.2.

| Question | Result | What it means here |
|---|---|---|
| qemu, all parts | passed; its Docker answers after 5 s, `authorized_keys` rewritten in place is seen | B5 and B8 hold for qemu |
| Upper folder in a plain volume on real Sysbox, owner = the range's first id | passed. Owned by the host's root it fails, as expected | B9, B10 |
| A base in a volume of its own | passed: two real `sysbox-vm` machines boot on one, sshd runs, the base stays unchanged; made in 2.7 s, 136 MiB | B9, B10 |
| Does Docker know that an overlay uses these volumes? | **No.** `docker volume rm` took an upper volume away under a running container. A container that names the volumes too, even one never started, keeps them | the holder: B9, B10 |
| Copy of an upper folder into a volume and back | works. The row says FAIL because a deleted file's marker (device 0:0) has link count 1 instead of 2: overlayfs links such markers to one in its `work` folder, which is not copied. Harmless. The row prints only the first difference; a container on the copy sees the same names, modes, owners and contents, and the way back is identical | B11 compares every entry itself, without that count |
| Sablier starts a sandbox with a swapped folder | the outside does not show | Review Focus 1 |
| The folder put back: Sablier asked again | **FAIL:** not started in 100 s. The trial asked all the time, as a waiting page does, so the one-minute session never ran out; whether a quiet minute helps is not known | p9m starts it: B8a |
| restic with subpaths | passed: read-only backup, restore, owners, markers; a swapped folder stops it | B7 |
| All of Docker restarted, the disk there first | everything comes back by itself | - |
| The disk with the files comes after Docker | **nothing comes back by itself**, a container with a bind neither; a start by hand works; none ran on the empty folder | B8a |
| A disk below a host root | seen with `o=rbind`, missing with `o=bind` | B3 |
| Docker Desktop for Windows (4.103, Engine 29.10, Compose 5.8), throwaway files | passed: `/run/desktop/mnt/host/c/…`, `/c/…` and `C:/…` all work as `device`; folder, file, writable folder; a swapped folder makes the restart fail | B3 |
| Time of a create and start with 6 mounts, bind against subpath | sysbox 188 and 209 ms, qemu's container 65 and 66 ms | within the limit |

**Not shown:** the qemu runtime itself on Docker Desktop; a real reboot; SELinux; base volumes, restic and Sablier on Docker 26 (only 28.0.4). B12 runs its script once on 26.0 for the last.

**May begin now: B2 and B3, at the same time.** Then B4; after it B5, B6, B7; after B5 B8 and B9. No task waits for the trial any more. B3 and everything after it need `feat/filter-rules` merged in first.

---

### Task 2: Docker 26 is asked for before anything is touched

**Files:**
- Create: `services/executor/engine.ts`
- Modify: `services/executor/main.ts`, `check-host.sh`, `services/configWarnings.ts` (`egressEngineWarning` goes), `setup.sh` where it names a version
- Test: `tests/services/executor/engine.test.ts`, `tests/setup.sh`

**Interfaces:** `engineProblem(v: { engine: string; api: string; compose: string }): string | null` and `requireEngine(ask?: …): Promise<void>`, which throws `EngineTooOld`.

Decisions:
- The executor asks `/version` (allowed already) and its own `docker compose version`, before it touches a file and before it listens. Too old: it logs the two versions, what is needed and "nothing was changed; update Docker, or go back to the newest 0.25, then docker compose up -d", and ends with code 1. Compose then does not start the web, which waits for it.
- `docker-filter`, Traefik and Sablier start all the same. Running sandboxes run on, but their apps do **not** answer and none wakes until Purgatorium runs: Traefik asks the web who may open them (`tests/old-compose.sh`).
- An unreachable Docker is not "too old": it is waited for, as today.
- `check-host.sh` fails, not warns, below Engine 26.0 and Compose 2.26.0. Docker Engine 26.0.0 and 26.0.1 get a warning: when Docker refuses a restart, an open `docker exec` hangs there.

- [ ] **Step 1: Write the failing tests:** 25.0.5 and 24 refused, 26.0.0 and 29.1 taken; `26.1.4-ce`, `27.0.0-rc.1` read right; Compose `v2.25.0` refused, `2.26.0`, `5.8.1` taken; no compose file and no folder's mode changed when refused; Docker not answering waits.
- [ ] **Step 2:** `bash .claudecode-temp/remote-test.sh tests/services/executor/engine.test.ts`. Expected: FAIL. **Step 3:** Implement. **Step 4:** Run again with the type check. Expected: PASS.
- [ ] **Step 5:** Commit: `Docker 26 and Compose 2.26 are needed, said before anything is changed`

---

### Task 3: The filter's own volumes

**Files:**
- Create: `services/dockerFilter/ownVolumes.ts`
- Modify: `services/dockerFilter/p9mHost.ts` (`dockerCall` beside `dockerGet`), `main.ts`, `p9mRules.ts` (names refused to others), `services/executor/ownFolders.ts`
- Test: `tests/services/dockerFilter/ownVolumes.test.ts`

**Interfaces:**

```ts
export const sandboxesVolume = (stack: string) => `${stack}_sandboxes`
export const hostRootVolume = (stack: string, root: string) => `${stack}_host_${sha256(root).slice(0, 12)}`
export interface OwnVolume { name: string; options: { type: 'none'; o: 'bind,slave' | 'rbind,rslave'; device: string } }
export function ownVolumesOf(o: { stack: string; sandboxes: string; roots: string[] }): OwnVolume[]
/** Makes what is missing, makes anew what points elsewhere and is unused; a problem is an answer per volume */
export function ensureOwnVolumes(want: OwnVolume[], call: DockerCall): Promise<Map<string, string | null>>
/** One folder under two names: on Docker Desktop C:/x, /c/x and /run/desktop/mnt/host/c/x are the same */
export function sameDevice(a: string, b: string, desktop: boolean): boolean
```

Decisions:
- At the filter's start, before it listens, and again at each create that names one of them, once per create. The executor may read them (`GET /volumes/<name>`: compose looks an external volume up), not make or remove them. The name functions live in a file without imports, because the executor uses them for the compose files.
- **`rbind,rslave` for the host roots, `bind,slave` for `opt/sandboxes`.** Not without slave: systemd shares every mount, Docker unmounts a volume with `MNT_DETACH`, and in a shared mount that takes the disks below the folder away from the host too. Not `bind,rslave`: `rslave` carries `MS_REC`, which makes it an rbind. Volumes with other options are made anew when unused. With `bind`, a disk mounted below a host root is missing and the sandbox does not start; today's binds show it.
- `device` is the path as p9m knows it: Docker Desktop takes all three forms.
- An existing volume is compared by driver and all three options, `device` with `sameDevice`. **Other options and no container uses it** (`GET /containers/json?all=1&filters={"volume":[…]}`): removed and made anew. **In use:** left alone, and every create that names it is refused with the rule `volume points elsewhere`, naming both folders. Task 8 handles the moved install folder.
- A root's volume that is no longer in `HOST_MOUNT_ROOTS` and unused is removed; removing one never deletes files, since the device is a bind.
- The filter cannot tell the host's `opt/sandboxes` (no `HOST_SANDBOXES_DIR`, no such mount): it does not make the volume, and says so, as `hostSandboxesDir` does today.
- `nosuid,nodev` are not set, as with today's binds.
- **To be documented:** Docker mounts a volume once, while any container uses it. As a slave of the host's mount the volume gets a disk that is mounted below a host root later, if the host shares that mount (systemd does). A container that runs already does not see it: after its next start it does. `tests/docker-filter.sh` §9 tries it.

- [ ] **Step 1: Write the failing tests**

```ts
it('makes the sandboxes volume and one per root before it listens')
it('leaves one alone that is right; makes one anew that points elsewhere and is unused')
it('one that points elsewhere and is used, also by a stopped container, stays, and its creates are refused by name')
it('the executor may neither make nor remove one, with a sandbox\'s labels either')
it('on Docker Desktop C:/p9m/opt/sandboxes and /run/desktop/mnt/host/c/p9m/opt/sandboxes are one folder; on Linux they are not')
it('a host root\'s volume is made with rbind,rslave; one there with bind or rbind is made anew when unused')
it('two roots that differ in a trailing slash are one')
```

- [ ] **Step 2:** Run. Expected: FAIL. **Step 3:** Implement. **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit: `docker-filter makes the volumes the sandboxes' files are mounted from`

---

### Task 4: The filter's rule for subpaths

**Files:**
- Create: `services/dockerFilter/subpaths.ts` (table and check)
- Modify: `services/dockerFilter/p9mRules.ts` (`Mounts` spec, `checkGatewayCreate`), `sandboxShape.ts` (targets)
- Test: `tests/services/dockerFilter/subpaths.test.ts`, `tests/helpers/composeBodies.ts`

**Interfaces:**

```ts
export type MountPlace = { service: 'sandbox' | 'frps' | 'dns' | 'egress'; subpath: string; mode: 'ro' | 'rw' }
export const SANDBOX_SUBPATHS: readonly MountPlace[]
/** The rule a mount breaks, or null. own: "<owner>/<name>", from the project's label, never from the mount itself: a create that names another owner stays inside opt/sandboxes */
export function subpathProblem(m: MountBody, o: { own: string; service: string; volume: string }): string | null
```

Decisions:
- `VolumeOptions` takes `NoCopy` and `Subpath` and nothing else. `Subpath` on any other volume is refused until a task gives that volume its own rule.
- The subpath is compared as a whole string with `<own>/<table name>`: so no empty part, no `.`, `..`, leading or trailing `/`, no backslash and no other sandbox can pass. A case or Unicode variant is another string.
- `ReadOnly` must be what the table says; `NoCopy` must be `true`; `Type` must be `volume`; `Consistency`, `BindOptions`, `TmpfsOptions` are refused.
- The gateway: exactly one mount, `envoy.yaml` to `/etc/p9m/envoy.yaml`. Until Task 8 its old bind is taken too.
- The bodies come from real `docker compose` calls (Compose 2.26 and the image's), recorded by `composeBodies.ts` as stage 1a does.

- [ ] **Step 1: Write the failing tests:** every row of the table on each runtime passes with a recorded body; then `it.each` over what is refused: no `Subpath`, `''`, `.`, `<own>`, `<own>/`, `<own>/../other/inner`, `/<own>/inner`, `<own>//inner`, another sandbox's, another owner's of the same name, `compose` file itself, `certs/client`, writable where the table says read-only, `NoCopy` missing, a `DriverConfig`, the volume in `Binds`, `frps.toml` in the sandbox service, a second mount in the gateway.
- [ ] **Step 2:** Run. Expected: FAIL. **Step 3:** Implement. **Step 4:** Run all filter tests. Expected: PASS.
- [ ] **Step 5:** Commit: `docker-filter knows the subpaths a sandbox may have`

---

### Task 5: New sandboxes are made with subpaths

**Files:**
- Modify: `runtimes/{sysbox,sysbox-vm,kata,qemu}.yaml`, `services/runtimeLoader.ts` (what a custom runtime may say), `services/executor/sandboxOps.ts`, `services/egress/compose.ts` (`withGateway`), `services/egress/migration.ts`, `services/executor/dockerKeys.ts`
- Create: `services/composeFiles.ts`
- Test: `tests/services/composeFiles.test.ts`, the runtimes', create and egress tests

**Interfaces:**

```ts
/** One mount of a sandbox's file, as compose writes it */
export function fileMount(own: string, file: string, target: string, mode: 'ro' | 'rw'): ComposeMount
// → { type: 'volume', source: 'p9m_files', target, read_only, volume: { subpath: `${own}/${file}`, nocopy: true } }
export function withFilesVolume(doc: ComposeDoc, stack: string): void   // volumes.p9m_files: { external: true, name }
/** The file of a mount in this form, else null: for the readers that looked at bind sources */
export function fileOf(mount: unknown): { own: string; file: string } | null
```

Decisions:
- In the runtime files `${sandbox_path}` stands for `<owner>/<name>` and `${files_volume}` for the volume's name. `${sandbox_dir}` is refused when a runtime file is loaded, with a message that names `docs/upgrading.md`: a custom runtime must be changed by the admin before the upgrade.
- Every file and folder must be there before the first start: Docker makes no missing subpath. `sandboxOps` makes them all before `composeUp` already; `ports` and `Corefile` get a test for it.
- `authorized_keys`, `instance-name` and the other single files are rewritten in place, never replaced by a rename: a file mount follows the old inode. That is so today; a test now pins it for each file in the table.
- `withGateway`'s `place.sandboxDir` becomes `place.own`. The text no longer holds a host path, so a `$` in the install folder needs no escaping.

- [ ] **Step 1: Write the failing tests:** the compose file of each runtime has no `type: bind` and no host path except host mounts; the filter takes each of its bodies; a create makes every file of the table before `up`; a custom runtime with `${sandbox_dir}` is refused by name; adding an SSH key keeps the file's inode.
- [ ] **Step 2:** Run. Expected: FAIL. **Step 3:** Implement. **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit: `New sandboxes get their files as subpaths of a volume`

---

### Task 6: Host mounts

**Files:**
- Modify: `services/hostMounts.ts`, `services/executor/settings.ts` (the `mount-options` helper), `services/executor/ownFolders.ts`, `services/sandboxSettings.ts` (the web's; loses `hostSandboxesOf`), `services/dockerFilter/p9mRules.ts` (`mayMountHost`), `subpaths.ts`, `services/egress/migration.ts` (`readMounts`, `withMounts`)
- Test: `tests/services/hostMounts.test.ts`, `tests/services/dockerFilter/subpaths.test.ts`

**Interfaces:** `withMounts(text: string, mounts: HostMount[], o: { stack: string; roots: string[] }): string`; `readMounts(text): HostMount[]` reads the `p9m.mounts` label, checked against the mounts in the file; `hostMountOf(mount, o): { root: string; subpath: string } | null`.

Decisions:
- The volume is that of the **longest** root that holds the folder; the subpath is the rest. The folder is the root itself: the mount has no subpath, and only then the filter takes one of these volumes without.
- The filter turns volume and subpath back into the host path and asks the same question as today: below a root, and `ownFolderProblem` (stage 1a's list, `opt/sandboxes` and Docker's folder among them). A link inside a root that leads out of it now fails the start; before it was followed.
- A missing folder: the start fails with Docker's text, translated to "the host folder <path> does not exist". Today `create_host_path: false` does the same.
- The web's check of a new mount no longer knows the host's path of `opt/sandboxes`; the executor's and the filter's do. The user sees the executor's refusal, with the same text.
- A root removed from `HOST_MOUNT_ROOTS`: the sandbox runs on; its next start is refused, as today.

- [ ] **Step 1: Write the failing tests:** nested roots take the inner one; the root itself; `..`, an own folder, a root that is not set are refused in both places; a file written by hand whose label and mounts differ shows the mounts, not the label; what the console shows is the same as before for the three existing fixtures.
- [ ] **Step 2:** Run. Expected: FAIL. **Step 3:** Implement. **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit: `Host folders are mounted from their root's volume`

---

### Task 7: The helpers

**Files:**
- Modify: `services/backup/restic.ts` (`mountOf` and `/data/_config`), `services/helperCommands.ts` (targets), `services/dockerFilter/p9mRules.ts` (`helperMayBind`), `scripts/clone-sandbox.mjs`
- Test: `tests/services/backup/restic.test.ts`, the filter's helper tests

Which helper may mount what, after this task:

| Helper | Mount |
|---|---|
| `restic` | `/data/_config`: `<own>` of the one sandbox, read-only, as a subpath of the sandboxes volume. The volumes, `/cache` and the credentials as today |
| `disk-usage`, `clone`, project export | volumes only |
| `mount-options` | a host root's volume, read-only, with the subpath it asks about |
| `kata-version`, `sysbox-version`, `subid` | their fixed host files, read-only, as today: root's own on the host, which the executor cannot swap |
| `system-base`, `disk-usage` of overlay uppers | as today until Task 10 |

The form is `--mount type=volume,src=<stack>_sandboxes,dst=/data/_config,volume-subpath=<own>,volume-nocopy,readonly`. The Docker CLI in p9m's image knows `volume-subpath` (from 26.0); a test in the image's own check pins it.

A backup writes the same paths as before (`/data/_config/…`), so old backups restore, and restic finds unchanged files. The owner and name in the subpath come from `sandboxDir(name)`, not from the request. A restic password or `storage.env` never lies below `opt/sandboxes`.

- [ ] **Step 1: Write the failing tests:** the arguments of a backup and a restore; the filter refuses this mount writable, with another helper's label, with `Subpath: <owner>`, or twice; a backup made by 0.25.0 (fixture list of paths) maps to the same files.
- [ ] **Step 2:** Run. Expected: FAIL. **Step 3:** Implement. **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit: `The helpers read a sandbox's folder as a subpath`

---

### Task 8: Every sandbox is made anew once; the old form is refused

**Files:**
- Create: `services/subpathMigration.ts`
- Modify: `services/executor/background.ts` (`migrate`), `services/executor/sandboxOps.ts` (`startContainers`), `services/pathMigration.ts`, `services/imageMigration.ts`, `services/dockerFilter/p9mRules.ts` (`SANDBOX_BINDS`, `OLD_SANDBOX_BINDS`, `sandboxPath` go)
- Delete: `services/mountMigration.ts` (its read-only mounts are part of the new form)
- Test: `tests/services/subpathMigration.test.ts`, `tests/services/pathMigration.test.ts`

**Interfaces:**

```ts
/** The file in the new form; null: it is already. Throws MoveError for a bind it does not know */
export function withSubpaths(text: string, o: { own: string; stack: string; roots: string[]; images: Record<string, string> }): string | null
/** By its file, and by its containers: one still has a bind or was made before */
export function needsMove(text: string, containers: ContainerBody[]): 'file' | 'containers' | null
export function moveSandbox(name: string): Promise<'moved' | 'nothing' | 'held'>
export function migrateSubpaths(): Promise<{ moved: string[]; failed: string[]; held: string[] }>
```

Decisions:
- **It runs first**, before `migrateHostPaths`: the filter takes no plain bind from its first start on 0.26, so every later migration that makes containers would fail on an old file.
- `withSubpaths` knows a bind by its end, `/<owner>/<name>/<file of the table>`, whatever stands before it: so an install folder that was moved meanwhile, and the binds of older releases (`OLD_SANDBOX_BINDS`: whole `certs`, writable `inner`), move in the same step. Host mounts go by the label. **Any other bind stops this sandbox with its name and path in the log**; it keeps its old containers and file.
- The new image (`movedImage`) goes into the same write, so a sandbox restarts once and not twice.
- **One sandbox:** hold it as a wake does (visitors see the waiting page); note its state; write `docker-compose.yml.before-0.26` once, beside it; write the new file; running → `composeUp`; stopped → `composeCreate`; no containers → only the file. Then `markWoken` and `announceStarted`, as the image migration does. Compose stops and makes only what changed: here all of its containers.
- **A failure:** the old file goes back. If the old containers are still there they are started again: a plain start is not checked, so this works. If they are gone, the sandbox stays down with its error in the list, and the next start of p9m, or the owner's Start, tries again.
- **`startContainers` moves first** (Review Focus 3): any start, restart or wake from deep sleep of a sandbox that is not moved runs `moveSandbox`. Sablier's own start of a sleeping one starts the old containers, and the migration comes to it later.
- Held ones (backup running, held by the admin) are skipped, logged, and moved at their next start.
- Order: running ones first, by name; then stopped; then deep-sleeping, which are only a file and take milliseconds.
- **The install folder moved later:** `migrateHostPaths` no longer rewrites files. The filter says "points elsewhere, in use"; the executor then notes who runs, takes all sandboxes' containers down, asks the filter to look again (any create does), and brings them back as they were. The whole time all sandboxes are down; `docs/upgrading.md` says so.
- **The filter's change comes in the same commit:** plain binds of `opt/sandboxes` and host roots are refused. Existing containers go on: only creates are checked.

- [ ] **Step 1: Write the failing tests**

```ts
it.each(FIXTURES)('the 0.25.0 file of %s becomes the file a new sandbox gets')
it('a file of 0.12 with a writable inner and whole certs, and one from another install folder')
it('an unknown bind stops that one, by name; the next is moved')
it('stopped after the write, before the containers: the next start makes them anew')
it('a wake from deep sleep during the round moves that one first, and the round then finds nothing to do')
it('stopped stays stopped; deep sleep makes no container; a held one is left')
it('up fails: the old file is back and the old containers run')
it('image and mounts change in one restart')
it('the filter refuses every recorded 0.25.0 body')
it('a moved install folder: all down, the volume is made anew, those that ran run')
```

- [ ] **Step 2:** Run. Expected: FAIL. **Step 3:** Implement. **Step 4:** The whole suite and the type check. Expected: PASS.
- [ ] **Step 5:** Commit: `Every sandbox is made anew with subpaths; host paths are refused`

---

### Task 8a: Sandboxes that Docker refused to start

Docker tries each container once when it starts. A mount that cannot be found then leaves the container `exited` with the reason in `State.Error`, and nobody tries again: not Docker, and not Sablier while visitors wait.

**Files:**
- Create: `services/executor/refusedStarts.ts`
- Modify: `services/executor/background.ts`, `services/executor/systemBase.ts` (`cleanUnusedBases`), `services/executor/sandboxOps.ts` (the error's text), `services/docker.ts` (`State.Error` of all containers of a project, not only `sandbox`)
- Test: `tests/services/executor/refusedStarts.test.ts`

**Interfaces:**

```ts
/** Docker's text for a mount it could not find or that leads out of its volume, else null */
export function mountRefusal(error: string): { kind: 'missing' | 'outside'; path: string } | null
/** Docker has containers of sandboxes whose folders are not there: the disk is probably not mounted */
export function foldersMissing(projects: string[], folders: string[]): boolean
export function startRefused(): Promise<string[]>
```

Decisions:
- **Both: p9m starts them, and the docs give the order.** Today's binds do not come back either, but p9m can tell who should run: a container that Sablier, p9m or a user stopped has no `State.Error`; one that Docker refused has.
- **Once, at the executor's start, after the migrations**, through `startContainers`, one at a time; not a loop. If the disk came late, the executor's own mount of `opt/sandboxes` shows the empty folder below the disk until it is restarted too. So the admin restarts all three that have the folder once the disk is there (`docker compose restart docker-filter p9m p9m-executor`), and that brings the sandboxes back.
- Left alone: held and locked ones, sleeping and deep-sleeping ones, one whose error is another, and `outside` while the link is still there. Each start that fails is logged and not tried again before the next start of p9m.
- **An empty folder is never taken for "no sandboxes".** When every sandbox that Docker has containers of lacks its folder, the executor logs "opt/sandboxes is empty, but Docker has sandboxes: is its disk mounted?", and runs no migration, no clean-up of bases and no removal in that run. The upgrade notes say the same for `docker compose up` with a disk that is not there.
- The console's Start does the same for one sandbox at any time. The waiting page of a refused one shows "could not be started" with the owner's way to Start, not an endless wait; the web knows it by `start_error`.
- **For the docs (Task 13):** a disk that holds p9m's folder is mounted before Docker: a drop-in for `docker.service` with `RequiresMountsFor=<install folder>`. A disk that came late: `docker compose restart docker-filter p9m p9m-executor`, never the executor alone.

- [ ] **Step 1: Write the failing tests**

```ts
it.each(DOCKER_TEXTS)('tells a missing path from a link outside, and both from another error: %s')
it('starts the refused ones at its start; not one that sleeps, is held, is locked or was stopped by hand')
it('a gateway or frps that was refused counts, not only the sandbox container')
it('one that fails again is logged; the next is started')
it('Docker has sandboxes and the folder is empty: no migration, no base removed, a line in the log')
it('no sandbox anywhere is not that case')
```

- [ ] **Step 2:** Run. Expected: FAIL. **Step 3:** Implement. **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit: `Sandboxes that Docker refused to start are started once their files are there`

---

### Task 9: The filter's side of `sysbox-vm`'s volumes

**Files:**
- Create: `services/dockerFilter/systemVolumes.ts`
- Modify: `services/dockerFilter/p9mRules.ts` (`overlayOptions`, `helperMayBind`), `services/helperCommands.ts` (new kinds)
- Test: `tests/services/dockerFilter/systemVolumes.test.ts`, `tests/services/helperCommands.test.ts`

**Volumes:**

| Volume | Content | Who makes it |
|---|---|---|
| `<project>_system` | `<dir>/upper` (owner: the range's first id, 0755), `<dir>/work` (0700) | the executor, plain, no options |
| `<stack>_base_<BASE_KEY>` | `etc/ usr/ var/ opt/` with shifted owners, `image` | the executor, plain, no options |
| `<project>_system_<dir>` | the overlay, as today | the executor, options as below |

**The only overlay options:** `lowerdir=<M(base)>/<dir>,upperdir=<M(system)>/<dir>/upper,workdir=<M(system)>/<dir>/work`. `M(v)` is the volume's `Mountpoint`, which the filter asks Docker for at that moment; both volumes must be there, `local`, without options.

**Helpers**, on fixed images with fixed commands, no network:

| Kind | Mounts | Does |
|---|---|---|
| `system-folders` | `<project>_system` at `/s` | makes the folders and their owners |
| `system-base` | none | the image's own `tar` writes its folders to the output, owners shifted (today's `EXTRACT_SCRIPT` without its second half) |
| `base-unpack` | the base's volume at `/b` | unpacks that stream on `debian:13-slim`, as the copy script's helper does, then checks |
| `holder` | `<project>_system` at `/system` and the sandbox's base at `/base`, both read-only | nothing: it is made and never started |
| `system-move` | the sandbox's `system/` as a subpath, and `<project>_system`; one of them read-only | Task 11, and the way back |

Decisions:
- **Why the base is made by two containers.** `system-base` runs the programs of the sandbox image as root. Today it gets a folder of p9m's to write into, and the filter looks for links there afterwards. Nobody can look into a volume from outside. So the image's programs only write a stream, and p9m's own helper unpacks it and checks that each of the folders is a real directory of the volume, not a link; else the volume is removed and the create fails (Review Focus 4).
- `base-unpack` writes `complete` as its last step. A base volume without it is removed and made again; the executor notes complete ones in `data/executor/bases.json`.
- **None of the three plain volumes may be mounted by a sandbox's container**, nor by any helper but these five, `restic` (`<dir>/upper` as a subpath, Task 10) and `disk-usage` (read-only). A writable mount of a base volume is refused as soon as one overlay volume names it.
- **The holder.** Docker does not see that an overlay's options use a volume: `docker volume rm` and `docker volume prune -a` would remove a running machine's changes. A container that names the volume stops both. It is one per `sysbox-vm` sandbox, `<name>-holder`, on p9m's own image with `true` as its command, no network, no capability, labels `p9m.helper=holder` and `p9m.holds=<project>`, but **no compose project label**: so it stays when deep sleep takes the containers down. The filter takes exactly this body, and no exec, attach or network for it. It is not the sandbox's own container because no container that runs may see these folders.
- `Subpath` on `<project>_system` is taken only as `<dir>/upper` with a dir of `SYSTEM_DIR`.
- The old options below `opt/sandboxes` are refused from Task 11 on.

- [ ] **Step 1: Write the failing tests:** the options with the right mountpoints pass; another project's system volume, a base that is not one, a base with options, a dir that differs between the three, a fourth option, `/` are refused; a sandbox container that mounts `_system` or a base is refused; a holder with a writable mount, another project's volume, a network, another command or a compose project label is refused; a stream whose `usr` is a link to `/`, one with `../x`, one cut in the middle leave no base; the commands match word by word.
- [ ] **Step 2:** Run. Expected: FAIL. **Step 3:** Implement. **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit: `docker-filter: the overlay's folders are in volumes of their own`

---

### Task 10: `sysbox-vm` on the new volumes

**Files:**
- Modify: `services/executor/systemBase.ts` (`ensureBase`, `prepareUppers`, `upperOf`, `createOverlayVolumes`, `cleanUnusedBases`, `ensurePinnedBase`, `repinBase`, `toNamedSystemVolumes`), `runtimes/sysbox-vm.yaml`, `sandboxOps.ts`, `services/diskSampler.ts`, `services/diskUsage.ts`, `services/backup/restic.ts`, `services/backup/restore.ts`, `services/project.ts`, `scripts/clone-sandbox.mjs`
- Test: the tests of these modules

Who reads the folders, and how that changes:

| Use | Before | After |
|---|---|---|
| create | the executor makes the folders | volume `<project>_system`, then the holder, then `system-folders`, then the overlay volumes |
| disk use | binds of each `upper` | `<project>_system` read-only, one size per folder; the overlay volumes are not counted, nor the base |
| backup | bind of each `upper` at `/data/system_<dir>` | the same place, from the subpath `<dir>/upper` |
| restore | empties and fills the `upper` | the same through the subpath, while the containers are down |
| archive, copy | through the overlay volumes | the same; `<project>_system` is left out of the list, else everything would be packed twice |
| delete | with the sandbox's folder | the holder first, since it keeps the volume; then `compose down -v` and `<project>_system` by name |
| unused bases | folders older than an hour | volumes older than an hour that no compose file and no pin names |

- The pin file `system-base` keeps its text and place, so backups of 0.25.0 restore: the paths inside a backup do not change.
- `<project>_system` is in the sandbox's compose file as a volume without a service that mounts it; the executor makes it before the overlays, with compose's labels.
- The `work` folder is never backed up.
- **`ensureHolder(name: string): Promise<void>`** in `systemBase.ts` makes a missing holder, or makes it anew when it names another base (`repinBase`). It runs at a create, before every start, and for all `sysbox-vm` sandboxes, deep-sleeping ones too, at the executor's start: `docker container prune` removes a container that never ran. Between such a prune and the next of these moments the volumes are open again; `docs/sysbox-vm-system-folders.md` says never to run `docker volume prune -a` on a server with sandboxes. A deep-sleeping sandbox's other volumes have no container today either.
- `-holder` joins the endings no sandbox name may have (`COMPANION` in `checks.ts`). Lists, stats, quota and the count of containers leave holders out.
- `cleanUnusedBases` does not ask Docker who uses a base: files and pins say it, as today. A holder left behind by a delete that failed is removed there first.

- [ ] **Step 1: Write the failing tests:** the order of a create; two creates of one image make one base; a half-made base is made again; each row of the table by its Docker arguments; a backup from 0.25.0 restored in place and as new; the archive holds each folder once; the holder is there after a create, a deep sleep, a restore and a prune with a restart of p9m, names the pinned base, and is gone after a delete.
- [ ] **Step 2:** Run. Expected: FAIL. **Step 3:** Implement. **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit: `sysbox-vm keeps its system folders where the executor cannot write`

---

### Task 11: Existing `sysbox-vm` sandboxes

**Files:**
- Modify: `services/subpathMigration.ts`, `services/executor/systemBase.ts`, `services/dockerFilter/p9mRules.ts` (old options refused)
- Test: `tests/services/systemMove.test.ts`

Decisions, for one sandbox, inside `moveSandbox` and before the new file is written:
1. Its base as a volume, made from the image reference in its pin. If the image cannot be had, the sandbox stays as it is, running, with a clear line in the log.
2. The free space is checked: twice the size of `system/`. Too little: the same.
3. Stop it, and `compose down` without volumes; remove its overlay volumes (options only; the files stay).
4. `<project>_system` and the holder made; `system-move` copies `system/<dir>/upper` with numbers of owners, whiteouts, hard links and all extended attributes, then compares every entry (type, mode, owner, device, content, extended attributes; not times, and not the link count of a device 0:0, which is 2 before and 1 after), and writes `complete`.
5. New overlay volumes, new file, up.

- `system-move` needs `SYS_ADMIN` for `trusted.overlay.*`, with the seccomp profile the copy and restic helpers have.
- **It stops in the middle:** without `complete` the volume is removed and the copy starts again; the old folder is only read. After the sandbox has started, `system/` is deleted; deleting it before would leave no way out of a bad copy.
- Whether it was running before is kept in `data/executor/moving.json` until the end, since after step 3 no container says so. All runtimes write that note.
- A sleeping or stopped one is moved too, and stays stopped. **Deep sleep:** its overlay volumes are still there, so it takes steps 1 to 5 without the start.
- Sandboxes from before the overlays (whole named volumes) take only Task 8's step.
- `.Bases` is deleted when no file names it any more.

- [ ] **Step 1: Write the failing tests:** the order of the calls; stopped after each of the five steps, the next start ends in the same state and it runs if it ran; a full disk leaves it running on the old file; a changed owner, a lost attribute or a missing marker is no success, a marker's link count is no difference; an unknown base image leaves it running.
- [ ] **Step 2:** Run. Expected: FAIL. **Step 3:** Implement. **Step 4:** The whole suite and the type check. Expected: PASS.
- [ ] **Step 5:** Commit: `Existing sysbox-vm sandboxes move to the new volumes`

---

### Task 12: End to end

**Files:**
- Create: `tests/executor-host.sh`, `tests/subpath-upgrade.sh`
- Modify: `.github/workflows/{sysbox,kata,qemu}.yml`, `tests/e2e-pick.mjs`, `tests/e2eWorkflows.test.ts`, `tests/docker-filter.sh`

**`tests/executor-host.sh`**, on sysbox, sysbox-vm, kata and qemu, only with sandboxes and a marker folder it makes itself. It acts as a broken executor: it writes in `opt/sandboxes` and calls the filter's socket.
- `ssh-host-keys`, `inner` and `instance-name`, each swapped for a link to the marker outside: start, restart, Docker's restart, a wake by Sablier. The marker is never in the sandbox. Put back after the refused wake: p9m's own Start brings it up, and so does a restart of `p9m-executor`; that Sablier does is not asked.
- A disk (a bind mount the test makes) below a host root is seen in the sandbox.
- On `sysbox-vm`: `docker volume rm` of the running sandbox's `_system` and of its base is refused; the same while it is in deep sleep. After `docker container prune -f` and a restart of `p9m-executor` again. The test never runs `volume prune -a`.
- The files of `opt/sandboxes` away while Docker restarts, then back, then `p9m-executor` restarted: those that ran run, the sleeping ones sleep.
- The same for `envoy.yaml`, a restic run's `/data/_config`, a folder below a host root, and on `sysbox-vm` the old `system/` folder and a base.
- Docker's four texts for a mount it cannot make (`services/mountRefusal.ts`) are recorded from a real restart of the daemon, on Docker 26 and on the newest, and compared with the ones in `tests/services/executor/refusedStarts.test.ts`.
- Asked of the filter directly and refused: a plain bind, a volume with `type=none`, making or removing `<stack>_sandboxes`, `compose down` of another project's volume, p9m's host name or `p9m-registry-cache` as an alias.
- Control: on 0.25.0 the marker does show. Without that the test proves nothing.

**`tests/subpath-upgrade.sh`:** 0.25.0 with a running, a stopped, a deep-sleeping, a host-mounted and a `sysbox-vm` sandbox with a file in `/etc`, a deleted file and an installed package; upgrade; the executor killed (`docker kill`) between two sandboxes and once inside one; start again. Each is as it was, its data and address the same, none has a bind. Then the way back (Task 13), and forward again.

The controller runs `executor-host.sh` once more on Docker 26.0 (sysbox and sysbox-vm).

**Unchanged and green:** `docker-filter.sh`, `new-sandbox.sh`, `backup.sh`, `archive.sh`, `clone-sandbox.sh`, `deep-sleep.sh`, `sablier-wake.sh`, `vm-runtime.sh`, `egress.sh`, `image-migration.sh`, `isolation.sh`, `export-restore.sh`, `quota.sh`, `rollback.sh`.

- [ ] **Step 1:** Write both; run the control against 0.25.0. **Step 2:** The controller dispatches them on all runtimes. Expected: PASS.
- [ ] **Step 3:** Commit: `Tests: the executor cannot reach the host through a sandbox's files`

---

### Task 13: The way back, docs, measuring

**Files:**
- Create: `scripts/to-0.25.mjs`, `services/subpathBack.ts` (`withBinds(text, o): string`, the reverse of `withSubpaths`)
- Modify: `tests/rollback.sh`, `docs/upgrading.md`, `docs/security.md`, `docs/sysbox-vm-system-folders.md`, `docs/runtimes-templates.md`, `docs/configuration.md` (`HOST_MOUNT_ROOTS`), `README.md`, `CHANGELOG.md`
- Test: `tests/services/subpathBack.test.ts`

**From Task 8:** a sandbox that came from 0.25 has its old file beside the new one, `docker-compose.yml.before-0.26` (written anew at each move from the old form). It lacks what was changed on 0.26 (sleep times, mounts, image), and a sandbox made on 0.26 has none, so the script turns today's file back and uses the old one only to compare. It must do so before 0.25.1's executor starts, whose migrations make containers anew. `tests/rollback.sh` makes its sandbox on this release and expects it to come back from deep sleep on 0.25.1: 0.25.1's filter refuses that until the script ran. A sandbox made under 0.25.1 before the upgrade is to be added there, running, with its mounts looked at after each step. Forward again the round moves whatever has host paths.

**Why a script:** 0.25.0's filter refuses `Subpath`, and its code does not know the new files. The files must be turned back while 0.26.0's filter still runs:

```
docker compose stop p9m p9m-executor
docker compose run --rm --entrypoint node_modules/.bin/tsx p9m-executor scripts/to-0.25.mjs
# then 0.25.0's docker-compose.yml and P9M_VERSION, and: docker compose up -d
```

Decisions:
- The executor is stopped, so nothing wakes or moves a sandbox meanwhile. The script refuses to run while it answers.
- sysbox, kata, qemu: only the text changes. Running containers run on with their subpaths, which Docker keeps; 0.25.0 makes them anew with binds at their next deep sleep or change. The image goes back too, from `docker-compose.yml.before-0.26` when that file is there, except where a newer image must stay for the data: the script says which.
- `sysbox-vm`: each is stopped, `system-move` copies its folders back, the old overlay volumes are made by 0.25.0 at the next start. It stays down until 0.25.0 runs. 0.25.0 makes the base again from the pin.
- It can be run twice, and goes on where it stopped. It prints what is left to do by hand.
- Forward again is the same migration as the first time.

`docs/upgrading.md` and `docs/configuration.md` also say: the mount of p9m's disk comes before Docker (Task 8a); a sandbox refused for a replaced folder is started with Start once it is right; a disk below a host root (Task 3); no `docker volume prune -a`. The way back removes the holders.

`docs/security.md` may say after this: a broken executor cannot reach the host through mounts. It must say what stays: Docker's own faults and the kernel's; it can still do everything to the sandboxes; host roots are as open as the admin made them. Not a word of "not root" for a server where a sandbox could not be moved: the start says which.

- [ ] **Step 1: Write the failing tests:** `withBinds(withSubpaths(x))` is a file with the same mounts as `x` for every fixture; host mounts; a second run changes nothing. **Step 2:** Run. Expected: FAIL. **Step 3:** Implement and write the docs. **Step 4:** Run; docs tests; the search for the old project name. Expected: PASS.
- [ ] **Step 5:** Commit: `The way back to 0.25.0, and what the subpaths change`
- [ ] **Step 6:** The controller measures create and wakes, and the time of the migration per sandbox (stop, up, whole) with 16 sandboxes; the numbers replace the estimates below and go into `docs/upgrading.md`. **Step 7:** Whole-branch review, then the full round with plan A. The release needs the owner's yes.

---

## The upgrade on a server with 160 containers

About 40 sandboxes with four containers each. The times are **estimates until Task 13 measures them**.

| Order | What happens | What is down |
|---|---|---|
| 0 | `check-host.sh`; a backup; Docker 26 and Compose 2.26. Updating Docker itself restarts every container unless live restore is on | up to the admin |
| 1 | p9m's services are replaced; the filter makes the volumes | console, API, wake, for as long as any release |
| 2 | the executor checks the versions, then listens: the console is back | - |
| 3 | sandboxes one by one, running ones first | **only the one whose turn it is** |
| 4 | stopped ones: containers made, not started; deep-sleeping ones: the file | nothing |

- **One running sandbox is down** for its stop plus its start. The stop is as long as its programs take, at most its grace time: 3 min on sysbox and kata, 4 on qemu, 2 on sysbox-vm. Estimate for one that stops well: 15 to 40 s; for qemu and `sysbox-vm` more. `sysbox-vm` adds the copy of its changed files, and the first of an image makes the base (some seconds).
- **All of it:** the sum over the running ones. 40 running: about 10 to 27 minutes by that estimate; at worst, if every one used up its grace time, 2 to 3 hours. The others run on meanwhile. A new image that is pulled first is not in this.
- Not in parallel: two at once would halve the time, and double the load while other users work. The owner may decide otherwise; it is one constant.
- **Stopped in the middle** (a crash, a reboot, `down`): moved ones stay moved; the one in work is put right at the next start, from its file, its containers and `moving.json`; the rest follow. Nothing has to be done by hand. A not-moved one runs on with its old containers, and is moved when somebody starts it.
- **One that fails** keeps its old file and is named in the log and on the admin's page; it is tried again at each start of p9m.
- **Back to 0.25.0:** the script of Task 13, then the old version. The 160 containers run on, except `sysbox-vm`, which is down from the script's stop until 0.25.0 is up. Nothing written since the upgrade is lost.

## Spec coverage

| Part of the design | Task |
|---|---|
| Least versions, refused before anything is written | 2 |
| The filter makes the volume; options compared | 3 |
| Subpath rule, table, `NoCopy`, `Binds` | 4 |
| Sandbox folders on every runtime | 5 |
| Host mounts, one volume per root, `rbind,rslave` | 6 |
| Helpers | 7, 9 |
| Migration, old form refused | 8 |
| 1c: volumes, base, helper, backup, disk use, archive, copy | 9, 10 |
| 1c: existing sandboxes | 11 |
| `tests/executor-host.sh` on every runtime | 12 |
| Create and wake before and after | 13 |
| Trial's open points (qemu, sysbox part 6, Docker Desktop, Sablier, restic) | 1 |
| A start that Docker refused; a disk that comes late | 8a |

## Where the code differs from the design

1. **The gateway's `envoy.yaml` is a bind of the sandbox's folder too.** The design's and the trial's tables leave it out. Its filter rule asks for exactly that bind, so the rule changes with it (Tasks 4, 5).
2. The design has nobody who starts a sandbox again after a refused start. Sablier does not while visitors ask, and Docker tries once (Task 8a).
3. "The web is not touched": the web reads the host's path of `opt/sandboxes` from a sandbox's bind for its check of host mounts. There is no such bind any more; that check stays with the executor and the filter (Task 6).
4. "Migration, then plain binds are refused" cannot be two moments: the filter starts before the migration runs. So the migration is the first of all, and every start moves its sandbox first (Task 8).
5. A base in a volume can be a link that the image itself made, and no one can see that from outside. So the image's programs no longer write into it (Task 9).
6. The migration of a moved install folder rewrote paths. The path is now in one volume, which Docker does not change while a container uses it: all sandboxes go down for that move (Task 8).
7. A volume is mounted once for all its users: a disk mounted below a host root later reaches it only because it is a slave of the host's mount, and a container only at its next start (Task 3, docs).
8. Compose 2.24 refuses a subpath, 2.25 ignores it and mounts everything: so the check is by version (Task 2).
9. Volumes under Docker's own folder were meant to be safe from the executor; they are not safe from Docker's own clean-up, which does not see an overlay's use of them. A container that never runs names them (Tasks 9, 10).
