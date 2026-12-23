# MEASUREMENT ONLY (branch measure/create-3s, never merged): shared by image.py and stack.py. Runs on a CI runner, as root
import collections, http.client, json, os, socket, ssl, statistics, subprocess, threading, time
if os.environ.get('CI') != 'true': raise SystemExit('only on a CI runner')
HZ = os.sysconf('SC_CLK_TCK')
def sh(*cmd, timeout=180, check=False):
    r = subprocess.run(cmd, stdin=subprocess.DEVNULL, capture_output=True, text=True, errors='replace', timeout=timeout)
    if check and r.returncode: raise RuntimeError(f"{' '.join(cmd)[:300]}: {r.stderr[-800:]}")
    return r.stdout
class Unix(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX); self.sock.settimeout(self.timeout); self.sock.connect('/var/run/docker.sock')
def dk(method, path, body=None):
    c = Unix('localhost', timeout=180)
    try:
        c.request(method, path, json.dumps(body) if body is not None else None, {'Content-Type': 'application/json'})
        r = c.getresponse(); raw = r.read()
    finally: c.close()
    try: return r.status, json.loads(raw)
    except ValueError: return r.status, raw.decode(errors='replace')
def inspect(c):
    s, d = dk('GET', f'/containers/{c}/json'); return d if s == 200 else None
def busy():
    v = [int(x) for x in open('/proc/stat').readline().split()[1:9]]; return (sum(v) - v[3] - v[4]) / HZ
def procs():
    """CPU seconds so far of the daemons a create uses, their ended children not counted"""
    out = collections.Counter()
    for p in os.listdir('/proc'):
        if not p.isdigit(): continue
        try: s = open(f'/proc/{p}/stat').read()
        except OSError: continue
        n = s[s.index('(') + 1:s.rindex(')')]
        if n in ('dockerd', 'containerd', 'sysbox-fs', 'sysbox-mgr'): out[n] += sum(int(x) for x in s[s.rindex(')') + 2:].split()[11:13]) / HZ
    return out
def cg(cid):
    """CPU seconds of a container, everything in it included"""
    for d in (f'/sys/fs/cgroup/system.slice/docker-{cid}.scope', f'/sys/fs/cgroup/docker/{cid}'):
        try: return int(open(d + '/cpu.stat').readline().split()[1]) / 1e6
        except OSError: pass
def banner(ip, port=22):
    with socket.create_connection((ip, port), 1) as s:
        s.settimeout(1); return s.recv(64).startswith(b'SSH-')
def ping(ip, certs, host):
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT); ctx.load_verify_locations(f'{certs}/ca.pem'); ctx.load_cert_chain(f'{certs}/cert.pem', f'{certs}/key.pem')
    with socket.create_connection((ip, 2376), 1) as raw:
        raw.settimeout(2)
        with ctx.wrap_socket(raw, server_hostname=host) as s:
            s.sendall(b'GET /_ping HTTP/1.0\r\nHost: x\r\n\r\n'); return b' 200 ' in s.recv(200)
class Watch:
    """Asks until it is so; at[what] is when"""
    def __init__(self): self.at, self.threads, self.stop = {}, [], False
    def add(self, what, f, step=0.02, timeout=120):
        def go():
            end = time.time() + timeout
            while not self.stop and time.time() < end:
                try:
                    if f(): self.at[what] = time.time(); return
                except Exception: pass
                time.sleep(step)
        t = threading.Thread(target=go, daemon=True); t.start(); self.threads.append(t)
    def wait(self): [t.join() for t in self.threads]
class Table:
    def __init__(self): self.v = collections.OrderedDict()
    def add(self, group, what, x):
        if x is not None: self.v.setdefault(group, collections.OrderedDict()).setdefault(what, []).append(x)
    def text(self):
        out = []
        for g, rows in self.v.items():
            out.append(f'## {g}')
            for w, x in rows.items(): out.append(f'{w} | {statistics.median(x):.2f} | {min(x):.2f}-{max(x):.2f} | n{len(x)}')
        return '\n'.join(out)
LOAD = []
def load(n):
    """n containers that each keep one core busy, as other sandboxes would"""
    for i in range(n):
        LOAD.append(f'measure-load-{i}'); sh('docker', 'run', '-d', '--init', '--name', LOAD[-1], 'ghcr.io/csakaszamok/alpine:3.22', 'sh', '-c', 'while :; do :; done', check=True)
    if n: time.sleep(3)
def unload():
    if LOAD: sh('docker', 'rm', '-f', *LOAD); LOAD.clear()
def out(name, text):
    os.makedirs('measure/out', exist_ok=True)
    with open(f'measure/out/{name}.txt', 'a') as f: f.write(text + '\n')
    print(text, flush=True)
