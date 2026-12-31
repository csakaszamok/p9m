# Contributing

Thanks for helping. Bug reports, fixes and documentation improvements are all welcome. For a larger feature, please open an issue first so we can agree on the approach before you write the code.

## Development setup

You need Docker with the compose plugin, and Node.js 22 for the unit tests.

```bash
git clone https://github.com/csakaszamok/p9m.git && cd p9m
./setup.sh
echo 'COMPOSE_PATH_SEPARATOR=:' >> .env
echo 'COMPOSE_FILE=docker-compose.yml:docker-compose.dev.yml' >> .env
docker compose up -d --build
npm ci
```

`docker-compose.dev.yml` builds the image from the checkout and mounts `server.ts`, `routes/`, `services/`, `ui/`, `templates/` and `runtimes/` into the container, so a code, template or runtime change applies on the next request, without a rebuild. It also gives `p9m-init` the checkout's Sablier themes, error pages, registry config and `traefik/errors.yml`: a change to the error pages or `traefik/errors.yml` applies on the next `docker compose up -d`, one to the Sablier themes or the registry config after that and `docker compose restart sablier registry` (they read them at start). Changes to the `Dockerfile` or the dependencies need `docker compose up -d --build`.

## Code layout

- `server.ts`: the HTTP server; each file under `routes/` is one endpoint (`routes/sandboxes/[name]/GET.ts` → `GET /sandboxes/:name`).
- `services/`: everything else: creating and archiving sandboxes, sleep and deep sleep, sign-in, tokens, the UI pages.
- `templates/`: what goes into a sandbox (YAML).
- `docs/architecture.html`: diagrams of how a request reaches a sandbox and how a sandbox sleeps and wakes.

## Tests

- **Unit tests:** `npm test` (vitest). **Types:** `npm run typecheck` (tsc, the app code and the tests; tsx runs the code without checking types). Both run in CI on every push and pull request.
- **End-to-end tests:** the scripts in `tests/*.sh` run against a live stack. Run the ones your change touches: `bash tests/sablier-wake.sh`, `bash tests/app-streaming.sh`, `bash tests/archive.sh`, `bash tests/isolation.sh`, `bash tests/deep-sleep.sh` (needs `DEEP_SLEEP_CHECK_INTERVAL=15s`), `bash tests/self-service.sh` (needs the mock OIDC env), `bash tests/https.sh` (self-signed `*.lvh.me`, restores HTTP afterwards), `bash tests/quota.sh` (mock OIDC env + `SANDBOX_QUOTA=1`), `bash tests/sleep-settings.sh`, `bash tests/lock.sh` (needs `P9M_PASSWORD`, node on the host), `bash tests/audit.sh` (needs node on the host; sets `AUDIT_SYSLOG` in `.env` for a collector it starts, and puts `.env` back afterwards), `bash tests/user-console.sh` (sets `USER_CONSOLE` in `.env`, and puts `.env` back afterwards), `bash tests/templates.sh` (the `portainer` and `tcp-demo` templates; needs `APPS_ACCESS_DEFAULT=public`), `bash tests/backup.sh` (turns backups on for the stack with a local S3 server, and puts `.env` back afterwards).
- **End-to-end in CI:** the Sysbox, Kata, QEMU and gVisor workflows each start the stack on a runner and run the scripts against new sandboxes, in several jobs side by side (Sysbox four, Kata four on each of its two hypervisors, QEMU six, gVisor eleven: 29 in the full round, of which GitHub runs 20 at once), each with its own runner and stack (gVisor's meant to stay under 12 minutes; the others' up to about three quarters of an hour); a failed runner setup (Kata's or gVisor's install, the stack's start) is tried once more. What runs when:
  - **A pull request** gets the fast checks (unit tests, types, install scripts, the image build) and what its files need (**PR e2e**, the rules are in `tests/e2e-pick.mjs`): nothing more for documentation and the web UI; `tests/egress.sh` on gVisor, the default runtime, for the rest, and the script of the part that changed (backups, audit log, lock and so on). A change that needs more than eight scripts gets gVisor's whole round once instead. `egress.sh` run alone brings up only the `empty` template; in the whole round its two parts (`EGRESS_PART`) run in two jobs, as those of `pool.sh` (`POOL_PART`) always do. The launchers' tests, the egress image's and **Local install** (the desktop) run only when their own files change; CI runs the first two on every push to `main` and `release/*`. A change to another template is tried by hand. Sysbox, Kata and QEMU do not run, and a change of a file that is theirs alone (`runtimes/kata.yaml`, `scripts/install-kata.sh`, `sysbox.yml`) starts nothing.
  - **Before a preview** (an odd minor version) nothing more than its pull requests' runs.
  - **Before a new final minor version** (0.30.0) gVisor's whole round, with every template, and before every final release **Local install**: started by hand (Actions > gVisor, or Local install > Run workflow) on the newest `release/*` branch. They must be green on the release commit, or on the commit before it when the release commit changes only versions and `CHANGELOG.md`.
  - **The other runtimes only by hand:** before a new final minor version (0.30.0), on its branch, and no other release waits for them. `disk-quota.sh` is not in Sysbox's round (it needs a disk of its own): start it by name there too. `vm-runtime.sh` is in Sysbox's workflow alone, and a few others have a part that only sysbox runs, for a `sysbox-vm` sandbox most of all (`archive.sh`, `backup.sh`, `clone-sandbox.sh`, `executor-host.sh`, `new-sandbox.sh`): on gVisor they print `NOT CHECKED here` for it. After a change of what these try, start them there. **Full e2e** starts all four workflows on the newest `release/*` branch; a workflow whose full round already passed on its head, or on a commit after which only documentation changed, is not run again.
  - **The `e2e` label** on a pull request starts all four on every push to it, for a change whose risk is wide.
  - **By hand:** any of the four on a branch (Actions > the workflow > Run workflow); give **only** a script's file name (e.g. `backup.sh`) to run just that one.

  A new push cancels the runs still going for the older commit (but not a whole round on `main` or a `release/*` branch: that one goes on to its end). A patch release (0.23.x) needs its pull requests' runs green.
- **Kata soak and durability:** `tests/kata-soak.sh` (sandboxes stopped and started hundreds of times, the host checked for leaks, hangs and slowdown) and `tests/kata-durability.sh` (the Kata shim killed during synced writes; every committed file must survive) run by hand from the Actions tab (`kata-soak.yml`, with sandboxes, cycles and kills as inputs). On a Kata host with a running stack they run directly: `P9M_TOKEN=… SANDBOXES=… CYCLES=… bash tests/kata-soak.sh`. A finding that is known and tracked by an issue goes into `tests/kata-known-issues.txt` with that issue: it is then a warning, and anything not listed fails the run.
- **How fast a sandbox is inside:** `tests/sandbox-bench.sh` measures it with `scripts/sandbox-bench.sh`, beside plain Docker and the runner itself, by hand only: Actions > the runtime's workflow (gVisor, Sysbox, Kata or QEMU) > Run workflow, the branch, and `sandbox-bench.sh` in **only**. About 40 minutes; the tables are in the run's summary. GitHub's runners differ, so compare two runs by how far the sandbox is from plain Docker, not by the numbers themselves.
- **Install scripts:** `bash tests/install-assets.sh` and `bash tests/setup.sh` run anywhere (also in CI). `bash tests/install.sh` installs from the release files; it refuses to run next to a Purgatorium, so on a development machine run it in `docker:dind` (the command is at the top of the file); CI runs it on every push.
- **Documentation:** the site in `docs/` (MkDocs Material). Preview it with `pip install -r docs/requirements.txt` and `mkdocs serve`; `mkdocs build --strict` must pass.

A pull request should add or update tests for what it changes.

## A new runtime

A runtime is part of the wall around a sandbox ([What you trust](docs/security.md#what-you-trust)):

- **Pinned, with a checksum.** Its installer or image names one version and the SHA-256 or SHA-512 of the download, and refuses any other. The programs that run as root on the host get their sums in `check-host.sh`, and `tests/runtimeSums.test.ts` holds the version and the sums together.
- **In a container rather than on the host**, where it can be.
- **No privileged container.**
- **Protections do not name runtimes.** A rule holds for every runtime by default, a new one and a user's own included.

## A feature in an hour

A feature, with its tests, is to take about an hour of work: design 10 minutes, building with its tests 30, review 10, GitHub's runs and the merge 10.

- What looks longer is cut in two before it starts, each part of use by itself.
- While building, run only the unit tests of what changed. The whole suite runs once, on GitHub.
- Try the feature in a real sandbox on gVisor as soon as its first piece works, not at the end.
- One review. What breaks something, loses data or opens a hole is fixed at once; the rest goes on a list, done in one go before the next final version.
- Write down how long it took. When it was more than an hour, name the cause: the code or the tests may need a change before the next one.

## Branches and releases

Each release series has its own branch, `release/<major>.<minor>` (`release/0.3`, `release/0.4`, …); there is no separate development branch.

- **Even and odd minor versions** (from 0.28 on). An even one (0.28, 0.30) is **final**: before its `x.y.0` every runtime gets its full round, and after that it gets fixes only. An odd one (0.29, 0.31) is where **new features** come out, always as a **preview** (`v0.29.0-preview`, `v0.29.1-preview`), tested on a Linux server with gVisor only. What an odd one brought is final in the next even one. `scripts/release-kind.sh` knows the rule, and the release workflow refuses `v0.29.0` as well as `v0.30.0-preview`.
- **New features** go to the odd series' branch, the newest `release/*`, through a pull request from a feature branch. When you open the pull request on GitHub, change its base from `main` to that branch.
- **Fixes for a released series** go to its branch (e.g. `release/0.3`), and that branch is then merged into each newer one, so no fix is lost going forward.
- **A release** is a version bump by `scripts/set-version.sh <version>` (`package.json`, `package-lock.json`, the ten image defaults in `docker-compose.yml`, `server.json`, the Claude Code plugin, and the install links in `README.md`, `docs/install.md`, `docs/upgrading.md`, `docs/windows-vm.md`, `setup.sh`, `check-host.sh` and `scripts/windows-vm/cloud-init.yaml`, checked by `scripts/check-release-version.sh`) and a `[x.y.z]` section in `CHANGELOG.md` on the series' branch, then, once the end-to-end runs on that commit are green, a `vx.y.z` tag on it (`vx.y.z-preview` for an odd `y`; the release workflow refuses any other tag, such as `v0.26.0-rc.1`, and a commit that is neither on `main` nor on the version's own `release/x.y`, so push the branch together with the tag: `git push --atomic`). The tag builds and publishes the image as `x.y.z` and `x.y`; `latest` only for the highest final version, so a fix for an older series does not move it back. Images and files are signed before they are tagged or announced ([how to check them](docs/verify.md)); a run that failed can be run again. A change to `release.yml`, its actions (`.github/actions/release-*`) or its scripts is tried by a dry run on its pull request, which publishes nothing (by hand: `gh workflow run release.yml --ref <branch>`). The same workflow publishes a release of the newest series to the MCP Registry (`server.json`, signed in with GitHub's OIDC token, no one logs in); by hand, from `main`: `mcp-publisher login github` as csakaszamok, then `mcp-publisher publish`.
- **The first release with the claude-code-ssh image** (`images/claude-code-ssh`, the Claude desktop app's sessions): a new package on ghcr.io starts private, and servers could not pull it. After the release workflow has pushed it, set `ghcr.io/csakaszamok/p9m-claude-code-ssh` to public (the package's settings > Change visibility), and check that the mirror `ghcr.io/csakaszamok/sandbox-templates:claude-code` carries the digest `.github/mirror-images.txt` pins (`docker buildx imagetools inspect ghcr.io/csakaszamok/sandbox-templates:claude-code@sha256:<digest>`), as the image is built from it.
- **The first release with the p9m-gvisor image** (`images/gvisor`, gVisor on Docker Desktop): a new package on ghcr.io starts private. After the release workflow has pushed it, set `ghcr.io/csakaszamok/p9m-gvisor` to public (the package's settings > Change visibility). The release workflow does not publish the release while the image cannot be pulled without signing in: set it, then run the failed job again.
- **The first release with the p9m-workspace image** (`images/workspace`, the terminal of `p9m sbx .`): a new package on ghcr.io starts private too. After the release workflow has pushed it, set `ghcr.io/csakaszamok/p9m-workspace` to public in the same way; the release workflow waits for that as well. Then pin its digest in `templates/workspace/compose.yaml` (`p9m-workspace:<version>@sha256:<digest>`), on the series' branch, for the next release. A new version of it (`images/workspace/VERSION`) is pushed once, under that tag: the template names the same version.
- **The install line for a computer of one's own** (`install.ps1`, Windows only): the release workflow puts the tag and the digest of the `p9m` image into it, and stops when the file or one of its empty lines is missing. The line in `README.md` and `docs/install.md` stands alone, whole: `scripts/check-release-version.sh` looks for it. `install.sh`, the same for Linux, is not released: the tests install with it on a runner, which has a real Docker, and so does the release workflow's dry run.
- **Upgrades are supported from the previous minor version only**, and from an even one to the next even one ([Upgrading](docs/upgrading.md)); there is no way back; the start refuses older data, and a newer version's (`services/versionStep.ts`, and the same rule in `check-host.sh`). Code that only serves an older version can go.
- **A preview** has its exact version as its images' only tag: neither `latest` nor `x.y` moves. On GitHub it is a pre-release. It has no `install.ps1` and does not go to the MCP Registry, and the install links of `README.md` and `docs/` stay at the last final version. Its release text says what it is and how a server gets it (`scripts/release-notes.sh`).
- **An image with a version of its own** (`images/egress`, `images/gvisor`, `images/workspace`) is pushed once per version. Two series that both change it need two versions: `scripts/check-image-versions.sh` stops a release whose files are not those of the version it names.
- **Before 0.30.0 a 0.28.1 has to be out:** `p9m update` of 0.28.0 knows no step over an odd version, so on one's own computer it goes 0.28.0, 0.28.1, 0.30.
- **When `release/x.y` gets its first version number**, `OLD_TAG` in `tests/beside-upgrade.sh` moves to a release it can be upgraded from; a unit test says so.
- **`main`** is the newest final release: it is updated when a release of the newest even series is made, never by a preview. Pull requests do not go to `main`.
- **A new series** starts as a `release/x.y` branch from the newest one; the branch named above, in `.github/pull_request_template.md` and as `target-branch` in `.github/dependabot.yml` then moves to it.

A server can follow one series with `P9M_VERSION=0.3` in `.env` (the newest `0.3.x` image) and a checkout of `release/0.3` (its templates and runtimes).

## Pull requests

- One topic per pull request, with a short description of what changes for the user and how you tested it.
- Keep documentation in step: the site in `docs/` describes the behaviour users see (the README only introduces it).
- Commit messages: a short summary line that says what changes (for example "Deep sleep: take down asleep sandboxes whose network is gone"), then the why in the body if it is not obvious.

## Security issues

Please do not report vulnerabilities in public issues; see [SECURITY.md](SECURITY.md).

## License

Purgatorium is licensed under the [AGPL-3.0](LICENSE), with the additional terms in [NOTICE](NOTICE).

By contributing you agree that your contribution is licensed under the AGPL-3.0, and you grant the Purgatorium (p9m) authors a perpetual, worldwide, royalty-free right to use, change and release it under other licenses as well (for example a commercial license, or a later license for the whole project). You confirm that you wrote it, or have the right to contribute it on these terms.
