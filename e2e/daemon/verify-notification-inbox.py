"""Two paired clients on one disposable daemon: catch-up must not re-alert read items."""
import json
import os
import re
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen


BASE = os.environ['OMP_PULSE_TEST_BASE']
OWNER = os.environ['OMP_PULSE_TEST_TOKEN']
ROOT = Path(os.environ['OMP_PULSE_TEST_SESSIONS']).resolve()
if (not re.fullmatch(r'http://127\.0\.0\.1:[0-9]+', BASE) or BASE.endswith(':7682')
        or not ROOT.is_relative_to(Path(os.environ['OMP_PULSE_TEST_TMP']).resolve())):
    raise SystemExit('run through e2e/with-test-daemon.sh')


def api(path, token, body=None):
    headers = {'Content-Type': 'application/json'}
    if token:
        headers['Authorization'] = 'Bearer ' + token
    with urlopen(Request(BASE + '/api/' + path, headers=headers,
                         data=None if body is None else json.dumps(body).encode()), timeout=10) as res:
        return json.load(res)


def pair(role):
    name = 'inbox-test-' + role
    code = api('devices/pairing-codes', OWNER, {'role': role, 'name': name})['code']
    return api('pair', None, {'code': code, 'name': name})['token']


def stream(token, after=None):
    headers = {'Authorization': 'Bearer ' + token}
    if after:
        headers['Last-Event-ID'] = after
    return urlopen(Request(BASE + '/api/notify/stream?inbox=1', headers=headers), timeout=8)


def frame(conn):
    fields = {}
    while line := conn.readline():
        if line.strip():
            field, _, value = line.decode().rstrip('\r\n').partition(':')
            fields[field] = value.lstrip()
        elif fields.get('event') in ('notify', 'state', 'snapshot'):
            return fields['event'], json.loads(fields['data']), fields['id']
        else:
            fields.clear()
    raise AssertionError('notification stream closed before delivery')


def shown(conn):
    """The next `show` event, which has no id to resume from."""
    while line := conn.readline().decode():
        assert not line.startswith('id:'), 'a wish is not a position'
        if line.strip() == 'event: show':
            return json.loads(conn.readline().decode().partition(':')[2])
    raise AssertionError('notification stream closed before the chat was shown')


assert Path(api('status', OWNER)['sessionsRoot']).resolve() == ROOT, 'not the isolated daemon'
phone, reader = pair('control'), pair('read')
session = str(ROOT / 'inbox-fixture.jsonl')
with stream(phone) as watching:
    kind, start, _ = frame(watching)
    assert kind == 'snapshot' and not start['notifications']
    for body in ('First reply', 'Second reply'):
        api('debug/notify', OWNER, {'session': session, 'body': body})
        kind, item, pos = frame(watching)
        assert kind == 'notify' and item['body'] == body
        if body == 'First reply':
            first = item
        else:
            second = item
    assert first['tag'] == second['tag'] and first['notificationId'] != second['notificationId']
    ack = {'daemonId': start['daemonId'], 'ids': [first['notificationId']], 'state': 'read'}
    try:
        api('notifications/ack', reader, ack)
    except HTTPError as exc:
        assert exc.code == 403
    else:
        raise AssertionError('read-only pairing changed the shared inbox')
    api('notifications/ack', OWNER, ack)
    kind, cleared, after = frame(watching)
    assert kind == 'state' and cleared['notificationId'] == first['notificationId'] and cleared['read']
    api('notifications/ack', OWNER, ack)

snapshot = api('notifications', reader)
assert snapshot['cursor'] == after, 'repeated ack should not create another revision'
by_id = {n['notificationId']: n for n in snapshot['notifications']}
assert by_id[first['notificationId']]['read'] and not by_id[second['notificationId']]['read']
# A new installation gets a silent snapshot, not a notification for each historical row.
with stream(phone) as fresh:
    kind, initial, _ = frame(fresh)
    assert kind == 'snapshot' and initial['notifications'] == snapshot['notifications']
# The phone had been offline since the initial snapshot. It may receive silent state for
# the first item, but not a new alert for it. The second reply is genuinely new to it.
with stream(phone, start['cursor']) as returning:
    while True:
        kind, item, _ = frame(returning)
        if kind == 'notify':
            assert item['notificationId'] == second['notificationId'], 'already-read reply alerted on reconnect'
            break
# Another screen points a phone at a chat. What the phone says it did is the answer, and a stream
# whose phone is gone is none, however long it takes the daemon to notice.
wish = {'sessionPath': session, 'title': 'A chat'}
assert api('phone/show', OWNER, wish) == {'ok': False, 'how': None}, 'nobody was listening'
# This computer cannot judge a path of another one the phone is paired with.
elsewhere = {'sessionPath': r'C:\chats\a.jsonl', 'title': 'B', 'computer': 'https://pc.example'}
with stream(phone) as watching, ThreadPoolExecutor() as asking:
    assert frame(watching)[0] == 'snapshot'
    for asked, how in ((wish, 'opened'), (elsewhere, 'locked')):
        answer = asking.submit(api, 'phone/show', OWNER, asked)
        event = shown(watching)
        assert {k: v for k, v in event.items() if k != 'id'} == asked, event
        assert api('phone/shown', phone, {'id': event['id'], 'how': how}) == {'ok': True}
        assert answer.result() == {'ok': True, 'how': how}
        assert api('phone/shown', phone, {'id': event['id'], 'how': how}) == {'ok': False}, 'answered twice'
for path, token, body, status in (
        ('show', reader, wish, 403), ('show', OWNER, {}, 400), ('show', OWNER, {'sessionPath': '/etc/passwd'}, 400),
        ('show', OWNER, {**wish, 'computer': 'javascript:1'}, 400),
        ('shown', reader, {'id': 1, 'how': 'opened'}, 403), ('shown', phone, {'id': 1, 'how': 'eaten'}, 400)):
    try:
        api('phone/' + path, token, body)
    except HTTPError as exc:
        assert exc.code == status, (path, body, exc.code)
    else:
        raise AssertionError(f'{path} {body} was accepted')
print('Two clients: silent initial sync, exact read, role checks and no repeat alert on resume, and a chat shown on request passed.')
