#!/usr/bin/env bash
# Would a pool of ready sandboxes pay? A measurement for one runtime (.claudecode-temp/design-instant-and-windows.md, design 1),
# on branch measure/pool only. Against a running stack of this checkout, as root, on a machine that is thrown away
# afterwards: it removes its sandboxes' containers with docker, edits their files, drops the page cache, and leaves
# their folders and volumes behind. Never on a server.
#   1. a create of today, in phases (p9m's own [create] lines, Docker's events, probes from outside)
#   2. a ready sandbox handed out: what the design does (one inspect, files, the marker), by this script; p9m has no
#      code for it, so p9m's own request handling is not in it (its share of today's create is given apart)
#   3. what ready ones cost at rest: memory, CPU, disk; the same paused
#   4. what a rename or a new label needs
#   5. what two ready sandboxes share, and what was written down before they have an owner
# Every sample is printed as it is taken (lines starting with "sample"), the tables at the end, also to
# $GITHUB_STEP_SUMMARY. Exit 0: all measured; 1: a part could not be (said, the rest printed); 2: could not start.
#
# Usage: sudo -E RUNTIME=sysbox P9M_TOKEN=... bash tests/measure-pool.sh
#   RUNTIME (sysbox, sysbox-vm, kata, qemu), ROUNDS (ready sandboxes made, default 4), BUDGET (seconds, default 780:
#   parts that no longer fit are skipped and named), P9M_API, HOST_DOMAIN
set -euo pipefail
cd "$(dirname "$0")/.."
[ "$(id -u)" = 0 ] || { echo "run it as root (sudo -E)"; exit 2; }
[ "${CI:-}" = true ] || { echo "only on a CI runner: it leaves folders and volumes behind"; exit 2; }
: "${RUNTIME:?sysbox, sysbox-vm, kata or qemu}" "${P9M_TOKEN:?the ADMIN_TOKEN of the stack}"
exec python3 -u - <<'PY'
import atexit, collections, glob, hashlib, http.client, json, os, re, secrets, socket, ssl, statistics, subprocess, sys, tempfile, threading, time, traceback, urllib.parse

RUNTIME = os.environ['RUNTIME']
VM = RUNTIME == 'sysbox-vm'  # a machine without Docker: its app is a declared port
ROUNDS = int(os.environ.get('ROUNDS') or 4)
BUDGET = int(os.environ.get('BUDGET') or 780)
API = urllib.parse.urlparse(os.environ.get('P9M_API') or 'http://localhost:8081')
TOKEN = os.environ['P9M_TOKEN']
DOMAIN = os.environ.get('HOST_DOMAIN') or 'lvh.me'
BEGAN = time.time()
WORK = tempfile.mkdtemp()
samples = collections.OrderedDict()   # (group, what) -> [seconds]
facts, missing, sections = [], [], []

def left(): return BUDGET - (time.time() - BEGAN)
def say(*a): print(f'[{time.time() - BEGAN:6.1f}]', *a)
def add(group, what, value):
    if value is None: return
    samples.setdefault((group, what), []).append(value)
    print(f'sample {RUNTIME} | {group} | {what} | {value:.3f}')
def fact(topic, text):
    facts.append((topic, text)); print(f'fact {RUNTIME} | {topic} | {text}')
def lost(what):
    missing.append(what); print(f'NOT MEASURED: {what}')

def section(title, need):
    """Runs a part when `need` seconds are left; one that fails does not stop the others."""
    def deco(f):
        if left() < need: lost(f'{title}: {left():.0f} s left, it needs {need}'); return f
        say(f'=== {title}'); t = time.time()
        try: f()
        except Exception as e:
            traceback.print_exc(file=sys.stdout); lost(f'{title}: {type(e).__name__}: {e}')
        sections.append((title, time.time() - t)); return f
    return deco

# ---------------------------------------------------------------------------------------------------- Docker, p9m, probes
class Unix(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX); self.sock.settimeout(self.timeout); self.sock.connect('/var/run/docker.sock')

def dk(method, path, body=None, timeout=120):
    """One call of the Docker API, as p9m makes them: no docker command to start."""
    c = Unix('localhost', timeout=timeout)
    try:
        c.request(method, path, json.dumps(body) if body is not None else None, {'Content-Type': 'application/json'})
        r = c.getresponse(); raw = r.read()
    finally: c.close()
    try: return r.status, json.loads(raw)
    except ValueError: return r.status, raw.decode(errors='replace')

def sh(*cmd, timeout=120, stdin=None):
    try:
        r = subprocess.run(cmd, stdin=subprocess.DEVNULL if stdin is None else None, input=stdin, capture_output=True, text=True, timeout=timeout, errors='replace')
        return r.returncode, r.stdout, r.stderr
    except subprocess.TimeoutExpired: return 124, '', f'no end in {timeout} s'

def api(method, path, body=None, timeout=300):
    c = http.client.HTTPConnection(API.hostname, API.port or 80, timeout=timeout)
    try:
        c.request(method, path, json.dumps(body) if body is not None else None, {'Authorization': f'Bearer {TOKEN}', 'Content-Type': 'application/json'})
        r = c.getresponse(); raw = r.read()
    finally: c.close()
    try: return r.status, json.loads(raw)
    except ValueError: return r.status, raw.decode(errors='replace')

def until(f, timeout=120, step=0.05):
    """The moment f first gives something true (and that), or None."""
    end = time.time() + timeout
    while time.time() < end:
        try: v = f()
        except Exception: v = None
        if v: return time.time(), v
        time.sleep(step)
    return None, None

def inspect(c):
    s, d = dk('GET', f'/containers/{c}/json')
    return d if s == 200 else None
def frps_ip(name):
    """Raises while it has none: a connection to no address goes to this machine, whose own sshd would answer."""
    d = inspect(f'{name}-frps')
    ip = d and d['State']['Running'] and d['NetworkSettings']['Networks'].get('traefik-net', {}).get('IPAddress')
    if not ip: raise RuntimeError(f'{name}-frps has no address')
    return ip
def folder(name): return next(iter(glob.glob(f'opt/sandboxes/*/{name}')), None)

def banner(ip):
    with socket.create_connection((ip, 22), 1) as s:
        s.settimeout(2); return s.recv(64).startswith(b'SSH-')
def inner_docker(name, ip, path='/_ping', cert=True):
    """The sandbox's own Docker, over TLS through the tunnel, as its owner reaches it."""
    d = f'{folder(name)}/certs/client'
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT); ctx.load_verify_locations(f'{d}/ca.pem')
    if cert: ctx.load_cert_chain(f'{d}/cert.pem', f'{d}/key.pem')
    with socket.create_connection((ip, 2376), 1) as raw:
        raw.settimeout(3)
        with ctx.wrap_socket(raw, server_hostname=name) as s:
            s.sendall(f'GET {path} HTTP/1.0\r\nHost: x\r\n\r\n'.encode())
            out = b''
            while chunk := s.recv(65536): out += chunk
    head, _, body = out.partition(b'\r\n\r\n')
    return body if b' 200 ' in head.split(b'\r\n')[0] else None

def exec_via(name, _c={}):
    if name not in _c: _c[name] = ((inspect(name) or {}).get('Config', {}).get('Labels') or {}).get('p9m.exec') or ''
    return _c[name]
def sbx(name, *cmd, timeout=60):
    via = exec_via(name)
    return sh('docker', 'exec', name, *([via, '--'] if via else []), *cmd, timeout=timeout)
def booted(name):
    if VM: return sbx(name, 'systemctl', 'is-system-running')[1].strip() in ('running', 'degraded')
    return inner_docker(name, frps_ip(name))
READY = 'systemd has started everything' if VM else 'inner Docker answers over TLS'

def login(name, key, ip=None):
    return sh('ssh', '-i', key, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null',
              '-o', 'LogLevel=ERROR', '-o', 'ConnectTimeout=5', f'root@{ip or frps_ip(name)}', 'true', timeout=15)[0] == 0
KEYS = '/etc/instance/authorized_keys'
def new_key():
    f = f'{WORK}/{secrets.token_hex(4)}'
    sh('ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', f)
    return f, open(f'{f}.pub').read()

def web(host, timeout=5):
    c = http.client.HTTPConnection('127.0.0.1', 80, timeout=timeout)
    try:
        c.request('GET', '/', headers={'Host': host}); r = c.getresponse(); return r.status, r.read(4096)
    finally: c.close()
def app_host(name, raw=None): return f"{raw or name.split('-', 1)[1]}-{'web' if VM else 'inner-http-echo-port5678'}.{DOMAIN}"
def app(host): s, b = web(host); return s == 200 and b.startswith(b'hello')
def app_answers(name, topic, timeout, stop=lambda: False):
    """The moment its app answers; what its address said until then is kept, for where a long wait comes from."""
    t0, said = time.time(), []
    def ask():
        if stop(): return True
        try: s, b = web(app_host(name))
        except OSError as e: s, b = type(e).__name__, b''
        what = 'the app' if s == 200 and b.startswith(b'hello') else str(s)
        if not said or said[-1][1] != what: said.append((time.time() - t0, what))
        return what == 'the app'
    t, _ = until(ask, timeout)
    if said: fact('its address said', f"{topic}: " + ', '.join(f'{w} from {s:.1f} s' for s, w in said[:12]))
    return None if stop() else t

PERL = r'''use IO::Socket::INET; $s=IO::Socket::INET->new(LocalAddr=>"0.0.0.0",LocalPort=>8080,Listen=>20,ReuseAddr=>1) or die "listen: $!";
while($c=$s->accept){ while(<$c>){ last if /^\r?\n$/ } print $c "HTTP/1.0 200 OK\r\nContent-Length: 6\r\n\r\nhello\n"; close $c }'''
STARTER = open('templates/starter/compose.yaml').read()
def start_app(name):
    """A first app in an empty sandbox: the starter's stack as p9m starts it, or for a machine a small server and its port."""
    if VM:
        if sbx(name, 'perl', '-MIO::Socket::INET', '-e', '1')[0]: raise RuntimeError('no perl with IO::Socket::INET in the machine')
        rc, _, err = sh('docker', 'exec', '-d', name, 'perl', '-e', PERL)
        if rc: raise RuntimeError(f'the app did not start: {err[-200:]}')
        s, d = api('PUT', f'/sandboxes/{name}/ports', {'ports': [{'port': 8080, 'name': 'web', 'type': 'http', 'access': 'public'}]})
        if s != 200: raise RuntimeError(f'PUT ports {s}: {d}')
        return
    with open(f'{folder(name)}/inner/docker-compose.yml', 'w') as f: f.write(STARTER.replace('${name}', name))
    rc, _, err = sbx(name, 'env', '-i', 'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', 'HOME=/root', 'docker', 'compose', '-f',
                     '/inner/docker-compose.yml', '--project-name', 'inner', 'up', '-d', '--pull', 'missing', timeout=120)
    if rc: raise RuntimeError(f'inner compose up: {err[-300:]}')

# Docker keeps only its last 256 events, and health checks fill those in seconds: read as they come
events = []
def read_events():
    p = subprocess.Popen(['docker', 'events', '--format', '{{json .}}', '--filter', 'event=create', '--filter', 'event=start', '--filter', 'event=health_status'],
                         stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    atexit.register(p.kill)
    for line in p.stdout:
        try: e = json.loads(line)
        except ValueError: continue
        a = e.get('Actor', {})
        events.append((e['timeNano'] / 1e9, e.get('Type'), e.get('Action', ''), a.get('Attributes', {}).get('name') or a.get('ID', '')))
threading.Thread(target=read_events, daemon=True).start()
def event(name, action, since=0, kind='container'):
    return next((t for t, k, a, n in list(events) if k == kind and n == name and a.startswith(action) and t >= since), None)

def of_project(name):
    q = urllib.parse.quote(json.dumps({'label': [f'com.docker.compose.project={name}']}))
    return [(c['Names'][0][1:], c['Id']) for c in dk('GET', f'/containers/json?all=1&filters={q}')[1]]
def kill(name):
    for _, i in of_project(name): dk('DELETE', f'/containers/{i}?force=1&v=0')

# --------------------------------------------------------------------------------------------------------- 1. a create of today
def phases(name, t0, group):
    logs = lambda: sh('docker', 'compose', 'logs', '--no-color', '--no-log-prefix', '--since', str(int(t0) - 1), 'p9m-executor', 'p9m')[1]
    out = until(lambda: (lambda t: f'[create] {name} ready in' in t and t)(logs()), 5, 0.5)[1] or logs()
    total = {}
    for m in re.finditer(rf'\[create\] {re.escape(name)} (made|ready) in ([\d.]+) s: (.*)', out):
        total[m[1]] = float(m[2])
        for step, secs in re.findall(r'([a-z][a-z ]*?) ([\d.]+) s', m[3]):
            if not (m[1] == 'ready' and step == 'made'): add(group, f"{'executor' if m[1] == 'made' else 'web'}: {step}", float(secs))
    if 'ready' not in total: lost(f"{name}: no [create] line in p9m's log")
    return total

def create(group, template='empty', want_app=False, keep=None):
    """Makes one through p9m's API and watches it from outside; the times are since the request."""
    raw = 'mp' + secrets.token_hex(3); t0 = time.time(); got, seen = {}, {}
    guess = f'p9m-{raw}'
    def ask():
        got['answer'] = api('POST', '/sandboxes', {'name': raw, 'runtime': RUNTIME, 'template': template}); seen['answer'] = time.time()
    refused = lambda: 'answer' in got and got['answer'][0] != 201
    def watch(what, f, step=0.05): seen[what] = until(lambda: refused() or f(), 150, step)[0]
    def the_app():
        if VM and want_app:
            until(lambda: 'answer' in seen, 150, 0.02); until(lambda: refused() or booted(guess), 120, 0.2)
            if not refused(): start_app(guess)
        seen['app'] = app_answers(guess, group, 150, refused)
    jobs = [threading.Thread(target=ask), threading.Thread(target=watch, args=('ssh', lambda: banner(frps_ip(guess)))),
            threading.Thread(target=watch, args=('ready', lambda: booted(guess), 0.2 if VM else 0.05))]  # a machine is asked with docker exec: not so often
    if want_app: jobs.append(threading.Thread(target=the_app))
    for j in jobs: j.start()
    for j in jobs: j.join()
    s, d = got.get('answer', (0, 'no answer'))
    if s != 201: raise RuntimeError(f'create: {s} {d if isinstance(d, str) else d.get("error")}')
    name = d['name']
    if name != guess: raise RuntimeError(f'its name is {name}, not {guess}')
    if keep is not None: keep.append(name)
    total = phases(name, t0, group)
    # What the web does before the executor is asked, and after its own line
    if 'ready' in total: add(group, 'web: before and after its steps (names, limits, quota)', max(0, seen['answer'] - t0 - total['ready']))
    mine = [e for e in list(events) if e[3] == name or e[3].startswith((name + '-', name + '_'))]
    if mine: add(group, "Docker: the request until its first object", mine[0][0] - t0)
    for c, _ in sorted(of_project(name)):
        made, up = event(c, 'create'), event(c, 'start')
        role = c[len(name) + 1:] or 'sandbox'
        if made and up: add(group, f'Docker: {role}, created to started', up - made); add(group, f'Docker: {role} started, since the request', up - t0)
    add(group, 'TOTAL: the API answers', seen['answer'] - t0)
    for k, label in (('ssh', 'TOTAL: SSH answers through the tunnel'), ('ready', f'TOTAL: {READY}'), ('app', "TOTAL: the first app's address answers")):
        if seen.get(k): add(group, label, seen[k] - t0)
        elif k != 'app' or want_app: lost(f'{group}: {label} (150 s)')
    if not want_app:
        # Only then is its Traefik router there: an app put in it would wait for this
        t, _ = until(lambda: event(f'{name}-socat', 'health_status: healthy'), 90)
        if t: add(group, 'TOTAL: socat healthy (its router can be there)', event(f'{name}-socat', 'health_status: healthy') - t0)
        else: lost(f'{name}: socat not healthy within 90 s more')
    return name

# ------------------------------------------------------------------------------------------------------------ 3. what they cost
def cpu_by_name():
    out = collections.Counter()
    for p in glob.glob('/proc/[0-9]*/stat'):
        try: s = open(p).read()
        except OSError: continue
        out[s[s.index('(') + 1:s.rindex(')')]] += sum(int(x) for x in s[s.rindex(')') + 2:].split()[11:13])
    return out
def busy():
    v = [int(x) for x in open('/proc/stat').readline().split()[1:9]]
    return sum(v) - v[3] - v[4]
def cgroup(cid):
    for d in (f'/sys/fs/cgroup/system.slice/docker-{cid}.scope', f'/sys/fs/cgroup/docker/{cid}'):
        if os.path.isdir(d): return d
def cg(cid, f, key=None):
    try: t = open(f'{cgroup(cid)}/{f}').read()
    except OSError: return None
    return int(t) if key is None else next((int(l.split()[1]) for l in t.splitlines() if l.startswith(key + ' ')), None)
def rest(seconds, names):
    """The host at rest for so long. Memory is read with the page cache dropped, so it is what cannot be given back."""
    sh('sync'); open('/proc/sys/vm/drop_caches', 'w').write('3'); time.sleep(2)
    avail = next(int(l.split()[1]) for l in open('/proc/meminfo') if l.startswith('MemAvailable'))
    st = os.statvfs('/var/lib/docker'); disk = (st.f_blocks - st.f_bfree) * st.f_frsize
    boxes = [(n, c, i) for n in names for c, i in of_project(n)]
    u0 = {i: cg(i, 'cpu.stat', 'usage_usec') for _, _, i in boxes}; p0, b0, t0 = cpu_by_name(), busy(), time.time()
    time.sleep(seconds)
    took = time.time() - t0; hz = os.sysconf('SC_CLK_TCK'); p1 = cpu_by_name()
    roles = collections.defaultdict(lambda: [[], [], []])
    for n, c, i in boxes:
        r = roles[c[len(n) + 1:] or 'sandbox']; u1 = cg(i, 'cpu.stat', 'usage_usec')
        if u1 is not None and u0[i] is not None: r[0].append((u1 - u0[i]) / 1e4 / took)
        for k, v in ((1, cg(i, 'memory.current')), (2, cg(i, 'memory.stat', 'anon'))):
            if v is not None: r[k].append(v / 2**20)
    lists = []
    for _ in range(20): t = time.time(); dk('GET', '/containers/json?all=1'); lists.append(time.time() - t)
    return {'avail': avail / 1024, 'disk': disk / 2**20, 'cpu': (busy() - b0) / hz / took * 100, 'list': statistics.median(lists) * 1000, 'roles': roles,
            'daemons': {k: (p1[k] - p0[k]) / hz / took * 100 for k in ('dockerd', 'containerd', 'containerd-shim', 'node')}}
def pss():
    out = collections.Counter()
    for p in glob.glob('/proc/[0-9]*'):
        try:
            comm = open(f'{p}/comm').read().strip()
            if re.search('cloud-hyp|qemu|virtiofsd|shim|sysbox', comm): out[comm] += next(int(l.split()[1]) for l in open(f'{p}/smaps_rollup') if l.startswith('Pss:'))
        except (OSError, StopIteration): pass
    return out
def du(path): return int(sh('du', '-sk', path)[1].split()[0]) / 1024
mean = lambda v: sum(v) / len(v)
def cost(topic, base, r, n):
    fact(topic, f"per sandbox, of {n}: memory {(base['avail'] - r['avail']) / n:.0f} MiB of the host's available, CPU {(r['cpu'] - base['cpu']) / n:.1f}% of a core (the whole host, {base['cpu']:.0f}% without them)")
    for role, (c, m, a) in sorted(r['roles'].items()):
        if m: fact(topic, f"container {role}: {mean(m):.0f} MiB (anonymous {mean(a) if a else 0:.0f}), CPU {mean(c) if c else 0:.2f}%")
    fact(topic, 'daemons, % of a core, without and with them: ' + ', '.join(f"{k} {base['daemons'][k]:.1f} -> {v:.1f}" for k, v in r['daemons'].items()))
    fact(topic, f"Docker's list of all containers: {base['list']:.1f} ms -> {r['list']:.1f} ms")

# ------------------------------------------------------------------------------------------------------- 2. handing one out
original, given_at = {}, {}
def hand_out(name, group):
    """The design's hand-out: inspect, owner and dates in the compose file, incarnation, keys, the marker away."""
    # A real one is given once. Again within a second or so, a VM may still have the keys' file as it was read last:
    # that is measured apart (key_seen), not here
    time.sleep(max(0, given_at.get(name, 0) + 4 - time.time()))
    d = folder(name); f = f'{d}/docker-compose.yml'; key, pub = new_key(); original.setdefault(name, open(f).read())
    open(f'{d}/pool.json', 'w').write('{}'); ip = frps_ip(name)
    t0 = time.time()
    if not (inspect(name) or {}).get('State', {}).get('Running'): raise RuntimeError(f'{name} does not run')
    t1 = time.time()
    text = open(f).read()
    text = re.sub(r'(?m)^(\s*p9m\.owner:).*$', r'\1 "someone@example.test"', text)
    text = re.sub(r'(?m)^(\s*p9m\.created_at:).*$', r"\1 '" + time.strftime('%Y-%m-%dT%H:%M:%S.000Z', time.gmtime()) + "'", text)
    with open(f'{f}.tmp', 'w') as o: o.write(text); o.flush(); os.fsync(o.fileno())
    st = os.stat(f); os.chown(f'{f}.tmp', st.st_uid, st.st_gid); os.chmod(f'{f}.tmp', st.st_mode & 0o777); os.rename(f'{f}.tmp', f)
    # Beside the real one: p9m still takes this sandbox for the one it made
    open(f'{d}/incarnation.measure', 'w').write(secrets.token_hex(16))
    # In place, as p9m does: the sandbox has the file itself mounted
    with open(f'{d}/authorized_keys', 'r+') as o: old = o.read(); o.seek(0); o.write(old + pub); o.truncate()
    os.unlink(f'{d}/pool.json'); t2 = time.time()
    # Few tries, far apart: sshd shuts an address out for 15 s and more after about three refused logins, and all
    # come from one address here (the tunnel's end in the sandbox)
    t3, refusals = None, 0
    for pause in (1.2, 5, 20, 0):
        if login(name, key, ip): t3 = time.time(); break
        refusals += 1; time.sleep(pause)
    given_at[name] = time.time()
    if refusals: fact('refused logins', f'{group}: {name} refused the new key {refusals} times')
    if not t3: lost(f'{group}: {name} never took the new key'); return
    add(group, 'inspect of the sandbox', t1 - t0); add(group, 'files and marker', t2 - t1); add(group, 'TOTAL: given (the marker is gone)', t2 - t0)
    add(group, "TOTAL: SSH login with the owner's new key done", t3 - t0)
    t = time.time(); login(name, key, ip); add(group, 'the same login again (what a login itself takes)', time.time() - t)
    t = time.time(); ok = booted(name); add(group, f'{READY}: one question', time.time() - t)
    if not ok: lost(f'{name}: not ready at its hand-out')

COLD, COLDAPP, POOL, LOAD, OTHER = 'create today, empty', 'create today, with a first app', 'hand-out of a ready one', 'hand-out while others are made', 'rename, label, route'
ready = []

@section('Warm-up (images and the caches filled; not counted)', 60)
def warm():
    name = create('first create of the host (images pulled)', 'empty' if VM else 'starter', want_app=True); kill(name)
if not samples: print('no sandbox could be made'); sys.exit(2)

base = {}
@section('The host without ready sandboxes, 40 s', 60)
def baseline(): time.sleep(10); base.update(rest(40, []))

@section(f'{ROUNDS} creates of today, kept as the ready ones', 60)
def cold():
    for i in range(ROUNDS):
        if left() < BUDGET * 0.55: lost(f'create {i + 1} of {ROUNDS}: no time'); break
        create(COLD, keep=ready)

@section('What two ready ones share', 30)
def shared():
    sha = lambda v: hashlib.sha256(v.encode() if isinstance(v, str) else v).hexdigest()[:10] if v else '-'
    def env(c, k): return next((e.split('=', 1)[1] for e in (inspect(c) or {'Config': {'Env': []}})['Config']['Env'] if e.startswith(k + '=')), '')
    def read(p):
        try: return open(p).read().strip()
        except OSError: return ''
    def secret(n):
        d = folder(n); return {'frp token': env(n, 'FRP_TOKEN'), "password of frps's API": env(f'{n}-socat', 'FRPS_API_AUTH'), "Docker server's key": read(f'{d}/certs/server/key.pem'),
                               "Docker client's key": read(f'{d}/certs/client/key.pem'), 'generated SSH private key': read(f'{d}/ssh-key'), 'registry password (its hash)': read(f'{d}/registry.hash')}
    def ids(n):
        x = lambda c: sbx(n, 'sh', '-c', c)[1].strip()
        out = {'/etc/machine-id': x('cat /etc/machine-id 2>/dev/null'), '/var/lib/dbus/machine-id': x('cat /var/lib/dbus/machine-id 2>/dev/null'), 'boot_id': x('cat /proc/sys/kernel/random/boot_id'),
               'systemd random seed': x('sha256sum /var/lib/systemd/random-seed 2>/dev/null | cut -c1-64'), 'SSH host keys': ''.join(sorted(read(p) for p in glob.glob(f'{folder(n)}/ssh-host-keys/*.pub')))}
        if not VM: out["Docker's own ID"] = json.loads(inner_docker(n, frps_ip(n), '/info')).get('ID', '')
        return out
    a, b = ready[0], ready[1]; image = inspect(a)['Config']['Image']; root = '/vm/rootfs' if RUNTIME == 'qemu' else ''
    host = {'/etc/machine-id': read('/etc/machine-id'), 'boot_id': read('/proc/sys/kernel/random/boot_id')}
    baked = {'/etc/machine-id': sh('docker', 'run', '--rm', '--network', 'none', '--entrypoint', 'cat', image, f'{root}/etc/machine-id')[1].strip()}
    fact('shared', 'host keys in the image: ' + (sh('docker', 'run', '--rm', '--network', 'none', '--entrypoint', 'sh', image, '-c', f'ls {root}/etc/ssh/ssh_host_* 2>/dev/null')[1].strip().replace('\n', ' ') or 'none'))
    for get in (ids, secret):
        one, two = get(a), get(b)
        for k in one:
            v = one[k]
            verdict = 'not there' if not v and not two[k] else 'THE SAME in both' if v == two[k] else 'different'
            if v and v == host.get(k): verdict += ", THE HOST'S"
            if v and v == baked.get(k): verdict += ", THE IMAGE'S"
            fact('shared', f'{k}: {verdict} ({sha(v)}, {sha(two[k])})')
    logs = {c: ''.join(sh('docker', 'logs', c)[1:]) for c, _ in of_project(a)}
    for s in ('p9m', 'p9m-executor', 'docker-filter', 'traefik', 'sablier'): logs[s] = sh('docker', 'compose', 'logs', '--no-color', '--no-log-prefix', s)[1]
    for k, v in secret(a).items():
        # A key: a line from its middle. The part after "p9m:" of the API's user and password
        probe = v.splitlines()[len(v.splitlines()) // 2] if '\n' in v else v.split(':', 1)[-1] if k.startswith('password') else v
        where = [c for c, t in logs.items() if len(probe) > 12 and probe in t]
        fact('known before', f"{k}: {'in the log of ' + ', '.join(where) if where else 'in no log'}")
    fact('known before', 'log lines from before an owner: ' + ', '.join(f'{c[len(a) + 1:] or "sandbox"} {len(logs[c].splitlines())}' for c, _ in of_project(a)))
    st = os.stat(folder(a)); fact('known before', f'its folder on the host: mode {st.st_mode & 0o777:o}, {st.st_uid}:{st.st_gid}')
    nets = inspect(a)['NetworkSettings']['Networks']; fact('known before', 'its addresses are fixed at the fill: ' + ', '.join(f"{k.replace(a, '<name>')} {v['IPAddress']}" for k, v in nets.items()))
    fact('known before', f'a visit to its app address before it is given: HTTP {web(app_host(a))[0]}')
    if not VM:
        ok, why = None, 'no answer'
        try: ok = inner_docker(a, frps_ip(a), cert=False)
        except Exception as e: why = type(e).__name__
        fact('known before', 'its Docker without a client certificate: ' + ('ANSWERS' if ok else f'refused ({why})'))
    # What it reads, not only that it connects: the egress gateway takes every connection first
    out = sbx(b, 'bash', '-c', f'timeout 5 bash -c "exec 3<>/dev/tcp/{frps_ip(a)}/22; head -c 4 <&3"')[1]
    fact('known before', f"another sandbox reaches this one's SSH port at frps directly: {'YES' if out.startswith('SSH-') else 'no'}")

@section('The cost of ready ones, 40 s', 70)
def at_rest():
    time.sleep(10); r = rest(40, ready); cost('at rest', base, r, len(ready))
    fact('at rest', f"disk, per sandbox: {(r['disk'] - base['disk']) / len(ready):.0f} MiB of the file system, its folder {mean([du(folder(n)) for n in ready]):.1f} MiB; {len(of_project(ready[0]))} containers")
    p = pss()
    if p: fact('at rest', 'processes on the host, PSS for all together: ' + ', '.join(f'{k} {v / 1024:.0f} MiB' for k, v in p.most_common()))

@section('The same, paused', 60)
def paused():
    ids = {n: [i for _, i in of_project(n)] for n in ready}; whole = False
    try:
        for n in ready:
            for i in ids[n]:
                s, d = dk('POST', f'/containers/{i}/pause')
                if s != 204: fact('paused', f'pause refused: {d}'); return
        whole = True; time.sleep(5); r = rest(20, ready); r['roles'] = {}; cost('paused', base, r, len(ready))
    finally:
        for n in ready:
            t = time.time()
            for i in ids[n]: dk('POST', f'/containers/{i}/unpause')
            if not whole: continue
            t1 = time.time(); add(POOL, 'paused before: unpause of its containers', t1 - t)
            t2, _ = until(lambda: banner(frps_ip(n)) and booted(n), 60, 0.02)
            if t2: add(POOL, 'paused before: until SSH and it answer', t2 - t)
            else: lost(f'{n} does not answer after its pause')

@section('Ready ones handed out, then a first app in each', 60)
def give():
    for n in ready:
        hand_out(n, POOL); t = time.time(); start_app(n); add(POOL, 'a first app: started', time.time() - t)
        t2 = app_answers(n, 'a first app in a ready one', 60)
        if t2: add(POOL, "a first app: from its start until its address answers", t2 - t)
        else: lost(f"{n}: its app's address never answered")
    for _ in range(4):
        for n in ready: hand_out(n, 'hand-out again, of the same ones')

@section("How soon a sandbox sees its keys' file rewritten", 40)
def key_seen():
    n = ready[0]; f = f'{folder(n)}/authorized_keys'
    sees = lambda word: sbx(n, 'grep', '-c', word, KEYS)[1].strip() == '1'
    if sbx(n, 'test', '-r', KEYS)[0]: lost(f'{KEYS} is not in the sandbox'); return
    for what, wait in (('read just before', 0), ('not read for 5 s', 5)):
        for _ in range(4):
            word = secrets.token_hex(8); sees(word); time.sleep(wait)
            with open(f, 'r+') as o: old = o.read(); o.seek(0); o.write(f'{old}# {word}\n'); o.truncate()
            t = time.time(); t1, _ = until(lambda: sees(word), 20, 0.02)
            if t1: add("the keys' file rewritten", f'{what}: until the sandbox reads the new one (docker exec included)', t1 - t)
            else: lost(f"the keys' file, {what}: not seen within 20 s")

@section('Creates of today with a first app', 60)
def cold_app():
    for _ in range(min(ROUNDS, 3)):
        if left() < 170: lost('a create with an app: no time'); break
        kill(create(COLDAPP, 'empty' if VM else 'starter', want_app=True))

@section('Hand-outs while one, then two are being made', 60)
def contention():
    for n in (1, 2):
        if left() < 110: lost(f'{n} fills at once: no time'); return
        made = []; group = f'{n} made at once'
        jobs = [threading.Thread(target=lambda: made.append(create(group))) for _ in range(n)]
        for j in jobs: j.start()
        # Not after the last one answers everywhere: then the host is calm again
        turn = 0
        while any(j.is_alive() for j in jobs) and time.time() - BEGAN < BUDGET: hand_out(ready[turn % len(ready)], f'{LOAD} ({n})'); turn += 1; time.sleep(0.5)
        for j in jobs: j.join()
        if len(made) < n: lost(f'{group}: {n - len(made)} failed')
        for m in made: kill(m)

@section("Hidden from p9m's lists, then shown (Traefik gets the access rule from p9m every 2 s)", 45)
def hidden():
    n = ready[0]; d = folder(n); h = f'{os.path.dirname(d)}/.measure-{n}'
    for i in range(3):
        t = time.time(); os.rename(d, h)
        try:
            gone, _ = until(lambda: not app(app_host(n)), 15)
            fact('hidden', f"round {i + 1}: hidden, its address answers {'no more after %.1f s' % (gone - t) if gone else 'on for 15 s'} (then HTTP {web(app_host(n))[0]})")
        finally: os.rename(h, d)
        t = time.time(); back, _ = until(lambda: app(app_host(n)), 30)
        if back: add(POOL, "shown to p9m again: until its app's address answers", back - t)
        else: lost('its address after it was shown again')

# ------------------------------------------------------------------------------------------------------ 4. a rename, a label
def compose(name, file, *args):
    """docker compose as p9m runs it: in the executor, through the Docker filter."""
    d = '/' + os.path.dirname(folder(name))
    return sh('docker', 'compose', 'exec', '-T', 'p9m-executor', 'docker', 'compose', '-p', name, '-f', f'{d}/{name}/{file}', *args)
last = lambda s: (s.strip().splitlines() or [''])[-1][:240]

@section('What a rename or a new label needs', 60)
def rename():
    n = ready[0]; raw = n.split('-', 1)[1]; new = 'mn' + secrets.token_hex(3); d = folder(n); f = f'{d}/docker-compose.yml'; text = original.get(n) or open(f).read()
    edits = [('nothing (the control)', lambda t: t),
             ('the owner label', lambda t: re.sub(r'(?m)^(\s*p9m\.owner:).*$', r'\1 "someone@example.test"', t)),
             ("the router's rule (socat's label)", lambda t: re.sub(rf'(routers\.frps-{n}\.rule:.*){raw}', rf'\g<1>({raw}|{new})', t)),  # both names: the old address must go on
             ("an alias more on traefik-net (frps)", lambda t: re.sub(rf"(?m)^(\s*)- (['\"]?){n}\2$", rf'\1- {n}\n\1- {new}', t)),
             ("the sandbox's environment (FRP_SERVER_ADDR)", lambda t: t.replace(f'FRP_SERVER_ADDR: {n}', f'FRP_SERVER_ADDR: {new}'))]
    for what, edit in edits:
        t = edit(text)
        if t == text and not what.startswith('nothing'): lost(f'{what}: not found in the compose file'); continue
        with open(f'{d}/measure.yml', 'w') as o: o.write(t)
        rc, out, err = compose(n, 'measure.yml', 'up', '-d', '--dry-run')
        again = sorted(set(re.findall(r'Container (\S+)\s+Recreate\b', out + err)))
        fact('changed in the file', f"{what}: {'made anew: ' + ', '.join(c.replace(n, '<name>') for c in again) if again else 'nothing made anew'}{'' if rc == 0 else f' (exit {rc}: {last(err)})'}")
    os.unlink(f'{d}/measure.yml')
    rc, out, err = sh('docker', 'update', '--label-add', 'a=b', n); fact('on a running one', f'docker update of a label: exit {rc}, {last(err)}')
    s, r = dk('POST', f'/containers/{n}/update', {'Labels': {'measure': 'x'}})
    fact('on a running one', f"labels through the API: HTTP {s}, and the label is {'there' if 'measure' in inspect(n)['Config']['Labels'] else 'not there'}")
    see = lambda: sbx(n, 'sh', '-c', 'echo $(nproc) CPUs, $(grep MemTotal /proc/meminfo)')[1].strip()
    old = inspect(n)['HostConfig']; before = see(); t = time.time()
    s, r = dk('POST', f'/containers/{n}/update', {'NanoCpus': 10**9, 'Memory': 3 * 2**30, 'MemorySwap': 3 * 2**30})
    fact('on a running one', f'1 CPU and 3 GiB by docker update: HTTP {s} in {(time.time() - t) * 1000:.0f} ms {r if s != 200 else ""}; inside {before} -> {see()}')
    dk('POST', f'/containers/{n}/update', {'NanoCpus': old['NanoCpus'], 'Memory': old['Memory'], 'MemorySwap': old['MemorySwap']})
    t = time.time(); s, r = dk('POST', f'/containers/{n}/rename?name=p9m-{new}'); took = time.time() - t
    fact('on a running one', f"docker rename: HTTP {s} in {took * 1000:.0f} ms; its compose project is still {((inspect(f'p9m-{new}') or {}).get('Config', {}).get('Labels') or {}).get('com.docker.compose.project')}, its app {'answers' if app(app_host(n)) else 'does not answer'}")
    dk('POST', f'/containers/p9m-{new}/rename?name={n}')
    def after(what, act):
        """The act, then until its SSH, itself and its app answer again."""
        t = time.time(); rc, out, err = act(); add(OTHER, f'{what}: the command', time.time() - t)
        if rc: fact('refused', f'{what}: exit {rc}, {last(err)}'); return False
        t1, _ = until(lambda: banner(frps_ip(n)) and booted(n), 90); t2 = app_answers(n, what, 90)
        if t1: add(OTHER, f'{what}: until SSH and it answer again', t1 - t)
        if t2: add(OTHER, f'{what}: until its app answers again', t2 - t)
        if not (t1 and t2): lost(f'{what}: it did not come back whole within 90 s')
        return True
    def alias(names):
        s, r = dk('POST', '/networks/traefik-net/disconnect', {'Container': f'{n}-frps', 'Force': False})
        if s == 200: s, r = dk('POST', '/networks/traefik-net/connect', {'Container': f'{n}-frps', 'EndpointConfig': {'Aliases': names}})
        return (0 if s == 200 else s), '', str(r)
    after('frps on traefik-net under one more name (disconnect, connect)', lambda: alias([n, f'p9m-{new}']))
    fact('on a running one', f"the new name on traefik-net: {last(sh('docker', 'exec', f'{n}-socat', 'nslookup', f'p9m-{new}')[1])}")
    for service, i in (('frps', 3), ('socat', 2)):
        if left() < 45: lost(f'{service} made anew: no time'); break
        with open(f, 'w') as o: o.write(edits[i][1](text))
        what = f'{service} alone made anew with {"the alias" if service == "frps" else "the label"}'
        def up(): return compose(n, 'docker-compose.yml', 'up', '-d', '--no-deps', '--pull', 'never', service)
        if not after(what, up):
            after(f'{what}, past the filter', lambda: sh('docker', 'compose', '-p', n, '-f', f, 'up', '-d', '--no-deps', '--pull', 'never', service))
        with open(f, 'w') as o: o.write(text)
        if service == 'socat' and compose(n, 'docker-compose.yml', 'up', '-d', '--no-deps', '--pull', 'never', service)[0]: lost('socat put back')
    until(lambda: app(app_host(n)), 60)
    # A new address by a file: Traefik watches the folder; frps knows only the old host, so the route rewrites it
    host = app_host(n, new); route = f'dynamic/measure-{new}.yml'
    def write_route(to):
        with open(f'{route}.tmp', 'w') as o:
            o.write(f'http:\n  routers:\n    {new}:\n      rule: "Host(`{host}`)"\n      priority: 1000\n      entryPoints: [web]\n      middlewares: [{new}]\n      service: {new}\n'
                    f'  middlewares:\n    {new}:\n      headers:\n        customRequestHeaders:\n          Host: "{to}"\n  services:\n    {new}:\n      loadBalancer:\n        servers:\n          - url: "http://{n}-socat:8080"\n')
        os.rename(f'{route}.tmp', route)
    try:
        for _ in range(3):
            t = time.time(); write_route(app_host(n)); t1, _ = until(lambda: app(host), 30)
            if t1: add(OTHER, 'a route by file to the old host: until the new address answers', t1 - t)
            else: lost('the route by file'); break
            os.unlink(route); until(lambda: not app(host), 20)
        # What in it knows its name, and what a new one costs
        names = sbx(n, 'sh', '-c', f'timeout 20 grep -rlsF {raw} /etc /run /root /usr/local/etc 2>/dev/null | head -20')[1].split()
        fact('on a running one', f"files in it that hold its name: {', '.join(names) or 'none found'}")
        if left() < 40: lost('a restart under the new name: no time'); return
        with open(f'{d}/instance-name', 'r+') as o: o.write(new); o.truncate()
        write_route(host); t = time.time(); s, r = dk('POST', f'/containers/{n}/restart?t=30')
        add(OTHER, 'the sandbox restarted under a new name: the restart', time.time() - t)
        if s != 204: fact('refused', f'restart: HTTP {s} {r}')
        # A machine: its little server is gone with the restart, and its ports' file still names the old address
        t1, _ = until(lambda: booted(n) and banner(frps_ip(n)) if VM else app(host), 90)
        if t1: add(OTHER, f"the sandbox restarted under a new name: until {'SSH and systemd answer' if VM else 'its app answers there'}", t1 - t)
        else: lost('it did not come back under the new name after a restart')
    finally:
        if os.path.exists(route): os.unlink(route)

# --------------------------------------------------------------------------------------------------------------- the tables
def med(group, what):
    v = samples.get((group, what)); return statistics.median(v) if v else None
out = [f'## Pool measurement: {RUNTIME}', '', f"{os.cpu_count()} CPUs, {os.sysconf('SC_PAGE_SIZE') * os.sysconf('SC_PHYS_PAGES') / 2**30:.0f} GiB; {len(ready)} ready ones; seconds", '']
for g in dict.fromkeys(g for g, _ in samples):
    out += [f'### {g}', '', '| What | Median | Worst | n |', '|---|---|---|---|']
    out += [f'| {w} | {statistics.median(v):.2f} | {max(v):.2f} | {len(v)} |' for (gg, w), v in samples.items() if gg == g] + ['']
if facts: out += ['### Found', '', '| About | What |', '|---|---|'] + [f"| {a} | {b.replace('|', '/')} |" for a, b in facts] + ['']
# How often a pool of k is empty when one is asked for: one refill at a time, askings at random (M/M/1 with k places)
full = [m for m in (med(COLD, 'TOTAL: the API answers'), med(COLD, 'TOTAL: SSH answers through the tunnel'), med(COLD, f'TOTAL: {READY}'), med(COLD, 'TOTAL: socat healthy (its router can be there)')) if m]
if full:
    T = max(full); out += [f'### How many (calculated: a refill takes {T:.0f} s here, askings at random)', '', '| Creates an hour | pool of 1 empty | 2 | 3 |', '|---|---|---|---|']
    for rate in (4, 20, 60):
        r = rate * T / 3600; out.append(f'| {rate} | ' + ' | '.join(f'{r**k / sum(r**i for i in range(k + 1)) * 100:.1f}%' for k in (1, 2, 3)) + ' |')
    out.append('')
out += ['Time by part: ' + ', '.join(f'{t.split(",")[0]} {s:.0f} s' for t, s in sections)]
if missing: out += ['', '**Not measured:**', ''] + [f'- {m}' for m in missing]
print('\n' + '\n'.join(out))
if os.environ.get('GITHUB_STEP_SUMMARY'):
    with open(os.environ['GITHUB_STEP_SUMMARY'], 'a') as f: f.write('\n'.join(out) + '\n')
sys.exit(1 if missing else 0)
PY
