# Tokens the sandbox never has

A token inside a sandbox can be read by everything that runs there: a program that was installed, an agent, a page that talked the agent into something. On the **Keys** tab of a sandbox its owner gives Purgatorium a token instead. Git in the sandbox then works with it, and the token is not in the sandbox: not in a file, a variable or its Docker.

So far this is for:

- **git with GitHub**: `git clone`, `git fetch` and `git pull` of private repositories, and `git push` to those you choose. The GitHub API (`gh`, pull requests) and large files of Git LFS do not go this way.
- **[another Purgatorium server](#another-purgatorium-server)**: an agent or a program here works with a sandbox there, through its API and MCP.

## Give a token for GitHub

1. At GitHub make a [fine-grained token](https://github.com/settings/personal-access-tokens/new): only the repositories this sandbox needs, and a date it ends. The permission is **Contents: Read-only**, or **Contents: Read and write** if the sandbox is to push to any of them. Give it no other, **Workflows** neither. A classic token (`ghp_…`) is not taken: it opens everything its user can reach.
1. In Purgatorium open the sandbox → **Keys**. Write the repositories, one a line (`owner/repository`), under **Read only** or **Read and write**, and the token. **Save**.
1. In the sandbox, once, in each place git runs (a container too):

```
git config --global url."http://keys.p9m/github/".insteadOf https://github.com/
git config --global --add url."http://keys.p9m/github/".insteadOf git@github.com:
```

From then on GitHub's addresses work as before: `git clone https://github.com/owner/repository`. A repository that is not on the list, such as a public one, is fetched without the token, and cannot be pushed to this way.

A token has one permission for all its repositories. Purgatorium itself keeps those under **Read only** to reading: it refuses a push to them whatever the token could do.

Only the sandbox's owner gives it a token, signed in in the browser: no access token can, `ADMIN_TOKEN` included, no MCP tool, and no admin for somebody else. An admin sees which repositories a token is for, and can remove it. Nobody sees the token again, its owner neither. For other repositories change the list and leave the token's field empty.

**Remove** forgets it at once, and ends a clone or push that is under way with it. So does a change that takes the repository, the right to push or the token away. Removing the sandbox forgets its token too. At GitHub the token still counts: delete it there too.

## It is kept in memory

The token is in the memory of one service, `p9m-keys`, and is written nowhere: not to the disk, a backup, an archive, a copy of the sandbox or a log. So **after a restart or an upgrade of Purgatorium give it again**; git in the sandbox says so until then. It is that sandbox's alone: one made later under its name, or a copy, has none.

## What it does and does not protect from

- **Nothing in the sandbox can take the token away.** What runs there can *use* it while it is given: it can read every repository on the list, write to those under **Read and write**, and send what it read to any place the [firewall](https://csakaszamok.github.io/p9m/0.29/egress/index.md) lets it reach. Keep the list short.
- **The firewall holds here too.** `github.com` has to be allowed on the **Outgoing** tab, as for a connection of the sandbox's own.
- **The server's administrator** is trusted: root on the server can read the memory of `p9m-keys`. [A break-in into the web service](https://csakaszamok.github.io/p9m/0.29/security/#what-a-break-in-into-the-web-can-still-do) could see a token while it is typed in, and let another sandbox use one that is there, but not read it back.
- Between the sandbox and `p9m-keys` it is plain HTTP, inside the server. To GitHub it is HTTPS, to `github.com` only, and to another Purgatorium it is HTTPS, to the address its entry has. The certificate is checked, and a redirect is not followed.

### What a right to write means

Any program in the sandbox can push to a repository under **Read and write**, not only you or your agent.

|                                 |                                                                                                                                                                                                                                         |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Purgatorium stops**           | A push to any other repository. Everything at GitHub but git: settings, secrets, releases, pull requests. Any use after **Remove**                                                                                                      |
| **Purgatorium does not stop**   | Writing to any branch or tag, the main one too. Overwriting history (a force push) and deleting a branch. Commits under any author's name. Code or a script that the repository's GitHub Actions then run, with that workflow's secrets |
| **GitHub stops, if you let it** | A change to a workflow file, when the token does not have **Workflows**. What you forbid with branch protection                                                                                                                         |

Purgatorium does not look into a push. GitHub knows the branches and their rules, so set them there, before you give the right:

- **Protect the main branch** ([branch protection or a ruleset](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches)): a pull request with a review before merging, no force push, no deletion. Let nobody bypass it: the token acts as you, so a rule that spares administrators spares the sandbox too. For a private repository GitHub asks a paid plan for this.
- Where you cannot, give the sandbox a repository of its own (a fork or a copy), and take over from there what you have read.
- If workflows with secrets run on every push, limit them to protected branches, or keep those secrets in an environment that needs an approval.

Each push is in the [audit log](https://csakaszamok.github.io/p9m/0.29/audit-log/index.md) (`keys.github.push`), with the repository and whether it reached GitHub (`sent`). GitHub can still refuse a branch in it, for a protected branch or a workflow file: only git says so, and the log has `sent` for it too. Which branches it changed is at GitHub.

## Another Purgatorium server

A sandbox can work with sandboxes on other, independent Purgatorium servers. Each is an entry on the **Keys** tab, up to 20 for a sandbox; two sandboxes on one server are two entries.

1. On the **other** server make an [access token](https://csakaszamok.github.io/p9m/0.29/web-ui/#access-tokens) with access to **one sandbox only**, and a date it ends.
1. Here open the sandbox → **Keys** → **Other p9m servers**: a name of your choice (`office`), the server's address (`https://p9m.example.com`, with its port if it is not 443) and the token. **Save** asks that server whose token it is, and keeps it only if it is limited to one sandbox.
1. In the sandbox use these addresses, without a token:

```
curl http://keys.p9m/p9m/office/me
curl http://keys.p9m/p9m/office/sandboxes/p9m-shop
claude mcp add --transport http office http://keys.p9m/p9m/office/mcp
```

`curl http://keys.p9m/` lists the entries, with the name of the sandbox each is for.

**What the token opens, every program in this sandbox can use**: it reads, changes and deletes the files of the sandbox there, with the passwords in them, starts and stops it, and opens its apps. That is as good as being in it. A token for everything its user has, one made by the Claude desktop app and `ADMIN_TOKEN` are refused.

**What goes through** is a closed list: the sandbox's record, wake, sleep, deep sleep, restart, keep awake, the starter's compose file, logs, containers, volumes, images, files, its outgoing traffic (to read, and to ask for an address) and a ticket for an app that is not public. The same over MCP, where a message may have 1 MB; larger files go over the API (`PUT …/files/content?path=…`). Refused is what would leave a lasting secret in this sandbox, its Docker keys, a project link and its SSH key, and everything not named here. But a file may hold a secret of its own, and is not looked into.

**Which address.** `https://` and a name, with a certificate that is trusted publicly: one of a company's own CA is not. A private address is always refused, whatever the firewall allows: `p9m-keys` is inside the server, and the sandbox is not to reach the server's network through it. For a public one the sandbox's firewall is asked at each request: allow the server on the **Outgoing** tab. **This same server** is no exception: its name leads to an address of its host, which only an admin can allow for a sandbox, and only if the address is a public one.

**A server that asks for client certificates:** make the `.pem` of [a program](https://csakaszamok.github.io/p9m/0.29/web-ui/#programs) for that sandbox there, and paste its text under **That server asks for a client certificate**. It is kept and used as the token is.

To change an entry, save it again under its name, with everything in it. **Remove** forgets it at once, by an admin too; revoke the token on the other server as well. Giving and removing are in the [audit log](https://csakaszamok.github.io/p9m/0.29/audit-log/index.md) here (`keys.server.set`, `keys.server.remove`); what is done with the token is in the other server's, under its own name.

Not this way: SSH, the other sandbox's Docker, `docker login` to its registry, and its apps themselves (a public one is reached at its own address).

## When it does not work

| Git says                                                               | Why                                                                                                                                         |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `Could not resolve host: keys.p9m`                                     | The sandbox has no gateway: the **Keys** tab says so                                                                                        |
| `403`, and `curl http://keys.p9m/` does not list the repository        | No token is kept for it: give one on the **Keys** tab, again after a restart of Purgatorium                                                 |
| `403` with a word about the firewall                                   | Allow `github.com` on the **Outgoing** tab                                                                                                  |
| `502`                                                                  | GitHub refuses the token: it ended, or was deleted. Or the repository has another name now                                                  |
| `404`, and `curl http://keys.p9m/` shows no `git config` line          | The sandbox's gateway is from before this version, as after an upgrade while the sandbox was locked: unlock it, put it to sleep and wake it |
| `404`                                                                  | The token is not for that repository at GitHub, or there is none                                                                            |
| `403`, *removed or changed meanwhile*, or a clone that breaks off      | The owner changed the token or the list while it ran: start it again                                                                        |
| `403` at a `git push`, *for reading only* or *not on the list*         | Put the repository under **Read and write** on the **Keys** tab                                                                             |
| `403` at a `git push`, *GitHub does not let this sandbox's token push* | At GitHub the token needs **Contents: Read and write**, for this repository                                                                 |
| `remote rejected` at a `git push`                                      | GitHub's own rules: a protected branch, or a workflow file                                                                                  |

| From `http://keys.p9m/p9m/…`              | Why                                                                   |
| ----------------------------------------- | --------------------------------------------------------------------- |
| `404`, *No p9m server of that name*       | It was not given, or Purgatorium was restarted since: give it again   |
| `403` with a word about the firewall      | Allow the server on the **Outgoing** tab                              |
| `403`, *does not pass this call on*       | It is not among what goes through                                     |
| `502`, *does not take the token any more* | It ended or was revoked there, or its sandbox is gone: make a new one |
| `502`, *ended the connection*             | The server may let nobody in without a client certificate             |

`http://keys.p9m/` answers inside the sandbox with the setup line, the repositories a token is kept for and the other servers. An owner who has no web UI (`USER_CONSOLE=false`) has no **Keys** tab.
