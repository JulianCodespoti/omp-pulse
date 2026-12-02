#!/usr/bin/env python3
"""Real OMP TUI + settings extension, isolated daemon/session, no model prompts.

Offline and account-free: the TUI runs against a fixture provider declared in
the suite's own agent directory (two models, one with an effort ladder, plus
one that has no credentials), so no sign-in or network model is involved. That
directory must be the harness's (`e2e/run.sh` passes `--isolated-agent`); the
suite refuses to write a models.yml anywhere else. OMP_BIN selects the omp
binary, as it does for the daemon. The same isolated TUI shares its session
through native Collab (collab.relayUrl is the harness relay, collab.autoStart
is control) and loads e2e/lib/desktop-dialog-fixture.ts, so
e2e/lib/desktop-dialog-check.mjs can prove a real ctx.ui.input reaches a phone
and its answers return to the TUI.
"""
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
import urllib.request
import uuid

BASE = os.environ['OMP_PULSE_TEST_BASE']
TOKEN = os.environ['OMP_PULSE_TEST_TOKEN']
ROOT = pathlib.Path(os.environ['OMP_PULSE_TEST_SESSIONS'])
TMP = pathlib.Path(os.environ['OMP_PULSE_TEST_TMP'])
STATE = pathlib.Path(os.environ['OMP_PULSE_TEST_STATE_DIR'])
assert BASE.startswith('http://127.0.0.1:') and ':7682' not in BASE
assert ROOT.is_relative_to(TMP) and STATE.is_relative_to(TMP)
REPO = pathlib.Path(__file__).resolve().parents[2]
OMP = os.environ.get('OMP_BIN') or 'omp'
AGENT = TMP / 'agent'
PROVIDER, PLAIN, EFFORT = 'pulsefixture', 'desktop-plain', 'desktop-effort'
EFFORTS = ['low', 'medium', 'high']
LOCKED_PROVIDER, LOCKED = 'pulselocked', 'locked'
DIALOG_FIXTURE = REPO / 'e2e/lib/desktop-dialog-fixture.ts'
DIALOG_CHECK = REPO / 'e2e/lib/desktop-dialog-check.mjs'
assert pathlib.Path(os.environ.get('PI_CODING_AGENT_DIR', '')) == AGENT, \
    'the fixture models.yml must not reach a real omp configuration; run via e2e/run.sh e2e/omp/verify-desktop-control.py (it passes --isolated-agent to e2e/with-test-daemon.sh)'
assert DIALOG_FIXTURE.is_file() and DIALOG_CHECK.is_file(), 'the desktop dialog helpers are missing from e2e/lib'
AGENT.mkdir(parents=True, exist_ok=True)
# Written before any omp child boots. Nothing listens on the port, so a model
# request would fail loudly instead of reaching a provider.
(AGENT / 'models.yml').write_text(json.dumps({'providers': {
    PROVIDER: {'baseUrl': 'http://127.0.0.1:9/v1', 'auth': 'none', 'api': 'openai-completions', 'models': [
        {'id': PLAIN, 'name': 'Desktop plain fixture', 'reasoning': False},
        {'id': EFFORT, 'name': 'Desktop effort fixture', 'reasoning': True, 'thinking': {'mode': 'effort', 'efforts': EFFORTS}},
    ]},
    # `oauth` waives the key requirement but creates no credential: this model
    # is registered yet unusable, and the bridge must refuse to select it.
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
unrelated = AGENT / 'extensions/omp-pulse-control.ts'
unrelated.parent.mkdir(parents=True, exist_ok=True)
unrelated_source = "const text = 'omp-pulse managed extension';\n"
unrelated.write_text(unrelated_source)
refused = subprocess.run([str(REPO / 'target/release/omp-pulse'), 'desktop-control', 'install'], env=install_env, capture_output=True, text=True)
assert refused.returncode != 0 and unrelated.read_text() == unrelated_source, 'Installer overwrote an unrelated extension'
unrelated.unlink()
print('ok installer preserves an unrelated extension', flush=True)
installed = subprocess.run([str(REPO / 'target/release/omp-pulse'), 'desktop-control', 'install'], env=install_env, check=True, capture_output=True, text=True)
print(installed.stdout.strip(), flush=True)
extension = AGENT / 'extensions/omp-pulse-control.ts'
assert extension.is_file(), f'Installer did not create {extension}'
env = dict(os.environ)
for key in list(env):
    if key.startswith(('HERDR_', 'KITTY_', 'TMUX')):
        env.pop(key)
# A desktop TUI is never one of the daemon's RPC children. When this suite is
# itself run from an omp that omp-pulse drives (an agent on the phone), the
# marker is inherited, and the extension then deliberately publishes no
# descriptor (extensions/omp-pulse-control.ts onSessionReady).
env.pop('OMP_PULSE_CHILD', None)
env['TERM'] = 'xterm-256color'
env['OMP_PULSE_STATE_DIR'] = str(STATE)
# The dialog check reaches the TUI through native Collab: the session is shared
# with the harness daemon's relay from the first moment. Set through omp's own
# CLI (the same code path in every version) in the isolated agent directory,
# from a scratch cwd so no project configuration is written.
config_cwd = TMP / 'omp-config-cwd'
config_cwd.mkdir(exist_ok=True)
for setting, value in (('collab.relayUrl', os.environ['OMP_PULSE_TEST_WS']), ('collab.autoStart', 'control')):
    configured = subprocess.run([OMP, 'config', 'set', setting, value], env=env, cwd=config_cwd, capture_output=True, text=True, timeout=60)
    assert configured.returncode == 0, f'omp config set {setting} failed: {configured.stderr or configured.stdout}'
version = subprocess.run([OMP, '--version'], env=env, capture_output=True, text=True, timeout=60)
assert version.returncode == 0, f'{OMP} --version failed: {version.stderr or version.stdout}'
print(f'ok omp under test: {OMP} ({version.stdout.strip()})', flush=True)
master, slave = pty.openpty()
# --no-tools disables even explicitly loaded extensions in newer omp.
child = subprocess.Popen([OMP, '--resume', str(session), '--session-dir', str(folder), '--cwd', str(TMP), '--no-title', '--tools', 'read', '--no-lsp', '--no-skills', '--no-rules', '--no-extensions', '-e', str(extension), '-e', str(DIALOG_FIXTURE), '--model', f'{PROVIDER}/{PLAIN}'], cwd=TMP, env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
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

def tui_tail():
    return re.sub(r'\x1b\[[0-9;?]*[A-Za-z]', '', log.read_text(errors='replace'))[-3000:]

def wait_for_descriptor():
    for _ in range(200):
        if child.poll() is not None:
            raise AssertionError(f'OMP exited {child.returncode}; {log.read_text(errors="replace")[-8000:]}')
        for path in (STATE / 'desktop-controls').glob('*.json'):
            descriptor = json.loads(path.read_text())
            if descriptor.get('sessionPath') == str(session):
                return path, descriptor
        time.sleep(0.1)
    raise AssertionError(f'No descriptor; {log.read_text(errors="replace")[-8000:]}')

try:
    descriptor_path, descriptor = wait_for_descriptor()
    assert descriptor['pid'] == child.pid, descriptor['pid']
    if os.name != 'nt':
        assert descriptor_path.stat().st_mode & 0o777 == 0o600
    control_url = f'http://127.0.0.1:{descriptor["port"]}/control'
    envelope = {'sessionPath': str(session), 'method': 'get_state', 'params': {}}
    status, result = request(control_url, envelope, token='wrong')
    assert status == 401, (status, result)
    status, result = request(control_url, envelope, token=descriptor['token'], extra={'Origin': 'https://untrusted.example'})
    assert status in (400, 403), (status, result)
    status, result = request(control_url, dict(envelope, sessionPath=str(session) + '.different'), token=descriptor['token'])
    assert status >= 400 or result.get('ok') is False, (status, result)
    print('ok extension authenticates requests, rejects browser origins and binds the exact active session', flush=True)
    initial = rpc('get_state')
    assert initial['model']['id'] == PLAIN and initial['model']['provider'] == PROVIDER, initial
    catalogue = rpc('get_available_models')
    models = catalogue.get('models', []) if isinstance(catalogue, dict) else catalogue
    ladder = lambda model: (model.get('thinking') or {}).get('efforts', [])
    # The daemon's catalogue child reads the same isolated models.yml as the TUI.
    offered = {m['id']: m for m in models if m.get('provider') == PROVIDER}
    assert set(offered) == {PLAIN, EFFORT}, f'fixture catalogue not offered by this omp/daemon: {sorted(offered)} of {[(m.get("provider"), m.get("id")) for m in models][:20]}'
    assert ladder(offered[EFFORT]) == EFFORTS and not ladder(offered[PLAIN]), offered
    assert not [m for m in models if m.get('provider') == LOCKED_PROVIDER], 'a model without credentials is offered'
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

    refuses('unknown level', provider=PROVIDER, modelId=EFFORT, thinkingLevel='not-a-real-level')
    refuses('level outside the model ladder', provider=PROVIDER, modelId=EFFORT, thinkingLevel='minimal')
    refuses('unknown model', provider=PROVIDER, modelId='not-in-the-catalogue', thinkingLevel=first)
    refuses('model without credentials', provider=LOCKED_PROVIDER, modelId=LOCKED)
    # A second real switch, to a model with no thinking ladder at all.
    rpc('set_model', {'provider': PROVIDER, 'modelId': PLAIN, 'thinkingLevel': 'off'})
    current = rpc('get_state')
    assert current['model']['id'] == PLAIN and current['thinkingLevel'] == 'off', current
    persisted = [json.loads(line) for line in session.read_text().splitlines() if line.strip()]
    assert sum(entry.get('type') == 'message' for entry in persisted) == 2, 'Model settings became transcript prompts'
    changes = sum(entry.get('type') == 'model_change' for entry in persisted)
    assert changes >= 2, f'No real model changes persisted ({changes})'
    assert any(entry.get('type') == 'thinking_level_change' for entry in persisted), 'No real thinking change persisted'
    print(f'ok real desktop model and reasoning changed to {PROVIDER}/{EFFORT}: {first} -> {second}, then to {PROVIDER}/{PLAIN}; refused an unknown level, a level outside the ladder, an unknown model and a model without credentials without changing the session; no chat prompt added', flush=True)

    # Real native editor and select dialogs from the desktop TUI must reach the phone over
    # the encrypted relay, survive a reload and return the typed answers to the
    # TUI's own callback. The helper pairs a phone viewport, announces
    # `desktop-dialog-ready`, then waits for the questions that the fixture
    # command asks once typed into the TUI below.
    checker = subprocess.Popen(['node', str(DIALOG_CHECK), str(session)], cwd=REPO, env=dict(os.environ), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    helper_output = []
    phone_ready = threading.Event()
    def pump_helper():
        for line in checker.stdout:
            helper_output.append(line)
            print('  [dialog check] ' + line.rstrip(), flush=True)
            if 'desktop-dialog-ready' in line:
                phone_ready.set()
    pump = threading.Thread(target=pump_helper, daemon=True)
    pump.start()
    def failure(why):
        return f'{why}\n--- helper ---\n{"".join(helper_output)}\n--- TUI ---\n{tui_tail()}'
    try:
        deadline = time.monotonic() + 120
        while not phone_ready.is_set():
            assert checker.poll() is None, failure(f'the desktop dialog check exited {checker.returncode} before its phone was paired')
            assert time.monotonic() < deadline, failure('the desktop dialog check never paired its phone')
            time.sleep(0.1)
        os.write(master, b'/pulse-dialog-check\r')
        try:
            code = checker.wait(timeout=180)
        except subprocess.TimeoutExpired:
            raise AssertionError(failure('the desktop dialog check did not finish after the command was typed'))
        pump.join(timeout=5)
        assert code == 0, failure(f'the desktop dialog check failed (exit {code})')
    finally:
        if checker.poll() is None:
            checker.kill()
            checker.wait(timeout=5)
        checker.stdin.close()
    print('ok native desktop dialog reached the phone through the relay, survived a reload and returned the answers to omp', flush=True)
    if os.environ.get('PULSE_INSPECT') == '1':
        inspection = pathlib.Path('/tmp/pulse-control-inspection.json')
        inspection.write_text(json.dumps({'base': BASE, 'token': TOKEN, 'session': str(session), 'root': str(ROOT), 'tmp': str(TMP), 'model': offered[PLAIN], 'thinkingLevel': 'off'}))
        inspection.chmod(0o600)
        print('desktop-control-inspection-ready', flush=True)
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
