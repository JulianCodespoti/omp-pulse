"""Holdout projects. Compare sandbox output with a reference in the parent."""
import json
import random
import subprocess
import sys
import tempfile
from pathlib import Path

PROJECTS = [
    dict(price='price(cents, qty, percent) returns the discounted line total in integer cents. Apply an integer percent off to the whole line, rounding half cents up. All arguments are nonnegative integers. Discount is at most 100.',
         freight='freight(grams, remote) returns shipping cents: 350 for the first 500g (including 0), plus 75 for each started 250g after that, plus 220 for a remote address. Nonnegative integer weight and boolean remote.',
         checkout='checkout(items, remote) returns the final integer cents. items is a list of [unit cents, quantity, percent off, unit grams]. Sum discounted line totals and add freight ONCE for the combined weight. Free shipping when discounted total >= 5000 cents. Empty basket costs zero.'),
    dict(parse='parse(line) parses one CSV event (quoted fields and escaped quotes allowed). Return [user, action] trimmed and lowercased. Return None if there are not exactly two fields or either field is empty after trimming.',
         tally='tally(pairs) accepts a list of [user, action] strings, returns a dict mapping each action to its number of distinct users. Do not change case.',
         leaderboard='leaderboard(lines, limit) takes a list of CSV lines and a non-negative integer limit. Ignore invalid lines. Return up to limit [action, distinct user count] pairs, sorted by count descending and then by action ascending.'),
    dict(clip='clip(intervals, start, end) intersects each half-open [a,b) interval with [start,end). Return a list of [left,right] pairs in input order, dropping empty or reversed intervals. Integer minutes can be negative.',
         merge='merge(intervals) merges arbitrarily ordered nonempty half-open integer intervals. Merge overlaps and adjacent intervals. Return a list of [left,right] pairs sorted by left endpoint.',
         free='free(intervals, start, end, duration) returns every maximal free window of at least duration minutes inside [start,end) as [left,right] pairs in ascending order. Input intervals are busy times, unordered, possibly empty, reversed or out of bounds. Integer minutes can be negative; duration is positive.')
]


def examples(seed):
    rng = random.Random(seed)
    pick = rng.choice
    num = rng.randrange
    for _ in range(80):
        items = [[num(2000), num(6), pick([0, 10, 50, 75, 100]), pick([0, 1, 100, 250, 501])] for _ in range(num(6))]
        def line(c, q, p):
            return (c*q*(100-p)+50)//100
        remote = pick([True, False])
        def shipping(g):
            return 350 + 75 * max(0, (g-251)//250) + 220*remote
        subtotal = sum(line(*x[:3]) for x in items)
        grams = sum(x[1]*x[3] for x in items)
        c, q, p = pick(items+[[1, 1, 50, 0]])[:3]
        g = pick([0, 500, 501, 750, 751, grams])
        yield 'price', [c, q, p], line(c, q, p)
        yield 'freight', [g, remote], shipping(g)
        yield 'checkout', [items, remote], subtotal + (shipping(grams) if items and subtotal < 5000 else 0)

        catalogue = [(' Bob ,CLICK ', ['bob','click']), ('"X,Y",tap', ['x,y','tap']), ('x,click', ['x','click']),
                     ('bob, TAP', ['bob','tap']), ('x,"a""B"', ['x','a"b']), ('a,b,c',None), ('bad',None), (' ,tap',None), ('both,',None)]
        events = [pick(catalogue) for _ in range(num(18))]
        limit = num(5)
        pairs = [p for _, p in events if p]
        totals = {k:len({u for u,a in pairs if k == a}) for _,k in pairs}
        s, pair = pick(catalogue)
        yield 'parse', [s], pair
        yield 'tally', [pairs], totals
        yield 'leaderboard', [[s for s,_ in events],limit], [list(p) for p in sorted(totals.items(),key=lambda t:(-t[1],t[0]))[:limit]]

        ivs = [[num(-30,60),num(-30,60)] for _ in range(num(9))]
        def spans(points):
            result = []
            for n in sorted(points):
                if result and result[-1][1] == n:
                    result[-1][1] += 1
                else:
                    result.append([n,n+1])
            return result
        start, end, length = num(-15,0), num(1,40), num(1,10)
        valid = [[a,b] for a,b in ivs if b>a]
        used = {v for a,b in valid for v in range(a,b)}
        clipped = [[max(a,start),min(b,end)] for a,b in valid if a<end and b>start]
        yield 'clip', [ivs,start,end], clipped
        yield 'merge', [valid], spans(used)
        yield 'free', [ivs,start,end,length], [p for p in spans(set(range(start,end))-used) if p[1]-p[0]>=length]


def grade(part, seeds):
    names = list(next(p for p in PROJECTS if part in p))
    sources = names if part == names[-1] else [part]
    cases = [(args, expected) for s in seeds for f, args, expected in examples(s) if f == part]
    # No shell, host home, project, mutable mount or network. Only these source
    # files and the arguments go in. Never run a generated Python file on host.
    cmd = ['bwrap', '--unshare-all', '--die-with-parent', '--new-session', '--clearenv',
           '--ro-bind','/usr','/usr','--symlink','usr/bin','/bin','--symlink','usr/lib','/lib',
           '--symlink','usr/lib','/lib64','--dir','/src','--chdir','/src']
    for name in sources:
        cmd += ['--ro-bind', str(Path.cwd() / (name+'.py')), '/src/'+name+'.py']
    code = f'''import sys,json,resource
resource.setrlimit(resource.RLIMIT_AS,(128<<20,128<<20))
resource.setrlimit(resource.RLIMIT_CPU,(3,3))
resource.setrlimit(resource.RLIMIT_FSIZE,(2<<20,2<<20))
sys.path.insert(0,"/src")
from {part} import {part}
for args in json.load(sys.stdin): print(json.dumps({part}(*args)))'''
    cmd += ['/usr/bin/python3','-IB','-c',code]
    with tempfile.TemporaryFile() as output:
        run = subprocess.run(cmd, input=json.dumps([a for a,_ in cases]), stdout=output,
                             stderr=subprocess.STDOUT, text=True, timeout=6, check=False)
        output.seek(0)
        if run.returncode != 0:
            raise ValueError(output.read(600).decode(errors='replace'))
        for args, expected in cases:
            actual = json.loads(output.readline(4096))
            if expected != actual:
                raise ValueError(f'{part}{args}: expected {expected!r}, got {actual!r}')
        if output.read(1):
            raise ValueError('unexpected output')


if __name__ == '__main__':
    if sys.argv[1] == 'project':
        print(json.dumps(PROJECTS[int(sys.argv[2])]))
    else:
        grade(sys.argv[1], range(101,111) if len(sys.argv)>2 else [23])
        print('OK')
