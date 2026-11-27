import sys,re,collections,datetime
pods=sys.argv[1]; ghost=sys.argv[2]
def ts(s): return datetime.datetime.strptime(s,"%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc).timestamp()
rounds=[]
for l in open(ghost):
    m=re.match(r"(\S+) round (\d+): patch",l)
    if m: rounds.append((int(m.group(2)),ts(m.group(1))))
samples=collections.defaultdict(list)  # pod -> [(t,uid,ready)]
for l in open(pods):
    f=l.split()
    if len(f)<5: continue
    t=int(f[0])/1000; r=f[4].split("=")[1].split("@")[0]
    samples[f[1]].append((t,f[2],r=="True"))
def state(pod,t):
    last=None
    for s in samples[pod]:
        if s[0]<=t: last=s
        else: break
    return last
dels=[]  # (t,pod)
for p,ss in samples.items():
    for a,b in zip(ss,ss[1:]):
        if a[1]!=b[1]: dels.append((a[0],p))
dels.sort()
def rnd(t):
    r=None
    for n,rt in rounds:
        if t>=rt: r=n
    return r
both=collections.Counter(); tot=collections.Counter()
for t,p in dels:
    sh=p.rsplit("-",2)[0]; n=rnd(t)
    others=[q for q in samples if q.startswith(sh+"-") and q!=p]
    notready=[q for q in others if not (state(q,t) or (0,0,False))[2]]
    tot[n]+=1
    if notready: both[n]+=1
    if notready: print(f"r{n} {p} deleted at +{t-dict(rounds)[n]:.0f}s while NOT Ready: {notready}")
for n,_ in rounds: print(f"round {n}: {tot[n]} deletions, {both[n]} while a shard peer was not Ready")
