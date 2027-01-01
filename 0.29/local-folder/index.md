# A folder of your computer: `p9m sbx .`

With Purgatorium [on your own computer](https://csakaszamok.github.io/p9m/0.29/install/#on-your-own-computer) (Windows with Docker Desktop), go to a project's folder in PowerShell and type:

```
p9m sbx .
```

It makes a sandbox for this folder and opens a terminal in it. The folder is at `/mnt/workspace` there: the same files, not a copy. What you or an agent install, build and run stays in the sandbox, on its own Docker; the files in the folder are changed for real.

This is the only form of the command: it has no options.

What runs in the sandbox can delete the files in this folder

It can change and delete all of them, and it can leave something there that you run later on your computer: a script in `package.json`, a git hook, a `Makefile`, a setting of your editor. The sandbox does not protect you from that. Keep the project in git and push it elsewhere, and look at what changed before you run it outside. If it only has to read the files, choose read-only.

On Windows, type it in PowerShell, not in the Command Prompt (cmd)

cmd looks for a program in the folder you are in before anywhere else. So a file `p9m.cmd` or `git.exe` that something in the sandbox left in the project runs there when you type `p9m` or `git`: on your computer, not in the sandbox. PowerShell does not do that.

`p9m sbx .` tells you if the folder has a file that cmd would run for the word `p9m`: when it opens the folder, and when you leave the terminal. It does not look for the names of other programs, and once cmd runs that file, it runs instead of Purgatorium, so nothing warns you. If you need cmd, type `set NoDefaultCurrentDirectoryInExePath=1` in its window first: until you close it, it looks for programs only in your `PATH`, and one of the folder itself needs `.\` in front.

## How it goes

1. It asks: `[y]` the sandbox may read and change the files, `[r]` read-only, `[N]` no. Enter is a no.
1. A new sandbox takes 2 to 4 minutes, as its image is put into it. After that the same folder opens in seconds.
1. You are in the folder, as the user `dev`, with `git`, `docker` (with compose and buildx), `curl`, `jq`, `nano`, `vi` and an SSH client. `sudo` works without a password: it makes you root in this terminal's container, not on your computer. `apt-get` installs more.
1. `exit` ends the terminal. The sandbox stays, and falls asleep by itself.

**The same folder gets the same sandbox each time.** `p9m sbx .` there opens it again, and wakes it first if it sleeps. If the console put the folder into several sandboxes, it asks which one. One that was made read-only is opened read-only.

**It stays awake while the terminal is open.** After you closed it, also by the window's X, the sandbox sleeps after its idle time, as every other one ([Sleep and wake](https://csakaszamok.github.io/p9m/0.29/sleep-wake/index.md)). Sleep ends the programs in it; the files stay.

**What stays:** the folder, and the home folder `/home/dev`, which is a volume. What you installed with `apt-get` is gone when the terminal's container is made anew.

**An app you start in it gets an address**, as in every sandbox: publish its port on all interfaces (`-p 8080:8080`), and the sandbox's page in the console shows the link. The sandbox is like any other there too: you can put it to sleep, limit it or archive it. An archive or a backup of the sandbox does not have the files of the folder.

**Speed.** The sandbox runs on gVisor, where pulls and builds take about twice as long as on sysbox, and databases are [3 to 8 times slower](https://csakaszamok.github.io/p9m/0.29/runtimes-templates/#gvisor-known-limits). How long `npm install` or a build takes in a mounted folder is not measured yet.

## Which folders it takes

Not a whole drive, not your home folder or one that holds it, not Purgatorium's own folder or one that holds it, not Docker's own data, and not the folders with keys in your home (`.ssh`, `.aws`, `.gnupg`, `.docker`, `.kube`). It also refuses a name with a comma, `$` or a backslash in it. The folder has to be on a drive of this computer: one on the network (also with a drive letter), one inside WSL and Windows' own folder are refused. Each refusal says why, and nothing is made.

A new folder is added to `HOST_MOUNT_ROOTS` in `.env` in the folder `p9m`, and Purgatorium's services start again for it; your other sandboxes run on. To take that back, remove the folder from the sandbox ([Host folders](https://csakaszamok.github.io/p9m/0.29/web-ui/#host-folders)) or archive the sandbox, delete the folder from that line, and run `p9m start`.
