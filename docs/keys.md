# Tokens the sandbox never has

A token inside a sandbox can be read by everything that runs there: a program that was installed, an agent, a page that talked the agent into something. On the **Keys** tab of a sandbox its owner gives Purgatorium a token instead. Git in the sandbox then works with it, and the token is not in the sandbox: not in a file, a variable or its Docker.

So far this is for **GitHub**, and for **reading**: `git clone`, `git fetch` and `git pull` of private repositories. `git push`, the GitHub API (`gh`) and large files of Git LFS do not go this way.

## Give a token

1. At GitHub make a [fine-grained token](https://github.com/settings/personal-access-tokens/new): only the repositories this sandbox needs, **Contents: Read-only**, and a date it ends. A classic token (`ghp_…`) is not taken: it opens everything its user can reach.
2. In Purgatorium open the sandbox → **Keys**. Write the repositories, one a line (`owner/repository`), and the token. **Save**.
3. In the sandbox, once, in each place git runs (a container too):

```bash
git config --global url."http://keys.p9m/github/".insteadOf https://github.com/
git config --global --add url."http://keys.p9m/github/".insteadOf git@github.com:
```

From then on GitHub's addresses work as before: `git clone https://github.com/owner/repository`. A repository that is not on the list, such as a public one, is fetched without the token.

Only the sandbox's owner gives it a token, signed in in the browser: no access token can, `ADMIN_TOKEN` included, no MCP tool, and no admin for somebody else. An admin sees which repositories a token is for, and can remove it. Nobody sees the token again, its owner neither. For other repositories change the list and leave the token's field empty.

**Remove** forgets it at once. At GitHub the token still counts: delete it there too.

## It is kept in memory

The token is in the memory of one service, `p9m-keys`, and is written nowhere: not to the disk, a backup, an archive, a copy of the sandbox or a log. So **after a restart or an upgrade of Purgatorium give it again**; git in the sandbox says so until then. It is that sandbox's alone: one made later under its name, or a copy, has none.

## What it does and does not protect from

- **Nothing in the sandbox can take the token away.** What runs there can *use* it while it is given: it can read every repository on the list, and send what it read to any place the [firewall](egress.md) lets it reach. Keep the list short.
- **The firewall holds here too.** `github.com` has to be allowed on the **Outgoing** tab, as for a connection of the sandbox's own.
- **The server's administrator** is trusted: root on the server can read the memory of `p9m-keys`. [A break-in into the web service](security.md#what-a-break-in-into-the-web-can-still-do) could see a token while it is typed in, and let another sandbox use one that is there, but not read it back.
- Between the sandbox and `p9m-keys` it is plain HTTP, inside the server. To GitHub it is HTTPS, to `github.com` only, and a redirect is not followed.

## When it does not work

| Git says | Why |
|---|---|
| `Could not resolve host: keys.p9m` | The sandbox's gateway is from before this version: put the sandbox to sleep and wake it. Or the sandbox has no gateway: the **Keys** tab says so |
| `403`, and `curl http://keys.p9m/` does not list the repository | No token is kept for it: give one on the **Keys** tab, again after a restart of Purgatorium |
| `403` with a word about the firewall | Allow `github.com` on the **Outgoing** tab |
| `502` | GitHub refuses the token: it ended, or was deleted. Or the repository has another name now |
| `404` | The token is not for that repository at GitHub, or there is none |
| `403` at a `git push` | Pushing does not go this way yet |

`http://keys.p9m/` answers inside the sandbox with the setup line and the repositories a token is kept for. An owner who has no web UI (`USER_CONSOLE=false`) has no **Keys** tab.
