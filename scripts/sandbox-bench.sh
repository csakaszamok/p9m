#!/usr/bin/env bash
# How fast is a sandbox inside? CPU, memory, network and disk, measured with the same programs and the same CPU and memory
# limits in plain Docker on this host, in a sandbox's own Docker, and (a part of it) in the sandbox itself; with --native
# also on the machine itself, without any container.
# One file, on its own. Run as root on the Docker host, with one new, empty sandbox for each runtime to be measured:
#
#   sudo bash sandbox-bench.sh --sandbox p9m-abc123                        3 rounds, about 15 min in all
#   sudo bash sandbox-bench.sh --sandbox p9m-abc123 --sandbox p9m-def456   two runtimes beside each other, about 20 min
#   sudo bash sandbox-bench.sh --help                                      every option
#
# docs/sandbox-speed.md says how to make that sandbox and how to read the tables.
# It refuses a sandbox that has containers or volumes of its own: never measure in one that holds somebody's data.
# It removes only what it made, also after Ctrl-C or a failure: its containers, volumes, network and images, on the host
# and in the sandboxes. It never prunes, restarts nothing and changes no setting. The sandboxes stay: delete them after.
set -uo pipefail
export LC_ALL=C MSYS_NO_PATHCONV=1

LABEL=p9mbench.run
# Fixed, so that numbers from two hosts can be compared; the programs' versions are in the output
BASE=ghcr.io/csakaszamok/alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f
PG=postgres:16.16-alpine@sha256:e7642ac3e515e24afb33f63eb6a21f3326e4c0ae6110129f5ef206ee48502c93
TOOLS='fio iperf3 nginx wrk curl jq'
SECTIONS='idle cpu ram sys lan out in disk db shell'
# Plain Docker's network, with an address of the host in it, where the server beside the sandboxes listens: on
# no other address of the host. From the range set aside for measurements (RFC 2544), which nobody's network has, and not
# docker0's address: a sandbox's own Docker has the same one
PEER_NET=198.18.77.0/28 PEER=198.18.77.1
PEER_WEB=18090 PEER_IPERF=15201

usage() {
  cat <<EOF
Usage: sudo bash sandbox-bench.sh --sandbox NAME [--sandbox NAME ...] [options]
Measures CPU, memory, network and disk inside a sandbox, beside plain Docker on this host.

  --sandbox NAME   a new, empty, running sandbox (template: empty; idle timeout: 3h, so it does not fall asleep meanwhile)
  --native         also on this machine itself, without Docker (the same programs, straight on its kernel and disk)
  --rounds N       rounds, 1 to 20 (default: 3); the order of plain Docker and the sandboxes changes in each
  --seconds N      how long one measurement lasts, 1 to 30 (default: 3)
  --file MB        the file of the disk measurements, 64 to 4096 (default: 512)
  --only LIST      only these, by commas: ${SECTIONS// /, }
  --out FILE       every single number to this file as well, tab-separated
  --dry-run        say what it would do, and stop
  -h, --help       this text

What goes out of the sandbox (out) is measured to a server on this host, which the outgoing firewall refuses until an admin
allows it: on the sandbox's Outgoing tab, + Add, $PEER with port $PEER_WEB, and once more with port $PEER_IPERF.
Without that, "out" is left out.
EOF
}

say() { printf '%s\n' "$*" >&2; }
die() { printf 'sandbox-bench: %s\n' "$*" >&2; exit 1; }
bad_usage() { printf 'sandbox-bench: %s (see --help)\n' "$*" >&2; exit 2; }
note() { say "  note: $*"; NOTES+=("$*"); }
whole() { [[ "$2" =~ ^[1-9][0-9]{0,4}$ ]] && [ "$2" -ge "$3" ] && [ "$2" -le "$4" ] || bad_usage "$1 is a whole number from $3 to $4"; }

# Should the host run out of memory all the same, its containers go first, not somebody's sandbox
FIRST=(--oom-score-adj 1000)
# No command may take longer (seconds)
LIMIT=300
NOTES=() SANDBOXES=() READY=() ID='' TMP='' SLICE='' PULLED=() OUT='' ROUNDS=3 SECS=3 FILE_MB=512 ONLY='' DRY=false NATIVE=() NATIVE_SLICE='' ROOT='' PGROOT='' PGSTEP=''
declare -A VIA RUNTIME APP WEB REACHES DATA VM

# --- What runs inside the containers ----------------------------------------------------------------------------------

write_sources() {
  mkdir "$TMP/src"
  cat >"$TMP/src/bench.c" <<'EOF'
/* Small measurements, one per call; each prints numbers only. Static, so the same file runs in any container. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define PAGE 4096
#define LINE 64

static volatile uint32_t sink;

static double now(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return (double)t.tv_sec + (double)t.tv_nsec / 1e9;
}

static void die(const char *what) {
  fprintf(stderr, "bench: %s: %s\n", what, strerror(errno));
  exit(1);
}

static long number(const char *s) {
  char *end;
  long v = strtol(s, &end, 10);
  if (*end || v < 1) { fprintf(stderr, "bench: not a number: %s\n", s); exit(2); }
  return v;
}

static char *memory(size_t size) {
  char *m = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  if (m == MAP_FAILED) die("mmap");
  return m;
}

/* SHA-256 in plain C: only the processor counts, no system call and hardly any memory */
static const uint32_t K[64] = {
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2};
static const uint32_t H[8] = {0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19};

#define ROR(x, n) (((x) >> (n)) | ((x) << (32 - (n))))

static void sha_block(uint32_t h[8], const unsigned char *p) {
  uint32_t w[64], s[8];
  for (int i = 0; i < 16; i++)
    w[i] = (uint32_t)p[4 * i] << 24 | (uint32_t)p[4 * i + 1] << 16 | (uint32_t)p[4 * i + 2] << 8 | p[4 * i + 3];
  for (int i = 16; i < 64; i++) {
    uint32_t a = w[i - 15], b = w[i - 2];
    w[i] = w[i - 16] + (ROR(a, 7) ^ ROR(a, 18) ^ (a >> 3)) + w[i - 7] + (ROR(b, 17) ^ ROR(b, 19) ^ (b >> 10));
  }
  memcpy(s, h, sizeof s);
  for (int i = 0; i < 64; i++) {
    uint32_t t1 = s[7] + (ROR(s[4], 6) ^ ROR(s[4], 11) ^ ROR(s[4], 25)) + ((s[4] & s[5]) ^ (~s[4] & s[6])) + K[i] + w[i];
    uint32_t t2 = (ROR(s[0], 2) ^ ROR(s[0], 13) ^ ROR(s[0], 22)) + ((s[0] & s[1]) ^ (s[0] & s[2]) ^ (s[1] & s[2]));
    s[7] = s[6]; s[6] = s[5]; s[5] = s[4]; s[4] = s[3] + t1;
    s[3] = s[2]; s[2] = s[1]; s[1] = s[0]; s[0] = t1 + t2;
  }
  for (int i = 0; i < 8; i++) h[i] += s[i];
}

/* The hash of "abc" is known: a wrong program measures nothing */
static void sha_check(void) {
  unsigned char b[64] = {'a', 'b', 'c', 0x80};
  uint32_t h[8];
  b[63] = 24;
  memcpy(h, H, sizeof h);
  sha_block(h, b);
  if (h[0] != 0xba7816bf || h[7] != 0xf20015ad) { fprintf(stderr, "bench: SHA-256 is wrong\n"); exit(1); }
}

struct job { pthread_t thread; pthread_barrier_t *start; double seconds, rate; size_t size; };

static void *cpu_job(void *arg) {
  struct job *j = arg;
  unsigned char block[16384];
  uint32_t h[8];
  double from, t, bytes = 0;
  memset(block, 0x5a, sizeof block);
  memcpy(h, H, sizeof h);
  pthread_barrier_wait(j->start);
  from = now();
  do {
    for (int i = 0; i < 64; i++)
      for (size_t o = 0; o < sizeof block; o += 64) sha_block(h, block + o);
    bytes += 64.0 * sizeof block;
    t = now();
  } while (t - from < j->seconds);
  j->rate = bytes / 1e6 / (t - from);
  sink = h[0];
  return NULL;
}

static void *copy_job(void *arg) {
  struct job *j = arg;
  char *a = memory(j->size), *b = memory(j->size);
  double from, t, bytes = 0;
  memset(a, 1, j->size);
  memset(b, 2, j->size);
  pthread_barrier_wait(j->start);
  from = now();
  do {
    memcpy(b, a, j->size);
    sink = (uint32_t)b[j->size - 1];
    bytes += (double)j->size;
    t = now();
  } while (t - from < j->seconds);
  j->rate = bytes / 1e6 / (t - from);
  return NULL;
}

/* MB a second of all threads together */
static void threads(void *(*work)(void *), long count, double seconds, size_t size) {
  struct job jobs[64];
  pthread_barrier_t start;
  double sum = 0;
  if (count > 64) count = 64;
  pthread_barrier_init(&start, NULL, (unsigned)count);
  for (long i = 0; i < count; i++) {
    jobs[i].start = &start; jobs[i].seconds = seconds; jobs[i].size = size;
    if (pthread_create(&jobs[i].thread, NULL, work, &jobs[i])) die("pthread_create");
  }
  for (long i = 0; i < count; i++) { pthread_join(jobs[i].thread, NULL); sum += jobs[i].rate; }
  printf("%.1f\n", sum);
}

/* One read after the other, each at a place only the one before tells: ns for one */
static void chase(double seconds, size_t size) {
  size_t n = size / LINE;
  char *m = memory(size);
  uint32_t *next = malloc(n * sizeof *next), at = 0;
  uint64_t r = 88172645463325252ULL;
  double from, t, steps = 0;
  if (!next) die("malloc");
  for (size_t i = 0; i < n; i++) next[i] = (uint32_t)i;
  for (size_t i = n - 1; i > 0; i--) { /* Sattolo: one round through all of them */
    size_t k;
    uint32_t x;
    r ^= r << 13; r ^= r >> 7; r ^= r << 17;
    k = (size_t)(r % i);
    x = next[i]; next[i] = next[k]; next[k] = x;
  }
  for (size_t i = 0; i < n; i++) *(uint32_t *)(m + i * LINE) = next[i];
  free(next);
  from = now();
  do {
    for (int i = 0; i < 1 << 18; i++) at = *(volatile uint32_t *)(m + (size_t)at * LINE);
    steps += 1 << 18;
    t = now();
  } while (t - from < seconds);
  sink = at;
  printf("%.1f\n", (t - from) * 1e9 / steps);
}

/* The cheapest system call: ns */
static void call(double seconds) {
  double from = now(), t, n = 0;
  do {
    for (int i = 0; i < 1000; i++) syscall(SYS_getppid);
    n += 1000;
    t = now();
  } while (t - from < seconds);
  printf("%.1f\n", (t - from) * 1e9 / n);
}

/* A byte to another process and back: us */
static void ping(double seconds) {
  int there[2], back[2];
  char c = 'x';
  double from, t, n = 0;
  pid_t child;
  if (pipe(there) || pipe(back)) die("pipe");
  if ((child = fork()) < 0) die("fork");
  if (!child) {
    close(there[1]); close(back[0]);
    while (read(there[0], &c, 1) == 1 && write(back[1], &c, 1) == 1) { }
    _exit(0);
  }
  close(there[0]); close(back[1]);
  from = now();
  do {
    for (int i = 0; i < 100; i++)
      if (write(there[1], &c, 1) != 1 || read(back[0], &c, 1) != 1) die("pipe");
    n += 100;
    t = now();
  } while (t - from < seconds);
  close(there[1]);
  waitpid(child, NULL, 0);
  printf("%.2f\n", (t - from) * 1e6 / n);
}

/* A process started and ended; with a program, that program started in it: us */
static void start(double seconds, char *program) {
  double from = now(), t, n = 0;
  do {
    int status;
    pid_t child = fork();
    if (child < 0) die("fork");
    if (!child) {
      if (program) execl(program, program, "nothing", (char *)NULL);
      _exit(program ? 1 : 0);
    }
    if (waitpid(child, &status, 0) < 0 || status) die("the process it started");
    n++;
    t = now();
  } while (t - from < seconds);
  printf("%.1f\n", (t - from) * 1e6 / n);
}

/* New memory touched for the first time: ns a page */
static void fault(double seconds, size_t size) {
  double from = now(), t, n = 0;
  do {
    char *m = memory(size);
    for (size_t i = 0; i < size; i += PAGE) m[i] = 1;
    munmap(m, size);
    n += (double)(size / PAGE);
    t = now();
  } while (t - from < seconds);
  printf("%.1f\n", (t - from) * 1e9 / n);
}

/* Many small files, 100 in a folder: made, looked at, read, removed; files a second for each of the four */
static void files(const char *dir, long count, long size) {
  char path[PAGE], *data = malloc((size_t)size);
  double at[5];
  struct stat st;
  if (!data) die("malloc");
  memset(data, 'x', (size_t)size);
  if (mkdir(dir, 0755)) die(dir);
  at[0] = now();
  for (long i = 0; i < count; i++) {
    int fd;
    if (i % 100 == 0) {
      snprintf(path, sizeof path, "%s/%ld", dir, i / 100);
      if (mkdir(path, 0755)) die(path);
    }
    snprintf(path, sizeof path, "%s/%ld/%ld", dir, i / 100, i);
    if ((fd = open(path, O_CREAT | O_EXCL | O_WRONLY, 0644)) < 0 || write(fd, data, (size_t)size) != size || close(fd)) die(path);
  }
  at[1] = now();
  for (long i = 0; i < count; i++) {
    snprintf(path, sizeof path, "%s/%ld/%ld", dir, i / 100, i);
    if (stat(path, &st) || st.st_size != size) die(path);
  }
  at[2] = now();
  for (long i = 0; i < count; i++) {
    int fd;
    snprintf(path, sizeof path, "%s/%ld/%ld", dir, i / 100, i);
    if ((fd = open(path, O_RDONLY)) < 0 || read(fd, data, (size_t)size) != size || close(fd)) die(path);
  }
  at[3] = now();
  for (long i = 0; i < count; i++) {
    snprintf(path, sizeof path, "%s/%ld/%ld", dir, i / 100, i);
    if (unlink(path)) die(path);
    if (i % 100 == 99 || i == count - 1) {
      snprintf(path, sizeof path, "%s/%ld", dir, i / 100);
      if (rmdir(path)) die(path);
    }
  }
  at[4] = now();
  if (rmdir(dir)) die(dir);
  for (int i = 0; i < 4; i++) printf("%.0f%c", (double)count / (at[i + 1] - at[i]), i < 3 ? ' ' : '\n');
}

/* This file out of the page cache of the kernel it is asked, and how much of it is still there: MB */
static void evict(const char *path) {
  int fd = open(path, O_RDONLY);
  struct stat st;
  size_t pages, there = 0;
  unsigned char *seen;
  void *m;
  if (fd < 0 || fstat(fd, &st) || !st.st_size) die(path);
  fdatasync(fd);
  if ((errno = posix_fadvise(fd, 0, 0, POSIX_FADV_DONTNEED))) die("posix_fadvise");
  pages = ((size_t)st.st_size + PAGE - 1) / PAGE;
  m = mmap(NULL, (size_t)st.st_size, PROT_READ, MAP_SHARED, fd, 0);
  seen = malloc(pages);
  if (m == MAP_FAILED || !seen || mincore(m, (size_t)st.st_size, seen)) die("mincore");
  for (size_t i = 0; i < pages; i++) there += seen[i] & 1;
  printf("%.0f\n", (double)there * PAGE / 1048576);
}

int main(int argc, char **argv) {
  const char *what = argc > 1 ? argv[1] : "";
#define IS(name, count) (!strcmp(what, name) && argc == (count) + 2)
  if (!strcmp(what, "nothing")) return 0;
  if (IS("cpu", 2)) { sha_check(); threads(cpu_job, number(argv[2]), (double)number(argv[3]), 0); }
  else if (IS("copy", 3)) threads(copy_job, number(argv[2]), (double)number(argv[3]), (size_t)number(argv[4]) << 20);
  else if (IS("chase", 2)) chase((double)number(argv[2]), (size_t)number(argv[3]) << 20);
  else if (IS("call", 1)) call((double)number(argv[2]));
  else if (IS("ping", 1)) ping((double)number(argv[2]));
  else if (IS("fork", 1)) start((double)number(argv[2]), NULL);
  else if (IS("exec", 1)) start((double)number(argv[2]), argv[0]);
  else if (IS("fault", 2)) fault((double)number(argv[2]), (size_t)number(argv[3]) << 20);
  else if (IS("files", 3)) files(argv[2], number(argv[3]), number(argv[4]));
  else if (IS("evict", 1)) evict(argv[2]);
  else { fprintf(stderr, "bench: unknown measurement\n"); return 2; }
  return 0;
}
EOF

  # Prints "<name> <number>" lines; what has no number says so on stderr. busybox sh
  cat >"$TMP/src/inside.sh" <<'EOF'
#!/bin/sh
B=${B:-/opt/p9mbench/bench} S=${S:-3} THREADS=${THREADS:-2} MB=${MB:-512}
# Two arrays for each thread, 1 GB together at most
COPY=$((512 / THREADS)); [ "$COPY" -le 256 ] || COPY=256
out() { case $2 in '' | null | *[!0-9.]*) echo "no number for $1: $2" >&2 ;; *) echo "$1 $2" ;; esac; }

# http NAME CONNECTIONS URL [HOST]: the time of an answer (us) and the answers a second, over connections that stay open
http() {
  wrk -t1 -c"$2" -d"${S}s" --latency ${4:+-H "Host: $4"} "$3" >/tmp/wrk 2>&1
  awk -v n="$1" '
    function us(v) { return v ~ /us$/ ? v + 0 : v ~ /ms$/ ? v * 1000 : v * 1000000 }
    $1 == "50%" { a = us($2) } $1 == "99%" { b = us($2) } $1 == "Requests/sec:" { r = $2 + 0 }
    /Non-2xx|Socket errors/ { bad = $0 }
    END {
      if (bad != "" || r == 0) { print "no number for " n ": " bad > "/dev/stderr"; exit }
      printf "%s_p50 %.1f\n%s_p99 %.1f\n%s_rps %.0f\n", n, a, n, b, n, r
    }' /tmp/wrk
}
# download NAME URL [HOST]: MB a second of one connection
download() {
  wrk -t1 -c1 -d"${S}s" --timeout 60s ${3:+-H "Host: $3"} "$2" >/tmp/wrk 2>&1
  out "$1" "$(awk '$1 == "Transfer/sec:" { u = $2 ~ /GB$/ ? 1073.741824 : $2 ~ /MB$/ ? 1.048576 : $2 ~ /KB$/ ? 0.001024 : 0.000001; printf "%.1f", $2 * u }
    /Non-2xx/ { exit }' /tmp/wrk)"
}
# fresh NAME URL: a new connection for each request, ms (the one in the middle of 100)
fresh() {
  out "$1" "$(timeout 30 curl -s -m 5 --connect-timeout 2 -o /dev/null -w '%{time_total} %{http_code}\n' -H 'Connection: close' "$2?[1-100]" |
    awk '$2 == 200 { print $1 * 1000 }' | sort -n | awk '{ v[NR] = $1 } END { if (NR > 90) printf "%.2f", v[int((NR + 1) / 2)] }')"
}
# stream NAME HOST PORT [-R]: Mbit a second of one TCP stream; -R: towards here
stream() {
  # shellcheck disable=SC2086  # none, or one option
  out "$1" "$(iperf3 -J -c "$2" -p "$3" -t "$S" -O 1 ${4:-} 2>/dev/null | jq -r '.end.sum_received.bits_per_second // empty | . / 1e6 | floor')"
}
# disk NAME WHAT OPTIONS...: one number of fio's
disk() {
  n=$1 what=$2; shift 2
  fio --name=bench --filename="$DIR/bench.dat" --ioengine=psync --thread --fallocate=none --output-format=json \
    --output=/tmp/fio.json "$@" >/dev/null 2>&1
  out "$n" "$(jq -r ".jobs[0] | $what | . * 100 | floor / 100" /tmp/fio.json 2>/dev/null)"
}

case $1 in
  cpu)
    out cpu_1 "$($B cpu 1 "$S")"
    out cpu_all "$($B cpu "$THREADS" "$S")" ;;
  ram)
    out copy_1 "$($B copy 1 "$S" "$COPY")"
    out copy_all "$($B copy "$THREADS" "$S" "$COPY")"
    out chase "$($B chase "$S" 256)" ;;
  sys)
    out call "$($B call "$S")"
    out ping "$($B ping "$S")"
    out fork "$($B fork "$S")"
    out exec "$($B exec "$S")"
    out fault "$($B fault "$S" 64)" ;;
  lan)
    stream lan_mbit benchsrv 5201
    http lan 1 http://benchsrv:8090/ ;;
  out) # NAME ADDRESS WEB_PORT IPERF_PORT
    stream "$2_up" "$3" "$5"
    stream "$2_down" "$3" "$5" -R
    http "$2" 1 "http://$3:$4/"
    fresh "$2_new" "http://$3:$4/" ;;
  web) # NAME URL [HOST]
    download "$2_mb" "$3big" "${4:-}"
    http "$2" 1 "$3" "${4:-}"
    http "$2_16" 16 "$3" "${4:-}" ;;
  # The disk: DIR and the first part of the names. The cache is emptied from outside between write and cold
  write)
    DIR=$2; rm -f "$DIR/bench.dat"
    disk "$3_write" '.write.bw_bytes / 1e6' --rw=write --bs=1M --size="${MB}M" --end_fsync=1 ;;
  cold)
    DIR=$2
    disk "$3_cold" '.read.bw_bytes / 1e6' --rw=read --bs=1M --size="${MB}M" --invalidate=0 ;;
  warm)
    DIR=$2; cat "$DIR/bench.dat" >/dev/null
    disk "$3_warm" '.read.bw_bytes / 1e6' --rw=read --bs=1M --size="${MB}M" --invalidate=0 --time_based --runtime="$S"
    disk "$3_rand" '.read.iops' --rw=randread --bs=4k --size="${MB}M" --invalidate=0 --time_based --runtime="$S"
    disk "$3_sync" '.write.iops' --rw=randwrite --bs=4k --size=64M --invalidate=0 --fdatasync=1 --time_based --runtime="$S"
    rm -f "$DIR/bench.dat" ;;
  files) # FOLDER NAME: the folder is made and removed
    rm -rf "$2"
    # shellcheck disable=SC2046  # four numbers
    set -- "$3" $($B files "$2" 3000 4096)
    out "$1_create" "${2:-}"; out "$1_stat" "${3:-}"; out "$1_read" "${4:-}"; out "$1_delete" "${5:-}" ;;
  serve) # nginx and iperf3, on ADDR only when it is set
    head -c 268435456 /dev/urandom >/www/big
    cat >/tmp/nginx.conf <<CONF
worker_processes 2; daemon off; pid /tmp/nginx.pid; error_log stderr;
events { worker_connections 1024; }
http {
  access_log off; sendfile on; tcp_nopush on; keepalive_requests 100000000;
  server { listen ${ADDR:+$ADDR:}${WEB:-8090}; root /www; location = / { return 200 "ok"; } }
}
CONF
    # shellcheck disable=SC2086  # none, or two words
    while :; do iperf3 -s ${ADDR:+-B $ADDR} -p "${IPERF:-5201}"; sleep 1; done >/dev/null 2>&1 &
    exec nginx -c /tmp/nginx.conf ;;
  versions)
    apk list -I fio iperf3 nginx wrk 2>/dev/null | cut -d' ' -f1 | paste -sd ' ' - ;;
  *) echo "unknown: $1" >&2; exit 2 ;;
esac
exit 0
EOF
}

# --- Clean-up ---------------------------------------------------------------------------------------------------------

# in_ SANDBOX CMD...: a command in the sandbox (in a VM's guest, as Purgatorium itself does); feed_: with what is piped in
# shellcheck disable=SC2086  # VIA is none, or a word
in_() { local s=$1; shift; timeout "$LIMIT" docker exec "$s" ${VIA[$s]:+${VIA[$s]} --} "$@" </dev/null; }
# shellcheck disable=SC2086
feed_() { local s=$1; shift; timeout "$LIMIT" docker exec -i "$s" ${VIA[$s]:+${VIA[$s]} -i --} "$@"; }

# shellcheck disable=SC2329  # called by the trap
cleanup() {
  local code=$? s x
  # PIPE too: with "2>&1 | tee log" Ctrl-C ends tee as well, and the first word written here would end the clean-up
  trap '' INT TERM HUP PIPE
  LIMIT=90
  if [ -n "$ID" ]; then
    say "Removing what it made ..."
    for s in ${READY[@]+"${READY[@]}"}; do
      # The sandbox was empty before: these are this script's, by their names
      in_ "$s" docker rm -f -v benchmain benchnet benchsrv benchpg >/dev/null 2>&1
      in_ "$s" docker volume rm benchvol benchpgdata >/dev/null 2>&1
      in_ "$s" docker network rm bench >/dev/null 2>&1
      in_ "$s" docker rmi "p9mbench:$ID" "p9mbench-pg:$ID" >/dev/null 2>&1
      in_ "$s" rm -rf "/srv/p9mbench-$ID" >/dev/null 2>&1
      # An error counts as well: a Docker that does not answer removed nothing
      x=$(in_ "$s" docker ps -aq 2>&1; in_ "$s" docker volume ls -q 2>&1)
      [ -z "$x" ] || say "Something is left in the sandbox $s: delete that sandbox"
    done
    # Before the volumes, whose files these run from
    [ -z "$NATIVE_SLICE" ] || systemctl stop "p9mbench-$ID-srv.service" "p9mbench-$ID-pg.service" >/dev/null 2>&1
    for x in $(docker ps -aq --filter "label=$LABEL=$ID" </dev/null 2>/dev/null); do docker rm -f -v "$x" </dev/null >/dev/null 2>&1; done
    for x in $(docker volume ls -q --filter "label=$LABEL=$ID" </dev/null 2>/dev/null); do docker volume rm "$x" </dev/null >/dev/null 2>&1; done
    for x in $(docker network ls -q --filter "label=$LABEL=$ID" </dev/null 2>/dev/null); do docker network rm "$x" </dev/null >/dev/null 2>&1; done
    docker rmi "p9mbench:$ID" "p9mbench-pg:$ID" </dev/null >/dev/null 2>&1
    for x in ${PULLED[@]+"${PULLED[@]}"}; do docker rmi "$x" </dev/null >/dev/null 2>&1; done
    for x in $SLICE $NATIVE_SLICE; do systemctl stop "$x" >/dev/null 2>&1; systemctl revert "$x" >/dev/null 2>&1; done
    x=$(docker ps -aq --filter "label=$LABEL=$ID" </dev/null 2>/dev/null; docker volume ls -q --filter "label=$LABEL=$ID" </dev/null 2>/dev/null)
    [ -z "$x" ] || say "Something is left on this host: docker ps -a --filter label=$LABEL=$ID"
  fi
  [ -z "$TMP" ] || rm -rf "$TMP"
  exit "$code"
}

# --- The two sides ----------------------------------------------------------------------------------------------------

# nat OPTION... -- CMD...: a program on the machine itself, straight on its kernel, network and disk: no container, only the
# measuring image's files as its root folder (so the very same programs) and the sandbox's limits
nat() {
  timeout "$LIMIT" systemd-run --quiet --collect "--slice=$NATIVE_SLICE" -p MountAPIVFS=yes -p OOMScoreAdjust=1000 \
    -E PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin -E LANG=en_US.utf8 "$@" </dev/null
}
nat_run() { nat --wait --pipe -p "RuntimeMaxSec=$LIMIT" -p "RootDirectory=$ROOT" "$@"; }
# As the user postgres of its image (systemd's User= takes only this machine's own users)
nat_pg() { nat --wait --pipe -p "RuntimeMaxSec=$LIMIT" -p "RootDirectory=$PGROOT" /bin/sh /run.sh "$PGSTEP" postgres "$@"; }
# root_of CONTAINER NAME: its files in a new volume, so on the same disk as Docker's own; prints the folder
root_of() {
  local d
  docker volume create --label "$LABEL=$ID" "p9mbench-$ID-$2" </dev/null >/dev/null || return 1
  d=$(docker volume inspect -f '{{.Mountpoint}}' "p9mbench-$ID-$2" </dev/null) && [ -d "$d" ] || return 1
  docker export "$1" </dev/null | tar -xpf - -C "$d" || return 1
  printf '#!/bin/sh\nexec "$@"\n' >"$d/run.sh"
  echo "$d"
}
setup_native() {
  local x
  say "Preparing the machine itself ..."
  ROOT=$(root_of "p9mbench-$ID-build" root) || die "could not unpack the programs"
  mkdir -p "$ROOT/vol" "$ROOT/www"
  echo '127.0.0.1 localhost benchsrv' >"$ROOT/etc/hosts"
  nat "--unit=p9mbench-$ID-srv" -p "RootDirectory=$ROOT" -p TemporaryFileSystem=/www:size=300m -E ADDR=127.0.0.1 \
    /bin/sh /opt/p9mbench/inside.sh serve || die "could not start the server on the machine itself"
  x=$(cat "/sys/fs/cgroup/$NATIVE_SLICE/cpu.max" 2>/dev/null)
  [ "$x" = "$((NANO / 10000)) 100000" ] && [ "$(cat "/sys/fs/cgroup/$NATIVE_SLICE/memory.max")" = "$MEMORY" ] ||
    die "the machine itself did not get the sandbox's limits (cpu.max is ${x:-not there})"
  REACHES[native]=yes
  for _ in $(seq 60); do nat_run /bin/sh /run.sh curl -s -m 2 http://benchsrv:8090/ 2>/dev/null | grep -q ok && break; sleep 1; done
  wanted db || return 0
  docker create --name "p9mbench-$ID-pgroot" --label "$LABEL=$ID" "p9mbench-pg:$ID" </dev/null >/dev/null &&
    PGROOT=$(root_of "p9mbench-$ID-pgroot" pgroot) && mkdir "$PGROOT/data" && chown 70:70 "$PGROOT/data" && chmod 700 "$PGROOT/data" ||
    die "could not unpack Postgres"
  PGSTEP=gosu; [ -x "$PGROOT/usr/local/bin/gosu" ] || PGSTEP=su-exec
  nat_pg initdb -D /data -U postgres --auth=trust >"$TMP/initdb" 2>&1 || die "could not make a database on the machine itself: $(tail -n 3 "$TMP/initdb")"
  nat "--unit=p9mbench-$ID-pg" -p "RootDirectory=$PGROOT" \
    /bin/sh /run.sh "$PGSTEP" postgres postgres -D /data -c listen_addresses= -c unix_socket_directories=/tmp || die "could not start Postgres on the machine itself"
  for _ in $(seq 60); do nat_pg pg_isready -q -h /tmp && break; sleep 1; done
  nat_pg pgbench -h /tmp -U postgres -i -s 10 -q postgres >/dev/null 2>>"$TMP/errors" ||
    note "${RUNTIME[native]}: Postgres could not be filled: $(tail -n 1 "$TMP/errors" | cut -c1-200)"
}

# dock TARGET ARGS...: docker there: this host's (plain), or the sandbox's own
dock() { local t=$1; shift; if [ "$t" = plain ]; then timeout "$LIMIT" docker "$@" </dev/null; else in_ "$t" docker "$@"; fi; }
# called TARGET WHAT: the name of a container or volume there. In the sandbox a plain name, since the app's address has it
called() { if [ "$1" = plain ]; then echo "p9mbench-$ID-$2"; else echo "bench$2"; fi; }

# measure TARGET ROUND NAME CMD...: runs CMD, keeps its "<name> <number>" lines; NAME is only for a complaint
measure() {
  local t=$1 round=$2 name=$3 n v got=0; shift 3
  while read -r n v; do
    [[ $v =~ ^[0-9.]+$ ]] || continue
    printf '%s\t%s\t%s\t%s\n' "$t" "$round" "$n" "$v" >>"$TMP/samples"; got=1
  done < <("$@" 2>>"$TMP/errors")
  [ "$got" = 1 ] || note "round $round, ${RUNTIME[${t%/shell}]}: nothing measured for $name: $(tail -n 1 "$TMP/errors" | cut -c1-200)"
}

wanted() { [[ -z $ONLY || ,$ONLY, == *,$1,* ]]; }

# inside TARGET ROUND ARGS...: inside.sh in the measuring container
inside() {
  local t=$1 round=$2; shift 2
  if [ "$t" = native ]; then
    measure native "$round" "$*" nat_run -E "S=$SECS" -E "THREADS=$THREADS" -E "MB=$FILE_MB" /bin/sh /opt/p9mbench/inside.sh "$@"
    return
  fi
  measure "$t" "$round" "$*" dock "$t" exec -e "S=$SECS" -e "THREADS=$THREADS" -e "MB=$FILE_MB" "$(called "$t" main)" sh /opt/p9mbench/inside.sh "$@"
}

setup_target() {
  local t=$1 own=() access=() publish=8090:8090 x
  # Without a sign-in, for what comes in through Traefik: "ok" and a file of random bytes
  ! wanted in || access=(--label p9m.access=public)
  if [ "$t" = plain ]; then
    # All of plain Docker's containers share one limit, as all containers of a sandbox do
    own=(--label "$LABEL=$ID" --cgroup-parent "$SLICE" "${FIRST[@]}")
    publish=$PEER::8090
    docker network create --label "$LABEL=$ID" --subnet "$PEER_NET" --gateway "$PEER" "p9mbench-$ID" </dev/null >/dev/null || die "could not make a network"
    docker volume create --label "$LABEL=$ID" "$(called plain vol)" </dev/null >/dev/null || die "could not make a volume"
    docker volume create --label "$LABEL=$ID" "$(called plain pgdata)" </dev/null >/dev/null || die "could not make a volume"
  else
    READY+=("$t")
    say "Loading the images into the sandbox (${RUNTIME[$t]}) ..."
    docker save "p9mbench:$ID" "p9mbench-pg:$ID" | feed_ "$t" docker load >/dev/null || die "could not load the images into $t"
    dock "$t" network create bench >/dev/null || die "could not make a network in $t"
  fi
  local net; if [ "$t" = plain ]; then net=p9mbench-$ID; else net=bench; fi
  dock "$t" run -d --name "$(called "$t" srv)" ${own[@]+"${own[@]}"} --network "$net" --network-alias benchsrv ${access[@]+"${access[@]}"} \
    --tmpfs /www:size=300m -p "$publish" "p9mbench:$ID" sh /opt/p9mbench/inside.sh serve >/dev/null || die "could not start the server (${RUNTIME[$t]})"
  dock "$t" run -d --name "$(called "$t" main)" ${own[@]+"${own[@]}"} --network "$net" -v "$(called "$t" vol):/vol" \
    "p9mbench:$ID" sleep 1000000 >/dev/null || die "could not start the measuring container (${RUNTIME[$t]})"
  # A second one without a network of its own, on that of the sandbox (of the host): what the inner bridge costs
  ! wanted out || dock "$t" run -d --name "$(called "$t" net)" ${own[@]+"${own[@]}"} --network host "p9mbench:$ID" sleep 1000000 >/dev/null ||
    die "could not start the container on the host's network (${RUNTIME[$t]})"
  if [ "$t" = plain ]; then
    x=$(cat "/sys/fs/cgroup/$SLICE/cpu.max" 2>/dev/null)
    [ "$x" = "$((NANO / 10000)) 100000" ] && [ "$(cat "/sys/fs/cgroup/$SLICE/memory.max")" = "$MEMORY" ] ||
      die "plain Docker did not get the sandbox's limits (cpu.max is ${x:-not there}): the two could not be compared"
  fi
  for _ in $(seq 60); do
    dock "$t" exec "$(called "$t" main)" curl -s -m 2 http://benchsrv:8090/ 2>/dev/null | grep -q ok && break
    sleep 1
  done
  if wanted db; then
    dock "$t" run -d --name "$(called "$t" pg)" ${own[@]+"${own[@]}"} --network "$net" -e POSTGRES_HOST_AUTH_METHOD=trust \
      -v "$(called "$t" pgdata):/var/lib/postgresql/data" "p9mbench-pg:$ID" >/dev/null || die "could not start Postgres (${RUNTIME[$t]})"
    for _ in $(seq 90); do dock "$t" exec "$(called "$t" pg)" pg_isready -q -h 127.0.0.1 2>/dev/null && break; sleep 1; done
    dock "$t" exec "$(called "$t" pg)" pgbench -U postgres -i -s 10 -q postgres >/dev/null 2>>"$TMP/errors" ||
      note "${RUNTIME[$t]}: Postgres could not be filled: $(tail -n 1 "$TMP/errors" | cut -c1-200)"
  fi
}

# evict TARGET: the disk test's file out of the host's page cache, which plain Docker and the sandbox both read through; for
# a VM out of its own kernel's cache first. A qemu sandbox has its Docker's files in one disk image
evict() {
  local t=$1 volume=${DATA[$1]:-} path=/d/volumes/benchvol/_data/bench.dat left
  if [ -n "${VM[$t]:-}" ]; then
    left=$(dock "$t" exec "$(called "$t" main)" /opt/p9mbench/bench evict /vol/bench.dat 2>>"$TMP/errors")
    evicted "$t" "$left" || return 1
    [ "${RUNTIME[$t]}" != qemu ] || path=/d/p9m-docker.img
  fi
  if [ "$t" = native ]; then left=$("$ROOT/opt/p9mbench/bench" evict "$ROOT/vol/bench.dat" 2>>"$TMP/errors")
  else
    [ "$t" != plain ] || { volume=$(called plain vol); path=/d/bench.dat; }
    left=$(docker run --rm --label "$LABEL=$ID" --network none -v "$volume:/d:ro" "p9mbench:$ID" /opt/p9mbench/bench evict "$path" </dev/null 2>>"$TMP/errors")
  fi
  evicted "$t" "$left"
}
evicted() { # TARGET MB_LEFT
  if ! [[ $2 =~ ^[0-9]+$ ]]; then note "${RUNTIME[$1]}: the cache could not be emptied before the cold read"; return 1; fi
  [ "$2" -le $((FILE_MB / 20)) ] || { note "${RUNTIME[$1]}: $2 MB stayed in the cache: the cold read is left out"; return 1; }
}

pg_tps() { # TARGET ROUND NAME OPTIONS...
  local t=$1 round=$2 name=$3 v; shift 3
  v=$(if [ "$t" = native ]; then nat_pg pgbench -h /tmp -U postgres -c 4 -j 2 -T $((SECS * 2)) "$@" postgres
    else dock "$t" exec "$(called "$t" pg)" pgbench -U postgres -c 4 -j 2 -T $((SECS * 2)) "$@" postgres; fi 2>>"$TMP/errors" |
    sed -n 's/^tps = \([0-9.]*\).*/\1/p')
  if [[ $v =~ ^[0-9.]+$ ]]; then printf '%s\t%s\t%s\t%s\n' "$t" "$round" "$name" "$v" >>"$TMP/samples"
  else note "round $round, ${RUNTIME[$t]}: nothing measured for $name"; fi
}

# client KIND ARGS...: inside.sh outside the sandbox: on the host's own network (host), or beside the sandbox's tunnel (frp)
client() { local k=$1; shift; timeout "$LIMIT" docker exec -e "S=$SECS" "p9mbench-$ID-$k" sh /opt/p9mbench/inside.sh "$@" </dev/null; }

# limited TARGET ROUND NAME CMD...: runs CMD, and keeps in how many of the CPU limit's periods (100 ms) the limit stopped it
periods() {
  local d
  case $1 in plain) d=/sys/fs/cgroup/$SLICE ;; native) d=/sys/fs/cgroup/$NATIVE_SLICE ;; *) d=$(cgroup_of "$1") ;; esac
  awk '$1 == "nr_periods" { p = $2 } $1 == "nr_throttled" { n = $2 } END { print p + 0, n + 0 }' "${d:-/}/cpu.stat" 2>/dev/null || echo 0 0
}
limited() {
  local t=$1 round=$2 name=$3 a b; shift 3
  read -r -a a < <(periods "$t"); "$@"; read -r -a b < <(periods "$t")
  [ "${b[0]:-0}" -le "${a[0]:-0}" ] || printf '%s\t%s\t%s\t%s\n' "$t" "$round" "$name" $(((b[1] - a[1]) * 100 / (b[0] - a[0]))) >>"$TMP/samples"
}

one_round() {
  local t=$1 r=$2 port d x
  say "Round $r: ${RUNTIME[$t]}"
  wanted cpu && inside "$t" "$r" cpu
  wanted ram && inside "$t" "$r" ram
  wanted sys && inside "$t" "$r" sys
  wanted lan && limited "$t" "$r" lan_limit inside "$t" "$r" lan
  if wanted out && [ -n "${REACHES[$t]:-}" ]; then
    limited "$t" "$r" out_limit inside "$t" "$r" out out "$PEER" "$PEER_WEB" "$PEER_IPERF"
    [ "$t" = native ] || measure "$t" "$r" "outwards from the sandbox's own network" dock "$t" exec -e "S=$SECS" "$(called "$t" net)" sh /opt/p9mbench/inside.sh out net "$PEER" "$PEER_WEB" "$PEER_IPERF"
  fi
  if wanted in; then
    if [ "$t" = plain ] || [ "$t" = native ]; then
      x=http://127.0.0.1:8090/
      if [ "$t" = plain ]; then port=$(docker port "$(called plain srv)" 8090 </dev/null | head -n 1); x=http://$PEER:${port##*:}/; fi
      measure "$t" "$r" "from outside" client host web in "$x"
      # The same number to compare the part way with
      awk -F'\t' -v r="$r" -v t="$t" 'BEGIN { OFS = FS } $1 == t && $2 == r && $3 ~ /^in_/ { sub(/^in_/, "frp_", $3); print }' "$TMP/samples" >"$TMP/same"
      cat "$TMP/same" >>"$TMP/samples"
    else
      [ -z "${WEB[$t]:-}" ] || measure "$t" "$r" "from outside, through Traefik" client host web in "${WEB[$t]}"
      measure "$t" "$r" "from outside, through the tunnel only" client frp web frp "http://$t-socat:8080/" "${APP[$t]}"
    fi
  fi
  if wanted disk; then
    inside "$t" "$r" write /vol vol
    evict "$t" && inside "$t" "$r" cold /vol vol
    inside "$t" "$r" warm /vol vol
    inside "$t" "$r" files /vol/files vol
    # The machine itself has no layers
    if [ "$t" != native ]; then
      inside "$t" "$r" write /opt layer
      inside "$t" "$r" warm /opt layer
      inside "$t" "$r" files /opt/files layer
    fi
  fi
  if wanted db; then
    limited "$t" "$r" db_write_limit pg_tps "$t" "$r" db_write
    limited "$t" "$r" db_read_limit pg_tps "$t" "$r" db_read -S
  fi
  if wanted shell && [ "$t" != plain ] && [ "$t" != native ]; then
    d=/srv/p9mbench-$ID
    for x in cpu sys "files $d/files vol"; do
      # shellcheck disable=SC2086  # words
      measure "$t/shell" "$r" "the sandbox itself, $x" in_ "$t" env "B=$d/bench" "S=$SECS" "THREADS=$THREADS" sh "$d/inside.sh" $x
    done
  fi
}

# --- What a sandbox costs at rest -------------------------------------------------------------------------------------

cgroup_of() {
  local id d
  id=$(docker inspect -f '{{.Id}}' "$1" </dev/null 2>/dev/null); [ -n "$id" ] || return
  # Kata's VM may be in a group of another name: that of its hypervisor
  for d in "/sys/fs/cgroup/system.slice/docker-$id.scope" "/sys/fs/cgroup/docker/$id" \
    "/sys/fs/cgroup$(cat "/proc/$(pgrep -f "cloud-hypervisor.*$id|qemu-system.*$id" | head -n 1)/cgroup" 2>/dev/null | sed -n 's/^0:://p')"; do
    grep -qs 'populated 1' "$d/cgroup.events" && { echo "$d"; return; }
  done
}
# rest SANDBOX: "memory_MB cpu_usec" of the sandbox's container, then of its helpers together
rest() {
  local c d kind
  while read -r c; do
    d=$(cgroup_of "$c"); [ -n "$d" ] || continue
    kind=helpers; [ "$c" = "$1" ] && kind=sandbox
    # As docker stats counts it: without the file cache that can be given back
    echo "$kind $(cat "$d/memory.current") $(awk '$1 == "inactive_file" {print $2}' "$d/memory.stat") $(awk '$1 == "usage_usec" {print $2}' "$d/cpu.stat")"
  done < <(docker ps --format '{{.Names}}' --filter "label=com.docker.compose.project=$1" </dev/null) |
    awk '{ m[$1] += ($2 - $3) / 1048576; c[$1] += $4 } END { printf "%.1f %.0f %.1f %.0f\n", m["sandbox"], c["sandbox"], m["helpers"], c["helpers"] }'
}
at_rest() {
  local t r a b
  say "At rest: a minute of quiet, then $ROUNDS x 20 s ..."
  sleep 60
  for ((r = 1; r <= ROUNDS; r++)); do
    for t in "${SANDBOXES[@]}"; do rest "$t" >"$TMP/rest.$t"; done
    sleep 20
    for t in "${SANDBOXES[@]}"; do
      read -r -a a <"$TMP/rest.$t"; read -r -a b < <(rest "$t")
      {
        printf '%s\t%s\trest_mem\t%s\n' "$t" "$r" "${b[0]}"
        printf '%s\t%s\trest_mem_helpers\t%s\n' "$t" "$r" "${b[2]}"
        awk -v t="$t" -v r="$r" -v a="${a[1]}" -v b="${b[1]}" -v c="${a[3]}" -v d="${b[3]}" 'BEGIN {
          printf "%s\t%s\trest_cpu\t%.2f\n%s\t%s\trest_cpu_helpers\t%.2f\n", t, r, (b - a) / 200000, t, r, (d - c) / 200000 }'
      } >>"$TMP/samples"
    done
  done
}

# --- The tables -------------------------------------------------------------------------------------------------------

# table | name in the samples | what it is | unit | which is better
METRICS='CPU|cpu_1|SHA-256, one thread|MB/s|more
CPU|cpu_all|SHA-256, as many threads as CPUs|MB/s|more
CPU|call|one system call|ns|less
CPU|ping|a byte to another process and back|µs|less
CPU|fork|a process started and ended|µs|less
CPU|exec|a program started and ended|µs|less
Memory|copy_1|copying, one thread|MB/s|more
Memory|copy_all|copying, as many threads as CPUs|MB/s|more
Memory|chase|one read at a random place|ns|less
Memory|fault|a new page touched for the first time|ns|less
Memory|rest_mem|the sandbox at rest|MB|less
Memory|rest_mem_helpers|its helpers at rest (tunnel, firewall, DNS)|MB|less
Memory|rest_cpu|the sandbox at rest|% of a CPU|less
Memory|rest_cpu_helpers|its helpers at rest|% of a CPU|less
Network|lan_mbit|between two containers, one stream|Mbit/s|more
Network|lan_p50|... an answer over HTTP, the middle one|µs|less
Network|lan_p99|... the slowest 1 %|µs|less
Network|lan_limit|... of the time, stopped by the CPU limit|% of its periods|less
Network|out_up|outwards through the firewall, sending|Mbit/s|more
Network|out_down|... receiving|Mbit/s|more
Network|out_p50|... an answer over HTTP, the middle one|µs|less
Network|out_p99|... the slowest 1 %|µs|less
Network|out_new|... with a new connection for each|ms|less
Network|out_limit|... of the time, stopped by the CPU limit|% of its periods|less
Network|net_up|outwards from a container on network_mode: host, sending|Mbit/s|more
Network|net_down|... receiving|Mbit/s|more
Network|net_p50|... an answer over HTTP, the middle one|µs|less
Network|net_p99|... the slowest 1 %|µs|less
Network|net_new|... with a new connection for each|ms|less
Network|in_mb|inwards through Traefik and the tunnel, a download|MB/s|more
Network|in_p50|... an answer over HTTP, the middle one|µs|less
Network|in_p99|... the slowest 1 %|µs|less
Network|in_16_rps|... answers a second, 16 connections|1/s|more
Network|frp_mb|inwards through the tunnel only, a download|MB/s|more
Network|frp_p50|... an answer over HTTP, the middle one|µs|less
Network|frp_16_rps|... answers a second, 16 connections|1/s|more
Disk, a named volume|vol_write|writing one file, with fsync at the end|MB/s|more
Disk, a named volume|vol_cold|reading it, from the disk|MB/s|more
Disk, a named volume|vol_warm|reading it, from the memory|MB/s|more
Disk, a named volume|vol_rand|4 KB at random places, from the memory|1/s|more
Disk, a named volume|vol_sync|4 KB written at random places, fdatasync after each|1/s|more
Disk, a named volume|vol_create|small files made (4 KB)|1/s|more
Disk, a named volume|vol_stat|... looked at|1/s|more
Disk, a named volume|vol_read|... read|1/s|more
Disk, a named volume|vol_delete|... removed|1/s|more
Disk, the container'"'"'s own layer|layer_write|writing one file, with fsync at the end|MB/s|more
Disk, the container'"'"'s own layer|layer_warm|reading it, from the memory|MB/s|more
Disk, the container'"'"'s own layer|layer_rand|4 KB at random places, from the memory|1/s|more
Disk, the container'"'"'s own layer|layer_sync|4 KB written at random places, fdatasync after each|1/s|more
Disk, the container'"'"'s own layer|layer_create|small files made (4 KB)|1/s|more
Disk, the container'"'"'s own layer|layer_stat|... looked at|1/s|more
Disk, the container'"'"'s own layer|layer_read|... read|1/s|more
Disk, the container'"'"'s own layer|layer_delete|... removed|1/s|more
A database (Postgres, 4 clients)|db_write|transactions that write|1/s|more
A database (Postgres, 4 clients)|db_write_limit|... of the time, stopped by the CPU limit|% of its periods|less
A database (Postgres, 4 clients)|db_read|transactions that only read|1/s|more
A database (Postgres, 4 clients)|db_read_limit|... of the time, stopped by the CPU limit|% of its periods|less'

# tables SUFFIX: a table for each resource; SUFFIX /shell: the sandbox itself instead of its Docker
tables() {
  local columns=plain names='Plain Docker' t
  [ -n "$1" ] || for t in ${NATIVE[@]+"${NATIVE[@]}"}; do columns+=" $t"; names+="|${RUNTIME[$t]}"; done
  for t in "${SANDBOXES[@]}"; do columns+=" $t$1"; names+="|${RUNTIME[$t]}${1:+, the sandbox itself}"; done
  printf '%s\n' "$METRICS" | awk -F'|' -v columns="$columns" -v names="$names" -v suffix="$1" '
    function show(v) { return v >= 100 ? sprintf("%.0f", v) : v >= 10 ? sprintf("%.1f", v) : sprintf("%.2f", v) }
    # The median, the smallest and the largest of what was measured for this column and name
    function stats(key,   list, n, i, j, x) {
      n = split(all[key], list, " ")
      for (i = 2; i <= n; i++) { x = list[i] + 0; for (j = i - 1; j > 0 && list[j] + 0 > x; j--) list[j + 1] = list[j]; list[j + 1] = x }
      if (n) { middle = n % 2 ? list[(n + 1) / 2] + 0 : (list[n / 2] + list[n / 2 + 1]) / 2; low = list[1] + 0; high = list[n] + 0 }
      return n
    }
    BEGIN {
      while ((getline line < "'"$TMP/samples"'") > 0) { split(line, f, "\t"); all[f[1] SUBSEP f[3]] = all[f[1] SUBSEP f[3]] " " f[4] }
      many = split(columns, column, " "); split(names, name, "|")
    }
    {
      any = 0
      for (i = 2; i <= many; i++) if ((column[i] SUBSEP $2) in all) any = 1
      if (!any) next
      if ($1 != table) {
        table = $1
        printf "\n### %s\n\n| | Better | %s |", table, name[1]
        for (i = 2; i <= many; i++) printf " %s | Beside plain |", name[i]
        printf "\n|---|---|---:|"
        for (i = 2; i <= many; i++) printf "---:|---:|"
        printf "\n"
      }
      base = 0
      printf "| %s, %s | %s |", $3, $4, $5
      if (stats(column[1] SUBSEP $2)) { base = middle; printf " %s (%s-%s) |", show(middle), show(low), show(high) } else printf " - |"
      for (i = 2; i <= many; i++) {
        if (!stats(column[i] SUBSEP $2)) printf " not measured | |"
        else { printf " %s (%s-%s) |", show(middle), show(low), show(high); if (base > 0) printf " %+.0f %% |", (middle / base - 1) * 100; else printf " |" }
      }
      printf "\n"
    }'
}

cpu_time() { awk '$1 == "cpu" { for (i = 2; i <= 9; i++) t += $i; print t, $6, $9; exit }' /proc/stat; }

report() {
  local now steal x t cap
  read -r -a now < <(cpu_time)
  steal=$(awk -v a="${CPU0[0]}" -v b="${now[0]}" -v c="${CPU0[2]}" -v d="${now[2]}" 'BEGIN { printf "%.1f", (b > a ? (d - c) * 100 / (b - a) : 0) }')
  echo "## Inside a sandbox, beside plain Docker on the same host"
  echo
  echo "The median of $ROUNDS rounds, the smallest and the largest in brackets. Beside plain: how much more or less than plain Docker."
  echo
  echo "- Host: $(nproc) x $(awk -F': *' '/^model name/ {print $2; exit}' /proc/cpuinfo), $(awk '/^MemTotal:/ {printf "%.0f", $2 / 1048576}' /proc/meminfo) GB of memory, virtualization: $(systemd-detect-virt 2>/dev/null || true)"
  echo "- Disk: $(df -PT /var/lib/docker 2>/dev/null | awk 'NR == 2 {print $2}') under Docker, driver $(docker info -f '{{.Driver}}' </dev/null)"
  echo "- Versions: kernel $(uname -r), Docker $(docker version -f '{{.Server.Version}}' </dev/null); $TOOL_VERSIONS; image $(docker image inspect -f '{{.Id}}' "p9mbench:$ID" </dev/null | cut -c1-19)"
  for t in "${SANDBOXES[@]}"; do
    x=$(docker inspect -f '{{.HostConfig.Runtime}}' "$t" </dev/null)
    x=$(docker info --format '{{json .Runtimes}}' </dev/null | grep -o "\"$x\":{[^}]*" | sed -n 's/.*"path":"\([^"]*\)".*/\1/p')
    case ${RUNTIME[$t]} in
      kata) x=/usr/local/bin/containerd-shim-kata-v2 ;;
      qemu) x='' ;;
    esac
    cap=$(if [ "${RUNTIME[$t]}" = qemu ]; then docker exec "$t" qemu-system-x86_64 --version </dev/null; else "${x:-false}" --version; fi 2>/dev/null | tr '\n' ' ' | tr -s ' \t' ' ' | cut -c1-120)
    # Purgatorium makes a container by its image's ID: its name from the image
    echo "- ${RUNTIME[$t]}: $(docker image inspect -f '{{index .RepoTags 0}}' "$(docker inspect -f '{{.Image}}' "$t" </dev/null)" </dev/null 2>/dev/null), its Docker $(in_ "$t" docker version -f '{{.Server.Version}}' 2>/dev/null) with $(in_ "$t" docker info -f '{{.Driver}}' 2>/dev/null) on $(dock "$t" run --rm -v benchvol:/v "p9mbench:$ID" stat -f -c %T /v 2>/dev/null), kernel $(in_ "$t" uname -r 2>/dev/null)${cap:+; $cap}"
  done
  echo "- Limits of each side: $(awk -v n="$NANO" 'BEGIN { printf "%g", n / 1e9 }') CPUs, $((MEMORY / 1048576)) MB of memory; a program in it sees $(for t in plain "${SANDBOXES[@]}"; do printf '%s CPUs (%s) ' "$(dock "$t" exec "$(called "$t" main)" nproc 2>/dev/null)" "${RUNTIME[$t]}"; done)"
  echo "- Huge pages: $(sed 's/.*\[\(.*\)\].*/\1/' /sys/kernel/mm/transparent_hugepage/enabled 2>/dev/null) for programs, $(sed 's/.*\[\(.*\)\].*/\1/' /sys/kernel/mm/transparent_hugepage/shmem_enabled 2>/dev/null) for shared memory (which gVisor gives its programs)"
  echo "- Load $LOAD0 before, $(cut -d' ' -f1-3 /proc/loadavg) after; the hypervisor kept $steal % of the CPU time for others"
  tables ''
  if grep -q '/shell' "$TMP/samples" 2>/dev/null; then
    echo; echo "## In the sandbox itself, without its Docker"; echo; echo "Over SSH or in the web shell; the files under /srv. Beside plain Docker's volume."
    tables /shell
  fi
  if [ "${#NOTES[@]}" -gt 0 ]; then echo; echo "### Notes"; echo; printf -- '- %s\n' "${NOTES[@]}"; fi
}

# --- Main -------------------------------------------------------------------------------------------------------------

main() {
  local x s t r i n free order
  while [ $# -gt 0 ]; do
    case $1 in
      --sandbox | --rounds | --seconds | --file | --only | --out) [ $# -ge 2 ] || bad_usage "$1 needs a value" ;;&
      --sandbox) [[ $2 =~ ^p9m-[a-z0-9-]+$ ]] || bad_usage "a sandbox's full name begins with p9m-"; SANDBOXES+=("$2"); shift 2 ;;
      --rounds) whole "$1" "$2" 1 20; ROUNDS=$2; shift 2 ;;
      --seconds) whole "$1" "$2" 1 30; SECS=$2; shift 2 ;;
      --file) whole "$1" "$2" 64 4096; FILE_MB=$2; shift 2 ;;
      --only) ONLY=$2; shift 2
        for x in ${ONLY//,/ }; do [[ " $SECTIONS " == *" $x "* ]] || bad_usage "--only takes ${SECTIONS// /, }"; done ;;
      --out) OUT=$2; shift 2 ;;
      --native) NATIVE=(native); shift ;;
      --dry-run) DRY=true; shift ;;
      -h | --help) usage; exit 0 ;;
      *) bad_usage "unknown option $1" ;;
    esac
  done
  [ "${#SANDBOXES[@]}" -gt 0 ] || bad_usage "--sandbox is needed"
  [ "$(id -u)" = 0 ] || die "run it as root"
  for x in docker awk sed timeout systemctl systemd-run tar df grep; do command -v "$x" >/dev/null || die "the command $x is needed"; done
  [ "$(docker info -f '{{.CgroupDriver}} {{.CgroupVersion}}' </dev/null 2>/dev/null)" = "systemd 2" ] || die "Docker with systemd's cgroups, version 2, is needed (docker info)"

  # The sandboxes: running, empty, and with the same limits
  RUNTIME[plain]='plain Docker' RUNTIME[native]='the machine itself' NANO='' MEMORY=''
  for s in "${SANDBOXES[@]}"; do
    x=$(docker inspect -f '{{.State.Running}} {{index .Config.Labels "p9m.managed"}} {{.HostConfig.NanoCpus}} {{.HostConfig.Memory}} {{index .Config.Labels "p9m.runtime"}}' "$s" </dev/null 2>/dev/null) || die "there is no sandbox $s on this host"
    read -r -a i <<<"$x"
    [ "${i[0]}" = true ] || die "$s does not run: wake it first"
    [ "${i[1]}" = true ] || die "$s is not a sandbox"
    [ -z "$NANO" ] || [ "$NANO ${MEMORY}" = "${i[2]} ${i[3]}" ] || die "the sandboxes have different CPU or memory limits"
    NANO=${i[2]} MEMORY=${i[3]} RUNTIME[$s]=${i[4]}
    [ "$NANO" -gt 0 ] && [ "$MEMORY" -ge 2147483648 ] || die "$s needs a CPU limit and at least 2 GB of memory"
    x=$(docker inspect -f '{{index .Config.Labels "p9m.exec"}}' "$s" </dev/null)
    [ "$x" = '<no value>' ] && x=''
    VIA[$s]=$x
    # A VM has a kernel of its own, so a file cache of its own as well
    case ${RUNTIME[$s]} in kata | qemu) VM[$s]=yes ;; esac
    for _ in $(seq 60); do in_ "$s" docker info >/dev/null 2>&1 && break; sleep 1; done
    x=$(in_ "$s" docker ps -aq 2>&1; in_ "$s" docker volume ls -q 2>&1)
    [ -z "$x" ] || die "$s has containers or volumes, or its Docker does not answer: measure only in a new, empty sandbox"
    DATA[$s]=$(docker inspect -f '{{range .Mounts}}{{if or (eq .Destination "/var/lib/docker") (eq .Destination "/vm/rootfs/var/lib/docker")}}{{.Name}}{{end}}{{end}}' "$s" </dev/null)
    x=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$s" </dev/null | sed -n 's/^BASE_DOMAIN=//p')
    APP[$s]=${s#p9m-}-benchsrv-port8090.$x
  done
  THREADS=$(((NANO + 999999999) / 1000000000))
  free=$(df -PT -k /var/lib/docker | awk 'NR == 2 {print int($5 / 1048576)}')
  n=$(((${#SANDBOXES[@]} + ${#NATIVE[@]} + 1) * ROUNDS))
  [ "$free" -ge 10 ] || die "only $free GB free under Docker's folder: 10 GB is needed"
  x=$(awk '/^MemAvailable:/ {print int($2 / 1024)}' /proc/meminfo)
  # A VM may grow to its whole limit; beside the sandboxes the servers, the databases and plain Docker's part
  need=$((MEMORY / 1048576 * ${#SANDBOXES[@]} + 2048 + 512 * ${#NATIVE[@]}))
  [ "$x" -ge "$need" ] || die "only $x MB of memory available: $need MB is needed, so that the other sandboxes keep theirs"
  LOAD0=$(cut -d' ' -f1-3 /proc/loadavg)
  {
    echo "Plain Docker${NATIVE[0]:+, the machine itself} and ${#SANDBOXES[@]} sandboxes ($(for s in "${SANDBOXES[@]}"; do printf '%s ' "${RUNTIME[$s]}"; done | sed 's/ $//')), $ROUNDS rounds, one after the other, never two at once"
    echo "  Each with $(awk -v n="$NANO" 'BEGIN { printf "%g", n / 1e9 }') CPUs and $((MEMORY / 1048576)) MB of memory at most; the load now is $LOAD0 on $(nproc) CPUs"
    echo "  About $((n * SECS * 6 / 10 + 5)) min, and up to $((n * (FILE_MB * 2 + 500) / 1024 + 1)) GB written in all, of which at most $((FILE_MB / 1024 + 2)) GB is there at any time"
    echo "  Ctrl-C stops it and removes what it made"
  } >&2
  $DRY && exit 0
  [ -z "$OUT" ] || : >>"$OUT" || die "could not write to $OUT"

  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM HUP
  trap 'exit 141' PIPE
  TMP=$(mktemp -d "${TMPDIR:-/tmp}/p9mbench.XXXXXXXX") || die "could not make a folder"
  : >"$TMP/samples"; : >"$TMP/errors"
  read -r -a CPU0 < <(cpu_time)
  write_sources

  # At rest first: nothing of this script is there yet
  if wanted idle; then at_rest; fi

  ID=$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')
  say "Making the image ..."
  for x in "$BASE" "$PG"; do
    docker image inspect "$x" </dev/null >/dev/null 2>&1 && continue
    # Noted first: stopped meanwhile, the pull still ends
    PULLED+=("$x")
    docker pull -q "$x" </dev/null >/dev/null || die "could not pull $x"
  done
  # Without docker build, which would leave its cache behind
  tar -C "$TMP/src" -cf - . | docker run -i --name "p9mbench-$ID-build" --label "$LABEL=$ID" "$BASE" sh -euc "
    mkdir -p /opt/p9mbench; tar -xf - -C /opt/p9mbench
    apk add -q --no-cache $TOOLS >&2
    apk add -q --no-cache --virtual build gcc musl-dev >&2
    cd /opt/p9mbench; gcc -O2 -Wall -static -pthread -o bench bench.c; ./bench cpu 1 1 >&2
    apk del -q build >&2" >"$TMP/build" 2>&1 || { tail -n 20 "$TMP/build" >&2; die "could not make the image"; }
  docker commit "p9mbench-$ID-build" "p9mbench:$ID" </dev/null >/dev/null || die "could not make the image"
  docker cp "p9mbench-$ID-build:/opt/p9mbench/bench" "$TMP/bench" </dev/null >/dev/null 2>&1 || die "could not take the program out of the image"
  docker tag "$PG" "p9mbench-pg:$ID" </dev/null || die "could not name the Postgres image"
  TOOL_VERSIONS=$(docker run --rm --label "$LABEL=$ID" --network none "p9mbench:$ID" sh /opt/p9mbench/inside.sh versions </dev/null 2>/dev/null)

  SLICE=p9mbench$ID.slice
  systemctl set-property --runtime "$SLICE" "CPUQuota=$((NANO / 10000000))%" "MemoryMax=$MEMORY" MemorySwapMax=0 || die "systemd did not take the limits for plain Docker"
  setup_target plain
  if [ "${#NATIVE[@]}" -gt 0 ]; then
    NATIVE_SLICE=p9mbenchnative$ID.slice
    systemctl set-property --runtime "$NATIVE_SLICE" "CPUQuota=$((NANO / 10000000))%" "MemoryMax=$MEMORY" MemorySwapMax=0 || die "systemd did not take the limits for the machine itself"
    setup_native
  fi
  for s in "${SANDBOXES[@]}"; do
    setup_target "$s"
    if wanted shell; then
      tar -C "$TMP" -cf - bench -C "$TMP/src" inside.sh | feed_ "$s" sh -c "mkdir -p /srv/p9mbench-$ID && tar -xf - -C /srv/p9mbench-$ID" ||
        die "could not put the program into $s"
    fi
  done

  # The other end of what goes out, and those who come in
  x=()
  for s in "${SANDBOXES[@]}"; do x+=(--add-host "${APP[$s]}:127.0.0.1"); done
  docker run -d --name "p9mbench-$ID-peer" --label "$LABEL=$ID" "${FIRST[@]}" --network host --tmpfs /www:size=300m -e "ADDR=$PEER" -e "WEB=$PEER_WEB" -e "IPERF=$PEER_IPERF" \
    "p9mbench:$ID" sh /opt/p9mbench/inside.sh serve </dev/null >/dev/null || die "could not start the server beside the sandboxes"
  docker run -d --name "p9mbench-$ID-host" --label "$LABEL=$ID" "${FIRST[@]}" --network host "${x[@]}" "p9mbench:$ID" sleep 1000000 </dev/null >/dev/null || die "could not start the client"
  docker run -d --name "p9mbench-$ID-frp" --label "$LABEL=$ID" "${FIRST[@]}" --network traefik-net "p9mbench:$ID" sleep 1000000 </dev/null >/dev/null || die "could not start the client beside the tunnel"
  if wanted out; then
    for t in plain "${SANDBOXES[@]}"; do
      for _ in $(seq 15); do
        x=$(dock "$t" exec "$(called "$t" main)" curl -s -m 5 "http://$PEER:$PEER_WEB/" 2>/dev/null)
        [ "$x" = ok ] && { REACHES[$t]=yes; break; }
        sleep 2
      done
      [ -n "${REACHES[$t]:-}" ] || note "${RUNTIME[$t]}: what goes out is not measured, the firewall refuses it. An admin allows $PEER with port $PEER_WEB and with port $PEER_IPERF on the sandbox's Outgoing tab"
    done
  fi
  if wanted in; then
    for s in "${SANDBOXES[@]}"; do
      for _ in $(seq 40); do
        for x in http https; do
          [ "$(docker exec "p9mbench-$ID-host" curl -sk -m 5 "$x://${APP[$s]}/" </dev/null 2>/dev/null)" = ok ] && { WEB[$s]=$x://${APP[$s]}/; break 2; }
        done
        sleep 2
      done
      [ -n "${WEB[$s]:-}" ] || note "${RUNTIME[$s]}: the app does not open through Traefik from here (a client certificate is asked for?): only the tunnel is measured"
    done
  fi

  for ((r = 1; r <= ROUNDS; r++)); do
    order=("${SANDBOXES[@]}" plain ${NATIVE[@]+"${NATIVE[@]}"})
    for ((n = 0; n < ${#order[@]}; n++)); do one_round "${order[$(((n + r) % ${#order[@]}))]}" "$r"; done
  done

  report
  if [ -n "$OUT" ]; then
    # The runtime's name instead of the sandbox's
    { printf 'where\tround\twhat\tvalue\n'; for t in plain ${NATIVE[@]+"${NATIVE[@]}"} "${SANDBOXES[@]}"; do awk -F'\t' -v t="$t" -v n="${RUNTIME[$t]}" 'BEGIN { OFS = FS } $1 == t { $1 = n; print } $1 == t "/shell" { $1 = n ", the sandbox itself"; print }' "$TMP/samples"; done; } >"$OUT"
  fi
}

main "$@"
