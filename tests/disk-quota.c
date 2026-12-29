// For tests/disk-quota.sh, run in a sandbox: ways to write that no command has, tries to change a file's project number, and
// a rename that is only that (mv copies where it is not possible)
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/fs.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <unistd.h>

static const char *path;
static void bus(int s) { (void)s; const char m[] = "SIGBUS: stopped\n"; write(1, m, sizeof m - 1); _exit(3); }
static int done(const char *what, int r) { printf("%s %s: %s\n", what, path, r < 0 ? strerror(errno) : "done"); return r < 0 ? 1 : 0; }

int main(int c, char **v) {
  if (c < 3) return 2;
  path = v[2];
  long n = c > 3 ? atol(v[3]) : 0;
  setvbuf(stdout, 0, _IONBF, 0);
  static char mb[1 << 20];
  memset(mb, 'x', sizeof mb);
  if (!strcmp(v[1], "tmpfile")) {
    int f = open(path, O_TMPFILE | O_RDWR, 0600);
    if (f < 0) return done("O_TMPFILE", -1);
    long i = 0;
    for (; i < n; i++) if (write(f, mb, sizeof mb) != sizeof mb) break;
    int e = errno;
    printf("O_TMPFILE wrote %ld MB of %ld: %s\n", i, n, i < n ? strerror(e) : "all");
    return i < n;
  }
  if (!strcmp(v[1], "rename") && c > 3) return done("rename", rename(path, v[3]));
  if (!strcmp(v[1], "mmap")) {
    signal(SIGBUS, bus);
    int f = open(path, O_CREAT | O_RDWR, 0600);
    if (f < 0 || ftruncate(f, n << 20) < 0) return done("sparse file", -1);
    char *p = mmap(0, n << 20, PROT_READ | PROT_WRITE, MAP_SHARED, f, 0);
    if (p == MAP_FAILED) return done("mmap", -1);
    for (long i = 0; i < n << 20; i += 4096) p[i] = 'x';
    int m = msync(p, n << 20, MS_SYNC);
    return done("mmap write and msync", m) | done("fsync", fsync(f));
  }
  int f = open(path, O_RDONLY);
  if (f < 0) return done("open", -1);
  struct fsxattr a;
  if (ioctl(f, FS_IOC_FSGETXATTR, &a) < 0) return done("read the project number of", -1);
  if (!strcmp(v[1], "set")) { a.fsx_projid = n; return done("set the project number of", ioctl(f, FS_IOC_FSSETXATTR, &a)); }
  if (!strcmp(v[1], "noinherit")) { a.fsx_xflags &= ~FS_XFLAG_PROJINHERIT; return done("take the inheritance off", ioctl(f, FS_IOC_FSSETXATTR, &a)); }
  return 2;
}
