#!/usr/bin/env python3
"""Real omp TUI settings and phone dialogs over the isolated desktop link.

The TUI and the daemon's catalogue child use the same scratch models.yml.
No agent turn or external model request is needed. OMP_BIN selects the
binary for both processes. Run through e2e/run.sh, which isolates the agent.
"""
import base64
import http.client
import json
import os
import pathlib
import pty
import re
import select
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

try:
    BASE = os.environ['OMP_PULSE_TEST_BASE']
    TOKEN = os.environ['OMP_PULSE_TEST_TOKEN']
    ROOT = pathlib.Path(os.environ['OMP_PULSE_TEST_SESSIONS'])
    TMP = pathlib.Path(os.environ['OMP_PULSE_TEST_TMP'])
    STATE = pathlib.Path(os.environ['OMP_PULSE_TEST_STATE_DIR'])
except KeyError:
    raise SystemExit('run through e2e/run.sh e2e/omp/verify-desktop-control.py') from None
assert re.fullmatch(r'http://127\.0\.0\.1:\d+', BASE) and int(BASE.rpartition(':')[2]) != 7682
assert ROOT == TMP / 'data/omp/sessions' and STATE == TMP / 'state'
AGENT = TMP / 'agent'
assert os.environ.get('PI_CODING_AGENT_DIR') == str(AGENT), \
    'run through e2e/run.sh e2e/omp/verify-desktop-control.py (isolated omp agent required)'
REPO = pathlib.Path(__file__).resolve().parents[2]
OMP = os.environ.get('OMP_BIN') or 'omp'
PROVIDER, PLAIN, EFFORT = 'pulsefixture', 'desktop-plain', 'desktop-effort'
EFFORTS = ['low', 'medium', 'high']
LOCKED_PROVIDER, LOCKED = 'pulselocked', 'locked'
# Nothing listens on the discard port; a fixture prompt would fail instead of
# reaching a provider. The locked model is registered but has no credential.
(AGENT / 'models.yml').write_text(json.dumps({'providers': {
    PROVIDER: {'baseUrl': 'http://127.0.0.1:9/v1', 'auth': 'none', 'api': 'openai-completions', 'models': [
        {'id': PLAIN, 'name': 'Desktop plain fixture', 'reasoning': False},
        {'id': EFFORT, 'name': 'Desktop effort fixture', 'reasoning': True, 'thinking': {'mode': 'effort', 'efforts': EFFORTS}},
    ]},
    LOCKED_PROVIDER: {'baseUrl': 'http://127.0.0.1:9/v1', 'auth': 'oauth', 'api': 'openai-completions', 'models': [
        {'id': LOCKED, 'name': 'Locked fixture', 'reasoning': False},
    ]},
}}))
ID = str(uuid.uuid4())
folder = ROOT / '-tmp-desktop-control'
folder.mkdir(parents=True)
session = folder / f'2026-09-05T00-00-00-000Z_{ID}.jsonl'
entries = [
    {'type': 'session', 'version': 3, 'id': ID, 'cwd': str(TMP), 'title': 'Desktop settings verification'},
    {'type': 'title', 'title': 'Desktop settings verification'},
    {'type': 'message', 'id': 'fixture-user', 'message': {'role': 'user', 'content': [{'type': 'text', 'text': 'Isolated settings fixture; do not send a model prompt.'}]}},
    {'type': 'message', 'id': 'fixture-reply', 'parentId': 'fixture-user', 'message': {'role': 'assistant', 'content': [{'type': 'text', 'text': 'Desktop settings fixture ready.'}], 'stopReason': 'stop', 'provider': PROVIDER, 'model': PLAIN, 'api': 'openai-completions', 'timestamp': int(time.time() * 1000), 'usage': {'input': 1, 'output': 1, 'cacheRead': 0, 'cacheWrite': 0, 'totalTokens': 2, 'cost': {'input': 0, 'output': 0, 'cacheRead': 0, 'cacheWrite': 0, 'total': 0}}}},
]
session.write_text(''.join(json.dumps(entry) + '\n' for entry in entries))
install_env = dict(os.environ, OMP_PULSE_STATE_DIR=str(STATE))
extension = AGENT / 'extensions/omp-pulse-control.ts'
extension.parent.mkdir()
unrelated_source = "const text = 'omp-pulse managed extension';\n"
extension.write_text(unrelated_source)
refused = subprocess.run([os.environ['OMP_PULSE_TEST_BIN'], 'desktop-control', 'install'], env=install_env, capture_output=True, text=True)
assert refused.returncode != 0 and extension.read_text() == unrelated_source, 'Installer overwrote an unrelated extension'
extension.unlink()
print('ok installer preserves an unrelated extension', flush=True)
installed = subprocess.run([os.environ['OMP_PULSE_TEST_BIN'], 'desktop-control', 'install'], env=install_env, check=True, capture_output=True, text=True)
print(installed.stdout.strip(), flush=True)
assert extension.is_file(), f'Installer did not create {extension}'
env = dict(os.environ)
# A plain terminal UI: from inside Tern, omp 18.18.6+ would otherwise speak
# Tern's native surface protocol to this pty (it goes by TERM_PROGRAM).
for key in list(env):
    if key.startswith(('HERDR_', 'KITTY_', 'TMUX', 'TERN_', 'TERM_PROGRAM')):
        env.pop(key)
# A desktop TUI is never one of the daemon's RPC children. When this suite is
# itself run from an omp that omp-pulse drives (an agent on the phone), the
# marker is inherited, and the extension then deliberately does not link
# (extensions/omp-pulse-control.ts onSessionReady).
env.pop('OMP_PULSE_CHILD', None)
env['TERM'] = 'xterm-256color'
env['OMP_PULSE_STATE_DIR'] = str(STATE)
version = subprocess.check_output([OMP, '--version'], env=env, cwd=TMP, text=True, timeout=30)
omp_version = tuple(map(int, re.search(r'(\d+)\.(\d+)\.(\d+)', version).groups()))
print(f'ok omp under test: {OMP} ({version.strip()})', flush=True)
dialog_fixture = REPO / 'e2e/lib/desktop-dialog-fixture.ts'
master, slave = pty.openpty()
# --no-tools disables even explicitly loaded extensions in newer omp.
child = subprocess.Popen([
    OMP, '--resume', str(session), '--session-dir', str(folder), '--cwd', str(TMP),
    '--no-title', '--tools', 'read', '--no-lsp', '--no-skills', '--no-rules', '--no-extensions',
    '-e', str(extension), '-e', str(dialog_fixture), '--model', f'{PROVIDER}/{PLAIN}',
], cwd=TMP, env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
os.close(slave)
stop = threading.Event()
log = TMP / 'desktop-control-tui.log'
def drain():
    with log.open('wb') as output:
        while not stop.is_set():
            if select.select([master], [], [], 0.2)[0]:
                try:
                    data = os.read(master, 65536)
                except OSError:
                    return
                if not data:
                    return
                output.write(data)
                output.flush()
thread = threading.Thread(target=drain, daemon=True)
thread.start()

def request(url, body=None, token=TOKEN, extra=None):
    headers = {'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'}
    headers.update(extra or {})
    req = urllib.request.Request(url, data=json.dumps(body).encode() if body is not None else None, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=20) as response:
            return response.status, json.load(response)
    except urllib.error.HTTPError as error:
        return error.code, json.load(error)

def rpc(command, params=None):
    status, result = request(BASE + '/api/rpc', {'sessionPath': str(session), 'command': command, 'params': params or {}})
    assert status == 200 and result.get('ok') is not False, (status, result)
    return result.get('data', result)

def link_handshake(port, token, origin=None):
    """The HTTP status the daemon's link endpoint gives one WebSocket handshake."""
    headers = {'Authorization': 'Bearer ' + token, 'Connection': 'Upgrade', 'Upgrade': 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': base64.b64encode(os.urandom(16)).decode()}
    if origin:
        headers['Origin'] = origin
    connection = http.client.HTTPConnection('127.0.0.1', port, timeout=10)
    try:
        connection.request('GET', '/link', headers=headers)
        return connection.getresponse().status
    finally:
        connection.close()

def tui_tail():
    return log.read_text(errors='replace')[-6000:]

def wait_for_link():
    deadline = time.monotonic() + 40
    while time.monotonic() < deadline:
        assert child.poll() is None, f'OMP exited {child.returncode}; {tui_tail()}'
        status, result = request(BASE + '/api/open', {'sessionPath': str(session)})
        assert status == 200 and result.get('ok'), (status, result)
        owner = result['sessionState']['owner']
        if owner['kind'] == 'bridge':
            assert owner['pid'] == child.pid, owner
            return
        time.sleep(0.1)
    raise AssertionError(f'The desktop omp never linked; {tui_tail()}')

def verify_dialogs():
    checker = subprocess.Popen(
        ['node', str(REPO / 'e2e/lib/desktop-dialog-check.mjs'), str(session), str(child.pid)],
        cwd=REPO, stdout=subprocess.PIPE, text=True,
    )
    try:
        assert select.select([checker.stdout], [], [], 90)[0], 'the phone did not become ready'
        assert checker.stdout.readline().strip() == 'desktop-dialog-ready', 'the dialog checker exited before pairing'
        os.write(master, b'/pulse-dialog-check')
        time.sleep(0.3)
        os.write(master, b'\r')
        output, _ = checker.communicate(timeout=180)
        print(output, end='', flush=True)
        assert checker.returncode == 0, f'dialog checker failed (exit {checker.returncode})'
    except (AssertionError, subprocess.TimeoutExpired) as error:
        raise AssertionError(f'{error}\n--- TUI ---\n{tui_tail()}') from error
    finally:
        if checker.poll() is None:
            checker.terminate()
            try:
                checker.wait(timeout=5)
            except subprocess.TimeoutExpired:
                checker.kill()
                checker.wait(timeout=5)
        checker.stdout.close()

try:
    wait_for_link()
    endpoint_path = STATE / 'link.json'
    endpoint = json.loads(endpoint_path.read_text())
    if os.name != 'nt':
        assert endpoint_path.stat().st_mode & 0o777 == 0o600
    assert link_handshake(endpoint['port'], 'wrong') == 401
    assert link_handshake(endpoint['port'], endpoint['token'], origin='https://untrusted.example') == 403
    status, result = request(BASE + '/api/rpc', {'sessionPath': str(session) + '.different', 'command': 'get_state', 'params': {}})
    assert status >= 400 or result.get('ok') is False, (status, result)
    print('ok the link endpoint authenticates owners, rejects browser origins, and requests bind the exact active session', flush=True)
    initial = rpc('get_state')
    assert initial['model']['id'] == PLAIN and initial['model']['provider'] == PROVIDER, initial
    catalogue = rpc('get_available_models')
    models = catalogue.get('models', []) if isinstance(catalogue, dict) else catalogue
    offered = {model['id']: model for model in models if model.get('provider') == PROVIDER}
    assert set(offered) == {PLAIN, EFFORT}, offered
    assert (offered[EFFORT].get('thinking') or {}).get('efforts') == EFFORTS, offered
    assert not (offered[PLAIN].get('thinking') or {}).get('efforts'), offered
    assert not any(model.get('provider') == LOCKED_PROVIDER for model in models), 'a model without credentials is offered'
    first, second = EFFORTS[0], EFFORTS[-1]
    for level in (first, second):
        rpc('set_model', {'provider': PROVIDER, 'modelId': EFFORT, 'thinkingLevel': level})
        current = rpc('get_state')
        assert current['model']['id'] == EFFORT and current['thinkingLevel'] == level, current

    def refuses(why, **params):
        status, rejected = request(BASE + '/api/rpc', {'sessionPath': str(session), 'command': 'set_model', 'params': params})
        assert status >= 400 or rejected.get('ok') is False, (why, rejected)
        unchanged = rpc('get_state')
        assert unchanged['model']['id'] == EFFORT and unchanged['thinkingLevel'] == second, (why, unchanged)

    refuses('unknown level', provider=PROVIDER, modelId=PLAIN, thinkingLevel='not-a-real-level')
    refuses('level outside the model ladder', provider=PROVIDER, modelId=EFFORT, thinkingLevel='minimal')
    refuses('unknown model', provider=PROVIDER, modelId='not-in-the-catalogue', thinkingLevel=first)
    refuses('model without credentials', provider=LOCKED_PROVIDER, modelId=LOCKED)
    rpc('set_model', {'provider': PROVIDER, 'modelId': PLAIN, 'thinkingLevel': 'off'})
    current = rpc('get_state')
    assert current['model']['id'] == PLAIN and current['thinkingLevel'] == 'off', current
    persisted = [json.loads(line) for line in session.read_text().splitlines() if line.strip()]
    assert sum(entry.get('type') == 'message' for entry in persisted) == 2, 'Model settings became transcript prompts'
    changes = [entry['model'] for entry in persisted if entry.get('type') == 'model_change']
    assert f'{PROVIDER}/{EFFORT}' in changes and changes[-1] == f'{PROVIDER}/{PLAIN}', changes
    levels = [entry['thinkingLevel'] for entry in persisted if entry.get('type') == 'thinking_level_change']
    assert first in levels and second in levels, levels
    print(f'ok desktop model/reasoning persisted: {EFFORT} ({first}, {second}) then {PLAIN} (off); rejected changes added no prompts', flush=True)
    verify_dialogs()

    # Full desktop-link parity: settings, queries, BTW/goal/plan controllers,
    # slash commands (/mcp, /stats), HTML export, and detached bash all execute
    # natively inside the owning desktop omp without refusing or spawning a child.
    state_now = rpc('get_state')
    assert state_now.get('isDesktop') is True, state_now
    assert state_now.get('settingsReadOnly') is False, state_now
    assert isinstance(state_now.get('autoRetryEnabled'), bool), state_now
    assert (state_now.get('messageCount') or 0) >= 2, state_now

    btw_hist = rpc('get_btw_history')
    assert isinstance(btw_hist.get('records'), list), btw_hist

    # Only unsupported_rpc tells the phone to use the catalogue. The browser
    # above checks the resulting picker on both sides of the 19.1 boundary.
    if omp_version < (19, 1, 0):
        status, reply = request(BASE + '/api/rpc', {
            'sessionPath': str(session), 'command': 'get_model_picker', 'params': {'query': PLAIN},
        })
        assert status == 200 and reply.get('ok') is False and reply.get('code') == 'unsupported_rpc', (status, reply)
    else:
        picker = rpc('get_model_picker', {'query': PLAIN})
        assert any(row['provider'] == PROVIDER and row['id'] == PLAIN for row in picker['rows']), picker

    stats = rpc('get_session_stats')
    assert isinstance(stats, dict) and stats, stats
    levels_now = rpc('get_available_thinking_levels')
    assert isinstance(levels_now.get('levels', levels_now), list), levels_now
    last_text = rpc('get_last_assistant_text')
    assert 'Desktop settings fixture ready.' in (last_text.get('text') or ''), last_text
    msgs = rpc('get_messages')
    assert isinstance(msgs.get('messages'), list) and len(msgs['messages']) >= 2, msgs
    page = rpc('get_messages_page', {'limit': 1})
    assert isinstance(page.get('messages'), list) and len(page['messages']) == 1, page
    subs = rpc('get_subagents')
    assert isinstance(subs.get('subagents'), list), subs

    rpc('set_steering_mode', {'mode': 'all'})
    rpc('set_follow_up_mode', {'mode': 'all'})
    rpc('set_interrupt_mode', {'mode': 'wait'})
    rpc('set_auto_retry', {'enabled': False})
    updated = rpc('get_state')
    assert updated.get('steeringMode') == 'all', updated
    assert updated.get('followUpMode') == 'all', updated
    assert updated.get('interruptMode') == 'wait', updated
    assert updated.get('autoRetryEnabled') is False, updated
    rpc('set_auto_retry', {'enabled': True})

    goal_state = rpc('goal', {'op': 'get'})
    assert isinstance(goal_state, dict), goal_state
    # Also exercise RpcGoalController loading inside the real omp runtime
    # (get without a controller takes the fast path above).
    gp_status, gp_res = request(BASE + '/api/rpc', {'sessionPath': str(session), 'command': 'goal', 'params': {'op': 'drop'}})
    assert gp_status == 200 and gp_res.get('code') != 'unsupported_owner_api', (gp_status, gp_res)
    plan_on = rpc('plan_mode', {'enabled': True})
    assert plan_on.get('enabled') is True, plan_on
    plan_off = rpc('plan_mode', {'enabled': False})
    assert plan_off.get('enabled') is False, plan_off
    rpc('abort_retry')
    rpc('abort_branch_summary')

    cmd_status, cmd_list = request(BASE + '/api/commands?session=' + urllib.parse.quote(str(session)))
    assert cmd_status == 200 and isinstance(cmd_list.get('commands'), list), (cmd_status, cmd_list)

    for slash in ('/mcp list', '/stats'):
        sc_status, sc_res = request(BASE + '/api/command', {'sessionPath': str(session), 'text': slash})
        assert sc_status == 200 and sc_res.get('ok') is True, (slash, sc_status, sc_res)
        assert sc_res.get('output', '').strip(), (slash, sc_res)

    exp_req = urllib.request.Request(
        BASE + '/api/export',
        data=json.dumps({'sessionPath': str(session)}).encode(),
        headers={'Authorization': 'Bearer ' + TOKEN, 'Content-Type': 'application/json'},
    )
    with urllib.request.urlopen(exp_req, timeout=30) as exp_resp:
        html_body = exp_resp.read().decode('utf-8', errors='replace')
        assert exp_resp.status == 200 and '<html' in html_body.lower(), (exp_resp.status, html_body[:300])

    bash_status, bash_res = request(
        BASE + '/api/bash',
        {'sessionPath': str(session), 'command': 'echo desktop-bash-ok', 'includeInContext': False},
    )
    assert bash_status == 200 and bash_res.get('ok') is not False, (bash_status, bash_res)
    print('ok desktop parity: state, BTW, model picker, queries, settings, goal, plan_mode, /mcp, /stats, export, bash', flush=True)
    if os.environ.get('PULSE_INSPECT') == '1':
        inspection = TMP / 'pulse-control-inspection.json'
        inspection.write_text(json.dumps({'base': BASE, 'token': TOKEN, 'session': str(session), 'root': str(ROOT), 'tmp': str(TMP), 'model': offered[PLAIN], 'thinkingLevel': 'off'}))
        inspection.chmod(0o600)
        print(f'desktop-control-inspection-ready {inspection}', flush=True)
        while True:
            time.sleep(1)
finally:
    child.terminate()
    try:
        child.wait(timeout=10)
    except subprocess.TimeoutExpired:
        child.kill()
        child.wait(timeout=5)
    stop.set()
    thread.join(timeout=2)
    os.close(master)
