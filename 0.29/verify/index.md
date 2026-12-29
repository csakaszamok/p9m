# Check what you install

Each release's images and files are signed by the workflow that built them, on GitHub, so you can check that what you downloaded is what this repository's release workflow made. Nothing here is needed to run Purgatorium.

Signed are the releases that have a `SHA256SUMS.sigstore.json` among their files on the [Releases page](https://github.com/csakaszamok/p9m/releases); 0.25.1 and older are not. You need [Cosign](https://docs.sigstore.dev/cosign/system_config/installation/) 3 or newer. Set these first, with the release you want:

```
v=X.Y.Z
signer="https://github.com/csakaszamok/p9m/.github/workflows/release.yml@refs/tags/v$v"
issuer=https://token.actions.githubusercontent.com
```

## An image

```
cosign verify "ghcr.io/csakaszamok/p9m:$v" --certificate-identity "$signer" --certificate-oidc-issuer "$issuer"
```

It fails when the signature is missing or another's. What is signed and checked is the image's digest, which it prints (`docker-manifest-digest`), not the tag: a tag can be moved later, a digest cannot. From 0.28.0 on the images are for amd64 and arm64: the digest is that of the index, which names both halves by their digests, so one signature covers both. A half has no signature under a digest of its own. `docker compose` pulls by tag, so check the image it pulled, by its digest, before you start it:

```
docker compose pull &&
cosign verify "$(docker image inspect --format '{{index .RepoDigests 0}}' "ghcr.io/csakaszamok/p9m:$v")" --certificate-identity "$signer" --certificate-oidc-issuer "$issuer" &&
docker compose up -d
```

The `&&` matter: nothing is started when the check fails.

To check the commit too, add `--certificate-github-workflow-sha <commit>`.

The other images:

| Image                                                                                                                                        | Signed by                                                                                                                                                                                                                                                                        |
| -------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `p9m-claude-code-ssh:X.Y.Z`                                                                                                                  | the same `$signer`                                                                                                                                                                                                                                                               |
| `p9m-egress:<its own version>`                                                                                                               | the release that first had that version: `--certificate-identity-regexp '^https://github\.com/csakaszamok/p9m/\.github/workflows/release\.yml@refs/tags/v[0-9.]+(-preview)?$'` instead of `--certificate-identity`. A version from before the first signed release is not signed |
| `p9m-gvisor:<its own version>` (Docker Desktop, from 0.27.0; `docker-compose.desktop.yml` names it)                                          | the release that first had that version, checked as `p9m-egress`                                                                                                                                                                                                                 |
| `p9m-workspace:<its own version>` (the terminal of [`p9m sbx .`](https://csakaszamok.github.io/p9m/0.29/local-folder/index.md), from 0.28.0) | the release that first had that version, checked as `p9m-egress`                                                                                                                                                                                                                 |
| `p9m-claude-code-minimal`, `p9m-claude-code-ecc`                                                                                             | the weekly workflow: `--certificate-identity https://github.com/csakaszamok/p9m/.github/workflows/claude-code-images.yml@refs/heads/main`                                                                                                                                        |
| `p9m-codex`                                                                                                                                  | its own weekly workflow: `--certificate-identity https://github.com/csakaszamok/p9m/.github/workflows/codex-image.yml@refs/heads/main`. Its provenance describes the last step only, which signs the image that the same run built and tested before                             |

With gVisor on Docker Desktop, `docker compose pull` also brings `p9m-gvisor`, which is root in Docker Desktop's VM: check it too, after the `pull` and before the `up`, with the version `docker-compose.desktop.yml` names.

```
g=$(sed -n 's|.*image: \(ghcr.io/csakaszamok/p9m-gvisor:[^ ]*\).*|\1|p' docker-compose.desktop.yml)
cosign verify "$(docker image inspect --format '{{index .RepoDigests 0}}' "$g")" --certificate-identity-regexp '^https://github\.com/csakaszamok/p9m/\.github/workflows/release\.yml@refs/tags/v[0-9.]+(-preview)?$' --certificate-oidc-issuer "$issuer"
```

**The Claude Code templates take the newest build.** `claude-code-minimal` and `claude-code-ecc` start `:latest` of our images, on purpose: they are built weekly, and a fresh Claude Code is their point. So a new sandbox may run a newer build than the last one did. To stay with one, copy the template's folder under a new name ([Adding a template](https://csakaszamok.github.io/p9m/0.29/runtimes-templates/#adding-a-template)) and put a build's digest into its `compose.yaml`, after checking it as above: `image: ghcr.io/csakaszamok/p9m-claude-code-minimal:cc-<Claude Code version>@sha256:<digest>`. `docker buildx imagetools inspect <image>:cc-<version>` prints the digest. Every other image in the shipped templates is named by its digest already, and gets newer with a release of Purgatorium.

The copies of other projects' images under `ghcr.io/csakaszamok` (`alpine`, `node`, `registry`...) are not signed here: they have the digest of the original, and its makers' signature, if any, is with the original.

## The files

`SHA256SUMS` lists every file of the release and is signed; the signature is in `SHA256SUMS.sigstore.json`.

```
base="https://github.com/csakaszamok/p9m/releases/download/v$v"
curl --fail-early -fsSL --remote-name-all "$base"/{SHA256SUMS,SHA256SUMS.sigstore.json,provenance.sigstore.json,docker-compose.yml,setup.sh,env.example} &&
cosign verify-blob --bundle SHA256SUMS.sigstore.json --certificate-identity "$signer" --certificate-oidc-issuer "$issuer" SHA256SUMS &&
sha256sum --check --ignore-missing SHA256SUMS
```

From 0.27.0 the release also has `docker-compose.desktop.yml` (Docker Desktop) and `install-gvisor.sh` (gVisor on a Linux server), and from 0.29.9-preview on `enable-disk-quota.sh` ([disk quotas](https://csakaszamok.github.io/p9m/0.29/install/#a-hard-disk-limit-per-sandbox)): add the one you use to the names between `{` and `}`. Without the first beside it, `setup.sh` on Docker Desktop downloads it unchecked, and says so.

All is well only when the last lines name each file you downloaded with `OK`: a failed download or signature stops before them. Then run the `setup.sh` you checked, in that folder (`bash setup.sh dev.example.com`), not a new download of it: it makes `.env` from the `env.example` beside it. This checks the files only; the images they name are checked [on their own](#an-image).

### The install line

The line [for your own computer](https://csakaszamok.github.io/p9m/0.29/install/#on-your-own-computer) runs a file that you have not seen. You can download it first, check it, and then run it. It is there from 0.28.0 on. In PowerShell:

```
$v = 'X.Y.Z'
$base = "https://github.com/csakaszamok/p9m/releases/download/v$v"
foreach ($f in 'SHA256SUMS', 'SHA256SUMS.sigstore.json', 'install.ps1') { Invoke-WebRequest -UseBasicParsing "$base/$f" -OutFile $f }
cosign verify-blob --bundle SHA256SUMS.sigstore.json --certificate-identity "https://github.com/csakaszamok/p9m/.github/workflows/release.yml@refs/tags/v$v" --certificate-oidc-issuer https://token.actions.githubusercontent.com SHA256SUMS
(Select-String ' install.ps1$' SHA256SUMS).Line.Split(' ')[0] -eq (Get-FileHash install.ps1).Hash
```

Go on only if it says `Verified OK` and then `True`. Read the file (`notepad install.ps1`), and run it: `powershell -ExecutionPolicy Bypass -File install.ps1`.

The file has the digest of Purgatorium's image in it, and takes the image by that digest only. So with the file checked, the image is the one of this release too. The other files it needs come out of that image.

`p9m update` compares the next version's launcher with its `SHA256SUMS`, but does not check the signature. To check it too, look at the next version's files as above before you run `p9m update`.

## What is in it, and how it was built

- **The SBOM**, the list of the packages in an image (SPDX, JSON), is in the image, and among the release's files as `<image>.spdx.json` (an egress image from before the first signed release has none):

  ```
  docker buildx imagetools inspect "ghcr.io/csakaszamok/p9m:$v" --format '{{json (index .SBOM "linux/amd64").SPDX}}'
  ```

  For the arm64 half it is `linux/arm64`, and among the files `<image>-arm64.spdx.json`. An image for amd64 only (Purgatorium's before 0.28.0, `p9m-claude-code-ecc`) takes `{{json .SBOM.SPDX}}`.

- **The provenance** says which workflow run built it, from what (SLSA provenance, version 1). An image's is in the image, and the image's signature covers both:

  ```
  docker buildx imagetools inspect "ghcr.io/csakaszamok/p9m:$v" --format '{{json (index .Provenance "linux/amd64").SLSA}}'
  ```

  For an image for amd64 only: `{{json .Provenance.SLSA}}`.

  The files' is `provenance.sigstore.json`, signed by itself:

  ```
  cosign verify-blob-attestation --bundle provenance.sigstore.json --type slsaprovenance1 --certificate-identity "$signer" --certificate-oidc-issuer "$issuer" setup.sh
  ```

## What a signature proves, and what it does not

It proves that the release workflow of `csakaszamok/p9m`, run by GitHub on that tag, made exactly these bytes, and that nobody changed them since, neither on the way nor in the registry. The workflow has no key that could be stolen: GitHub vouches for its identity for a few minutes, and each signature is in [Sigstore's public log](https://docs.sigstore.dev/logging/overview/).

It does not prove that:

- the commit was a good one to release: the signature says that this workflow ran for this tag, and the workflow goes on only for a commit of `main` or of the version's release branch, a check that is itself part of the tagged commit;
- the code is good, or has no vulnerabilities: a signed release can have a bug, and what somebody with write access to the repository releases is signed too;
- the packages in it are harmless: the SBOM lists them, it does not judge them, and it can miss what no package manager installed;
- building it again gives the same bytes: the builds are not reproducible;
- the build itself could not be tampered with from inside: the provenance is written in the same workflow it describes. No SLSA level is claimed.
