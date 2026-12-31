# How fast a sandbox is inside

`sandbox-bench.sh` measures the CPU, the memory, the network, the disk and a Postgres database in a sandbox, and the same in plain Docker on the same server, with the same programs and the same CPU and memory limits. So you see what the runtime costs, can compare two runtimes or two servers, or look again after an upgrade.

It takes about 15 minutes, keeps as many CPUs busy as a sandbox may use (2 by default) and a few more during the network part, and writes up to 9 GB in all, of which 2 GB is there at a time; it wants 10 GB of free disk, and free memory for a whole sandbox and 2 GB more. The other sandboxes are slower meanwhile: on a server in use, choose a quiet hour.

1. Make a new sandbox with the template `empty` and an idle timeout of `3h`, and leave it empty. The script refuses one that has containers or volumes: never measure in a sandbox that holds somebody's data.
1. To measure what goes out as well, an admin allows the script's own server on the sandbox's **Outgoing** tab: `198.18.77.1` with port `18090`, and once more with port `15201`. It is an address on the server itself, there only during the measurement. Without it that part is left out.
1. On the server, fetch the script, read it, run it with the sandbox's full name:

```
curl -fsSLO https://raw.githubusercontent.com/csakaszamok/p9m/release/0.29/scripts/sandbox-bench.sh
less sandbox-bench.sh
sudo bash sandbox-bench.sh --sandbox p9m-abc123 --out numbers.tsv
```

It prints a table for each part: plain Docker, the sandbox, and how much more or less that is. At the end, or after Ctrl-C, it removes what it made; it changes no setting. Then delete the sandbox.

- **Two runtimes beside each other:** give `--sandbox` twice, with a sandbox of each.
- **Only a part:** `--only cpu,disk` (also `idle`, `ram`, `sys`, `lan`, `out`, `in`, `db`, `shell`).
- **The server without Docker too:** `--native`.
- **Before and after:** compare how far the sandbox is from plain Docker, not the numbers themselves: the same server is faster at one hour than at another. `--out` keeps every single number.
- **What anyone can open meanwhile:** the script's own test server in the sandbox has a public address without a sign-in, to measure what comes in. It holds random bytes only. With `--only` and no `in` in its list there is no such address.
- **Where a client certificate is asked for** ([Security](https://csakaszamok.github.io/p9m/0.29/security/index.md)), what comes in through Traefik cannot be measured, only the tunnel behind it.

All options: `bash sandbox-bench.sh --help`. When it is the *making* of a sandbox that is slow: [When a create is slow](https://csakaszamok.github.io/p9m/0.29/slow-create/index.md).
