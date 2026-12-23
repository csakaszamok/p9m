# MEASUREMENT ONLY (branch test/fast-create, never merged): creates of the release line before and after, turn by turn on one runner
import os, secrets, sys, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); from lib import *
TOKEN = os.environ['P9M_TOKEN']; SIDES = {'before': os.environ['BEFORE'], 'after': os.environ['AFTER']}
def api(method, path, body=None):
    c = http.client.HTTPConnection('127.0.0.1', 8081, timeout=200)
    try:
        c.request(method, path, json.dumps(body) if body else None, {'Authorization': f'Bearer {TOKEN}', 'Content-Type': 'application/json'}); r = c.getresponse(); raw = r.read()
    finally: c.close()
    try: return r.status, json.loads(raw)
    except ValueError: return r.status, raw.decode(errors='replace')
def use(side):
    sh('git', '-c', 'safe.directory=*', 'checkout', '-f', '-q', '--detach', SIDES[side], check=True)
    sh('docker', 'compose', 'build', '-q', timeout=900, check=True); sh('docker', 'compose', 'up', '-d', '--wait', timeout=300, check=True)
    time.sleep(15)
def ip(n): return inspect(n + '-frps')['NetworkSettings']['Networks']['traefik-net']['IPAddress']
def weight(cid):
    try: return open(f'/sys/fs/cgroup/system.slice/docker-{cid}.scope/cpu.weight').read().strip()
    except OSError: return '-'
def one(group, T, template):
    raw = 'mc' + secrets.token_hex(3); n = f'p9m-{raw}'; w = Watch(); got = {}; t0 = time.time()
    def ask(): got['a'] = api('POST', '/sandboxes', {'name': raw, 'template': template}); return True
    def certs():
        for u in os.listdir('opt/sandboxes'):
            if os.path.isdir(f'opt/sandboxes/{u}/{n}'): return f'opt/sandboxes/{u}/{n}/certs/client'
    w.add('p9m answers', ask); w.add('SSH through the tunnel', lambda: banner(ip(n))); w.add('its Docker through the tunnel', lambda: ping(ip(n), certs(), n)); w.wait()
    d = inspect(n)
    if got.get('a', [0])[0] != 201 or not d: out('errors', f'{group}: {str(got.get("a"))[:400]}'); return
    if T is not None:
        for k, t in w.at.items(): T.add(group, k, t - t0)
        seen = f"{d['HostConfig'].get('CpuShares')}/{weight(d['Id'])}"; time.sleep(4); d = inspect(n)
        weights.setdefault(group, []).append(f"{seen} then {d['HostConfig'].get('CpuShares')}/{weight(d['Id'])}")
    s, x = api('DELETE', f'/sandboxes/{n}')
    if s >= 300: out('errors', f'delete {n}: {s} {str(x)[:300]}')
weights = {}; T = Table()
for turn in range(2):
    for side in (('before', 'after') if turn % 2 == 0 else ('after', 'before')):
        use(side); one(side, None, 'empty')
        for n, what in ((0, 'idle'), (int(os.cpu_count() * 1.5), 'busy')):
            load(n)
            try:
                for _ in range(4): one(f'{what} {side}, empty', T, 'empty')
                for _ in range(3): one(f'{what} {side}, starter', T, 'starter')
            finally: unload()
            time.sleep(5)
out('table', T.text())
out('weights', '\n'.join(f'{g}: ' + '; '.join(x) for g, x in weights.items()))
