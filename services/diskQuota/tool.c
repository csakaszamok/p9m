// The part of p9m-quota (services/diskQuota) that Node cannot do: project numbers of files, and the limits of a number,
// by the calls of the kernel. It knows nothing of sandboxes: which folders and which numbers, main.ts says.
//
//   state FOLDER...               a line each: its disk, whether limits hold there (on, off), the folder's number
//   taken FOLDER FIRST            the numbers from FIRST on that something on its disk has, or that have a limit
//   use FOLDER ID...              a line each: the number, the bytes and the files it has on its disk
//   limit FOLDER ID:KB:FILES...   what each number may use on its disk; 0: as much as it likes
//   number ID FOLDER...           puts all in the folders under the number, also while something writes there
//   anew ID FOLDER...             the same, and makes links and devices anew: only while nothing uses the folders
//   find FILE FOLDER SUB          FOLDER/<any>/SUB with that FILE in it
//
// No path goes through a link: a sandbox writes in some of these folders. The disk's device is not needed (quotactl_fd,
// Linux 5.14).
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/dqblk_xfs.h>
#include <linux/fs.h>
#include <linux/openat2.h>
#include <linux/quota.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/sysmacros.h>
#include <unistd.h>

// Nobody has folders this deep in each other by accident; each level keeps one open, with its 32 KB
#define DEEPEST 2000
#define NEW ".p9m-quota-new"

static unsigned id;
static int anew;
static long done, had, special, made, gone, failed;

static int stop(const char *what) {
  fprintf(stderr, "%s: %s\n", what, strerror(errno));
  return 1;
}

static int folder(const char *path) {
  struct open_how how = {.flags = O_RDONLY | O_DIRECTORY | O_CLOEXEC, .resolve = RESOLVE_NO_SYMLINKS};
  return syscall(SYS_openat2, AT_FDCWD, path, &how, sizeof how);
}

static long quota(int fd, int cmd, unsigned of, void *to) { return syscall(SYS_quotactl_fd, fd, QCMD(cmd, PRJQUOTA), of, to); }

// A link or a device cannot be opened as itself, so it cannot be given a number, and without it no move of it works
// (EXDEV), nor a new folder where an overlay notes that one was removed (a device 0:0). One that is made in a folder with
// the number has it. What cannot be made anew stays as it was: it takes no room
// (noinline: walk calls itself, and has no room for a path at each level)
__attribute__((noinline)) static int make(int at, const char *name, const struct stat *st) {
  char to[PATH_MAX + 1];
  if (unlinkat(at, NEW, 0) < 0 && errno != ENOENT) return -1;
  if (S_ISLNK(st->st_mode)) {
    ssize_t n = readlinkat(at, name, to, sizeof to);
    if (n < 0 || n == sizeof to) return -1;
    to[n] = 0;
    if (symlinkat(to, at, NEW) < 0) return -1;
  } else if (mknodat(at, NEW, st->st_mode, st->st_rdev) < 0) return -1;
  struct timespec times[2] = {st->st_atim, st->st_mtim};
  if (!fchownat(at, NEW, st->st_uid, st->st_gid, AT_SYMLINK_NOFOLLOW) && (S_ISLNK(st->st_mode) || !fchmodat(at, NEW, st->st_mode & 07777, 0))
      && !utimensat(at, NEW, times, AT_SYMLINK_NOFOLLOW) && !renameat(at, NEW, at, name)) return 0;
  unlinkat(at, NEW, 0);
  return -1;
}

// A folder gets its number, which what is made in it takes over, before it is listed: what was there is in the list,
// what comes later has the number, and nothing moves in from a folder without it (EXDEV).
static void walk(int at, const char *name, dev_t disk, int depth) {
  int p = openat(at, name, O_PATH | O_NOFOLLOW | O_CLOEXEC);
  struct stat st;
  if (p < 0 || fstat(p, &st) < 0) {
    if (errno == ENOENT) gone++; else { failed++; stop(name); }
    if (p >= 0) close(p);
    return;
  }
  // Another disk is mounted here
  if (st.st_dev != disk) { close(p); return; }
  int dir = S_ISDIR(st.st_mode);
  // A link, a socket, a device: they cannot be opened as themselves, and take no space of their own
  if (!dir && !S_ISREG(st.st_mode)) {
    close(p);
    if (anew && !make(at, name, &st)) made++; else special++;
    return;
  }
  char self[64];
  snprintf(self, sizeof self, "/proc/self/fd/%d", p);
  int f = open(self, O_RDONLY | O_CLOEXEC | (dir ? O_DIRECTORY : O_NONBLOCK));
  close(p);
  struct fsxattr a;
  if (f < 0 || ioctl(f, FS_IOC_FSGETXATTR, &a) < 0) { failed++; stop(name); if (f >= 0) close(f); return; }
  unsigned flags = a.fsx_xflags | (dir ? FS_XFLAG_PROJINHERIT : 0);
  if (a.fsx_projid == id && a.fsx_xflags == flags) had++;
  else {
    a.fsx_projid = id;
    a.fsx_xflags = flags;
    if (ioctl(f, FS_IOC_FSSETXATTR, &a) == 0) done++;
    // chattr +i: nobody writes in it
    else if (flags & FS_XFLAG_IMMUTABLE) special++;
    else { failed++; stop(name); }
  }
  // What is deeper stays as it was: only what is made there from now on has the number
  if (dir && depth == DEEPEST) { special++; close(f); return; }
  DIR *d = dir ? fdopendir(f) : NULL;
  if (!d) { if (dir) { failed++; stop(name); } close(f); return; }
  long before = made;
  for (struct dirent *e; errno = 0, (e = readdir(d));) if (strcmp(e->d_name, ".") && strcmp(e->d_name, "..")) walk(dirfd(d), e->d_name, disk, depth + 1);
  if (errno) { failed++; stop(name); }
  // Its own time is of its owner's last change, not of this one
  if (made != before) futimens(dirfd(d), (struct timespec[2]){st.st_atim, st.st_mtim});
  closedir(d);
}

static int state(const char *path) {
  int f = folder(path);
  struct stat st;
  struct fsxattr a = {0};
  // A kernel without openat2 (before 5.6, or gVisor's) has no quotactl_fd (5.14) either
  if (f < 0 && errno == ENOSYS) return puts("0:0 off 0") == EOF;
  if (f < 0 || fstat(f, &st) < 0) return stop(path);
  ioctl(f, FS_IOC_FSGETXATTR, &a);
  // Counting alone is not enough: ext4 can count without holding anyone to a limit
  struct fs_quota_statv q = {.qs_version = FS_QSTATV_VERSION1};
  int on = quota(f, Q_XGETQSTATV, 0, &q) == 0 && (q.qs_flags & FS_QUOTA_PDQ_ENFD);
  printf("%u:%u %s %u\n", major(st.st_dev), minor(st.st_dev), on ? "on" : "off", a.fsx_projid);
  close(f);
  return 0;
}

static int taken(const char *path, unsigned from) {
  int f = folder(path);
  if (f < 0) return stop(path);
  for (;;) {
    struct if_nextdqblk q = {0};
    if (quota(f, Q_GETNEXTQUOTA, from, &q) < 0) return errno == ENOENT || errno == ESRCH ? 0 : stop("the numbers in use");
    printf("%u\n", q.dqb_id);
    if (q.dqb_id == ~0u) return 0;
    from = q.dqb_id + 1;
  }
}

static int use(const char *path, char **v) {
  int f = folder(path);
  if (f < 0) return stop(path);
  for (; *v; v++) {
    struct if_dqblk q = {0};
    // XFS knows no number that has nothing
    if (quota(f, Q_GETQUOTA, strtoul(*v, 0, 10), &q) < 0 && errno != ENOENT && errno != ESRCH) return stop("what a number uses");
    printf("%s %llu %llu\n", *v, (unsigned long long)q.dqb_curspace, (unsigned long long)q.dqb_curinodes);
  }
  return 0;
}

static int limit(const char *path, char **v) {
  int f = folder(path);
  if (f < 0) return stop(path);
  for (; *v; v++) {
    unsigned of;
    unsigned long long kb, files;
    char end;
    if (sscanf(*v, "%u:%llu:%llu%c", &of, &kb, &files, &end) != 3 || !of) { errno = EINVAL; return stop(*v); }
    struct if_dqblk q = {.dqb_bhardlimit = kb, .dqb_ihardlimit = files, .dqb_valid = QIF_LIMITS};
    if (quota(f, Q_SETQUOTA, of, &q) < 0) return stop("a limit");
  }
  return 0;
}

static int number(char **v) {
  // A folder is open for each level below the first
  struct rlimit r;
  if (!getrlimit(RLIMIT_NOFILE, &r)) { r.rlim_cur = r.rlim_max; setrlimit(RLIMIT_NOFILE, &r); }
  for (; *v; v++) {
    int f = folder(*v);
    struct stat st;
    if (f < 0 || fstat(f, &st) < 0) return stop(*v);
    walk(f, ".", st.st_dev, 0);
    close(f);
  }
  printf("numbered %ld, had it %ld, made anew %ld, left as they were %ld, gone meanwhile %ld, failed %ld\n", done, had, made, special, gone, failed);
  return failed != 0;
}

static int find(const char *file, const char *path, const char *sub) {
  int f = folder(path);
  // Not every Docker keeps its containers in each of the places
  if (f < 0) return errno == ENOENT ? 0 : stop(path);
  DIR *d = fdopendir(f);
  char way[4096];
  struct stat st;
  for (struct dirent *e; d && (e = readdir(d));) {
    if (e->d_name[0] == '.' || snprintf(way, sizeof way, "%s/%s/%s", e->d_name, sub, file) >= (int)sizeof way) continue;
    if (!fstatat(f, way, &st, AT_SYMLINK_NOFOLLOW)) printf("%s/%s/%s\n", path, e->d_name, sub);
  }
  return 0;
}

int main(int c, char **v) {
  if (c >= 3 && !strcmp(v[1], "state")) {
    int bad = 0;
    for (char **p = v + 2; *p; p++) bad |= state(*p);
    return bad;
  }
  if (c == 4 && !strcmp(v[1], "taken")) return taken(v[2], strtoul(v[3], 0, 10));
  if (c >= 4 && !strcmp(v[1], "use")) return use(v[2], v + 3);
  if (c >= 4 && !strcmp(v[1], "limit")) return limit(v[2], v + 3);
  anew = c >= 4 && !strcmp(v[1], "anew");
  if (c >= 4 && (anew || !strcmp(v[1], "number")) && (id = strtoul(v[2], 0, 10))) return number(v + 3);
  if (c == 5 && !strcmp(v[1], "find")) return find(v[2], v[3], v[4]);
  fprintf(stderr, "state FOLDER... | taken FOLDER FIRST | use FOLDER ID... | limit FOLDER ID:KB:FILES... | number ID FOLDER... | anew ID FOLDER... | find FILE FOLDER SUB\n");
  return 2;
}
