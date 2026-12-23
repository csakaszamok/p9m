# MEASUREMENT ONLY (branch test/fast-create, never merged): creates of next/0.26 with its image, and of fast-create with foxglove 0.16.0, turn by turn on one runner
import os, re, secrets, sys, time, datetime
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); from lib import *
TOKEN = os.environ['P9M_TOKEN']; SIDES = {'before': os.environ['BEFORE'], 'after': os.environ['AFTER']}
def api(method, path, body=None):
    c = http.client.HTTPConnection('127.0.0.1', 8081, timeout=200)
    try:
        c.request(method, path, json.dumps(body) if body else None, {'Authorization': f'Bearer {TOKEN}', 'Content-Type': 'application/json'}); r = c.getresponse(); raw = r.read()
    finally: c.close()
    try: return r.status, json.loads(raw)
    except ValueError: return r.status, raw.decode(errors='replace')
events = []
def read_events():
    p = subprocess.Popen(['docker', 'events', '--format', '{{json .}}', '--filter', 'type=container', '--filter', 'event=create', '--filter', 'event=start'], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    for l in p.stdout:
        e = json.loads(l); events.append((e['timeNano'] / 1e9, e['Action'], e['Actor']['Attributes'].get('name', '')))
threading.Thread(target=read_events, daemon=True).start()
def use(side):
    sh('git', '-c', 'safe.directory=*', 'checkout', '-f', '-q', '--detach', SIDES[side], check=True)
    sh('docker', 'compose', 'build', '-q', timeout=900, check=True); sh('docker', 'compose', 'up', '-d', '--wait', timeout=300, check=True)
    time.sleep(15)
def ip(n): return inspect(n + '-frps')['NetworkSettings']['Networks']['traefik-net']['IPAddress']
def stamp(s): return datetime.datetime.strptime(s[:26], '%Y-%m-%dT%H:%M:%S.%f').replace(tzinfo=datetime.timezone.utc).timestamp()
shown = set()
def one(group, T, template, runtime='sysbox'):
    raw = 'mc' + secrets.token_hex(3); n = f'p9m-{raw}'; w = Watch(); got = {}; t0 = time.time()
    def ask(): got['a'] = api('POST', '/sandboxes', {'name': raw, 'template': template, 'runtime': runtime}); return True
    def certs():
        for u in os.listdir('opt/sandboxes'):
            if os.path.isdir(f'opt/sandboxes/{u}/{n}'): return f'opt/sandboxes/{u}/{n}/certs/client'
    w.add('p9m answers', ask); w.add('SSH through the tunnel', lambda: banner(ip(n)))
    if runtime == 'sysbox': w.add('its Docker through the tunnel', lambda: ping(ip(n), certs(), n))
    w.wait(); d = inspect(n)
    if got.get('a', [0])[0] != 201 or not d: out('errors', f'{group}: {str(got.get("a"))[:400]}'); return
    if T is not None:
        for k, t in w.at.items(): T.add(group, k, t - t0)
        time.sleep(1)
        for t, a, who in list(events):
            if who == n or who.startswith(n + '-'): T.add(group, f'  {who.replace(n, "sandbox") if who == n else who[len(n) + 1:]} {a}', t - t0)
        log = sh('docker', 'compose', 'logs', '--no-color', '--no-log-prefix', '--since', str(int(t0) - 1), 'p9m-executor', 'p9m')
        for m in re.finditer(rf'\[create\] {n} (made|ready) in ([\d.]+) s: (.*)', log):
            for step, s in re.findall(r'([a-z][a-z ]*?) ([\d.]+) s', m[3]): T.add(group, f'  {m[1]}: {step}', float(s))
        if 'after' in group and 'empty' in group and group not in shown:
            shown.add(group); r = subprocess.run(['docker', 'logs', '-t', n], capture_output=True, text=True, errors='replace'); lines = []
            for l in sorted((r.stdout + r.stderr).split('\n')):
                try: lines.append(f'{stamp(l) - t0:.2f} {l[31:125]}')
                except ValueError: pass
            out('log' + str(len(shown)), group + '\n' + '\n'.join(re.sub(r'\x1b\[[0-9;]*m', '', x) for x in lines)[:3500])
    s, x = api('DELETE', f'/sandboxes/{n}')
    if s >= 300: out('errors', f'delete {n}: {s} {str(x)[:300]}')
T = Table()
for turn in range(2):
    for side in (('before', 'after') if turn % 2 == 0 else ('after', 'before')):
        use(side); one(side, None, 'empty'); one(side, None, 'empty', 'sysbox-vm')
        for n, what in ((0, 'idle'), (int(os.cpu_count() * 1.5), 'busy')):
            load(n)
            try:
                for _ in range(4): one(f'{what} {side}, empty', T, 'empty')
                for _ in range(3): one(f'{what} {side}, starter', T, 'starter')
                if not n:
                    for _ in range(4): one(f'{what} {side}, sysbox-vm empty', T, 'empty', 'sysbox-vm')
            finally: unload()
            time.sleep(5)
out('errors', 'end')
text = T.text()
for i, part in enumerate(text.split('## ')[1:]): out(f'table{i // 2}', '## ' + part)
