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
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/sysmacros.h>
#include <unistd.h>

// So many folders are open at once. One further up is opened again on the way back. The depth is still not without an
// end: AppArmor opens nothing whose path is longer than 8 KB, and where there is none the kernel keeps all that is above
// an open folder in memory, about 1 KB for each
#define OPEN 500
// Where links and devices are made anew: beside the folder, where no sandbox writes
#define NEW ".p9m-quota-new"

static unsigned id;
static int anew;
static long done, had, special, made, gone, failed;
static int beside = -1, spare = -1;
static struct level { ino_t ino; long at; DIR *d; } *way;
static size_t deep, room;
static const char *top;

static int stop(const char *what) {
  fprintf(stderr, "%s: %s\n", what, strerror(errno));
  return 1;
}

static void bad(const char *what) {
  if (++failed <= 10) stop(what);
}

// Goes no further. What is below would stay without a number, and all that is written there later too
static void too_deep(void) {
  fprintf(stderr, "%s, too many folders inside each other: %s\n", top, strerror(errno));
  exit(1);
}

static int folder(const char *path) {
  struct open_how how = {.flags = O_RDONLY | O_DIRECTORY | O_CLOEXEC, .resolve = RESOLVE_NO_SYMLINKS};
  return syscall(SYS_openat2, AT_FDCWD, path, &how, sizeof how);
}

static long quota(int fd, int cmd, unsigned of, void *to) { return syscall(SYS_quotactl_fd, fd, QCMD(cmd, PRJQUOTA), of, to); }

// name: for a complaint. In a folder: what is made in it takes the number over
static int put(int f, const char *name, int dir) {
  struct fsxattr a;
  if (ioctl(f, FS_IOC_FSGETXATTR, &a) < 0) { bad(name); return -1; }
  unsigned flags = a.fsx_xflags | (dir ? FS_XFLAG_PROJINHERIT : 0);
  if (a.fsx_projid == id && a.fsx_xflags == flags) { had++; return 0; }
  a.fsx_projid = id;
  a.fsx_xflags = flags;
  if (ioctl(f, FS_IOC_FSSETXATTR, &a) == 0) { done++; return 0; }
  // chattr +i: nobody writes in it
  if (flags & FS_XFLAG_IMMUTABLE) special++; else bad(name);
  return -1;
}

static int spared(void) {
  if (spare >= 0) return 0;
  if (mkdirat(beside, NEW, 0700) < 0 && errno != EEXIST) return -1;
  spare = openat(beside, NEW, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (spare < 0) return -1;
  // Left by a run that was ended
  unlinkat(spare, "new", 0);
  if (!put(spare, NEW, 1)) return 0;
  close(spare);
  return spare = -1;
}

// A link or a device cannot be opened as itself, so it cannot be given a number, and without it no move of it works
// (EXDEV), nor a new folder where an overlay notes that one was removed (a device 0:0). One that is made in a folder with
// the number has it. What cannot be made anew stays as it was: it takes no room
static int make(int at, const char *name, const struct stat *st) {
  char to[PATH_MAX + 1];
  if (spared() < 0) return -1;
  if (S_ISLNK(st->st_mode)) {
    ssize_t n = readlinkat(at, name, to, sizeof to);
    if (n < 0 || n == sizeof to) return -1;
    to[n] = 0;
    if (symlinkat(to, spare, "new") < 0) return -1;
  } else if (mknodat(spare, "new", st->st_mode, st->st_rdev) < 0) return -1;
  struct timespec times[2] = {st->st_atim, st->st_mtim};
  struct stat in;
  if (!fchownat(spare, "new", st->st_uid, st->st_gid, AT_SYMLINK_NOFOLLOW) && (S_ISLNK(st->st_mode) || !fchmodat(spare, "new", st->st_mode & 07777, 0))
      && !utimensat(spare, "new", times, AT_SYMLINK_NOFOLLOW) && !fstat(at, &in) && !renameat(spare, "new", at, name)) {
    // The folder's own time is of its owner's last change, not of this one
    futimens(at, (struct timespec[2]){in.st_atim, in.st_mtim});
    return 0;
  }
  int why = errno;
  unlinkat(spare, "new", 0);
  errno = why;
  return -1;
}

// What is in a folder. No link is followed. Another folder comes back open; else -1
static int entry(int at, const char *name, dev_t disk) {
  int p = openat(at, name, O_PATH | O_NOFOLLOW | O_CLOEXEC);
  struct stat st;
  if (p < 0 || fstat(p, &st) < 0) {
    if (errno == ENOENT) gone++; else bad(name);
    if (p >= 0) close(p);
    return -1;
  }
  // Another disk is mounted here
  if (st.st_dev != disk) { close(p); return -1; }
  int dir = S_ISDIR(st.st_mode);
  // A link, a socket, a device: they cannot be opened as themselves, and take no space of their own
  if (!dir && !S_ISREG(st.st_mode)) {
    close(p);
    if (!anew) special++;
    else if (!make(at, name, &st)) made++;
    else if (errno == ENOSPC || errno == EDQUOT || errno == EIO || errno == ENOMEM) bad(name);
    else special++;
    return -1;
  }
  char self[64];
  snprintf(self, sizeof self, "/proc/self/fd/%d", p);
  int f = open(self, O_RDONLY | O_CLOEXEC | (dir ? O_DIRECTORY : O_NONBLOCK));
  if (f < 0 && errno == ENAMETOOLONG) too_deep();
  if (f < 0) bad(name);
  close(p);
  if (dir || f < 0) return f;
  put(f, name, 0);
  close(f);
  return -1;
}

// While something writes there a folder gets its number before it is listed: what was there is in the list, what comes
// later has the number, and nothing moves in from a folder without it (EXDEV). Else after all that is in it: if this is
// ended halfway, everything can still be moved within its own folder. The number of a list that was lost goes first
static void down(int f, const char *name) {
  struct stat st;
  struct fsxattr a;
  if (!anew) put(f, name, 1);
  else if (!ioctl(f, FS_IOC_FSGETXATTR, &a) && a.fsx_projid != id && (a.fsx_xflags & FS_XFLAG_PROJINHERIT)) {
    a.fsx_xflags &= ~FS_XFLAG_PROJINHERIT;
    ioctl(f, FS_IOC_FSSETXATTR, &a);
  }
  if (deep == room) {
    room = room ? room * 2 : 1024;
    way = realloc(way, room * sizeof *way);
    if (!way) too_deep();
  }
  DIR *d = fstat(f, &st) < 0 ? NULL : fdopendir(f);
  if (!d) { bad(name); close(f); return; }
  way[deep++] = (struct level){st.st_ino, 0, d};
  if (deep > OPEN && way[deep - 1 - OPEN].d) { closedir(way[deep - 1 - OPEN].d); way[deep - 1 - OPEN].d = NULL; }
}

static void up(void) {
  DIR *d = way[--deep].d;
  if (anew) put(dirfd(d), "a folder", 1);
  struct level *to = deep ? &way[deep - 1] : NULL;
  if (to && !to->d) {
    int p = openat(dirfd(d), "..", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    struct stat st;
    if (p >= 0 && !fstat(p, &st)) {
      // Else this one was moved out of the folder it was found in
      if (st.st_ino == to->ino) to->d = fdopendir(p); else errno = ESTALE;
    }
    if (to->d) seekdir(to->d, to->at);
    else { bad("the way back up"); if (p >= 0) close(p); deep = 0; }
  }
  closedir(d);
}

static void walk(int first, const char *path, dev_t disk) {
  top = path;
  down(first, path);
  while (deep) {
    struct level *l = &way[deep - 1];
    errno = 0;
    struct dirent *e = readdir(l->d);
    if (!e) {
      if (errno) bad("a folder's list");
      up();
      continue;
    }
    if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue;
    int f = entry(dirfd(l->d), e->d_name, disk);
    if (f < 0) continue;
    l->at = telldir(l->d);
    down(f, e->d_name);
  }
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
  for (; *v; v++) {
    int f = folder(*v);
    struct stat st;
    if (f < 0 || fstat(f, &st) < 0) return stop(*v);
    if (anew) {
      char *up = strdup(*v), *end = up ? strrchr(up, '/') : NULL;
      if (!end || end == up) { errno = EINVAL; return stop(*v); }
      *end = 0;
      if ((beside = folder(up)) < 0) return stop(up);
      free(up);
    }
    walk(f, *v, st.st_dev);
    if (spare >= 0) { close(spare); spare = -1; unlinkat(beside, NEW, AT_REMOVEDIR); }
    if (beside >= 0) { close(beside); beside = -1; }
  }
  printf("numbered %ld, had it %ld, made anew %ld, left as they were %ld, gone meanwhile %ld, failed %ld\n", done, had, made, special, gone, failed);
  // anew came to its end all the same: who asked reads how many failed
  return !anew && failed;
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
  // Where the memory of the service is not enough, the kernel ends this and not the service: the other sandboxes need it
  int f = open("/proc/self/oom_score_adj", O_WRONLY | O_CLOEXEC);
  if (f >= 0) { if (write(f, "1000", 4) < 0) stop("oom_score_adj"); close(f); }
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
