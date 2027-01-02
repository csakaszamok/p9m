# Keys: tokens the sandbox never has

A token inside a sandbox can be read by everything that runs there: a program that was installed, an agent, a page that talked the agent into something. Under **Settings → Keys** you give your tokens to Purgatorium instead, in one list, and tick which of your sandboxes may use each. The sandbox asks an address inside Purgatorium, and Purgatorium puts the token on outside. The token is not in the sandbox: not in a file, a variable or its Docker.

| Kind | For | In the sandbox |
|---|---|---|
| **Web service** | Any API with an address and a token | `http://keys.p9m/web/<name>/` in place of its address |
| **GitHub** | `git clone`, `fetch`, `pull`, and `push` to the repositories you choose | GitHub's own addresses, after two lines for git |
| **Another p9m server** | A sandbox on [another Purgatorium](#another-purgatorium-server), through its API and MCP | `http://keys.p9m/p9m/<name>` |
| **Password or other secret** | What is no web API: a database password, a licence | `http://keys.p9m/secret/<name>`; **the sandbox gets to see it** |

## Give a key

1. **Settings → Keys → New key**, or **New key** on a sandbox's **Keys** tab.
2. Choose the kind, and give it a name: a-z, 0-9 and `-`, as it is part of the address in the sandbox.
3. Tick the sandboxes that may use it, and **Save**.

The **Keys** tab of a sandbox shows all your keys, with a tick at those it may use and the address of each. `curl http://keys.p9m/` in the sandbox lists the same.

Only you give, change and tick your keys, signed in in the browser: no access token can, `ADMIN_TOKEN` included, and no MCP tool. An admin sees which keys another's sandbox may use, and can take them from it; the key itself stays yours. Nobody is shown a secret again, you neither. **Change** leaves it as it is when you leave its field empty.

Unticking a sandbox, deleting the key and giving another secret count at once: a request under way with it is ended. A removed sandbox loses its ticks, and one made later, or a copy, has none. Where the token is from it still counts after you delete it here: end it there too.

## A web service

Give the address of its API (`https://api.example.com/v1`) and the token, and say how it takes it:

- **Authorization: Bearer**, as most do.
- **A header of its own**, such as `X-Api-Key`. The token is the whole value of the header: for one that wants `Authorization: Token abc`, name the header `Authorization` and give `Token abc`.
- **User name and password** (Basic).

In the sandbox put the key's address in place of the service's:

```bash
curl http://keys.p9m/web/shop/orders        # asks https://api.example.com/v1/orders
```

Most programs and libraries have a setting for the address (*base URL*). Where one insists on a token, give it any word: what the sandbox sends in the token's place is not passed on.

Every method and everything under that address goes through, nothing outside it. So **the token's own rights are the limit**: make one with few rights, and a date it ends.

Not this way: a token that goes in the address (`?key=…`), WebSockets, a service with a private address, or one whose certificate is not trusted publicly. An access token of a Purgatorium server is a kind of its own, and a classic GitHub token is not taken.

**Claude.** An API key from the Claude Console can be given. A Claude login (a Pro, Max or Team subscription) is refused: Anthropic lets no other service keep or pass on those.

## GitHub

1. At GitHub make a [fine-grained token](https://github.com/settings/personal-access-tokens/new): only the repositories your sandboxes need, and a date it ends. The permission is **Contents: Read-only**, or **Contents: Read and write** if a sandbox is to push to any of them. Give it no other, **Workflows** neither. A classic token (`ghp_…`) is not taken: it opens everything its user can reach.
2. Make a key of the kind **GitHub**. Write the repositories, one a line (`owner/repository`), under **Read only** or **Read and write**, and the token.
3. In the sandbox, once, in each place git runs (a container too):

```bash
git config --global url."http://keys.p9m/github/".insteadOf https://github.com/
git config --global --add url."http://keys.p9m/github/".insteadOf git@github.com:
```

From then on GitHub's addresses work as before: `git clone https://github.com/owner/repository`. A repository that is on no key of the sandbox, such as a public one, is fetched without a token, and cannot be pushed to this way. The GitHub API (`gh`, pull requests) and large files of Git LFS do not go this way; for the API make a **Web service** key for `https://api.github.com` with a fine-grained token.

A token has one permission for all its repositories. Purgatorium itself keeps those under **Read only** to reading: it refuses a push to them whatever the token could do. With several GitHub keys, each repository goes with the key that lists it.

### What a right to write means

Any program in the sandbox can push to a repository under **Read and write**, not only you or your agent.

| | |
|---|---|
| **Purgatorium stops** | A push to any other repository. Everything at GitHub but git: settings, secrets, releases, pull requests. Any use after **Remove** |
| **Purgatorium does not stop** | Writing to any branch or tag, the main one too. Overwriting history (a force push) and deleting a branch. Commits under any author's name. Code or a script that the repository's GitHub Actions then run, with that workflow's secrets |
| **GitHub stops, if you let it** | A change to a workflow file, when the token does not have **Workflows**. What you forbid with branch protection |

Purgatorium does not look into a push. GitHub knows the branches and their rules, so set them there, before you give the right:

- **Protect the main branch** ([branch protection or a ruleset](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches)): a pull request with a review before merging, no force push, no deletion. Let nobody bypass it: the token acts as you, so a rule that spares administrators spares the sandbox too. For a private repository GitHub asks a paid plan for this.
- Where you cannot, give the sandbox a repository of its own (a fork or a copy), and take over from there what you have read.
- If workflows with secrets run on every push, limit them to protected branches, or keep those secrets in an environment that needs an approval.

Each push is in the [audit log](audit-log.md) (`keys.github.push`), with the repository and whether it reached GitHub (`sent`). GitHub can still refuse a branch in it, for a protected branch or a workflow file: only git says so, and the log has `sent` for it too. Which branches it changed is at GitHub.

## A password or other secret

What is not asked over the web cannot be put on outside. Such a secret goes into the sandbox:

```bash
DB_PASSWORD=$(curl -fsS http://keys.p9m/secret/db)
```

**Whatever runs in the sandbox can read it and send it on.** What you gain over a file is that it is in no image, backup or copy of the sandbox, one list has them all, and you can take it away or change it in one place. Where there is a web address, choose **Web service** instead.

## Another Purgatorium server

A sandbox can work with sandboxes on other, independent Purgatorium servers. Each is a key; two sandboxes on one server are two keys.

1. On the **other** server make an [access token](web-ui.md#access-tokens) with access to **one sandbox only**, and a date it ends.
2. Here make a key of the kind **Another p9m server**: a name of your choice (`office`), the server's address (`https://p9m.example.com`, with its port if it is not 443), the token, and at least one sandbox. **Save** asks that server whose token it is, if the firewall of a ticked sandbox lets it go there, and keeps it only if it is limited to one sandbox.
3. In the sandbox use these addresses, without a token:

```bash
curl http://keys.p9m/p9m/office/me
curl http://keys.p9m/p9m/office/sandboxes/p9m-shop
claude mcp add --transport http office http://keys.p9m/p9m/office/mcp
```

`curl http://keys.p9m/` lists them, with the name of the sandbox each is for.

**What the token opens, every program in this sandbox can use**: it reads, changes and deletes the files of the sandbox there, with the passwords in them, starts and stops it, and opens its apps. That is as good as being in it. A token for everything its user has, one made by the Claude desktop app and `ADMIN_TOKEN` are refused.

**What goes through** is a closed list: the sandbox's record, wake, sleep, deep sleep, restart, keep awake, the starter's compose file, logs, containers, volumes, images, files, its outgoing traffic (to read, and to ask for an address) and a ticket for an app that is not public. The same over MCP, where a message may have 1 MB; larger files go over the API (`PUT …/files/content?path=…`). Refused is what would leave a lasting secret in this sandbox, its Docker keys, a project link and its SSH key, and everything not named here. But a file may hold a secret of its own, and is not looked into.

**Which address.** `https://` and a name, with a certificate that is trusted publicly: one of a company's own CA is not. A private address is always refused, whatever the firewall allows: `p9m-keys` is inside the server, and the sandbox is not to reach the server's network through it. For a public one the sandbox's firewall is asked at each request: allow the server on the **Outgoing** tab. **This same server** is no exception: its name leads to an address of its host, which only an admin can allow for a sandbox, and only if the address is a public one.

**A server that asks for client certificates:** make the `.pem` of [a program](web-ui.md#programs) for that sandbox there, and paste its text under **That server asks for a client certificate**. It is kept and used as the token is.

For another address or token give both again. Revoke a token you delete here on the other server as well. What is done with the token is in the other server's, under its own name.

Not this way: SSH, the other sandbox's Docker, `docker login` to its registry, and its apps themselves (a public one is reached at its own address).

## Where they are kept

In the service `p9m-keys`, on the server's disk, encrypted (AES-256-GCM), so they are there after a restart and an upgrade. What opens them is in another Docker volume (`p9m_keys_master`; the keys are in `p9m_keys_store`), and no other service that stays up has either. They are in no log, and not in the [backups](backups.md) or archives of the sandboxes.

- **A copy of the one volume without the other opens nothing. Root on the server has both**, and can read the keys.
- **Moving to another server**, or `docker compose down -v`, leaves them behind: give them again, or take both volumes along.
- **If the page says the keys do not open**, one of the two is missing or damaged. Nothing is written over: put the right one back and start `p9m-keys` again. To begin anew, without the old keys, delete both volumes.

## What it does and does not protect from

- **Nothing in the sandbox can take the token away.** What runs there can *use* it while the sandbox is ticked: it can do all the token may do, and send what it read to any place the [firewall](egress.md) lets it reach. Tick few sandboxes, and give tokens with few rights.
- **A service that repeats what it was sent shows the token.** Purgatorium passes its answers on as they are. An address that answers with the headers it got (a test or *echo* service) gives the token to the sandbox.
- **The firewall holds here too.** The address of each key has to be allowed on the **Outgoing** tab, as for a connection of the sandbox's own. A private address is always refused, whatever the firewall allows.
- **The server's administrator** is trusted. [A break-in into the web service](security.md#what-a-break-in-into-the-web-can-still-do) could see a secret while it is typed in, and let another sandbox use one that is there: a token is not read back that way, but a **password or other secret** is.
- Between the sandbox and `p9m-keys` it is plain HTTP, inside the server. Outside it is HTTPS, to the address of the key only. The certificate is checked, and Purgatorium follows no redirect.

## When it does not work

| Git says | Why |
|---|---|
| `Could not resolve host: keys.p9m` | The sandbox has no gateway: the **Keys** tab says so |
| `403`, and `curl http://keys.p9m/` does not list the repository | It is on no key of this sandbox: see **Settings → Keys**, and the sandbox's **Keys** tab |
| `403` with a word about the firewall | Allow `github.com` on the **Outgoing** tab |
| `502` | GitHub refuses the token: it ended, or was deleted. Or the repository has another name now |
| `404`, and `curl http://keys.p9m/` shows no `git config` line | The sandbox's gateway is from before this version, as after an upgrade while the sandbox was locked: unlock it, put it to sleep and wake it |
| `404` | The token is not for that repository at GitHub, or there is none |
| `403`, *removed or changed meanwhile*, or a clone that breaks off | You changed the token or the list while it ran: start it again |
| `403` at a `git push`, *for reading only* or *not on the list* | Put the repository under **Read and write** in the key |
| `403` at a `git push`, *GitHub does not let this sandbox's token push* | At GitHub the token needs **Contents: Read and write**, for this repository |
| `remote rejected` at a `git push` | GitHub's own rules: a protected branch, or a workflow file |

| From `http://keys.p9m/p9m/…` | Why |
|---|---|
| `404`, *No p9m server of that name* | There is no such key, or this sandbox is not ticked |
| `403` with a word about the firewall | Allow the server on the **Outgoing** tab |
| `403`, *does not pass this call on* | It is not among what goes through |
| `502`, *does not take the token any more* | It ended or was revoked there, or its sandbox is gone: make a new one |
| `502`, *ended the connection* | The server may let nobody in without a client certificate |

| From `http://keys.p9m/web/…` | Why |
|---|---|
| `404`, *No web service of that name* | There is no such key, or this sandbox is not ticked |
| `403` with a word about the firewall | Allow the address on the **Outgoing** tab |
| `401` or `403` with the service's own words | The service does not take the token, or it may not do this |
| `502` | The service could not be reached, or its certificate does not count |

Users have this page where they have the web UI; with `USER_CONSOLE=false` only the admin has.
