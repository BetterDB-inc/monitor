#!/usr/bin/env python3
"""Per pod incarnation (pod uid) that started during the run: when Kubernetes marked it
Ready versus its first in-sync sample in ground truth (replica with master_link_status:up
or a slot-owning primary, counting from that incarnation's start).

  scripts/readiness-vs-sync.py runs/<id>/pods.log runs/<id>/groundtruth.jsonl
"""
import json, sys
from collections import defaultdict

pods_log, truth_file = sys.argv[1], sys.argv[2]
inc = {}  # uid -> {pod, ip, first, ready, gate}
first_sample = None
for line in open(pods_log):
    f = line.split()
    if len(f) < 6: continue
    ts, pod, uid, ip = int(f[0]), f[1], f[2], f[3]
    first_sample = first_sample or ts
    i = inc.setdefault(uid, {'pod': pod, 'ip': ip, 'first': ts, 'ready': None, 'gate': None})
    if i['ip'] in ('', 'Ready=') and ip: i['ip'] = ip
    if f[4].startswith('Ready=True') and i['ready'] is None: i['ready'] = ts
    if f[5].startswith('gate=True') and i['gate'] is None: i['gate'] = ts

synced = defaultdict(list)  # pod -> ts of in-sync samples
for line in open(truth_file):
    t = json.loads(line)
    if t.get('metric') == 'master_link_status' and t.get('role') == 'replica' and t.get('value') == 'up':
        synced[t['pod']].append(t['ts'])
for v in synced.values(): v.sort()

new = [i for i in inc.values() if i['first'] > first_sample]  # incarnations created during the run
rows = []
for i in sorted(new, key=lambda x: x['first']):
    s = next((ts for ts in synced[i['pod']] if ts >= i['first']), None)
    rows.append((i['pod'], i['first'], i['ready'], i['gate'], s))
sec = lambda a, b: None if a is None or b is None else round((a - b) / 1000, 1)
before = [r for r in rows if r[2] is not None and (r[4] is None or r[2] < r[4])]
print(f"{len(rows)} new pod incarnations; Ready before first in-sync sample: {len(before)}")
print(f"{'pod':20} {'ready_s':>8} {'gate_s':>8} {'sync_s':>8} {'ready-sync':>10}")
for pod, first, ready, gate, s in rows:
    print(f"{pod:20} {sec(ready, first)!s:>8} {sec(gate, first)!s:>8} {sec(s, first)!s:>8} {sec(ready, s)!s:>10}")
