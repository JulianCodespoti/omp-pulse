#!/usr/bin/env python3
"""Plan, loop and goal mode through the daemon's own omp worker, across a respawn.

omp keeps these modes in the worker's memory and the phone derives plan mode
from the journal, so only a real worker that dies and comes back shows whether
the two still agree. Model traffic goes to a scripted loopback provider.
OMP_BIN selects the omp. Run through e2e/run.sh, which isolates the agent.
"""
import http.server
import json
import os
import pathlib
import signal
import subprocess
import threading
import time
import urllib.error
import urllib.request
import uuid

try:
    BASE = os.environ['OMP_PULSE_TEST_BASE']
    TOKEN = os.environ['OMP_PULSE_TEST_TOKEN']
    ROOT = pathlib.Path(os.environ['OMP_PULSE_TEST_SESSIONS'])
    TMP = pathlib.Path(os.environ['OMP_PULSE_TEST_TMP'])
    DAEMON = int(os.environ['OMP_PULSE_TEST_DAEMON_PID'])
except KeyError:
    raise SystemExit('run through e2e/run.sh e2e/omp/verify-modes.py') from None
AGENT = TMP / 'agent'
assert os.environ.get('PI_CODING_AGENT_DIR') == str(AGENT), 'isolated omp agent required'

turns = []


class Provider(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['content-length'])))
        turns.append(body)
        self.send_response(200)
        self.send_header('content-type', 'text/event-stream')
        self.end_headers()
        for choice in ({'delta': {'role': 'assistant', 'content': 'ok'}}, {'delta': {}, 'finish_reason': 'stop'}):
            chunk = {'id': 'x', 'object': 'chat.completion.chunk', 'model': 'modes', 'choices': [{'index': 0, **choice}]}
            self.wfile.write(f'data: {json.dumps(chunk)}\n\n'.encode())
        self.wfile.write(b'data: [DONE]\n\n')


provider = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Provider)
threading.Thread(target=provider.serve_forever, daemon=True).start()
(AGENT / 'models.yml').write_text(json.dumps({'providers': {'pulsefixture': {
    'baseUrl': f'http://127.0.0.1:{provider.server_port}/v1', 'auth': 'none', 'api': 'openai-completions',
    'models': [{'id': 'modes', 'name': 'Modes fixture', 'reasoning': False, 'contextWindow': 200000, 'maxTokens': 1000}],
}}}))
ID = str(uuid.uuid4())
folder = ROOT / '-tmp-modes'
folder.mkdir(parents=True)
session = folder / f'2026-09-05T00-00-00-000Z_{ID}.jsonl'
session.write_text(''.join(json.dumps(entry) + '\n' for entry in [
    {'type': 'session', 'version': 3, 'id': ID, 'cwd': str(TMP), 'title': 'Modes verification'},
    {'type': 'message', 'id': 'u1', 'message': {'role': 'user', 'content': [{'type': 'text', 'text': 'Modes fixture'}]}},
    {'type': 'message', 'id': 'a1', 'parentId': 'u1', 'message': {
        'role': 'assistant', 'content': [{'type': 'text', 'text': 'Ready.'}], 'stopReason': 'stop',
        'provider': 'pulsefixture', 'model': 'modes', 'api': 'openai-completions', 'timestamp': int(time.time() * 1000),
        'usage': {'input': 1, 'output': 1, 'cacheRead': 0, 'cacheWrite': 0, 'totalTokens': 2,
                  'cost': {'input': 0, 'output': 0, 'cacheRead': 0, 'cacheWrite': 0, 'total': 0}}}},
]))


def request(route, body):
    req = urllib.request.Request(BASE + route, data=json.dumps(body).encode(), headers={
        'Authorization': 'Bearer ' + TOKEN, 'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=60) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        raise AssertionError((route, body, error.code, error.read().decode())) from None


def rpc(command, **params):
    reply = request('/api/rpc', {'sessionPath': str(session), 'command': command, 'params': params})
    assert reply.get('ok') is not False, reply
    return reply.get('data', reply)


def command(text):
    reply = request('/api/command', {'sessionPath': str(session), 'text': text})
    assert reply.get('ok') is not False, reply
    return reply


def until(what, check, seconds=30):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        value = check()
        if value:
            return value
        time.sleep(0.2)
    raise AssertionError(f'timed out: {what}')


def journal_mode():
    modes = [entry for entry in map(json.loads, session.read_text().splitlines()) if entry.get('type') == 'mode_change']
    return modes[-1]['mode'] if modes else None


def workers():
    out = subprocess.run(['ps', '-o', 'pid=,args=', '--ppid', str(DAEMON)], capture_output=True, text=True).stdout
    return [int(line.split()[0]) for line in out.splitlines() if 'rpc-ui' in line]


def respawn():
    before = workers()
    assert before, 'the worker is running'
    for pid in before:
        os.kill(pid, signal.SIGKILL)
    # Gone, not a zombie: until the daemon reaps it, its owner record still
    # refuses writes to the session.
    until('the worker to be reaped', lambda: not any(pathlib.Path(f'/proc/{pid}').exists() for pid in before))
    # Opening a chat only binds it; the first live read starts its worker.
    request('/api/open', {'sessionPath': str(session)})
    rpc('get_state')
    assert workers(), 'a new worker'


request('/api/open', {'sessionPath': str(session)})
native = 'planModeEnabled' in rpc('get_state')

# --- plan mode, twice: the first respawn used to leave omp planning and the
# journal saying it was not, so the second one really dropped the mode.
assert rpc('plan_mode', enabled=True)['enabled'] is True
until('plan mode in the journal', lambda: journal_mode() == 'plan')
for attempt in (1, 2):
    respawn()
    state = rpc('get_state')
    if native:
        assert state['planModeEnabled'] is True, f'respawn {attempt} left plan mode'
    until(f'the journal to agree after respawn {attempt}', lambda: journal_mode() == 'plan', 10)
    time.sleep(0.5)
    assert journal_mode() == 'plan', f'respawn {attempt}: the phone would show plan mode off'
assert rpc('plan_mode', enabled=False)['enabled'] is False
until('plan mode off', lambda: journal_mode() == 'none')
respawn()
time.sleep(0.5)
assert journal_mode() == 'none' and not rpc('get_state').get('planModeEnabled')
print('ok plan mode stays on, and off, across respawns')

# --- loop mode (omp 19.8.7)
if 'loop' not in rpc('get_state'):
    print('skip loop mode: this omp does not run one over RPC')
else:
    assert rpc('get_state')['loop'] is None
    before = len(turns)
    command('/loop 2 Say ok once more')
    until('three turns: the first and two repeats', lambda: len(turns) - before >= 3)
    until('the loop to end at its limit', lambda: rpc('get_state')['loop'] is None)
    command('/loop 5')
    assert rpc('get_state')['loop']['state'] == 'waiting'
    command('/loop off')
    assert rpc('get_state')['loop'] is None, '`/loop off` is what End loop sends'
    # A slow condition holds the loop between turns, where Pause must still work.
    command("/loop --while 'sleep 6' Say ok slowly")
    until('the gap between two repeats', lambda: (lambda s: s['loop'] and not s['isStreaming'])(rpc('get_state')))
    assert request('/api/abort', {'sessionPath': str(session), 'restoreQueue': True})['ok']
    assert rpc('get_state')['loop']['state'] == 'paused'
    command('/loop off')
    print('ok a loop repeats, stops at its limit pauses between turns and ends on request')

# --- goal text commands (omp 19.8.7)
listed = [entry['name'] for entry in rpc('get_available_commands')['commands']]
if 'goal' not in listed:
    print('skip /goal budget: this omp has no text command for it')
else:
    goal = rpc('goal', op='create', objective='Say ok')
    assert goal['goal']['objective'] == 'Say ok', goal
    command('/goal budget 50000')
    after = rpc('goal', op='get')['goal']
    assert after.get('tokenBudget') == 50000, after
    rpc('goal', op='drop')
    print('ok an active goal takes a new limit')
