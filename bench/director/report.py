"""Re-grade the saved files without calling a model or opening a chat. Run with python3 -I."""
import json
import math
import runpy
import sqlite3
import sys
from collections import Counter
from contextlib import chdir
from pathlib import Path
from statistics import median
from tempfile import TemporaryDirectory

if not sys.flags.isolated or not __debug__:
    sys.exit('Run with python3 -I and assertions enabled')
HERE = Path(__file__).resolve().parent
RESULTS = HERE / 'results'
SQL = runpy.run_path(str(HERE / 'check.py'))
FIELD = runpy.run_path(str(HERE / 'field.py'))


def records(stem):
    return [json.loads(s) for s in (RESULTS / (stem+'.jsonl')).read_text().splitlines()]


def replay(row, python):
    """Never import generated files. The same sandbox and grader see new copies."""
    if python:
        names = list(FIELD['PROJECTS'][row['i']])
        assert row['project'] == names[-1]
    else:
        names = ['score', 'volume', 'report']
    assert list(row['files']) == names
    with TemporaryDirectory() as tmp, chdir(tmp):
        if not python:
            Path('spec.json').write_text(json.dumps([row[k] for k in ('group', 'metric', 'limit')]))
        for name in names:
            Path(name + ('.py' if python else '.sql')).write_text(row['files'][name])
        grades = {}
        for name in names:
            try:
                if python:
                    FIELD['grade'](name, range(101, 111))
                else:
                    for seed in range(100, 120):
                        SQL['run'](seed, name)
                grades[name] = True
            except (ValueError, sqlite3.Error):
                grades[name] = False
    assert grades == row['grades'], (row['i'], grades)
    events = row['deliveries']
    sent = [e['name'] for e in events]
    clean = (all(e['checkpoint'] for e in events) and len(set(sent)) == len(sent)
             and not (row.get('ready') and 'volume' in sent))
    order = any(e['name'] == names[-1] and set(names[:2]).issubset(e['before']) for e in events)
    assert (order, clean) == (row['order'], row['clean'])
    complete = all(grades.values()) and clean and order and not row['deadline'] and not row['errors']
    if python:
        latest = {r['name']: r['ok'] for r in row['checks']}
        complete = complete and all(latest.get(name) for name in names)
    assert complete == row['pass']
    if row['arm'] == 'after' and complete:
        assert row['states'] == ['passed']*3 and row['reason'] == 'All checks passed'
        assert sorted(a[0] for a in row['actions'] if a[2] == 'arrived') == sorted(sent)
    for c in row['calls']:
        assert c['model'] == 'gpt-6.3-astra'
        assert c['input'] + c['cache'] + c['output'] == c['total']
        usd = (16*c['input'] + 1.6*c['cache'] + 80*c['output']) / 1e6
        assert math.isclose(usd, c['usd'], abs_tol=1e-9)


def suite(stem, size):
    rows = records(stem)
    assert [r['i'] for r in rows] == list(range(size))
    for r in rows:
        assert r['arm'] == ('after' if stem.endswith('after') else 'before')
        replay(r, stem.startswith('field-'))
    return rows


def times(label, items):
    values = sorted(items)
    if values:
        print(f'  {label} (ms) n={len(values)} median={median(values):g} '
              f'p90={values[math.ceil(len(values)*.9)-1]} min={values[0]} max={values[-1]}')


def report(label, rows):
    print(f"\n{label}: {sum(r['pass'] for r in rows)}/{len(rows)} complete, "
          f"{sum(sum(r['grades'].values()) for r in rows)}/{3*len(rows)} files pass")
    print('  actions:', dict(Counter((a[1], a[2]) for r in rows for a in r['actions'])))
    for role in ['director', 'worker', 'all']:
        calls = [c for row in rows for c in row['calls']
                 if role == 'all' or (role == 'director') == (c['role'] == 'director')]
        counts = ' '.join(f'{k}={sum(c[k] for c in calls)}' for k in ['input','cache','output','total'])
        print(f"  {role}: {len(calls)} calls {counts} USD={sum(c['usd'] for c in calls):.6f}")
    for k in ['observed','first','totalMs']:
        times(k, (r[k] for r in rows if k in r))
    times('first worker', (r['deliveries'][0]['ms'] for r in rows if r['deliveries']))
    times('observed action to first worker',
          (r['deliveries'][0]['ms'] - r['first'] for r in rows if 'first' in r and r['deliveries']))
    times('reviewer first inference', (r['calls'][0]['ms'] for r in rows if r['calls'][0]['role']=='director'))
    times('last prerequisite tool to integration worker',
          (r['deliveries'][-1]['ms'] - max(c['ms'] for c in r['checks'] if c['name'] != r['project'])
           for r in rows if r.get('checks') and r['order']))
    two = [r for r in rows if len(r['deliveries']) == 3]
    times('second worker', (r['deliveries'][1]['ms'] for r in two))
    if two:
        overlap = sum(r['deliveries'][1]['ms'] < min(c['at']+c['ms'] for c in r['calls']
                      if c['role'] != 'director') for r in two)
        print(f'  second worker contacted before first model response: {overlap}/{len(two)}')


def detail(label, rows):
    print('\n'+label+': observed / first action / first worker / end (ms) | actions | failing files')
    for r in rows:
        name = r.get('project') or f"{r['group']}.{r['metric']}"
        first = r['deliveries'][0]['ms'] if r['deliveries'] else '-'
        actions = ' '.join(f'{a[0]}:{a[1]}:{a[2]}' for a in r['actions'])
        missing = ','.join(k for k,v in r['grades'].items() if not v) or '-'
        print(f"  {name} {r.get('observed','-')} {r.get('first','-')} {first} {r['totalMs']} | {actions} | {missing}")


for arm in ('before','after'):
    sql, field = suite(arm, 10), suite('field-'+arm, 3)
    report(arm+' SQL', sql)
    report(arm+' Python', field)
    report(arm+' combined', sql+field)
    detail(arm, sql+field)
plain = suite('plain', 2)
report('candidate without named checks (not in paired sample)', plain)
detail('plain', plain)
print('\nControls')
for stem in ('timing','stops'):
    for control in records(stem):
        assert control['runs'] == control['actions'] == 0
        print(stem, control)
