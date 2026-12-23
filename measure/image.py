# MEASUREMENT ONLY: foxglove's -sysbox image started as p9m starts it, without p9m: what each step takes, and what the
# patches in measure/foxglove save. All variants in turn, ROUNDS times, on an idle host and with 1.5 busy processes a core
import glob, os, re, secrets, sys, time, datetime
sys.path.insert(0, 'measure'); from lib import *
ORIG = 'ghcr.io/csakaszamok/foxglove:0.15.0-sysbox'; PATCHED = 'measure/foxglove'; FRPS = 'ghcr.io/fatedier/frps:v0.62.1'
ROUNDS = int(os.environ.get('ROUNDS', '10'))
VARIANTS = [v.strip() for v in os.environ['VARIANTS'].split(';') if v.strip()]
W = os.path.abspath('measure/work'); C = f'{W}/certs'
def setup():
    os.makedirs(C, exist_ok=True)
    for i in (ORIG, FRPS, 'ghcr.io/csakaszamok/alpine:3.22'): sh('docker', 'pull', '-q', i, check=True, timeout=300)
    sh('docker', 'build', '-q', '-t', PATCHED, 'measure/foxglove', check=True)
    s = f'''cd {C}; openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.pem -days 9 -subj /CN=ca -addext basicConstraints=critical,CA:TRUE 2>/dev/null
for n in server client; do openssl req -newkey rsa:2048 -nodes -keyout $n.key -out $n.csr -subj /CN=$n 2>/dev/null
printf 'subjectAltName=DNS:box\\nextendedKeyUsage=serverAuth,clientAuth\\n' > ext; openssl x509 -req -in $n.csr -CA ca.pem -CAkey ca.key -CAcreateserial -out $n.pem -days 9 -extfile ext 2>/dev/null; done
mkdir -p s c; cp ca.pem s/; cp server.pem s/cert.pem; cp server.key s/key.pem; cp ca.pem c/; cp client.pem c/cert.pem; cp client.key c/key.pem'''
    sh('sh', '-c', s, check=True)
    open(f'{W}/daemon.json', 'w').write(json.dumps({'hosts': ['unix:///var/run/docker.sock', 'tcp://0.0.0.0:2376'], 'tls': True, 'tlsverify': True, 'tlscacert': '/certs/server/ca.pem', 'tlscert': '/certs/server/cert.pem', 'tlskey': '/certs/server/key.pem',
        'registry-mirrors': ['http://registry-cache:5000'], 'insecure-registries': ['registry-cache:5000'], 'log-driver': 'json-file', 'log-opts': {'max-size': '10m', 'max-file': '3'}}))
    open(f'{W}/name', 'w').write('box')
    open(f'{W}/frps.toml', 'w').write('bindPort = 65000\nvhostHTTPPort = 65080\n[auth]\ntoken = "t"\n')
def stamp(line):
    t, _, rest = line.partition(' ')
    m = re.match(r'(.*)\.(\d+)Z$', t)
    return (datetime.datetime.fromisoformat(m[1] + '+00:00').timestamp() + float('0.' + m[2]), rest) if m else (None, line)
def one(variant, group, T, show=False):
    """variant: orig, or the patched image with this P9M_FAST ('-': none)"""
    n = 'mc' + secrets.token_hex(3); d = f'{W}/{n}'; os.makedirs(f'{d}/hostkeys'); os.makedirs(f'{d}/inner')
    sh('docker', 'network', 'create', n, check=True)
    sh('docker', 'run', '-d', '--name', f'{n}-frps', '--network', n, '-v', f'{W}/frps.toml:/etc/frp/frps.toml:ro', FRPS, '-c', '/etc/frp/frps.toml', check=True)
    fip = inspect(f'{n}-frps')['NetworkSettings']['Networks'][n]['IPAddress']
    vols = [x for v, p in (('docker', '/var/lib/docker'), ('opt', '/opt'), ('root', '/root'), ('home', '/home'), ('srv', '/srv')) for x in ('-v', f'{n}-{v}:{p}')]
    fast = [] if variant == 'orig' else ['-e', f"P9M_FAST={'' if variant == '-' else variant}"]
    time.sleep(0.5)
    b0, p0, t0 = busy(), procs(), time.time()
    cid = sh('docker', 'create', '--name', n, '--network', n, '--runtime', 'sysbox-runc', '--init', '--cpus', '2', '--memory', '4g', '--memory-swap', '4g', '--pids-limit', '4096',
       '-e', f'FRP_SERVER_ADDR={n}-frps', '-e', 'FRP_SERVER_PORT=65000', '-e', 'FRP_TOKEN=t', '-e', 'BASE_DOMAIN=lvh.me', *fast, *vols,
       '-v', f'{C}/s:/certs/server:ro', '-v', f'{W}/name:/etc/instance/name:ro', '-v', f'{d}/hostkeys:/etc/ssh/host-keys', '-v', f'{d}/inner:/inner:ro', '-v', f'{W}/daemon.json:/etc/docker/daemon.json:ro',
       ORIG if variant == 'orig' else PATCHED, check=True).strip()
    t1 = time.time()
    sh('docker', 'start', n, check=True); t2 = time.time()
    ip = inspect(n)['NetworkSettings']['Networks'][n]['IPAddress']
    w = Watch()
    w.add('sshd answers', lambda: banner(ip)); w.add('SSH through the tunnel', lambda: banner(fip))
    w.add('inner Docker answers', lambda: ping(ip, f'{C}/c', 'box')); w.add('inner Docker through the tunnel', lambda: ping(fip, f'{C}/c', 'box'))
    w.wait(); end = time.time(); b1, p1, c1 = busy(), procs(), cg(cid)
    began = stamp(inspect(n)['State']['StartedAt'] + ' ')[0]
    T.add(group, 'docker create', t1 - t0); T.add(group, 'docker start', t2 - t1)
    for k in ('sshd answers', 'SSH through the tunnel', 'inner Docker answers', 'inner Docker through the tunnel'):
        if k in w.at: T.add(group, f'{k} (since create)', w.at[k] - t0)
        else: out('errors', f'{group}: {k} never; {sh("docker", "logs", "--tail", "30", n)}')
    T.add(group, 'CPU s of the container until then', c1); T.add(group, 'CPU s of the whole host until then', b1 - b0)
    for k in p1: T.add(group, f'CPU s of {k}', p1[k] - p0[k])
    log = subprocess.run(['docker', 'logs', '-t', n], capture_output=True, text=True, errors='replace'); lines = sorted(filter(None, (log.stdout + log.stderr).split('\n')))
    last = 0
    for l in lines:
        t, rest = stamp(l)
        if t is None: continue
        if rest.startswith('@@ ') and ' ' in rest[3:]:
            _, name, u = rest.split()
            T.add(group, f'  @{name}: s since the start', t - began); T.add(group, f'  @{name}: container CPU s', int(u) / 1e6)
        else:
            for k, p in (('dockerd: starting up', 'msg="Starting up"'), ('dockerd: containerd is up', 'containerd successfully booted'), ('dockerd: loading containers', 'msg="Loading containers: start'), ('dockerd: containers loaded', 'msg="Loading containers: done'), ('dockerd: initialized', 'Daemon has completed initialization'), ('dockerd: listens', 'API listen on /var/run/docker.sock'), ('supervisord started', 'supervisord started with pid'), ('frpc logged in', 'login to server success')):
                if p in rest: T.add(group, f'  ={k}: s since the start', t - began)
    if show:
        out('log', f'#### {group}')
        for l in lines:
            t, rest = stamp(l)
            if t is not None: out('log', f'{t - began:7.3f} {rest[:230]}')
    sh('docker', 'rm', '-f', '-v', n, f'{n}-frps'); sh('docker', 'network', 'rm', n); sh('docker', 'volume', 'rm', *vols[1::2] and [v.split(':')[0] for v in vols[1::2]])
setup()
print(sh('docker', 'info')[:3000])
one('orig', 'warm-up', Table()); one('-', 'warm-up', Table())
if os.environ.get('SHOW'):
    for v in os.environ['SHOW'].split(';'): one(v, v, Table(), True)
for n, what in ((0, 'idle'), (int(os.cpu_count() * 1.5), 'busy')):
    T = Table(); load(n)
    try:
        for r in range(ROUNDS):
            for v in VARIANTS[r % len(VARIANTS):] + VARIANTS[:r % len(VARIANTS)]: one(v, f'{what} {v}', T)
    finally: unload(); out('table', T.text())
