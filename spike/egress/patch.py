"""Adds the gateway to a sandbox's compose file. patch.py FILE VARIANT(inhibit|internal) STATEDIR"""
import sys, yaml, ipaddress
import os
f, variant, state = sys.argv[1:4]
d = yaml.safe_load(open(f)); s = d['services']; name = s['sandbox']['container_name']
nets = d['networks']; cur = (nets.get('default') or {}).get('ipam', {}).get('config', [{}])[0]
sub = ipaddress.ip_network(cur.get('subnet', '10.213.250.0/28')); base = int(sub.network_address); ip = lambda n: str(ipaddress.ip_address(base + n))
vip, gw = ip(1), ip(3)
nets['default'] = {'ipam': {'config': [{'subnet': str(sub), 'ip_range': f'{ip(8)}/29', 'gateway': vip}]}}
# internal: Docker's own rules drop what the bridge would forward too, but it gives the sandbox no default route
nets['default']['driver_opts'] = {'com.docker.network.bridge.inhibit_ipv4': 'true'}
if variant == 'internal': nets['default']['internal'] = True
if variant == 'internal': vip = ip(4)  # .1 is then the bridge's own
if variant == 'macvlan':  # no interface of the host on it
    nets['default'].pop('driver_opts'); nets['default'].update(driver='macvlan', internal=True); vip = ip(1)
nets['egress'] = None
cf = os.path.dirname(f) + '/Corefile'
if os.path.exists(cf):
    t = open(cf).read().replace('cache 5\n', 'cache 5 {\n    disable denial\n  }\n'); open(cf, 'w').write(t)
s['gw'] = {'image': 'p9m-egress-spike', 'container_name': f'{name}-gw', 'cap_add': ['NET_ADMIN'], 'environment': {'GW_IP': gw, 'VIP': vip},
  'sysctls': {'net.ipv4.ip_forward': '0', 'net.ipv6.conf.all.disable_ipv6': '1'}, 'volumes': [f'{state}:/state'],
  'networks': {'default': {'ipv4_address': gw, 'mac_address': '02:70:39:6d:00:03'}, 'egress': None}, 'restart': 'unless-stopped',
  'labels': {'sablier.enable': 'true', 'sablier.group': name}}
for x in ('sandbox', 'dns'):
    if x in s: s[x]['dns'] = [gw]
if os.environ.get('CLOSED') == '1':
    for x in ('frps', 'socat'): s[x]['sysctls'] = {'net.ipv4.ip_forward': '0'}
dep = s['sandbox'].get('depends_on') or []
s['sandbox']['depends_on'] = (dep if isinstance(dep, list) else list(dep)) + ['gw']
yaml.safe_dump(d, open(f, 'w'), width=10**6, sort_keys=False)
print(vip, gw)
