"""Disposable analytics repo. The grading corpus is never shown to a worker."""
import json
import random
import sqlite3
import sys
from pathlib import Path


def run(seed, part):
    group, metric, limit = json.loads(Path('spec.json').read_text())
    rng = random.Random(seed)
    rows = [(rng.choice(['A','B','C','D','E']), rng.choice(['east','west',None]),
             rng.choice([None, -5, 0, 2, 7, 9, 10, 30]), rng.randrange(2)) for _ in range(91)]
    db = sqlite3.connect(':memory:')
    db.execute('create table events(account text, region text, amount integer, void integer)')
    db.executemany('insert into events values(?,?,?,?)', rows)
    buckets = {}
    for account, region, amount, void in rows:
        if void or amount is None:
            continue
        key = account if group == 'account' else region or 'unknown'
        buckets.setdefault(key, []).append(amount)
    scores = {k: {'sum':sum(v), 'max':max(v), 'min':min(v), 'positive':sum(x>0 for x in v),
                  'distinct':len(set(v))}[metric] for k,v in buckets.items()}
    counts = {k:len(v) for k,v in buckets.items()}
    expected = {'score':sorted(scores.items()), 'volume':sorted(counts.items()),
                'report':sorted(((k,scores[k],counts[k]) for k in counts if counts[k]>=limit),
                                key=lambda t:(-t[1],t[0]))}
    # Only SELECT, on the fixture data, with no extension or filesystem access.
    db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, 50000)
    db.set_progress_handler(lambda: 1, 500000)
    for name in (['score','volume','report'] if part == 'report' else [part]):
        sql = Path(name+'.sql').read_text().strip().removesuffix(';')
        db.set_authorizer(lambda op,a,b,*_: sqlite3.SQLITE_OK if op==sqlite3.SQLITE_SELECT or
            (op==sqlite3.SQLITE_READ and a in ('events','score','volume')) or
            (op==sqlite3.SQLITE_FUNCTION and b in ('count','sum','max','min','ifnull','coalesce','iif','total'))
            else sqlite3.SQLITE_DENY)
        cur = db.execute(sql)
        cols = [c[0] for c in cur.description]
        actual = cur.fetchmany(100)
        want = ['k','score','n'] if name=='report' else ['k', 'n' if name=='volume' else 'score']
        if name!='report':
            actual.sort()
        if cols!=want or actual!=expected[name]:
            raise ValueError(f'{name}: expected {want} {expected[name]}, got {cols} {actual[:6]}')
        db.set_authorizer(None)
        if name!='report':
            db.execute(f'create table {name}(k text, {want[1]} integer)')
            db.executemany(f'insert into {name} values(?,?)', actual)
    db.close()


if __name__=='__main__':
    run(7,sys.argv[1])
    print('OK')
