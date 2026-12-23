# MEASUREMENT ONLY: creates through p9m on a running stack, seen from outside. VARIANTS: label=image[,fast] ; ...
#   image: orig, or a P9M_FAST list for measure/foxglove (sysbox), a VMFAST list for measure/vm (sysbox-vm); fast: with p9m's own patch (services/.fast)
import atexit, glob, os, re, secrets, sys, time, datetime
sys.path.insert(0, 'measure'); from lib import *
RUNTIME = os.environ['RUNTIME']; VM = RUNTIME == 'sysbox-vm'; TOKEN = os.environ['P9M_TOKEN']; ROUNDS = int(os.environ.get('ROUNDS', '10'))
TAG = 'ghcr.io/csakaszamok/foxglove:0.15.0-' + RUNTIME
DIR = 'measure/vm' if VM else 'measure/foxglove'
VARIANTS = [v.strip() for v in os.environ['VARIANTS'].split(';') if v.strip()]
def api(method, path, body=None):
    c = http.client.HTTPConnection('127.0.0.1', 8081, timeout=200)
    try:
        c.request(method, path, json.dumps(body) if body else None, {'Authorization': f'Bearer {TOKEN}', 'Content-Type': 'application/json'}); r = c.getresponse(); raw = r.read()
    finally: c.close()
    try: return r.status, json.loads(raw)
    except ValueError: return r.status, raw.decode(errors='replace')
events = []
def read_events():
    p = subprocess.Popen(['docker', 'events', '--format', '{{json .}}', '--filter', 'event=create', '--filter', 'event=start'], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    atexit.register(p.kill)
    for l in p.stdout:
        e = json.loads(l); a = e.get('Actor', {}); events.append((e['timeNano'] / 1e9, e.get('Type'), e['Action'], a.get('Attributes', {}).get('name') or a.get('ID', '')))
threading.Thread(target=read_events, daemon=True).start()
images = {}
def use(variant):
    name, _, rest = variant.partition('=')
    image, *flags = rest.split('+')
    if image not in images:
        if image == 'orig':
            sh('docker', 'pull', '-q', TAG, check=True, timeout=300); sh('docker', 'tag', TAG, 'measure/orig-' + RUNTIME, check=True); images[image] = 'measure/orig-' + RUNTIME
        else:
            images[image] = f'measure/{len(images)}-{RUNTIME}'; sh('docker', 'build', '-q', '--build-arg', 'BASE=measure/orig-' + RUNTIME, '--build-arg', f"FAST={'' if image == '-' else image}", '-t', images[image], DIR, check=True, timeout=300)
    sh('docker', 'tag', images[image], TAG, check=True)
    if 'fast' in flags: open('services/.fast', 'w').write(' '.join(flags))
    elif os.path.exists('services/.fast'): os.unlink('services/.fast')
    # shares: p9m's executor and docker-filter go before the other containers; host: Docker, containerd and Sysbox too
    want = (8192 if 'shares' in flags else 1024, 1000 if 'host' in flags else 100)
    if want != weights[0]:
        for s in ('p9m-executor', 'docker-filter'): sh('docker', 'update', '--cpu-shares', str(want[0]), sh('docker', 'compose', 'ps', '-q', s, check=True).strip(), check=True)
        for s in ('docker', 'containerd', 'sysbox-fs', 'sysbox-mgr'): sh('systemctl', 'set-property', '--runtime', s + '.service', f'CPUWeight={want[1]}', check=True)
        weights[0] = want
    return name
weights = [None]
def frps_ip(n):
    d = inspect(n + '-frps'); ip = d and d['State']['Running'] and d['NetworkSettings']['Networks'].get('traefik-net', {}).get('IPAddress')
    if not ip: raise RuntimeError('no address')
    return ip
def life(n, d, group):
    """Do the replaced parts still do what they did: a program that dies comes back, a stop cleans and ends by itself, a start works"""
    sh('docker', 'exec', n, 'pkill', '-x', 'frpc'); t = time.time(); time.sleep(0.3); w = Watch(); w.add('back', lambda: banner(frps_ip(n)), timeout=30); w.wait()
    out('life', f"{group}: frpc killed, SSH through the tunnel again after {w.at.get('back', 0) - t:.1f} s")
    if VM:
        for c in ('loginctl list-seats --no-legend; echo code $?', 'systemctl is-active systemd-logind', 'systemctl --failed --no-legend', 'dpkg -l libpam-systemd 2>&1 | tail -1', 'systemctl show -p After ssh.service'):
            t = time.time(); r = subprocess.run(['docker', 'exec', n, 'sh', '-c', c], capture_output=True, text=True); out('life', f"{group}: {c}: {(r.stdout + r.stderr).strip()[:300]} ({time.time() - t:.1f} s)")
    t = time.time(); sh('docker', 'stop', '-t', '180', n); x = inspect(n)['State']
    out('life', f"{group}: docker stop {time.time() - t:.1f} s, exit code {x['ExitCode']}, " + ' / '.join(l[:200] for l in (sh('sh', '-c', f'docker logs --tail 40 {n} 2>&1')).split('\n') if 'p9m-prune' in l or 'Daemon shutdown' in l or 'Powering' in l or 'Reached target' in l))
    t = time.time(); sh('docker', 'start', n); w = Watch(); w.add('ssh', lambda: banner(frps_ip(n)), timeout=60); w.wait(); out('life', f"{group}: started again, SSH after {w.at.get('ssh', 0) - t:.1f} s")
def one(variant, group, T, template='empty', show=False):
    label = use(variant); group = group.replace('%', label); raw = 'mc' + secrets.token_hex(3); n = f'p9m-{raw}'; w = Watch(); got = {}
    b0, p0, t0 = busy(), procs(), time.time()
    def ask(): got['a'] = api('POST', '/sandboxes', {'name': raw, 'runtime': RUNTIME, 'template': template}); return True
    folder = lambda: glob.glob(f'opt/sandboxes/*/{n}')[0]
    w.add('the API answers', ask)
    w.add('a command in it runs (console)', lambda: subprocess.run(['docker', 'exec', n, 'true'], capture_output=True).returncode == 0, 0.05)
    w.add('SSH through the tunnel', lambda: banner(frps_ip(n)))
    if VM: w.add('systemd: running', lambda: sh('docker', 'exec', n, 'systemctl', 'is-system-running').strip() in ('running', 'degraded'), 0.2)
    else: w.add('inner Docker through the tunnel', lambda: ping(frps_ip(n), folder() + '/certs/client', n))
    w.wait(); b1, p1 = busy(), procs(); d = inspect(n); c1 = cg(d['Id']) if d else None
    if got['a'][0] != 201: out('errors', f'{group}: {got["a"]}'); return
    if 'warm' in group and not show: api('DELETE', f'/sandboxes/{n}'); return
    for k, t in w.at.items(): T.add(group, k, t - t0)
    T.add(group, 'CPU s of the sandbox container until then', c1); T.add(group, 'CPU s of the whole host until then', b1 - b0)
    for k in p1: T.add(group, f'CPU s of {k}', p1[k] - p0[k])
    time.sleep(0.7)
    mine = [e for e in list(events) if e[3].startswith(n) or n in e[3]]
    for t, kind, a, who in mine: T.add(group, f'  Docker: {kind} {who.replace(n, "~")} {a}', t - t0)
    log = sh('docker', 'compose', 'logs', '--no-color', '--no-log-prefix', '--since', str(int(t0) - 1), 'p9m-executor', 'p9m')
    for m in re.finditer(rf'\[create\] {n} (made|ready) in ([\d.]+) s: (.*)', log):
        for step, s in re.findall(r'([a-z][a-z ]*?) ([\d.]+) s', m[3]): T.add(group, f'  p9m, {m[1]}: {step}', float(s))
    for m in re.finditer(rf'\[steps\] {n} (.*)', log):
        for step, s in re.findall(r'([^=;]+)=([\d.]+)', m[1]): T.add(group, f'  p9m step {step.strip()}', float(s))
    if show:
        out('log', f'#### {group}\n' + '\n'.join(l[:400] for l in log.split('\n') if '[create]' in l))
        r = subprocess.run(['docker', 'logs', '-t', n], capture_output=True, text=True, errors='replace')
        out('log', 'started ' + d['State']['StartedAt'] + ' request ' + datetime.datetime.utcfromtimestamp(t0).isoformat()); out('log', '\n'.join(l[11:240] for l in sorted((r.stdout + r.stderr).split('\n'))))
        if VM:
            for c in (['systemd-analyze', 'time'], ['systemd-analyze', 'blame', '--no-pager'], ['systemd-analyze', 'critical-chain', '--no-pager'], ['systemd-analyze', 'critical-chain', 'ssh.service', 'p9m-frpc.service', '--no-pager'], ['systemctl', 'list-units', '--no-pager', '--plain', '--no-legend'], ['journalctl', '-b', '--no-pager', '-o', 'short-monotonic']):
                out('log', f"---- {' '.join(c)}\n" + sh('docker', 'exec', n, *c)[:14000])
        out('compose', open(folder() + '/docker-compose.yml').read())
        for c in ('config --format json', 'up --no-start --pull missing', 'ps -a --format json'):
            for _ in range(3):
                b, t = busy(), time.time(); sh('docker', 'compose', 'exec', '-T', 'p9m-executor', 'sh', '-c', f'docker compose -f {folder().replace("opt/", "/opt/", 1)}/docker-compose.yml {c} >/dev/null 2>&1; true'); out('log', f'compose {c}: {time.time() - t:.2f} s, {busy() - b:.2f} CPU s (docker compose exec included)')
        for _ in range(3): b, t = busy(), time.time(); sh('docker', 'compose', 'exec', '-T', 'p9m-executor', 'true'); out('log', f'only docker compose exec true: {time.time() - t:.2f} s, {busy() - b:.2f} CPU s')
        for _ in range(3): b, t = busy(), time.time(); sh('docker', 'start', n); out('log', f'docker start of a running one: {time.time() - t:.2f} s, {busy() - b:.2f} CPU s')
    if os.environ.get('LIFE') and show: life(n, d, group)
    s, x = api('DELETE', f'/sandboxes/{n}')
    if s >= 300: out('errors', f'delete {n}: {s} {x}')
use('x=orig')
for v in VARIANTS: one(v, 'warm %', Table())
if os.environ.get('SHOW'):
    for v in VARIANTS: one(v, 'warm shown %', Table(), show=True)
for n, what in ((0, 'idle'), (int(os.cpu_count() * 1.5), 'busy')):
    T = Table(); load(n)
    try:
        phase = time.time()
        for r in range(ROUNDS):
            if time.time() - phase > 1000: break
            for v in VARIANTS[r % len(VARIANTS):] + VARIANTS[:r % len(VARIANTS)]:
                one(v, f'{what} %', T)
                if os.environ.get('STARTER'): one(v, f'{what} % starter', T, 'starter')
    finally: unload(); out('table', T.text())
