#!/usr/bin/env python3
"""Real OMP TUI dialogs over the desktop link, isolated daemon/session, no model prompts.

A probe extension raises each kind of terminal dialog on a slash command. The
phone's HTTP API must see the dialog, answer it, and the terminal's own dialog
must be dismissed with the phone's answer as its result. A dialog answered in
the terminal must disappear from the phone.
"""
import json
import os
import pathlib
import pty
import select
import subprocess
import threading
import time
import urllib.error
import urllib.parse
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
OMP = os.environ.get('OMP_BIN', 'omp')
# The real TUI needs a usable model to accept slash commands, even when
# no prompt is sent. A personal profile can be signed out or show a login
# screen instead. This catalogue lives only in the harness's temporary home.
agent = TMP / 'agent'
if os.environ.get('PI_CODING_AGENT_DIR') != str(agent):
    raise SystemExit('use e2e/run.sh e2e/omp/verify-desktop-dialogs.py (isolated agent required)')
PROVIDER, MODEL_ID = 'pulsefixture', 'desktop-dialogs'
MODEL = f'{PROVIDER}/{MODEL_ID}'
(agent / 'models.yml').write_text(json.dumps({'providers': {PROVIDER: {
    'baseUrl': 'http://127.0.0.1:9/v1', 'auth': 'none', 'api': 'openai-completions',
    'models': [{'id': MODEL_ID, 'name': 'Desktop dialog fixture', 'reasoning': False}],
}}}))
ID = str(uuid.uuid4())
folder = ROOT / '-tmp-desktop-dialogs'
folder.mkdir(parents=True)
session = folder / f'2026-09-05T00-00-00-000Z_{ID}.jsonl'
entries = [
    {'type': 'session', 'version': 3, 'id': ID, 'cwd': str(TMP), 'title': 'Desktop dialog verification'},
    {'type': 'title', 'title': 'Desktop dialog verification'},
    {'type': 'message', 'id': 'fixture-user', 'message': {'role': 'user', 'content': [{'type': 'text', 'text': 'Isolated dialog fixture; do not send a model prompt.'}]}},
    {'type': 'message', 'id': 'fixture-reply', 'parentId': 'fixture-user', 'message': {'role': 'assistant', 'content': [{'type': 'text', 'text': 'Desktop dialog fixture ready.'}], 'stopReason': 'stop', 'provider': PROVIDER, 'model': MODEL_ID, 'api': 'openai-completions', 'timestamp': int(time.time() * 1000), 'usage': {'input': 1, 'output': 1, 'cacheRead': 0, 'cacheWrite': 0, 'totalTokens': 2, 'cost': {'input': 0, 'output': 0, 'cacheRead': 0, 'cacheWrite': 0, 'total': 0}}}},
]
session.write_text(''.join(json.dumps(entry) + '\n' for entry in entries))

install_env = dict(os.environ, PI_CODING_AGENT_DIR=str(TMP / 'agent'), OMP_PULSE_STATE_DIR=str(STATE))
subprocess.run([str(REPO / 'target/release/omp-pulse'), 'desktop-control', 'install'], env=install_env, check=True, capture_output=True, text=True)
extension = TMP / 'agent/extensions/omp-pulse-control.ts'
assert extension.is_file(), f'Installer did not create {extension}'

# Raises omp's own dialogs through the UI object its tools use (the `ask` tool
# and tool approvals call it directly), and records what each one returned.
FORM = ('<form><fieldset><legend>Which database?</legend>'
        '<label><input type="radio" name="db" value="sqlite" checked> SQLite</label>'
        '<label><input type="radio" name="db" value="pg"> Postgres</label></fieldset>'
        '<label>Notes <textarea name="notes"></textarea></label></form>')
results = TMP / 'dialog-probe.jsonl'
probe = TMP / 'dialog-probe.ts'
probe.write_text('''
import { appendFileSync } from "node:fs";
const OUT = process.env.PULSE_DIALOG_PROBE_OUT ?? "";
export default function probe(pi: any): void {
  const shared = (ctx: any): any =>
    pi.pi?.AgentRegistry?.global?.()?.get?.("Main")?.session?.extensionRunner?.getUIContext?.() ?? ctx.ui;
  const raise = (name: string, method: string, args: unknown[]): void => pi.registerCommand(name, {
    description: "omp-pulse dialog probe",
    handler: async (_args: string, ctx: any) => {
      const ui = shared(ctx);
      const entry: Record<string, unknown> = { name };
      try {
        if (typeof ui[method] !== "function") entry.missing = true;
        else entry.value = (await ui[method](...args)) ?? null;
      } catch (error) {
        entry.error = String(error);
      }
      appendFileSync(OUT, JSON.stringify(entry) + "\\n");
    },
  });
  raise("probe-select", "select", ["Probe pick", ["Alpha", "Beta"]]);
  raise("probe-confirm", "confirm", ["Probe confirm", "Proceed with the probe?"]);
  raise("probe-input", "input", ["Probe name", "e.g. main"]);
  raise("probe-ask", "askDialog", [[
    { id: "db", question: "Which database?", options: [{ label: "SQLite" }, { label: "Postgres" }] },
    { id: "extras", question: "Which extras?", options: [{ label: "Cache" }, { label: "Queue" }], multi: true },
  ]]);
  raise("probe-form", "formDialog", [%s]);
  raise("probe-approve", "approve", [{
    full: "Allow tool: bash\\nCommand: echo probe", compact: "Allow bash",
    session: "Approve bash for this session",
  }]);
}
''' % json.dumps(FORM))

env = dict(os.environ)
# The suite types into a plain terminal UI. Run from inside Tern, omp 18.18.6+
# would otherwise answer its pty with Tern's native surface protocol (it goes
# by TERM_PROGRAM) instead of drawing one.
for key in list(env):
    if key.startswith(('HERDR_', 'KITTY_', 'TMUX', 'TERN_', 'TERM_PROGRAM')):
        env.pop(key)
# A desktop TUI is never one of the daemon's RPC children. When this suite is
# itself run from an omp that omp-pulse drives, the marker is inherited, and
# the extension then deliberately does not link.
env.pop('OMP_PULSE_CHILD', None)
env['TERM'] = 'xterm-256color'
env['OMP_PULSE_STATE_DIR'] = str(STATE)
env['PULSE_DIALOG_PROBE_OUT'] = str(results)
master, slave = pty.openpty()
child = subprocess.Popen([OMP, '--resume', str(session), '--session-dir', str(folder), '--cwd', str(TMP), '--no-title', '--tools', 'read', '--no-lsp', '--no-skills', '--no-rules', '--no-extensions', '-e', str(extension), '-e', str(probe), '--model', MODEL], cwd=TMP, env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
os.close(slave)
stop = threading.Event()
log = TMP / 'desktop-dialogs-tui.log'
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

def request(path, body=None):
    headers = {'Authorization': 'Bearer ' + TOKEN, 'Content-Type': 'application/json'}
    req = urllib.request.Request(BASE + path, data=json.dumps(body).encode() if body is not None else None, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=20) as response:
            return response.status, json.load(response)
    except urllib.error.HTTPError as error:
        return error.code, json.load(error)

def tui_tail():
    return log.read_text(errors='replace')[-6000:]

def until(what, check, seconds=20):
    deadline = time.time() + seconds
    while time.time() < deadline:
        if child.poll() is not None:
            raise AssertionError(f'OMP exited {child.returncode} while waiting for {what}; {tui_tail()}')
        found = check()
        if found is not None:
            return found
        time.sleep(0.1)
    raise AssertionError(f'Timed out waiting for {what}; {tui_tail()}')

def phone_dialogs():
    """The dialogs a phone opening this conversation is shown."""
    status, page = request('/api/history?feedback=true&session=' + urllib.parse.quote(str(session), safe=''))
    assert status == 200, (status, page)
    return (page.get('extensionDialogs') or {}).get('requests', [])

def awaiting():
    status, body = request('/api/awaiting')
    assert status == 200, (status, body)
    return str(session) in body['sessions']

def raise_dialog(command):
    """Type a probe command into the terminal; return the dialog the phone sees."""
    os.write(master, f'/{command}'.encode())
    time.sleep(0.3)
    os.write(master, b'\r')
    def offered():
        found = phone_dialogs()
        return found[0] if found else None
    dialog = until(f'{command} to reach the phone', offered)
    assert awaiting(), f'{command}: the session is not listed as waiting'
    return dialog

seen = 0
def probe_result(command):
    """What the terminal's own dialog method returned for the next probe."""
    global seen
    def next_line():
        lines = results.read_text().splitlines() if results.exists() else []
        return json.loads(lines[seen]) if len(lines) > seen else None
    entry = until(f'{command} to settle in the terminal', next_line)
    seen += 1
    assert entry['name'] == command and 'error' not in entry, entry
    return entry

def answer(dialog, response, expect=200):
    status, body = request('/api/panes/answer', {'sessionPath': str(session), 'requestId': dialog['id'], 'response': response})
    assert status == expect, (status, body, dialog)
    return body

def closed(command):
    until(f'{command} to close on the phone', lambda: True if not phone_dialogs() else None)
    assert not awaiting(), f'{command}: the session is still listed as waiting'

def supported(command):
    """False when this omp has no such dialog method (the probe says so at once)."""
    os.write(master, f'/{command}'.encode())
    time.sleep(0.3)
    os.write(master, b'\r')
    def state():
        lines = results.read_text().splitlines() if results.exists() else []
        if len(lines) > seen and json.loads(lines[seen]).get('missing'):
            return 'missing'
        return 'raised' if phone_dialogs() else None
    return until(f'{command} to be raised or reported missing', state)

try:
    # A generic RPC can start a phone child before the TUI connects. Prove
    # the owner is the exact terminal we started, not just a responsive omp.
    def linked():
        status, result = request('/api/open', {'sessionPath': str(session)})
        owner = result.get('sessionState', {}).get('owner', {})
        if status == 200 and owner.get('kind') == 'bridge' and owner.get('pid') == child.pid:
            return True
    until('the desktop link', linked, seconds=40)
    version = subprocess.run([OMP, '--version'], capture_output=True, text=True).stdout.strip()
    print(f'ok {version} linked to the daemon', flush=True)

    dialog = raise_dialog('probe-select')
    assert dialog['method'] == 'select' and dialog['title'] == 'Probe pick' and dialog['options'] == ['Alpha', 'Beta'], dialog
    answer(dialog, {'value': 'Gamma'}, expect=400)
    answer(dialog, {'value': 'Beta'})
    assert probe_result('probe-select')['value'] == 'Beta'
    closed('probe-select')
    answer(dialog, {'value': 'Alpha'}, expect=409)
    print('ok a select raised in the terminal is answered from the phone, and only once', flush=True)

    dialog = raise_dialog('probe-confirm')
    assert dialog['method'] == 'confirm' and dialog['message'] == 'Proceed with the probe?', dialog
    os.write(master, b'\r')
    probe_result('probe-confirm')
    closed('probe-confirm')
    answer(dialog, {'confirmed': True}, expect=409)
    print('ok a dialog answered in the terminal closes on the phone', flush=True)

    dialog = raise_dialog('probe-confirm')
    answer(dialog, {'cancelled': True})
    assert probe_result('probe-confirm')['value'] is False
    closed('probe-confirm')
    dialog = raise_dialog('probe-input')
    assert dialog['method'] == 'input' and dialog['placeholder'] == 'e.g. main', dialog
    answer(dialog, {'value': 'release/1.2'})
    assert probe_result('probe-input')['value'] == 'release/1.2'
    closed('probe-input')
    print('ok dismissing from the phone cancels the terminal dialog; typed input arrives verbatim', flush=True)

    dialog = raise_dialog('probe-approve')
    assert dialog['method'] == 'select' and dialog['title'].startswith('Allow tool: bash'), dialog
    assert dialog['options'] == ['Approve', 'Approve bash for this session', 'Deny'], dialog
    answer(dialog, {'value': 'Approve bash for this session'})
    assert probe_result('probe-approve')['value'] == 'session'
    closed('probe-approve')
    dialog = raise_dialog('probe-approve')
    answer(dialog, {'value': 'Deny'})
    assert probe_result('probe-approve')['value'] == 'deny'
    closed('probe-approve')
    print('ok a tool approval is granted for the session and denied from the phone', flush=True)

    if supported('probe-ask') == 'missing':
        seen += 1
        print('skip structured ask: this omp has no askDialog', flush=True)
    else:
        dialog = phone_dialogs()[0]
        assert dialog['method'] == 'ask' and [q['id'] for q in dialog['questions']] == ['db', 'extras'], dialog
        answer(dialog, {'answers': [{'id': 'db', 'selectedOptions': ['Postgres']}, {'id': 'extras', 'selectedOptions': ['Cache'], 'customInput': 'Search'}]})
        value = probe_result('probe-ask')['value']
        assert value['kind'] == 'submit', value
        picked = [(r['id'], r['selectedOptions'], r.get('customInput')) for r in value['results']]
        assert picked == [('db', ['Postgres'], None), ('extras', ['Cache'], 'Search')], value
        closed('probe-ask')
        print('ok a structured ask is answered from the phone in one reply', flush=True)

    if supported('probe-form') == 'missing':
        seen += 1
        print('skip form ask: this omp has no formDialog', flush=True)
    else:
        dialog = phone_dialogs()[0]
        assert dialog['method'] == 'ask', dialog
        assert [(q['question'], [o['label'] for o in q['options']]) for q in dialog['questions']] == [('Which database?', ['SQLite', 'Postgres']), ('Notes', [])], dialog
        answer(dialog, {'answers': [{'id': 'q0', 'selectedOptions': ['Postgres']}, {'id': 'q1', 'selectedOptions': [], 'customInput': 'use pgbouncer'}]})
        value = probe_result('probe-form')['value']
        assert value == {'data': {'db': 'pg', 'notes': 'use pgbouncer'}}, value
        closed('probe-form')
        print('ok an HTML form ask is shown as questions and answered as its field values', flush=True)

    # A dialog still open when the daemon's link drops must close on the phone.
    dialog = raise_dialog('probe-select')
    child.terminate()
    child.wait(timeout=15)
    deadline = time.time() + 10
    while phone_dialogs() and time.time() < deadline:
        time.sleep(0.1)
    assert not phone_dialogs() and not awaiting(), 'a dialog outlived its omp'
    print('ok a dialog closes on the phone when its omp exits', flush=True)
finally:
    stop.set()
    if child.poll() is None:
        child.terminate()
        try:
            child.wait(timeout=10)
        except subprocess.TimeoutExpired:
            child.kill()
    thread.join(timeout=2)
    os.close(master)
