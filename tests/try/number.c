// For the disk quota trial: puts whole folders under a project number, also while something writes to them, and sets
// or reads the number's limit through a folder, without the disk's device.
//   number ID FOLDER...   limit ID KB FILES FOLDER   use ID FOLDER
// A folder gets its number (which what is made in it takes over) before it is listed: what was there is in the list,
// what comes later has the number, and nothing moves in from a folder without it (EXDEV). Links are not followed.
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/fs.h>
#include <linux/quota.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

static unsigned id;
static long done, had, special, gone, failed;

static void walk(int at, const char *name, dev_t disk) {
  int p = openat(at, name, O_PATH | O_NOFOLLOW | O_CLOEXEC);
  struct stat st;
  if (p < 0 || fstat(p, &st) < 0) { if (errno == ENOENT) gone++; else failed++; if (p >= 0) close(p); return; }
  if (disk && st.st_dev != disk) { close(p); return; }
  int dir = S_ISDIR(st.st_mode);
  if (!dir && !S_ISREG(st.st_mode)) { special++; close(p); return; }
  char self[64];
  snprintf(self, sizeof self, "/proc/self/fd/%d", p);
  int f = open(self, O_RDONLY | O_CLOEXEC | (dir ? O_DIRECTORY : O_NONBLOCK));
  close(p);
  struct fsxattr a;
  if (f < 0 || ioctl(f, FS_IOC_FSGETXATTR, &a) < 0) { failed++; if (f >= 0) close(f); return; }
  unsigned flags = a.fsx_xflags | (dir ? FS_XFLAG_PROJINHERIT : 0);
  if (a.fsx_projid == id && a.fsx_xflags == flags) had++;
  else { a.fsx_projid = id; a.fsx_xflags = flags; if (ioctl(f, FS_IOC_FSSETXATTR, &a) < 0) { failed++; perror(name); } else done++; }
  DIR *d = dir ? fdopendir(f) : NULL;
  if (!d) { close(f); return; }
  for (struct dirent *e; (e = readdir(d));) if (strcmp(e->d_name, ".") && strcmp(e->d_name, "..")) walk(dirfd(d), e->d_name, st.st_dev);
  closedir(d);
}

int main(int c, char **v) {
  if (c < 4) return 2;
  id = strtoul(v[2], 0, 10);
  if (!strcmp(v[1], "number")) {
    for (int i = 3; i < c; i++) walk(AT_FDCWD, v[i], 0);
    printf("numbered %ld, had it %ld, links and devices %ld, gone meanwhile %ld, failed %ld\n", done, had, special, gone, failed);
    return failed != 0;
  }
  int f = open(v[c - 1], O_RDONLY | O_DIRECTORY);
  struct if_dqblk q = {0};
  if (!strcmp(v[1], "limit") && c == 6) {
    q.dqb_bhardlimit = strtoull(v[3], 0, 10); q.dqb_ihardlimit = strtoull(v[4], 0, 10); q.dqb_valid = QIF_LIMITS;
    long r = syscall(SYS_quotactl_fd, f, QCMD(Q_SETQUOTA, PRJQUOTA), id, &q);
    printf("limit: %s\n", r < 0 ? strerror(errno) : "set"); return r < 0;
  }
  long r = syscall(SYS_quotactl_fd, f, QCMD(Q_GETQUOTA, PRJQUOTA), id, &q);
  if (r < 0) { printf("use: %s\n", strerror(errno)); return 1; }
  printf("used %llu KB of %llu, files %llu of %llu\n", (unsigned long long)q.dqb_curspace / 1024, (unsigned long long)q.dqb_bhardlimit, (unsigned long long)q.dqb_curinodes, (unsigned long long)q.dqb_ihardlimit);
  return 0;
}
