# Sandbox Docker keys and the registry's signing key leave the web (stages 2a and 2b) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** a break-in into the web service gives neither the sandboxes' Docker client keys, which are root in every sandbox, nor the key that signs registry tokens.

**Architecture:** the executor checks every call; a service without rights of its own, `p9m-inner`, then speaks TLS with the sandbox's Docker and reads its answers (since Task 5a; Tasks 1-5 were built with this inside the executor), over a TCP connection the web carries for it as bytes it cannot read, because neither has a network. The web asks for typed operations (`inner.*`): a user's with a proof, and only the list of apps as a system task. The registry's key pair moves to the executor, which signs a token after checking a proof or a registry password; without either it signs only `pull`.

**Tech Stack:** TypeScript on tsx, Node's `tls` and `http` over Unix sockets, dockerode (executor only), vitest, Docker Compose, bash end-to-end scripts.

**Design:** Part 2 (stages 2a and 2b) of the design of stages 3b and 4. Builds on `docs/superpowers/specs/2026-12-22-login-service-design.md`. The other plan of the release: `2026-12-22-sandbox-subpaths.md`, called B here; this one is A.

## What two engineers can do at the same time

| At the same time | Why it works |
|---|---|
| A1-A2 and A9 | the inner connection against the registry's keys; they share only one line each in `boundary.ts` |
| A3, A4, A5, A6 after A2 | each has its own handler and its own web module. All four add lines to `ops.ts`, `checks.ts`, `wire.ts`: the second to finish rebases those. Two at a time, not four |
| A5a and A7 | A5a moves `services/executor/inner/`; A6 comes after it |
| A7 (login grant) and A3-A6 | A7 works in `services/login/**`, the routes and `projectLink.ts` |
| A1-A7 and B2-B7 | B works in `services/dockerFilter/**`, `runtimes/`, `hostMounts.ts`, `services/egress/`, `services/backup/` |

Not at the same time, whoever does them: A8 and B5 (`sandboxOps.ts`, `webUser.ts`); A9 and B2 or B3 (`docker-compose.yml`, `STACK_NAMES`); A11 and B12 (`.github/workflows/sysbox.yml`, `tests/e2e-pick.mjs`, `tests/break-in.sh`); A12 and B13 (`docs/upgrading.md`, `docs/security.md`, `tests/rollback.sh`).

## Global Constraints

- For 0.26.0, in one release with the login service and plan B. Same addresses, `.env`, tokens and users' own Docker keys. No sandbox restarts because of this plan.
- Docker Engine 26.0 (API 1.45) and Compose 2.26.0 are the minimum (plan B, Task 2). Nothing here needs more.
- The web never holds, reads or is sent a client key, except as the answer to a user's own request for it: `GET sandboxes/[name]?include_keys=true`, the export, the project link, and a create's answer.
- The executor keeps `network_mode: none`. The web may connect only to port 2376 of a sandbox that exists.
- Limits: 5 s to connect and finish TLS; an answer at most 8 MiB and 30 s, an error text 64 KiB (as today); 128 connections per sandbox, 2000 in all; an idle connection is kept 30 s; 5 log viewers per sandbox and 5 terminals per user (as today).
- No in-between way: at the end of Task 8 no code in the web can open a sandbox's Docker, and there is no switch for it.
- **Speed, against 0.25.0 on the same host, medians:** list and details at most 5 ms slower; containers and volumes tab at most 5 ms slower; a key press echoed in a container's terminal at most 5 ms slower; first log line at most 50 ms slower; a round over all sandboxes' app links not slower. The number of `exec_start` events in 10 minutes does not go up. How: "Measuring" in Task 12.
- Unit tests run on p9m.dev only: `bash .claudecode-temp/remote-test.sh <files>`; the type check is `npm run typecheck` in that same container. Never on the user's machine. `tests/*.sh` run on CI runners, dispatched by the controller.
- Code, comments and docs in plain English. The old project name appears nowhere. Commits end with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`. Only the controller pushes.

## Review Focus

1. **The web joins a carried connection to another sandbox than the one asked for.** TLS must fail on that sandbox's CA, before a client certificate is of any use, and the caller gets an error, not the other sandbox's containers. Test in Task 2.
2. **A sandbox whose Docker accepts and then says nothing, or answers without end.** The 10 s round over all apps must go on for the others, and the executor's memory must not grow. Test in Task 2.
3. **The web restarts while terminals and logs are open.** The executor must end the sessions of the old web, free their places, and serve the new one at once. Test in Task 1.
4. **`inner.apps` as a system task gives away a secret**: an environment, a command, a label that is not p9m's. Test in Task 3.
5. **A system call for a registry token asks for `push`, `delete` or the catalog**, or names a sandbox with a wrong password. Test in Task 10.

## Decisions that hold for all tasks

- **Since Task 5a** "the executor" in the next two points is `p9m-inner`: it asks the web for connections and does the TLS. Who may ask what is still the executor's to check.
- **Who opens the connection.** The executor cannot call the web, so the web opens one long upgrade, `inner.dial`, and keeps it open. When the executor needs a sandbox, it writes one line on it, `{"id":"<32 hex>","name":"<sandbox>"}`. The web connects to `<name>:2376` and opens a second upgrade, `inner.carry`, with that id; from there both sides only copy bytes. If the connect fails it sends `inner.carry` with `error`. One mechanism serves lists, any number of log streams, and a shell with its resize calls beside it.
- **What a broken-into web can do with it.** It can refuse or cut a connection, and see how much is sent. It cannot read or change it: the executor checks the sandbox's own CA and its name in the certificate (`servername`), as `innerDocker()` does today.
- **What replaces each use:**

| The web's use today | Operation | Who may call it | Input check |
|---|---|---|---|
| `appLinks.ts`: details, access checks, wake | `inner.apps` | proof; system `access` | `name` |
| `appAccess/traefik.ts`: the 10 s round | `inner.apps` | system `access` | `name` |
| `tcpNames.ts`: TCP ports | `inner.apps` | proof; system `tcp` | `name` |
| `hub/list.ts` | `inner.apps` | system `hub` | `name` |
| `sandboxContainers.ts`: containers tab, MCP | `inner.containers` | proof | `name` |
| `sandboxVolumes.ts`: volumes tab, MCP | `inner.volumes` | proof | `name` |
| `sandboxLogs.ts`: console and MCP | `inner.logs` (stream) | proof | `name`, `container?`, `tail` 0..1000, `follow` |
| `ttyShell.ts` + `openContainerShell` | `inner.shell` (stream) | proof with `via: 'session'` | `name`, `container`, `cols`, `rows`, `resume?` |
| keys in the details, export, project link | `inner.keys` | proof | `name` |

- **Unchanged:** the sandbox's own terminal, stats, file browser and Claude Code container go through the executor to the host's Docker already. `<raw>-docker.<domain>` is passed through as bytes with the user's own key. The port scan is the `frps` API plus `inner.apps`.
- **"Proof" means** the executor's usual check: the sandbox is the user's own, or shared as today, or the caller is the admin; a creator token reaches only its list (`ACCESS: 'named'`). A stream is checked once, when it opens, and may outlive its proof, as `sandbox.shell` does.
- **Sandboxes without Docker** (`hasDocker` false: `sysbox-vm`) are refused with today's `NO_DOCKER` message before a connection is asked for. `apps: declared` never leads to `inner.apps`.
- **Rate.** The caches stay in the web where they are (app links 10 s, Hub 30 s). The executor has no cache of answers, only kept connections.

---

### Task 1: The carried connection

**Files:**
- Create: `services/executor/inner/carry.ts` (the executor's side), `services/innerCarrier.ts` (the web's side)
- Modify: `services/executor/server.ts` (two upgrades), `client.ts` (opens them), `checks.ts` (`STREAM_OPS`, `STREAM_CALLER: 'none'`), `boundary.ts`, `server.ts` in the root (starts the carrier), `services/executor/inProcess.ts`
- Test: `tests/services/executor/carry.test.ts`, `tests/services/innerCarrier.test.ts`

**Interfaces:**
- Produces, for the executor's own code:

```ts
/** A plain connection to <name>:2376, carried by the web. Rejects with InnerError */
export type Dial = (name: string, signal?: AbortSignal) => Promise<Duplex>
export type InnerWhy = 'no web' | 'timeout' | 'refused' | 'full' | 'tls' | 'too long' | 'too slow'
export class InnerError extends Error { constructor(readonly why: InnerWhy, name: string) }
export const CONNECT_MS = 5_000, PER_SANDBOX = 128, IN_ALL = 2_000
export function createCarry(o?: { now?: () => number }): {
  dial: Dial
  /** The web's inner.dial; a new one takes the place of the one before, whose carried connections are ended */
  control(socket: Duplex): void
  /** The web's inner.carry: joined to who waits for id, once; false: nobody does */
  carried(id: string, socket: Duplex | { error: string }): boolean
}
```

- and in the web: `startInnerCarrier(o: { socketPath: string; connect?: (host: string, port: number) => Socket; known: (name: string) => boolean }): { stop(): void }`

Decisions:
- `InnerError` goes into `ERROR_CLASSES`. The routes answer 503 for `no web` and 502 for the others, with today's texts where one exists.
- An id is 16 random bytes, good once, for 5 s. A line on the control connection is at most 512 bytes; a longer or malformed one ends the connection.
- The web checks each name again: `SANDBOX_NAME`, and `known(name)` (it has a folder). The port is a constant, never in the message.
- The web opens `inner.dial` again after 100 ms, then doubling up to 5 s. `dial` waits for a control connection within its own 5 s, so a restarted web costs a wait, not an error.
- Both ends stop reading when the other side is slow (`pipeline` does this); half-closed connections end after 30 s.
- `inProcess.ts`, used by tests, takes a direct `Dial` with `net.connect`.

- [ ] **Step 1: Write the failing tests**

```ts
it('carries bytes both ways to the port of the sandbox it named')
it('an id works once, and not after 5 s')
it('no control connection: dial fails with "no web" after 5 s, and works when one comes within them')
it('a second control connection ends what the first one carried, and frees its places')
it('the 129th connection of one sandbox is refused with "full"; another sandbox still gets one')
it('the web connects to no name that is not a sandbox, and to no other port')
it('a slow reader stops the sender: at most 1 MiB is held')
```

- [ ] **Step 2:** `bash .claudecode-temp/remote-test.sh tests/services/executor/carry.test.ts tests/services/innerCarrier.test.ts`. Expected: FAIL, the modules do not exist.
- [ ] **Step 3:** Implement. **Step 4:** Run again, and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit: `The web carries connections to the sandboxes' Docker for the executor`

---

### Task 2: The executor's client of a sandbox's Docker

**Files:**
- Create: `services/executor/inner/docker.ts`; move `services/innerDocker.ts` (`limitAnswers`) to `services/executor/inner/limits.ts`. The old file stays as it is until Task 8, for the users not moved yet
- Modify: `services/executor/dockerKeys.ts` (`rotateDockerKeys` drops the pool), `sandboxOps.ts` (stop and remove drop it)
- Test: `tests/services/executor/innerDocker.test.ts` with `tests/helpers/fakeInnerDocker.ts`, a TLS server with its own CA from `services/tls.ts`

**Interfaces:**

```ts
/** For lists: connections are kept and used again. Throws for a sandbox without Docker */
export function innerDocker(name: string): Dockerode
/** For a stream: a connection of its own, no end in time */
export function innerStream(name: string): Dockerode
export function dropInner(name: string): void
export function setDial(d: Dial): void
```

Decisions:
- An `https.Agent` per sandbox, `keepAlive`, idle 30 s, at most 4 kept. Its `createConnection` dials, then runs `tls.connect({ socket, ca, cert, key, servername: name, minVersion: 'TLSv1.2', rejectUnauthorized: true })`. 30 s is longer than the 10 s round, so the round makes no new handshake; today each question makes one.
- The keys are read from `certs/client/` with `readSandboxFile` at each new connection, never kept.
- The CONNECT_MS clock covers the dial and the handshake together.
- An answer over the limits ends its connection, so that nothing more of it is read.

- [ ] **Step 1: Write the failing tests**

```ts
it('lists containers over a carried connection; two questions in a row use one handshake')
it('joined to another sandbox: why "tls", and that sandbox saw no request')
it('a certificate of the right CA without the sandbox\'s name is refused')
it('accepts and says nothing: "timeout" after 5 s; ten such sandboxes do not hold up an eleventh')
it('answers without end: "too long" at 8 MiB, and the connection is gone')
it('answers a byte a second: "too slow" at 30 s')
it('after a rotation the next question uses the new key')
```

- [ ] **Step 2:** Run. Expected: FAIL. **Step 3:** Implement. **Step 4:** Run with the type check. Expected: PASS.
- [ ] **Step 5:** Commit: `The executor speaks to the sandboxes' Docker over the carried connection`

---

### Task 3: `inner.apps` and the web's rounds

**Files:**
- Create: `services/executor/inner/apps.ts`, `services/executor/inProcess/inner.ts` (this and Task 4's handlers)
- Modify: `ops.ts`, `checks.ts`, `wire.ts`, `services/appLinks.ts`, `services/appAccess/traefik.ts`, `services/tcpNames.ts`, `services/hub/list.ts`
- Test: `tests/services/executor/innerApps.test.ts`, and the existing tests of the four modules

**Interfaces:**
- Produces, in `ExecutorOps`: `'inner.apps': { in: { name: string }; out: InnerContainer[] }`, with `InnerContainer` as `tcpNames.ts` has it (`Names`, `Labels`, `Ports`) plus `State`.
- `ACCESS: 'named'`; `SYSTEM_OPS`: `access`, `tcp`, `hub`. No other system task.

Decisions:
- `trimmed(list)` builds the answer anew: labels only from `p9m.` and the exact names `com.docker.compose.project` and `com.docker.compose.service`; each label's value at most 4 KiB, 64 labels and 256 ports per container, 1000 containers. More: cut, with one log line per sandbox and hour.
- A `p9m.*` label is set by the sandbox's user to describe an app, and is shown to its visitors already. `docs/configuration.md` gets a sentence: put no secret in one.
- `apps: 'declared'` sandboxes: `appContainersOf` answers from their ports file before any call.
- An unreachable Docker is remembered as today (`apps_stale`); the four modules change only where the list comes from.

- [ ] **Step 1: Write the failing tests**

```ts
it('gives names, state, ports and p9m\'s labels; no Env, Command, Mounts, Image or foreign label')
it('may be asked by access, tcp and hub, and by nobody else without a proof')
it('a user gets their own sandbox\'s, not another\'s')
it('5000 containers: the first 1000 come, and it is logged')
it('the round over 40 sandboxes goes on when one does not answer, and keeps that one\'s last apps')
```

- [ ] **Step 2:** Run. Expected: FAIL. **Step 3:** Implement. **Step 4:** Run with `appLinks`, `traefik`, `tcpNames`, `hub` tests. Expected: PASS.
- [ ] **Step 5:** Commit: `The apps of a sandbox are read by the executor`

---

### Task 4: Containers and volumes

**Files:**
- Create: `services/executor/inner/lists.ts`
- Modify: `services/executor/inProcess/inner.ts`, `ops.ts`, `checks.ts`, `wire.ts`, `services/sandboxContainers.ts`, `services/sandboxVolumes.ts`, and the two routes that call them
- Test: `tests/services/executor/innerLists.test.ts`, existing route and MCP tests

**Interfaces:**
- Produces: `'inner.containers': { in: { name }; out: ContainerRow[] }`, `'inner.volumes': { in: { name }; out: VolumeRow[] }`. The types move to `services/innerTypes.ts`, which imports nothing, so that both sides use them.
- Both `named`, with a proof only.

`containerRows` and `volumeRows` run in the executor: the web gets rows, never Docker's own answer. The volumes' size question (`/system/df`) keeps its own time limit.

- [ ] **Step 1: Write the failing tests:** the rows of a fixture equal today's; no environment, command or mount path in them; every system task is refused; a sandbox without Docker answers `NO_DOCKER` and nothing is dialled; the MCP tools' answers are unchanged.
- [ ] **Step 2:** Run. Expected: FAIL. **Step 3:** Implement. **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit: `The containers and volumes tabs ask the executor`

---

### Task 5: Logs

**Files:**
- Create: `services/executor/inner/logs.ts` (`followLogs`, `innerLogSource` and the relisting move here)
- Modify: `services/executor/server.ts`, `client.ts`, `ops.ts` (`Executor.logs`), `checks.ts` (`STREAM_OPS`, caller `user`), `services/sandboxLogs.ts` (keeps `acquireViewer` and `sseLogStream`), `services/executor/audit.ts`
- Test: `tests/services/executor/innerLogs.test.ts`, `tests/services/sandboxLogs.test.ts`

**Interfaces:**

```ts
// Executor
logs(caller: Caller, name: string, o: { container?: string; tail: number; follow: boolean }, signal: AbortSignal): Promise<AsyncIterable<LogEvent>>
// services/innerTypes.ts
export type LogEvent = { container: string; stream: 'out' | 'err'; line: string } | { note: string }
```

Decisions:
- On the wire: `POST /v1/inner.logs` answered with `application/x-ndjson`, one event per line, a line of at most 64 KiB (longer: cut, as today).
- The executor ends the stream when more than 4 MiB wait for the web (today's `MAX_QUEUED`), and all inner connections when the web's request ends. The limit of 5 viewers is counted in the executor too.
- One inner connection per followed container, new containers found every 5 s, as today. At most 100 containers per viewer, because of the 128 connections; the 101st gets a note.
- Without `follow` (MCP), the stream ends by itself; at most 30 s.

- [ ] **Step 1: Write the failing tests**

```ts
it('gives the last lines of each container, then follows, and finds one started later')
it('the viewer goes: every inner connection is closed within a second')
it('a viewer that does not read is ended at 4 MiB, and the executor\'s memory stays')
it('needs a proof for that sandbox; no system task may')
it('goes on after the proof ran out')
it('the sixth viewer of a sandbox is refused, also when the web does not count')
```

- [ ] **Step 2:** Run. Expected: FAIL. **Step 3:** Implement. **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit: `Container logs come through the executor`

---

### Task 5a: A service of its own reads the sandboxes' Docker

A sandbox's Docker is wholly in its user's hands. Three reviews in a row found ways for its answers to stand the executor's one event loop still or to fill its memory. So everything that reads such an answer moves into a new service, `p9m-inner` ("the reader"). It may stand still or die: wakes, creates, backups, the sandboxes' own terminals and proofs go on.

**Files:**
- Create: `services/inner/run.ts`, `main.ts`, `server.ts` (its two sockets), `gate.ts`, `watchdog.mjs`; `services/executor/innerLink.ts`; move `services/executor/inner/*` to `services/inner/`
- Modify: `docker-compose.yml`, `services/webData.ts` (owner of two volumes), `services/dockerFilter/p9mRules.ts` (`STACK_NAMES`), `services/executor/{server,main,boundary,checks,inProcess,dockerKeys,sandboxOps,takeDown}.ts`, `inProcess/inner.ts`, `services/innerCarrier.ts` (other socket)
- Delete: `inner/pace.ts` (the gate takes its place); in `services/executor/server.ts` the upgrades `inner.dial` and `inner.carry`
- Test: `tests/services/inner/{server,gate,watchdog}.test.ts`, `tests/services/executor/innerLink.test.ts`, the existing `inner*.test.ts`, the compose tests

**The service:** the same image, `user: "10003:10001"`, `network_mode: none`, `read_only`, `cap_drop: [ALL]`, `no-new-privileges`, `init: true`, `mem_limit: 512m`, `cpus: 1`, `pids_limit: 100`, `restart: unless-stopped`, tmpfs `/tmp`, the usual logging and a health check on its socket. Two volumes and nothing else: `p9m_inner_ops` (mounted by `p9m-executor` too) and `p9m_inner_carry` (by `p9m` too, read-only). `p9m-web-data` gives both to 10003; the folder of the first is 0700.

**Interfaces:**

```ts
// services/executor/innerLink.ts: one connection for each call
export interface InnerKeys { ca: string; cert: string; key: string }
export type InnerOp = 'apps' | 'containers' | 'volumes' | 'logs' | 'shell' | 'shellResize' | 'shellExit' | 'shellKill' | 'drop'
/** The answer's first line was "ok"; the rest are bytes the executor hands on and never parses */
export function askInner(op: InnerOp, args: object, o?: { signal?: AbortSignal }): Promise<Duplex>
/** An operation's answer that is JSON already: the server writes it out as it comes */
export class RawAnswer { constructor(readonly body: Readable) }
// services/inner/gate.ts
/** Bytes of a sandbox's Docker come in only here, in slices, each sandbox in its turn; it pays for what they cost */
export function gated(name: string, socket: Duplex): Duplex
```

On `p9m_inner_ops` the executor writes one line, `{op, name, owner, keys, args}`. The reader answers one line of at most 16 KiB, `{"ok":true}` or `{why}` or `{error}`, then bytes until the end.

Decisions:
- **A service, not a child of the executor.** The executor is root in its container, with `DAC_OVERRIDE` and Docker's socket, and without `SETUID`: a child would have all of that and could not give it up. It would mend the standstill only. The service has no Docker socket, no sandbox folder, no network, no right to anything but its two sockets. Docker restarts it, limits its memory and keeps its log apart. The price is one more container for the owner.
- **The executor checks, as now,** the proof, the rights, the arguments, `hasDocker`; then it reads the three key files and sends them with the call. The reader keeps no key beyond the connections made with it, and checks nobody: only the executor can reach that socket. TLS is done in the reader, since its records are the sandbox's bytes too.
- **What a bug there would give away:** the keys of the sandboxes asked for while it lasts, and the access round asks for all that run. So root in those sandboxes, but not the host, not the registry, no proof, no backup. `docs/security.md` says it. One process per sandbox would close that too; at 40 sandboxes that is some gigabytes: not done.
- **The web dials for the reader directly.** `createCarry` moves as it is; the web keeps its `inner.dial` on the socket in `p9m_inner_carry`, which knows only `inner.dial` and `inner.carry`. No byte of a sandbox's Docker passes the executor before the reader has made p9m's own answer of it.
- **Answers are handed on, not parsed.** The executor reads the first line (`why` from the fixed list, so `InnerError` keeps its class; another text cut at 2 KiB), then pipes. More than 8 MiB of a list: the connection is cut. `RawAnswer` passes `checked()`; in tests the in-process executor may answer with an object, as before.
- **`dropInner(name)`** becomes the call `drop`, not waited for longer than 1 s and never an error: if the reader is down, there is nothing to drop. The reader keeps its pools by name **and** a hash of the keys, so after a rotation the old connections are never used, even when the call was lost. A removal sends `{ streams: true }`: open logs and shells of that name end too, so none goes on into a later sandbox of the name (M2).
- **Audit and call records stay the executor's**, written when the first line has come. The reader has only log lines.
- **Down or restarted.** A call fails with a new `InnerWhy`, `'no reader'`: 503 and the text of `no web`; no waiting. The access round keeps the last apps (`apps_stale`). Open logs and terminals in containers end; the console opens logs again by itself, a terminal says that the connection was lost. The web's `inner.dial` comes back by its own retry.
- **The compose file is needed:** without `P9M_INNER_SOCKET` the executor refuses to start, as without `P9M_LOGIN_KEY`. A reader that is down is no reason not to start.
- **The gate** is the one place for fairness. It sits between TLS and Node's HTTP parser and gives the parser at most 4 KiB at a time, one sandbox after another, with `setImmediate` between. It measures what a slice cost, everything done with it included, and leaves that sandbox alone for three times as long, at most 60 s; nobody else waits. While a viewer is behind, the gate stops reading for it.
- **The watchdog** is a worker thread in plain JavaScript that shares a small buffer with the main thread: a heartbeat each 250 ms, and which sandbox has its turn. At 5 s without a beat, or above 440 MiB resident, it writes that name to `blamed.json` in `p9m_inner_ops`, logs it, and ends the process with SIGKILL (hence `init: true`: a process 1 cannot do that). Docker starts it again; estimate 1 to 2 s.
- **Who is blamed** is not asked again for 1 minute, then 2, 4, up to 30; the count is forgotten after a quiet day. Its calls fail with `too slow`. Without this one sandbox could end the reader at every round. The memory limit itself is the last resort, and blames nobody.

What becomes of Task 5's findings and of what is open from Task 2:

| Finding | Now |
|---|---|
| C1, C2 tiny chunks | still needed, much smaller: the gate bounds one turn. A list's pieces are copied into one growing buffer, so 8 MiB stay 8 MiB; at most 64 MiB of lists are read at once, others wait. Small chunks are not refused |
| I1 a flood starves others | the gate, by sandbox. `oneAtATime` and `aPiece` in `logs.ts` go; at most 1000 lines are told in a turn |
| I2 one user takes all open logs | needed: at most 300 of the 1000 for one `owner`, which the executor sends |
| Queues of all viewers | new: 4 MiB each, together at most 128 MiB; past that the viewer with the most ends |
| I3, M1, M3, M4, M5 | mended as found: they are about right answers, not about standing still |
| M2 | `drop` with `streams` |
| Counting `{ [ , :` before a parse; the pause after a slow parse | not needed: 8 MiB of the worst JSON costs its own sandbox time, and at most a blink of others'. **If it takes over 1 s in the test below, the limits go down, not a new check in** |

- **One reader, not two.** The access round shares it with logs and shells. A second one for the round costs as much memory again and is hurt by a bad list just the same. If the reader dies, the round is late by one turn. If measuring says otherwise it is the same service twice, with other sockets.
- **Cost, estimated, measured in Task 12:** 70 to 100 MB at rest; under 1 ms more per call; the 10 s round of 40 sandboxes makes 40 local connections. A key press in a container's terminal passes one more socket. The limits in Global Constraints stay.

- [ ] **Step 1: Write the failing tests**

```ts
// server, innerLink
it('an answer reaches the web byte for byte, and the executor parses none of it')
it('a first line that is too long, no JSON, or names an unknown why is an error, never an exception')
it('no proof, another user\'s sandbox, no Docker in it: the reader is not asked')
it('the socket for the web takes inner.dial and inner.carry and no operation')
it('new keys: a kept connection of the old ones is not used, also when "drop" was lost')
it('a removed sandbox: its logs and shells end')
it('the reader away: 503 at once; back: the next call works, with no restart of the others')
it('the executor answers a wake within 100 ms while the reader stands still')
// gate
it('100 logs of 1-byte chunks beside a quiet sandbox: its line is there within 500 ms')
it('a list of 1-byte chunks: at most 32 MiB more memory, no turn over 100 ms')
it('8 MiB of the worst JSON: under 1 s')
it('one owner with ten sandboxes leaves room for another\'s logs')
// watchdog
it('a loop without end: the process is gone within 6 s, and blamed.json names the sandbox that had its turn')
it('started again: the blamed one is refused for a minute, the others are asked')
it('memory past the limit ends it the same way')
// compose and boundary
it('p9m-inner mounts its two volumes only, has no capability, no network, and the web does not mount the first')
it('nothing under services/inner imports dockerClient, sandboxPaths or a file that writes')
```

- [ ] **Step 2:** Run. Expected: FAIL. **Step 3:** Move, then implement: sockets and link; gate; watchdog; then I2, I3, M1, M3-M5. **Step 4:** All `inner` tests and the type check. Expected: PASS.
- [ ] **Step 5:** Commits: `What a sandbox's Docker says is read by a service of its own`, then one for the findings

---

### Task 6: The shell in a container

**Files:**
- Create: `services/inner/shell.ts` (from `services/ttyShell.ts` and `openContainerShell`)
- Modify: `services/executor/server.ts` (the upgrade `p9m-shell` also takes `inner.shell`), `services/executor/innerLink.ts` (`shellHandle`), `services/inner/server.ts`, `client.ts`, `ops.ts` (`Executor.innerShell`), `checks.ts`, `services/terminalServer.ts` (`shellsOf`), `services/sandboxContainers.ts`
- Test: `tests/services/executor/innerShell.test.ts`, existing terminal tests

**Interfaces:**

```ts
innerShell(caller: Caller, name: string, o: { container: string; cols: number; rows: number; resume?: TerminalResume }): Promise<ShellHandle>
```

`ShellHandle` is `sandbox.shell`'s (stream, resize, exit code, kill), so `terminalSession.ts` stays as it is.

Decisions:
- `container` is checked with today's `CONTAINER_NAME`, `cols` and `rows` 1..1000, `resume` as `{ resume, dir }` with the two patterns of `services/terminalResume.ts`, checked again in the executor: they go into a script unquoted. `resumeScript` and `CONTAINER_SHELL` run in the reader, from the arguments the executor checked.
- **The shell is in the reader** (Task 5a): what a terminal shows is the sandbox's Docker speaking, without end. The executor makes the shell's id and sends it with the call; its `ShellHandle` is the connection to the reader as `stream`, and `shellResize`, `shellExit`, `shellKill` with that id. So the executor's `server.ts` treats both kinds of shells alike. The bytes pass it unread.
- Output goes through the gate as well: a terminal that floods waits for its own sandbox's turns. Keys typed do not.
- The reader dies: the terminal ends, its exit code is null, and no HUP is sent; the shell in the container ends when its Docker sees the connection gone, or stays until the container stops. The next shell in that container sends the HUP for those left: a pid file's name carries the reader's start, and only those of an earlier start are ended, never a live terminal.
- `SESSION_ONLY`: the proof must say `via: 'session'`, as for `sandbox.shell`. A token gets no terminal, as today.
- Resize, exit code and kill go by the shell's id (`sandbox.shellResize`, `…Exit`, `…Kill` as they are). They count in the same `MAX_SHELLS`.
- The second exec that sends HUP when the terminal closes runs in the reader, as soon as its connection to the executor ends: so also when the web or the executor is gone.
- Its audit event: `inner.shell`, with sandbox and container, never what is typed.

- [ ] **Step 1: Write the failing tests:** echo and resize through a fake inner Docker; exit code after the end; the web's socket cut → HUP sent within 5 s, the same when the executor goes; the reader killed → the terminal ends with no exit code, and the next shell ends the one left behind; a token's proof, an old proof, another user's and every system task are refused; `container: "x;id"`, `cols: 0`, an unknown field are refused before a connection is dialled.
- [ ] **Step 2:** Run. Expected: FAIL. **Step 3:** Implement. **Step 4:** Run with the terminal tests. Expected: PASS.
- [ ] **Step 5:** Commit: `The shell in a container goes through the executor`

---

### Task 7: `inner.keys`, and a project link with a proof

**Files:**
- Modify: `services/login/ops.ts`, `grants.ts`, `core.ts`; `services/executor/{ops,checks,wire}.ts`, `services/executor/inProcess/inner.ts`; `services/projectLink.ts`, `services/agentExport.ts`, `services/sandboxView.ts`, `services/deviceAuth.ts`; `routes/project-dir/[token]/GET.ts`, `routes/sandboxes/[name]/GET.ts`, `…/project-link/POST.ts`, `…/export/POST.ts`, `routes/device/token/POST.ts`
- Test: `tests/services/login/grants.test.ts`, `tests/services/executor/innerKeys.test.ts`, `tests/routes/projectDir.test.ts`

**Interfaces:**

```ts
// Executor: named, a proof only, audited as inner.keys
'inner.keys': { in: { name: string }; out: { ca_cert: string; client_cert: string; client_key: string } }
// Login service
export type GrantFor = … | { kind: 'keys'; sandbox: string }
'grant.keys': { in: { code: string }; out: { ok: true; proof: string; principal: Principal } | { ok: false } }
```

Decisions:
- **Why a grant.** The link is opened by `curl`, without a sign-in, so no proof exists at that moment. The link's maker leaves one behind: `grant.make` with `kind: 'keys'`. `grant.keys` takes it once and answers a proof for that one sandbox (`role: 'user'`, `via: 'token'`, `sandbox`), and makes no token. `grant.use` refuses this kind, and `grant.keys` every other.
- **Who may leave one.** Unlike the other kinds also a token's proof, if it reaches the sandbox: the MCP tool `project_dir_link` makes links with a token, and that token can read the keys anyway. The grant remembers the token's id; `grant.keys` refuses it when the token was revoked since.
- **Order in `GET project-dir`:** take the link; `stillTheOne`; `grant.keys`; `inner.keys`; `checkDockerKeys`; `prepareExport`; only then `grant.use` for the token, if the link has one. So a token nobody receives is still never made. A fault after `grant.keys` uses the link up; the answer says to ask for a new link.
- The device sign-in leaves both grants when the user approves. An admin's link for another's sandbox: `owner` as in `grant.make` today, admin only.
- **The details view reads no keys any more**: `sandboxView.ts` loses `readClientCerts`. Only `include_keys=true` calls `inner.keys`. `prepareExport(sandbox, { keys, … })` takes the keys as an argument instead of `readCert`.
- **`inner.keys` is answered by the executor itself**, from the files; the reader is not asked.
- `POST project-link` checked the keys before it gave the link. It now asks `inner.keys` once for that with the caller's proof, and forgets the answer.

- [ ] **Step 1: Write the failing tests**

```ts
it('a keys grant works once, for one sandbox, and makes no token')
it('grant.use refuses a keys grant and leaves it unused')
it('a token may leave one for a sandbox it reaches, not for another; revoked since: refused')
it('sign-out of everyone ends it')
it('inner.keys: owner and admin yes; another user, a system task, an old proof no')
it('the link: keys that do not belong together → no token is made')
it('the details answer has no key, and the executor was not asked for one')
it('include_keys gives the same three texts as before')
```

- [ ] **Step 2:** Run. Expected: FAIL. **Step 3:** Implement. **Step 4:** Run with the export, device and MCP tests. Expected: PASS.
- [ ] **Step 5:** Commit: `A sandbox's Docker keys are given out by the executor, for a proof`

---

### Task 8: The web cannot read the keys any more

**Files:**
- Delete: `services/innerDocker.ts`, `services/ttyShell.ts`
- Modify: `services/webUser.ts` (`READ_IN_SANDBOX`, `CLOSED`), `services/executor/dockerKeys.ts`, `sandboxOps.ts` (modes), `services/executor/boundary.ts`, `services/dockerAccess.ts` (only if it reads more than the server's certificate)
- Test: `tests/services/webUser.test.ts`, the boundary tests

Decisions:
- `certs/client/{ca,cert,key}.pem` leave `READ_IN_SANDBOX`; `['certs','client','key.pem']` joins `CLOSED`. So `letWebReadAll` at the executor's start sets every existing key to 0600 before it listens, and `letWebRead` does the same after a create, copy, restore and rotation. A key that cannot be closed gives today's `KeysOpenError` warning (Docker Desktop has no modes).
- `WEB_PACKAGES` loses `dockerode`: the web's import graph may not reach it. `dockerode` stays in the image, which the two share.
- The executor alone reads the client keys, to send them with a call (Task 5a). The reader has no folder of the sandboxes; its place in `boundary.ts` is a list of its own, `INNER_ONLY` (`services/inner/**`), with `INNER_PACKAGES` (`dockerode`). The web and the executor import only its types and error class, and the web `open.ts`, with which it dials.
- **Old keys stay valid.** Whoever broke into a web before the upgrade may have a copy; closing the file does not take that back. The upgrade notes tell the admin how to renew the keys of all sandboxes (`dockerKeys.rotate`, which restarts each); it is not done by itself.
- The way back needs nothing: 0.25.0's executor gives the group its read right again at its start.

- [ ] **Step 1: Write the failing tests:** after `letWebReadAll` a client key of 0640 is 0600 and its folder is not listable by the web's group; the same after create, rotate and restore; no file reachable from the web's `server.ts` imports `dockerode` or names `certs/client`.
- [ ] **Step 2:** Run. Expected: FAIL. **Step 3:** Implement. **Step 4:** The whole unit suite and the type check. Expected: PASS.
- [ ] **Step 5:** Commit: `The web can no longer read the sandboxes' Docker keys`

---

### Task 9: The registry's key pair belongs to the executor

**Files:**
- Create: `services/executor/registryKey.ts`; `services/passwordHash.ts` (`hashPassword`, `verifyPassword`)
- Modify: `services/registryAuth.ts` (what is left moves to `services/executor/registryToken.ts` in Task 10), `services/executor/main.ts`, `services/webData.ts`, `docker-compose.yml`, `services/dockerFilter/p9mRules.ts` (`STACK_NAMES`)
- Test: `tests/services/executor/registryKey.test.ts`, `tests/services/webData.test.ts`, the compose tests

**Interfaces:** `ensureRegistryKey(dirs?: { key: string; cert: string }): { privateKey: KeyObject; kid: string }`; `issueToken(subject: string, access: RegistryAccess, nowMs?: number): string` (5 minutes, audience `registry.<HOST_DOMAIN>` from the executor's own environment, never from the caller).

Decisions:
- **Two new volumes.** `p9m_registry_key` at `/run/p9m-registry-key`, mounted by `p9m-executor` alone: the web mounts `./data/executor` read-only, so the key cannot live there. `p9m_registry_cert` at `/run/p9m-registry-cert`, written by the executor, mounted read-only by the registry (`REGISTRY_AUTH_TOKEN_ROOTCERTBUNDLE: /registry-cert/registry-auth.crt`).
- **The pair stays between starts**, unlike the login service's: the registry reads the certificate only at its start. It is made when the key or the certificate is missing or they do not belong together: both written new, beside the old ones, then renamed; key 0600.
- The executor writes it before it listens. The registry waits for `p9m-executor: service_healthy` and, as today, for `p9m`, which makes the notify secret. The web's health check tests only `registry-notify.secret`.
- The signature and `kid` stay as they are (RS256, the certificate's key id): the registry image does not change. `HOST_DOMAIN` is in the executor's environment already.
- **The old pair.** `p9m-web-data` deletes `data/registry-auth.key` and `.crt` at each start. A copy of the old key is then worth nothing: the registry trusts only the new certificate. After a rollback 0.25.0 finds no key and makes a pair itself; forward again it is deleted again.
- A pushed image is not touched. A `docker login` holds a password, not a token, and goes on; a pull running at the upgrade must be repeated.

- [ ] **Step 1: Write the failing tests:** a pair is made once and kept; a missing certificate, or one of another key, gives a new pair; two starts at once leave one whole pair; the one-shot deletes the old files and nothing else, and follows no link; only the executor mounts the key volume; every volume of the compose file is in `STACK_NAMES`.
- [ ] **Step 2:** Run. Expected: FAIL. **Step 3:** Implement; until Task 10 the web still signs with its own pair, so this task and the next are merged together. **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit: `The executor makes the registry's key pair`

---

### Task 10: `registry.token`

**Files:**
- Create: `services/executor/registryToken.ts` (`grantFor` and `Who` move here from `registryAccess.ts`; `publicPullOn` stays)
- Modify: `ops.ts`, `checks.ts`, `wire.ts`, `types.ts` (system task `registry`), `routes/v2/auth/GET.ts`, `services/registryScans.ts`, `routes/sandboxes/[name]/registry/[app]/[digest]/DELETE.ts`, `services/registryPasswords.ts` (the executor's), `services/webUser.ts` (`registry.hash` leaves `READ_IN_SANDBOX`)
- Delete: what is left of `services/registryAuth.ts`
- Test: `tests/services/executor/registryToken.test.ts`, existing `v2/auth`, scan and delete tests

**Interfaces:**

```ts
'registry.token': {
  in: { want: Array<{ repo: string; actions: Array<'pull' | 'push' | 'delete'> }>; catalog?: true; password?: { user: string; password: string }; public?: string[] }
  out: { token: string; access: RegistryAccess; who: 'admin' | 'owner' | 'sandbox' | 'system' } | { refused: 'password' | 'too many' }
}
```

Who gets what:

| Caller | Access |
|---|---|
| proof, admin | everything asked for; the catalog |
| proof, user or token | `pull`, `push`, `delete` in the namespaces of the sandboxes the proof reaches; `pull` of a `public` repository |
| proof of a creator token | nothing: it is no registry credential, as today |
| system `registry` with a right password | `pull`, `push` in that sandbox's namespace; `pull` of a `public` repository |
| system `registry` without one | `pull` only |

Decisions:
- `public` is the web's word (the scans' results are the web's) and never gives more than `pull`.
- `repo` matches `^[a-z0-9]+([._/-]+[a-z0-9]+)*$`, at most 255 characters; at most 20 repositories a call; `user` as `RAW_NAME`, the password at most 200 characters.
- `delete` is new for owners as a right: `GET v2/auth` does not pass it on when a Docker client asks for it, so a client still cannot delete. The DELETE route asks for it with the user's proof for that one repository and sends the request to the registry itself, as today: the executor has no network.
- **Wrong passwords**: at most 10 a minute per sandbox, then `too many` (429) until the minute is over; a hash comparison runs one at a time per sandbox and four in all. A right one does not count. Unknown user: the same work and the same answer.
- `GET v2/auth` tries the credential as a token at the login service first, as now, then as a password at the executor. A login service that is down still lets a password through.
- Audit: the executor records `registry.token` with `push` or `delete`, and refusals; `pull` tokens are not recorded, as today. The web's own events stay.

- [ ] **Step 1: Write the failing tests**

```ts
it.each(['push', 'delete'])('a system call without a password does not get %s')
it('nor the catalog; the admin\'s proof does')
it('a right password: push into its own namespace, not into another\'s, never delete')
it('the 11th wrong password in a minute is "too many", also the right one; another sandbox is not touched')
it('an unknown user answers as a wrong password does')
it('a repository named public gives a stranger pull, never push')
it('a token for one sandbox pushes to that one only; a creator token gets nothing')
it('the registry\'s own check takes the token with the certificate the executor wrote')
it('no file of the web reads registry.hash or signs a token')
```

- [ ] **Step 2:** Run. Expected: FAIL. **Step 3:** Implement. **Step 4:** The whole suite and the type check. Expected: PASS.
- [ ] **Step 5:** Commit: `Registry tokens are signed by the executor`

---

### Task 11: End to end

**Files:**
- Create: `tests/inner-reader.sh`
- Modify: `tests/break-in.sh`, `tests/rollback.sh`, `tests/login.sh`, `.github/workflows/sysbox.yml`, `tests/e2e-pick.mjs`, `tests/e2eWorkflows.test.ts`

What proves it:

| Script | What it adds or must keep |
|---|---|
| `break-in.sh` (new checks) | From the web's shell: no `certs/client/key.pem` and no `registry-auth.key` can be read anywhere; `<name>:2376` without a client certificate is refused; `inner.shell`, `inner.logs`, `inner.keys`, `inner.containers` without a proof, with an old one and with another user's are refused; `inner.apps` holds a marker label `p9m.title` but neither a marker environment variable nor a marker foreign label; a system `registry.token` for `push`, `delete` and the catalog gets none; a carried connection's bytes hold no plain HTTP; the web's volume of `p9m-inner` takes no operation, and the other one is not there |
| `break-in.sh`, from the shell of `p9m-inner` | No Docker socket, no network, no sandbox folder, no key file, no `data/`; nothing can be written but its two volumes and `/tmp`; not root, no capability |
| `inner-reader.sh` (new, sysbox) | A sandbox whose port 2376 is taken by a test server that answers with 1-byte chunks: another sandbox's containers tab and a terminal in its container still answer. Then `p9m-inner` paused with `docker pause`: a wake, a create and a sandbox's own terminal work. Then its process killed: back within 10 s, the access round goes on, logs can be opened again (the watchdog itself is in the unit tests) |
| `rollback.sh` | With 0.25.0: containers tab, a container's shell, logs, a project link, push and pull. Forward again: the same, and the keys are 0600 again |
| `login.sh` | `p9m-login` down: apps and the 10 s round go on; a project link answers 503 and can still be used after |
| Unchanged and green | `access.sh`, `hub.sh`, `export-app.sh`, `clone-sandbox.sh`, `self-service.sh`, `user-console.sh`, `browser.sh` (terminal and logs in the console), `sandbox-exec.sh`, `claude-code-container.sh`, `vm-runtime.sh` (no Docker: 409s as before), `web-user.sh`; on kata and qemu the containers tab, a shell and the logs once each |

- [ ] **Step 1:** Write the checks; each new one first runs against 0.25.0's image, where it must fail (a check that passes there proves nothing).
- [ ] **Step 2:** The controller dispatches `sysbox.yml` with `only: break-in,rollback,login,access,hub`. Expected: PASS.
- [ ] **Step 3:** Commit: `Tests: a break-in finds no Docker key and no registry key`

---

### Task 12: Docs, measuring, release

**Files:** `docs/security.md` (what a break-in into the web still gives), `docs/upgrading.md`, `docs/api.md`, `docs/configuration.md`, `CHANGELOG.md`; on the branch `measure/stage2`: `tests/measure-executor.sh` and `.mjs`

What `docs/security.md` must say openly:
- A broken-into web can still act for a user while that user's request runs, for up to 60 seconds each.
- It can still read every image in the registry, because the scan needs that right.
- It sees which apps every sandbox runs (names, ports, `p9m.*` labels), and can cut connections.
- App access is still decided in the web.
- `p9m-inner` reads what the sandboxes' Docker answers. A fault in it could give away the Docker keys of the sandboxes it asks meanwhile, which the 10 s round makes all running ones; not the host.

`docs/upgrading.md` and `docs/configuration.md` name the new container, its 512 MB limit, and what its log line about a sandbox that made it stand still means.

**Measuring.** `tests/measure-executor.sh` compares 0.25.0 with this branch on one host, in turn, on four runners in alternating order. Added to its rounds:

| What | How |
|---|---|
| containers and volumes tab, details | 200 requests each, median and 95th percentile |
| echo in a container's terminal | 200 single key presses over the web's WebSocket |
| first log line | 50 openings of a container that has lines |
| app links | the time of one round over all sandboxes, from the web's log line |
| `exec_start`, `create`, `start` events | `scripts/measure-events.mjs`, 10 minutes with nobody at the console, then 10 with one details page open |
| at rest | CPU seconds of `p9m`, `p9m-executor`, `p9m-inner`, `dockerd` and memory of the first three, 10 minutes |
| `p9m-inner` started again | time from its end to the first answered call, 20 times |

Pass: the limits in Global Constraints. Not met: measure dial, handshake and the socket's round trip apart before changing anything. More `exec_start` events: 2a is not merged.

- [ ] **Step 1:** Write the docs; run the docs tests and the search for the old project name. Expected: PASS.
- [ ] **Step 2:** Commit: `Docs: the sandboxes' Docker keys and the registry's key are the executor's`
- [ ] **Step 3:** The controller measures. **Step 4:** Whole-branch review, then the full round together with plan B. The release needs the owner's yes.

---

## The upgrade on a server with 160 containers

About 40 sandboxes with four containers each (sandbox, `frps`, `socat`, gateway). This plan alone:

| Step | What is down | How long |
|---|---|---|
| Compose replaces p9m's own services | console, API, terminals, registry; a sleeping app cannot wake. Traefik and Sablier are replaced once too: apps short of an answer for that moment | as any release; the executor's start adds one `chmod` per sandbox (estimate: well under a second for 40) and one RSA key pair, once (estimate: under 2 s) |
| The registry starts with the new certificate | push and pull | until the executor and the web are healthy |
| Sandboxes | nothing: none restarts for this plan | - |

- **Stopped in the middle.** Nothing here is half done: the keys' modes are set again at every start; a key pair counts only when both files are there and match; the old pair is deleted again at every start.
- **Back to 0.25.0.** Old compose file and version, `up -d`. 0.25.0 opens the keys for the web again and makes a registry pair of its own. Nothing is lost. The two new volumes stay and are used at the next upgrade. Plan B's step back comes first.
- The restarts of sandboxes in this release are plan B's.

## Spec coverage

| Part of the design | Task |
|---|---|
| 2a: the carried connection, TLS and limits | 1, 2 |
| 2a: `inner.apps` and its three users | 3 |
| 2a: containers, volumes; logs; shell | 4; 5; 6 |
| 2a: keys, routes, project link | 7 |
| not in the design: a service of its own for the answers | 5a |
| 2a: keys closed, `dockerode` out of the web | 8 |
| 2a: no more exec events, 5 ms | 12 |
| 2b: key pair, volumes, restart once | 9 |
| 2b: `registry.token`, scan and anonymous pull, delete, password limit | 10 |
| New checks in `break-in.sh` | 11 |
| Old keys stay valid; the scan's right stays | 8, 12 (docs) |

## Where the code differs from the design

1. "The web carries a TCP connection" does not say who starts it. The executor cannot reach the web, so the web keeps one line open on which the executor asks (Task 1).
2. A project link "needs a proof from the login service": a grant there always makes a token. A new kind makes none, and a token may leave it, because the MCP tool makes links with a token (Task 7).
3. The registry's key "to the executor" cannot mean its data folder: the web reads that. It gets a volume of its own (Task 9).
4. The registry password's hash was readable by the web, which could try passwords offline. The check moves to the executor, so the hash is closed too (Task 10).
5. "Wrong passwords limited": the web has a limit for its log lines only, none on the attempts. This one is new (Task 10).
6. The design has the executor read the sandboxes' Docker. Its answers can hold up or fill whoever reads them, and the executor is the one that must not stop. A service without rights reads them (Task 5a).
