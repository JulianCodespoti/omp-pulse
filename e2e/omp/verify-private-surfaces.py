#!/usr/bin/env python3
"""Every private omp surface Pulse relies on, proved by its effect in a real omp.

Pulse's two extensions reach omp internals that carry no compatibility promise.
omp 19.3.0 routed other extensions' widgets around the method Pulse wraps, and
the weekly compatibility run stayed green for 23 days: it proved that questions
and settings worked, not that anything else did. Here each surface has a check
that uses it the way a phone does, against a real terminal omp on the desktop
link and a real worker of the daemon, and names what is lost when it fails.

A surface that a version of omp never had is skipped by name. Model traffic goes
to a scripted loopback provider. OMP_BIN selects the omp; run through e2e/run.sh,
which isolates the agent. With OMP_PULSE_SURFACE_REPORT set, each broken surface
is also appended to that file as a line of JSON. Exit code: 1 if any broke.
"""
import contextlib
import http.server
import json
import os
import pathlib
import pty
import re
import select
import subprocess
import threading
import time
import traceback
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
    raise SystemExit('run through e2e/run.sh e2e/omp/verify-private-surfaces.py') from None
AGENT = TMP / 'agent'
if os.environ.get('PI_CODING_AGENT_DIR') != str(AGENT):
    raise SystemExit('run through e2e/run.sh e2e/omp/verify-private-surfaces.py (isolated omp agent required)')
REPO = pathlib.Path(__file__).resolve().parents[2]
OMP = os.environ.get('OMP_BIN') or 'omp'
PROBE = REPO / 'e2e/omp/fixtures/private-surfaces-probe.ts'
PROVIDER, MODEL, SECOND = 'pulsefixture', 'surfaces', 'surfaces-second'
WORK = TMP / 'work'
WORK.mkdir()
VERSION_TEXT = subprocess.check_output([OMP, '--version'], text=True, timeout=60, cwd=TMP).strip()
VERSION = tuple(map(int, re.search(r'(\d+)\.(\d+)\.(\d+)', VERSION_TEXT).groups()))
OMP_VERSION = '.'.join(map(str, VERSION))

# Every method of omp's shared UI object this suite has seen. A new one is where
# output or a question can start going round Pulse, so it is reported (it is not
# a failure: most are harmless).
KNOWN_UI = set('''
    addAutocompleteProvider approve askDialog confirm custom declinableFormDialog editor formDialog
    getAllThemes getEditorComponent getEditorText getLinkClicksAvailable getTheme getToolsExpanded input notify
    onTerminalInput openTerminal pasteToEditor refreshTranscript rerenderMessage searchSelect select
    setEditorComponent setEditorText setFooter setHeader setOwnedWidget setStatus setTheme setTitle
    setToolsExpanded setWidget setWorkingMessage
'''.split())


# --- A model that follows a script -------------------------------------------
# A user message naming a script, `[[ask]]`, starts it; each later request of the
# same turn takes the next step. Anything else is answered with "ok".

requests = []
holds = {}
SCRIPTS = {}


def message_text(message):
    content = message.get('content')
    if isinstance(content, str):
        return content
    return '\n'.join(part.get('text', '') for part in content or [] if isinstance(part, dict))


def filled(schema, given):
    """Arguments for a tool whose schema moves between omp versions: `given` by name, a stand-in for the rest."""
    out = {}
    for key, value in given.items():
        if key in schema.get('properties', {}):
            out[key] = value
    for key in schema.get('required', []):
        if key in out:
            continue
        kind = schema['properties'][key]
        if kind.get('type') == 'array':
            out[key] = [filled(kind.get('items', {}), given)]
        elif kind.get('type') == 'object':
            out[key] = filled(kind, given)
        elif 'enum' in kind:
            out[key] = kind['enum'][0]
        elif kind.get('type') == 'boolean':
            out[key] = False
        elif kind.get('type') in ('integer', 'number'):
            out[key] = 1
        else:
            out[key] = 'probe'
    return out


def call(tool_name, /, **given):
    def step(body):
        tool = next((t['function'] for t in body['tools'] if t['function']['name'] == tool_name), None)
        if tool is None:
            return {'text': f'no {tool_name} tool'}
        return {'tool': tool_name, 'args': filled(tool['parameters'], given)}
    return step


class Provider(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['content-length'])))
        messages = body.get('messages', [])
        requests.append(body)
        step = {'text': 'ok'}
        for index in range(len(messages) - 1, -1, -1):
            named = messages[index]['role'] == 'user' and re.findall(r'\[\[([a-z-]+)\]\]', message_text(messages[index]))
            if named:
                taken = sum(message['role'] == 'assistant' for message in messages[index:])
                steps = SCRIPTS[named[-1]]
                # A title or summary of the turn quotes it too, but offers no tools.
                if taken < len(steps) and body.get('tools'):
                    step = steps[taken]
                break
        if callable(step):
            step = step(body)
        self.send_response(200)
        self.send_header('content-type', 'text/event-stream')
        self.end_headers()
        with contextlib.suppress(OSError):  # an aborted turn hangs up
            if 'tool' in step:
                self.frame({'role': 'assistant', 'tool_calls': [{
                    'index': 0, 'type': 'function', 'id': f'call_{uuid.uuid4().hex[:12]}',
                    'function': {'name': step['tool'], 'arguments': json.dumps(step['args'])}}]})
                self.frame({}, 'tool_calls')
            else:
                self.frame({'role': 'assistant', 'content': step['text']})
                if 'hold' in step:
                    holds.setdefault(step['hold'], threading.Event()).wait(60)
                self.frame({}, 'stop')
            self.wfile.write(b'data: [DONE]\n\n')

    def frame(self, delta, finish=None):
        chunk = {'id': 'x', 'object': 'chat.completion.chunk', 'created': 1, 'model': MODEL,
                 'choices': [{'index': 0, 'delta': delta, 'finish_reason': finish}]}
        self.wfile.write(f'data: {json.dumps(chunk)}\n\n'.encode())
        self.wfile.flush()


def sent(text, since=0):
    """Whether the model has been sent `text`, in a request after the first `since`."""
    return any(text in message_text(message) for body in requests[since:] for message in body.get('messages', []))


def release(name):
    holds.setdefault(name, threading.Event()).set()


# --- The phone ---------------------------------------------------------------

def http_call(route, body=None, timeout=60):
    req = urllib.request.Request(BASE + route, data=None if body is None else json.dumps(body).encode(), headers={
        'Authorization': 'Bearer ' + TOKEN, 'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        raise AssertionError(f'{route} answered {error.code}: {error.read().decode(errors="replace")[:300]}') from None


def until(what, check, seconds=20):
    deadline = time.monotonic() + seconds
    while True:
        value = check()
        if value:
            return value
        if time.monotonic() > deadline:
            raise AssertionError(f'timed out waiting for {what}')
        time.sleep(0.1)


class Background:
    """A phone request that is answered only once something else has happened."""

    def __init__(self, run):
        self.outcome = None

        def target():
            try:
                self.outcome = ('ok', run())
            except AssertionError as error:
                self.outcome = ('error', str(error))
        self.thread = threading.Thread(target=target, daemon=True)
        self.thread.start()

    def result(self, seconds=30):
        self.thread.join(seconds)
        assert self.outcome, 'the request was never answered'
        assert self.outcome[0] == 'ok', self.outcome[1]
        return self.outcome[1]


probe_out = TMP / 'probe.jsonl'
probe_go = TMP / 'probe-go'


def probe_results(name):
    lines = probe_out.read_text().splitlines() if probe_out.exists() else []
    return [entry for entry in map(json.loads, lines) if entry['name'] == name]


class Chat:
    def __init__(self, title):
        self.title = title
        self.id = str(uuid.uuid4())
        folder = ROOT / f'-tmp-{title}'
        folder.mkdir(parents=True)
        self.path = folder / f'2026-09-05T00-00-00-000Z_{self.id}.jsonl'
        self.path.write_text(''.join(json.dumps(entry) + '\n' for entry in fixture(self.id, title)))
        self.quoted = urllib.parse.quote(str(self.path), safe='')

    def post(self, route, **body):
        reply = http_call(route, {'sessionPath': str(self.path), **body})
        assert reply.get('ok') is not False, f'{route}: {json.dumps(reply)[:300]}'
        return reply

    def rpc(self, command, **params):
        reply = self.post('/api/rpc', command=command, params=params)
        return reply.get('data', reply)

    def state(self):
        return self.rpc('get_state')

    def prompt(self, text, delivery=None):
        self.post('/api/prompt', commandId=str(uuid.uuid4()), text=text, **({'delivery': delivery} if delivery else {}))

    def page(self):
        return http_call(f'/api/history?feedback=true&session={self.quoted}')

    def feedback(self, method):
        return [frame for frame in (self.page().get('extensionFeedback') or {}).get('requests', []) if frame['method'] == method]

    def dialogs(self):
        return (self.page().get('extensionDialogs') or {}).get('requests', [])

    def dialog(self, what, seconds=20):
        return until(f'{what} to reach the phone', self.dialogs, seconds)[0]

    def answer(self, dialog, **response):
        self.post('/api/panes/answer', requestId=dialog['id'], response=response)

    def journal(self, kind=None):
        entries = [json.loads(line) for line in self.path.read_text().splitlines()]
        return [entry for entry in entries if kind is None or entry.get('type') == kind]

    def mode(self):
        modes = self.journal('mode_change')
        return modes[-1]['mode'] if modes else None

    def idle(self):
        until('the turn to end', lambda: not self.state()['isStreaming'], 30)

    def settle(self):
        """Leave the chat idle whatever the last check did to it, so that it breaks nothing else."""
        for name in SCRIPTS:
            release(name)
        with contextlib.suppress(AssertionError, OSError):
            for _ in range(6):
                for dialog in self.dialogs():
                    with contextlib.suppress(AssertionError):
                        self.answer(dialog, cancelled=True)
                if not self.state()['isStreaming'] and not self.dialogs():
                    break
                with contextlib.suppress(AssertionError):
                    self.post('/api/abort')
                time.sleep(0.5)
        holds.clear()


def fixture(session_id, title):
    usage = {'input': 1, 'output': 1, 'cacheRead': 0, 'cacheWrite': 0, 'totalTokens': 2,
             'cost': {'input': 0, 'output': 0, 'cacheRead': 0, 'cacheWrite': 0, 'total': 0}}
    entries = [{'type': 'session', 'version': 3, 'id': session_id, 'timestamp': '2026-09-05T00:00:00.000Z', 'cwd': str(WORK), 'title': title}]
    parent = None
    for turn in ('first', 'second'):
        user, reply = f'{turn}-user', f'{turn}-reply'
        entries += [
            {'type': 'message', 'id': user, 'parentId': parent, 'timestamp': '2026-09-05T00:00:01.000Z',
             'message': {'role': 'user', 'content': [{'type': 'text', 'text': f'The {turn} question.'}]}},
            {'type': 'message', 'id': reply, 'parentId': user, 'timestamp': '2026-09-05T00:00:02.000Z', 'message': {
                'role': 'assistant', 'content': [{'type': 'text', 'text': f'The {turn} answer.'}], 'stopReason': 'stop',
                'provider': PROVIDER, 'model': MODEL, 'api': 'openai-completions', 'timestamp': 1788566402000, 'usage': usage}},
        ]
        parent = reply
    return entries


class Terminal(Chat):
    """The user's own omp, in a terminal, with Pulse's control extension and another extension."""

    def __init__(self):
        super().__init__('desktop')
        subprocess.run([os.environ['OMP_PULSE_TEST_BIN'], 'desktop-control', 'install'], check=True, capture_output=True,
                       env=dict(os.environ, OMP_PULSE_STATE_DIR=str(STATE)))
        # A plain terminal: from inside Tern, omp would speak Tern's surface
        # protocol to this pty, and an omp started by Pulse never links.
        env = {key: value for key, value in os.environ.items()
               if not key.startswith(('HERDR_', 'KITTY_', 'TMUX', 'TERN_', 'TERM_PROGRAM')) and key != 'OMP_PULSE_CHILD'}
        env.update(TERM='xterm-256color', PULSE_PROBE_OUT=str(probe_out), PULSE_PROBE_GO=str(probe_go), PULSE_PROBE_SESSIONS=str(ROOT))
        self.master, slave = pty.openpty()
        self.process = subprocess.Popen([
            OMP, '--resume', str(self.path), '--session-dir', str(self.path.parent), '--cwd', str(WORK), '--no-title',
            '--no-lsp', '--no-skills', '--no-rules', '--no-extensions', '-e', str(AGENT / 'extensions/omp-pulse-control.ts'),
            '-e', str(PROBE), '--model', f'{PROVIDER}/{MODEL}', '--approval-mode', 'write',
        ], cwd=WORK, env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
        os.close(slave)
        self.screen = bytearray()
        threading.Thread(target=self.drain, daemon=True).start()

    def drain(self):
        while select.select([self.master], [], [], None)[0]:
            try:
                self.screen += os.read(self.master, 65536)
            except OSError:
                return
            del self.screen[:-20_000]

    def link(self):
        def linked():
            assert self.process.poll() is None, f'omp exited {self.process.returncode}: {self.screen.decode(errors="replace")[-1500:]}'
            owner = self.post('/api/open').get('sessionState', {}).get('owner', {})
            return owner.get('kind') == 'bridge' and owner.get('pid') == self.process.pid
        until('the terminal omp to link to the daemon', linked, 60)

    def run(self, command):
        """Type a slash command at the terminal."""
        os.write(self.master, f'/{command}'.encode())
        time.sleep(0.4)
        os.write(self.master, b'\r')

    def probe(self, command, seconds=30):
        name = command.split()[0]
        seen = len(probe_results(name))
        self.run(command)
        return lambda: self.probed(name, seen, seconds)

    def probed(self, name, seen, seconds):
        entry = until(f'/{name} to finish in the terminal', lambda: probe_results(name)[seen:], seconds)[0]
        assert 'error' not in entry, entry['error']
        return entry['value']

    def close(self):
        self.process.terminate()
        try:
            self.process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self.process.kill()

    def dismiss(self):
        """Close a dialog that never reached the phone, which would hold up every later check."""
        os.write(self.master, b'\x1b')
        time.sleep(0.5)
        os.write(self.master, b'\x15')  # and empty the composer


class Worker(Chat):
    """A chat the daemon runs itself, with Pulse's child extension and another extension."""

    def __init__(self):
        super().__init__('worker')

    def run(self, command):
        self.running = Background(lambda: self.post('/api/command', text=f'/{command}'))

    def dismiss(self):
        """A worker has no dialog the phone was not shown."""


# --- Checks ------------------------------------------------------------------

broken = []
passed = skipped = 0


class Skip(Exception):
    pass


def surface(chat, name, loses, check):
    global passed, skipped
    started = time.monotonic()
    where = 'desktop link' if isinstance(chat, Terminal) else 'daemon worker'
    label = f'{name} ({where})'
    try:
        check(chat)
    except Skip as reason:
        skipped += 1
        print(f'skip  {label}: {reason}', flush=True)
    except Exception as error:  # noqa: BLE001 one broken surface must not hide the next
        broken.append({'omp': OMP_VERSION, 'surface': label, 'loses': loses, 'detail': ' '.join((str(error) or repr(error)).split())[:300]})
        print(f'FAIL  {label}: {error}', flush=True)
        if not isinstance(error, AssertionError):
            traceback.print_exc()
        chat.dismiss()
    else:
        passed += 1
        print(f'ok    {label} ({time.monotonic() - started:.1f}s)', flush=True)
    chat.settle()


def needs(version, what):
    if VERSION < version:
        raise Skip(f'{what} came with omp {".".join(map(str, version))}')


def live_session(chat):
    state = chat.state()
    assert state['model']['id'] == MODEL, state['model']
    queue = state.get('queuedMessages') or {}
    assert queue.get('steeringIds') == [] and queue.get('followUpIds') == [], f'no queue snapshot from the live session: {queue}'
    chat.rpc('set_steering_mode', mode='all')
    assert chat.state()['steeringMode'] == 'all', 'a setting written to the live session is not read back'
    chat.rpc('set_steering_mode', mode='one-at-a-time')


def output(chat):
    tag = 'desk' if isinstance(chat, Terminal) else 'work'
    chat.run(f'probe-output {tag}')
    missing = []
    for method, holds_text in (
        ('setWidget', lambda f: f.get('widgetLines') == [f'Build {tag}: 3 of 5']),
        ('setStatus', lambda f: f.get('statusText') == f'Deploying {tag}'),
        ('notify', lambda f: f.get('message') == f'Tests passed {tag}'),
        ('set_editor_text', lambda f: f.get('text') == f'Draft {tag}'),
    ):
        try:
            until(method, lambda: any(map(holds_text, chat.feedback(method))), 10 if not missing else 1)
        except AssertionError:
            missing.append(method)
    pathlib.Path(f'{probe_go}.{tag}-shown').touch()
    try:
        assert not missing, f'never reached the phone: {", ".join(missing)}'
        until('a cleared widget and status to leave the phone', lambda: not chat.feedback('setWidget') and not chat.feedback('setStatus'), 10)
        until('text pasted into the composer to reach the phone', lambda: any(
            f'Pasted {tag}' in (frame.get('text') or '') for frame in chat.feedback('set_editor_text')), 10)
    finally:
        # A command left waiting held the terminal, and the next surface was reported broken too.
        pathlib.Path(f'{probe_go}.{tag}-cleared').touch()
        until('the composer to be emptied again', lambda: any(entry.get('value') == tag for entry in probe_results('probe-output')))


def extension_dialogs(chat):
    done = chat.probe('probe-select')
    dialog = chat.dialog('a select')
    assert dialog['method'] == 'select' and dialog['options'] == ['Alpha', 'Beta'], dialog
    chat.answer(dialog, value='Beta')
    assert done() == 'Beta', 'the terminal did not take the phone\'s choice'
    until('the answered select to close on the phone', lambda: not chat.dialogs())
    done = chat.probe('probe-confirm')
    chat.answer(chat.dialog('a confirmation'), confirmed=True)
    assert done() is True, 'the terminal did not take the phone\'s yes'
    done = chat.probe('probe-input')
    chat.answer(chat.dialog('a text question'), value='release/1.2')
    assert done() == 'release/1.2', 'the terminal did not take the phone\'s text'
    done = chat.probe('probe-editor')
    dialog = chat.dialog('an editor')
    assert dialog.get('prefill') == 'first line', dialog
    chat.answer(dialog, value='first line\nsecond line')
    assert done() == 'first line\nsecond line', 'the terminal did not take the phone\'s document'


def elicitation(chat):
    needs((19, 4, 1), 'a form with Decline for MCP servers')
    done = chat.probe('probe-elicit')
    dialog = chat.dialog('an MCP server\'s form')
    assert dialog['method'] == 'ask' and dialog['questions'][0]['question'] == 'Share the build log?', dialog
    chat.answer(dialog, answers=[{'id': dialog['questions'][0]['id'], 'selectedOptions': ['No']}])
    value = done()
    assert isinstance(value, dict) and value['data'] == {'share': 'no'}, value


ASK_FORM = ('<form><fieldset><legend>Which database?</legend>'
            '<label><input type="radio" name="db" value="sqlite" checked> SQLite</label>'
            '<label><input type="radio" name="db" value="pg"> Postgres</label></fieldset></form>')
ASK_QUESTIONS = [{'id': 'db', 'question': 'Which database?', 'options': [{'label': 'SQLite'}, {'label': 'Postgres'}]}]
SCRIPTS['ask'] = [call('ask', html=ASK_FORM, questions=ASK_QUESTIONS), {'text': 'Database noted.'}]


def pick_database(chat, label):
    dialog = chat.dialog('the agent\'s question', 30)
    if dialog['method'] == 'select':  # omp 18.18.3 to 19.0: one dialog per field
        chat.answer(dialog, value=next(option for option in dialog['options'] if option.startswith(label)))
        return
    question = dialog['questions'][0]
    assert question['question'] == 'Which database?', dialog
    chat.answer(dialog, answers=[{'id': question['id'], 'selectedOptions': [label]}])


def last_tool_result(name):
    calls = {}
    result = None
    for body in requests:
        for message in body.get('messages', []):
            for made in message.get('tool_calls') or []:
                calls[made['id']] = made['function']['name']
            if message['role'] == 'tool' and calls.get(message['tool_call_id']) == name:
                result = message_text(message)
    return result


def ask_tool(chat):
    chat.prompt('[[ask]] Choose a database.')
    pick_database(chat, 'Postgres')
    until('the turn to go on', lambda: re.search('pg|Postgres', last_tool_result('ask') or ''), 30)
    until('the answered question to close on the phone', lambda: not chat.dialogs())
    chat.idle()


def asked_again(chat):
    chat.prompt('[[ask]] Choose a database.')
    pick_database(chat, 'Postgres')
    chat.idle()
    asked = [entry for entry in chat.journal('message') if entry['message'].get('toolName') == 'ask'][-1]
    since = len(requests)
    moving = Background(lambda: chat.rpc('tree_goto', entryId=asked['id'], summarize=False))
    pick_database(chat, 'SQLite')
    reply = moving.result()
    assert reply.get('askReanswerCommitted') is True, reply
    until('the turn to go on from the new answer', lambda: len(requests) > since, 30)
    answers = [message_text(m) for m in requests[-1]['messages'] if m['role'] == 'tool']
    assert re.search('sqlite', answers[-1], re.I), f'the model was not given the new answer: {answers[-1:]}'
    chat.idle()


SCRIPTS['approve'] = [call('bash', command='echo yes > approved.txt', title='Record approval'), {'text': 'Done.'}]
SCRIPTS['deny'] = [call('bash', command='echo no > denied.txt', title='Record denial'), {'text': 'Understood.'}]


def approve(chat, naming):
    dialog = chat.dialog('the permission request', 30)
    assert dialog['method'] == 'select' and dialog.get('approval') is True and naming in dialog['title'], dialog
    chat.answer(dialog, value=next(option for option in dialog['options'] if option in ('Approve', 'Approve Once')))


def tool_approval(chat):
    chat.prompt('[[approve]] Record the approval.')
    approve(chat, 'approved.txt')
    until('the approved command to run', (WORK / 'approved.txt').exists, 20)
    chat.idle()
    chat.prompt('[[deny]] Record the denial.')
    chat.answer(chat.dialog('the permission request', 30), value='Deny')
    chat.idle()
    assert not (WORK / 'denied.txt').exists(), 'a denied command ran'


SCRIPTS['queue'] = [{'text': 'Working on it.', 'hold': 'queue'}]
SCRIPTS['stop'] = [{'text': 'Working on it.', 'hold': 'stop'}]


def queue_edits(chat):
    since = len(requests)
    chat.prompt('[[queue]] Start.')
    until('the turn to start', lambda: sent('[[queue]] Start.', since))
    until('the turn to stream', lambda: chat.state()['isStreaming'])
    for text in ('queued keep', 'queued edit', 'queued next'):
        chat.prompt(text, 'queue')
    queue = until('three queued messages', lambda: (lambda q: q if q.get('followUp') == ['queued keep', 'queued edit', 'queued next'] else None)(
        chat.state()['queuedMessages']))
    ids = queue['followUpIds']
    removed = chat.rpc('remove_queued_message', queue='followUp', itemId=ids[1])
    assert removed.get('removed') is True and removed.get('text') == 'queued edit', removed
    assert chat.rpc('remove_queued_message', queue='followUp', itemId=ids[1]).get('removed') is False, 'a message was removed twice'
    chat.prompt('queued edited', 'queue')
    assert chat.rpc('promote_queued_message', itemId=ids[2]).get('promoted') is True, 'the promoted message was not found'
    queue = chat.state()['queuedMessages']
    assert queue['steering'] == ['queued next'] and queue['followUp'] == ['queued keep', 'queued edited'], queue
    release('queue')
    until('the queue to be delivered', lambda: sent('queued edited', since), 30)
    chat.idle()
    users = [message_text(m) for m in requests[-1]['messages'] if m['role'] == 'user']
    order = [next((i for i, text in enumerate(users) if wanted in text), None) for wanted in ('queued next', 'queued keep', 'queued edited')]
    assert None not in order and order == sorted(order), f'delivered as {users[-4:]}'
    assert not any(text.strip() == 'queued edit' for text in users), 'a removed message was still sent'


def stop_and_restore(chat):
    since = len(requests)
    chat.prompt('[[stop]] Start.')
    until('the turn to start', lambda: sent('[[stop]] Start.', since))
    until('the turn to stream', lambda: chat.state()['isStreaming'])
    chat.prompt('queued then stopped', 'queue')
    until('the queued message', lambda: chat.state()['queuedMessages']['followUp'] == ['queued then stopped'])
    reply = chat.post('/api/abort', restoreQueue=True)
    assert 'queued then stopped' in json.dumps(reply), f'Stop lost the queued text: {json.dumps(reply)[:200]}'
    until('the turn to stop', lambda: not chat.state()['isStreaming'], 10)
    assert not sent('queued then stopped', since), 'a withdrawn message was still sent'


def tree(chat):
    chat.rpc('tree_label', entryId='first-user', label='start here')
    rows = http_call(f'/api/tree?limit=100&session={chat.quoted}')['rows']
    assert next(row for row in rows if row['id'] == 'first-user').get('label') == 'start here', 'the label is not in the timeline'
    before = len(list(chat.path.parent.glob('*.jsonl')))
    moved = chat.rpc('tree_goto', entryId='second-user', summarize=False)
    assert moved.get('cancelled') is False and moved.get('editorText') == 'The second question.', moved
    assert len(list(chat.path.parent.glob('*.jsonl'))) == before, 'the move made another session'
    since = len(requests)
    chat.prompt('After the move.')
    until('a turn from the new position', lambda: sent('After the move.', since))
    texts = [message_text(message) for message in requests[-1]['messages']]
    assert any('The first answer.' in text for text in texts) and not any('The second answer.' in text for text in texts), 'the model still has the branch left behind'
    chat.idle()


def shell(chat):
    reply = chat.post('/api/bash', command='echo kept-$((40+2))', excludeFromContext=True, runId='probe-run')
    assert 'kept-42' in reply['result']['output'], reply
    entry = [e for e in chat.journal('message') if e['message'].get('role') == 'bashExecution'][-1]
    assert entry['message'].get('excludeFromContext') is True, 'the command was not kept out of the conversation'
    since = len(requests)
    chat.prompt('After the shell command.')
    until('the next turn', lambda: sent('After the shell command.', since))
    assert not sent('kept-42', since), 'the model was sent a `!!` command'
    chat.idle()


def cost_caps(chat):
    needs((18, 13, 0), 'spending limits')
    set_to = chat.rpc('set_cost_caps', warnCost=3, maxCost=7)['cost']
    assert (set_to['warnCost'], set_to['maxCost']) == (3, 7), set_to
    read = chat.rpc('get_session_controls')
    assert read['cost']['maxCost'] == 7 and read['cost']['spent'] >= 0, read
    assert 'cacheWarming' in read and 'advisor' in read, read
    cleared = chat.rpc('set_cost_caps', warnCost=None, maxCost=None)['cost']
    assert cleared['maxCost'] != 7, cleared


def model_speed(chat):
    openai = [model for model in chat.rpc('get_available_models')['models'] if model['provider'] == 'openai']
    chosen = next((model for model in openai if re.fullmatch(r'gpt-5\.\d', model['id'])), openai[0])
    chat.rpc('set_model', provider='openai', modelId=chosen['id'])
    try:
        speed = chat.state().get('modelSpeed') or {}
        assert speed.get('modelId') == chosen['id'] and {'std', 'fast'} <= set(speed.get('choices', [])), f'{chosen["id"]}: {speed}'
        chat.rpc('set_model_speed', provider='openai', modelId=chosen['id'], speed='fast')
        assert chat.state()['modelSpeed']['configured'] == 'fast', 'the chosen speed did not stick'
        chat.rpc('set_model_speed', provider='openai', modelId=chosen['id'], speed='std')
    finally:
        chat.rpc('set_model', provider=PROVIDER, modelId=MODEL)


def model_picker(chat):
    needs((19, 1, 0), 'the model picker')
    rows = chat.rpc('get_model_picker', query='surfaces')['rows']
    assert {MODEL, SECOND} <= {row.get('id') for row in rows}, rows
    choices = chat.rpc('get_model_mention_choices')['choices']
    assert any(choice['selector'] == f'{PROVIDER}/{SECOND}' for choice in choices), choices
    assert any(word['word'] == 'ultrathink' for word in chat.rpc('get_prompt_config')['magicKeywords'])


def new_models(chat):
    """A model released while omp was open."""
    late = f'surfaces-late-{chat.title}'
    write_models(late)
    with contextlib.suppress(AssertionError):
        chat.rpc('set_model', provider=PROVIDER, modelId=late)
    if chat.state()['model']['id'] != late:
        until('the new model to be listed', lambda: any(
            row.get('id') == late for row in chat.rpc('get_model_picker', query='')['rows'] + chat.rpc('get_model_picker', query=late)['rows']), 70)
    chat.rpc('set_model', provider=PROVIDER, modelId=MODEL)


def side_question(chat):
    chat.rpc('btw', question='What did we call the branch?')
    record = until('an answered side question', lambda: next(
        (r for r in chat.rpc('get_btw_history')['records'] if r.get('question') == 'What did we call the branch?' and 'ok' in json.dumps(r)), None))
    assert record, record
    assert not any('What did we call the branch?' in json.dumps(e) for e in chat.journal('message')), 'the side question joined the conversation'


def goal(chat):
    made = chat.rpc('goal', op='create', objective='Say ok')
    assert made['goal']['objective'] == 'Say ok', made
    chat.settle()
    assert chat.rpc('goal', op='get')['goal']['objective'] == 'Say ok', 'the goal was not kept'
    chat.rpc('goal', op='drop')
    left = chat.rpc('goal', op='get').get('goal')
    assert not left or left.get('status') in ('dropped', None), left


def commands(chat):
    listed = {entry['name']: entry for entry in http_call(f'/api/commands?session={chat.quoted}')['commands']}
    assert listed.get('compact', {}).get('source') == 'builtin', 'omp\'s own commands are not listed'
    assert 'probe-select' in listed, 'another extension\'s command is not listed'
    reply = chat.post('/api/command', text='/stats')
    assert (reply.get('output') or '').strip(), reply


def todos(chat):
    if isinstance(chat, Terminal):
        needs((18, 17, 0), 'a task list extensions can change')
    phases = [{'name': 'Ship', 'tasks': [{'content': 'Write it', 'status': 'completed'}, {'content': 'Test it', 'status': 'pending'}]}]
    chat.rpc('set_todos', phases=phases)
    kept = chat.state()['todoPhases']
    assert [task['content'] for task in kept[0]['tasks']] == ['Write it', 'Test it'], kept
    chat.rpc('set_todos', phases=[])


SCRIPTS['plan-write'] = [call('write', path='planned.txt', content='too early'), {'text': 'Noted.'}]


def plan_guard(chat):
    assert chat.rpc('plan_mode', enabled=True)['enabled'] is True
    until('plan mode in the session file', lambda: chat.mode() == 'plan')
    since = len(requests)
    chat.prompt('[[plan-write]] Write the file.')
    until('the refused write', lambda: len(requests) > since + 1, 30)
    chat.idle()
    assert not (WORK / 'planned.txt').exists(), 'plan mode let the agent write to the project'
    assert chat.rpc('plan_mode', enabled=False)['enabled'] is False
    until('plan mode to end in the session file', lambda: chat.mode() == 'none')


def propose(body):
    names = [tool['function']['name'] for tool in body['tools']]
    if 'propose' in names:
        return call('propose', title='probe', name='probe', slug='probe', plan='probe')(body)
    if 'xd://propose' in json.dumps(body['messages']):
        return call('write', path='xd://propose', content='probe')(body)
    return call('bash', command='propose probe', title='Propose')(body)


SCRIPTS['plan'] = [call('write', path='local://probe-plan.md', content='# Probe\n\n1. Say done.\n'), propose, {'text': 'Waiting.'}]


def plan_review(chat):
    assert chat.rpc('plan_mode', enabled=True)['enabled'] is True
    since = len(requests)
    chat.prompt('[[plan]] Plan it.')
    dialog = chat.dialog('the plan', 40)
    assert dialog['method'] == 'select' and 'Say done.' in dialog['title'] and 'Approve and run' in dialog['options'], dialog
    chat.answer(dialog, value='Approve and run')
    until('the approved plan to run', lambda: sent('Plan approved at', since), 30)
    until('plan mode to end in the session file', lambda: chat.mode() == 'none')
    chat.idle()


SCRIPTS['spawn'] = [call('task', agent='task', task='[[helper]] Help with the probe.', assignment='[[helper]] Help with the probe.',
                         name='Prober', id='Prober', context='Probe', description='Probe', solutionSpace='Probe'), {'text': 'Helper started.'}]
SCRIPTS['helper'] = [{'text': 'Helping now.', 'hold': 'helper'}]


def subagents(chat):
    since = len(requests)
    chat.prompt('[[spawn]] Start a helper.')
    if isinstance(chat, Terminal):
        approve(chat, 'task')  # the terminal asks before a tool that can run commands
    until('the helper to start', lambda: sent('[[helper]]', since), 30)
    agent = until('the helper in the phone\'s agent list', lambda: next(
        (a for a in chat.rpc('get_subagents')['subagents'] if a.get('status') == 'running'), None))
    chat.rpc('steer_subagent', subagentId=agent['id'], message='steered from the phone')
    release('helper')
    until('the helper to be sent the phone\'s message', lambda: sent('steered from the phone', since), 30)
    transcript = until('the helper\'s own file', lambda: http_call(
        f'/api/agents/file?session={chat.quoted}&agentId={urllib.parse.quote(agent["id"])}&fromByte=0')['text'])
    assert 'Helping now.' in transcript, transcript[-300:]
    with contextlib.suppress(AssertionError):
        chat.rpc('cancel_subagent', subagentId=agent['id'])


def predictions(chat):
    # 18.10.4 does not record one made by an extension; 19.0.0 does. Releases between were not tried.
    needs((19, 0, 0), 'a record of predictions')
    since = len(requests)
    chat.prompt('Say ok for the prediction.')
    until('a prediction request', lambda: any(
        'Predict what the user' in message_text(body['messages'][-1]) for body in requests[since:] if body.get('messages')), 20)
    until('the prediction in the session file', lambda: any(
        'prediction' in json.dumps(entry) for entry in chat.journal('model_usage')), 10)


def session_file(chat):
    """What omp has written by now, read back through the daemon."""
    chat.rpc('set_session_name', name=f'Renamed {chat.title}')
    chat.rpc('set_model', provider=PROVIDER, modelId=SECOND)
    chat.prompt('Say ok for the record.')
    until('the reply', lambda: any(
        entry['message'].get('model') == SECOND for entry in chat.journal('message') if entry['message']['role'] == 'assistant'), 30)
    chat.idle()
    row = until('the new title in the session list', lambda: next(
        (s for s in http_call('/api/sessions')['sessions'] if s['path'] == str(chat.path) and s.get('title') == f'Renamed {chat.title}'), None))
    assert SECOND in json.dumps(row.get('sessionModel') or row.get('model')), f'the session list names another model: {row.get("sessionModel")}'
    page = json.dumps(chat.page())
    assert 'Say ok for the record.' in page, 'the last turn is not in the history'
    kinds = {entry['type'] for entry in chat.journal()}
    wanted = {'session', 'message', 'model_change', 'mode_change', 'label', 'custom'}
    assert wanted <= kinds, f'the session file has no {", ".join(sorted(wanted - kinds))}'
    chat.rpc('set_model', provider=PROVIDER, modelId=MODEL)


def recent_models(_chat):
    listed = until('recent models', lambda: http_call('/api/model-usage')['models'])
    assert {f'{PROVIDER}/{MODEL}', f'{PROVIDER}/{SECOND}'} <= set(listed), listed


def transcript_search(chat):
    needs((19, 1, 0), 'the transcript index')
    # The newest 200 chats are searched directly; only an older one needs the index.
    folder = ROOT / '-tmp-archive'
    folder.mkdir()
    for number in range(201):
        ident = str(uuid.uuid4())
        file = folder / f'2026-08-05T00-00-00-000Z_{ident}.jsonl'
        word = 'marmalade' if number == 0 else 'ordinary'
        file.write_text(''.join(json.dumps(entry) + '\n' for entry in [
            {'type': 'session', 'version': 3, 'id': ident, 'timestamp': '2026-08-05T00:00:00.000Z', 'cwd': str(WORK), 'title': f'Archive {number}'},
            {'type': 'message', 'id': 'm', 'parentId': None, 'timestamp': '2026-08-05T00:00:00.000Z',
             'message': {'role': 'user', 'content': [{'type': 'text', 'text': f'An {word} matter.'}]}}]))
        stamp = 1785000000 + number
        os.utime(file, (stamp, stamp))
    result = chat.probe('probe-index', 60)()
    if result == 'unsupported' or result.get('outcome') != 'synced':
        raise AssertionError(f'omp did not build its transcript index, so the search could not be checked: {result}')
    found = until('an old chat in the search results', lambda: http_call('/api/search?q=marmalade')['hits'], 10)
    assert found[0]['title'] == 'Archive 0', found


def ui_methods(chat):
    names = set(chat.probe('probe-ui-methods')())
    assert {'select', 'setWidget', 'notify'} <= names, f'the shared UI object is not where Pulse looks for it: {sorted(names)}'
    unknown = sorted(names - KNOWN_UI)
    if unknown:
        print(f'note  omp {OMP_VERSION} has UI methods Pulse has not seen: {", ".join(unknown)}. '
              'Check whether output or a question now goes through one, then add it to KNOWN_UI.', flush=True)


def run_state(chat):
    # omp 18.21 introduced runs and replaced hasPendingAsyncWork() with wakeSources.
    missing = chat.probe('probe-run-state legacy' if VERSION < (18, 21, 0) else 'probe-run-state')()
    assert not missing, f'a session no longer has {", ".join(missing)}'


def write_models(*late):
    port = provider.server_port
    fixture_models = [{'id': name, 'name': name, 'reasoning': False, 'contextWindow': 200000, 'maxTokens': 1000} for name in (MODEL, SECOND, *late)]
    (AGENT / 'models.yml').write_text(json.dumps({'providers': {
        PROVIDER: {'baseUrl': f'http://127.0.0.1:{port}/v1', 'auth': 'none', 'api': 'openai-completions', 'models': fixture_models},
        # A provider omp sells speeds for; it is chosen but never prompted.
        'openai': {'baseUrl': f'http://127.0.0.1:{port}/v1', 'apiKey': 'pulse-compat-fixture'},
    }}))


provider = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Provider)
threading.Thread(target=provider.serve_forever, daemon=True).start()
write_models()
config = json.loads((AGENT / 'config.yml').read_text())
config['composer'] = {'predictions': True}
(AGENT / 'config.yml').write_text(json.dumps(config))

BOTH = [
    ('Live session through AgentRegistry', 'model, queue, reasoning and run settings of the chat', live_session),
    ('Another extension\'s widget, status, notice and draft', 'what other extensions show in the terminal', output),
    ('Agent questions', 'answering the agent from the phone', ask_tool),
    ('Editing, removing and promoting queued messages', 'the queue controls; edits would send the old text', queue_edits),
    ('Stop with queued messages', 'the text of messages still waiting when you press Stop', stop_and_restore),
    ('Model picker, @mentions and keywords', 'choosing and mentioning models', model_picker),
    ('Models released since omp started', 'choosing a model newer than the running omp', new_models),
    ('Model speed', 'Fast and Slow for a model', model_speed),
    ('Spending limits and session controls', 'spending limits, cache warming and advisor status', cost_caps),
    ('Side questions', '/btw', side_question),
    ('Goals', 'goal mode', goal),
    ('Command list and slash commands', 'the slash palette and commands run from it', commands),
    ('Todo board', 'editing the task list', todos),
    ('Subagents', 'the agent list, agent transcripts and messages to an agent', subagents),
    ('Shell commands kept from the model', 'the Terminal tab, or privacy of `!!` output', shell),
    ('Plan mode write guard', 'plan mode; the agent could change files while planning', plan_guard),
    ('Tree moves and labels', 'Go here, Edit from an earlier prompt and Timeline labels', tree),
    ('Session file entries', 'history, titles, models and labels read from the session file', session_file),
]

terminal = Terminal()
worker = Worker()
print(f'omp under test: {OMP} ({VERSION_TEXT})', flush=True)
try:
    terminal.link()
    surface(terminal, 'Shared UI object', 'every question and all extension output of a desktop chat', ui_methods)
    surface(terminal, 'Run state', 'hearing that an agent waits for background work, when omp leaves it out', run_state)
    for name, loses, check in BOTH[:2]:
        surface(terminal, name, loses, check)
    surface(terminal, 'Another extension\'s dialogs', 'answering extensions from the phone', extension_dialogs)
    surface(terminal, 'MCP server questions', 'answering an MCP server\'s form from the phone', elicitation)
    surface(terminal, 'Tool approvals', 'allowing or denying a tool from the phone', tool_approval)
    for name, loses, check in BOTH[2:]:
        surface(terminal, name, loses, check)
    # The worker loads extensions from the agent folder, as a user's would.
    (AGENT / 'extensions' / PROBE.name).write_text(PROBE.read_text().replace(
        'process.env.PULSE_PROBE_OUT ?? ""', json.dumps(str(probe_out))).replace('process.env.PULSE_PROBE_GO ?? ""', json.dumps(str(probe_go))))
    worker.post('/api/open')
    for name, loses, check in BOTH:
        surface(worker, name, loses, check)
    surface(worker, 'Plan review', 'approving a plan from the phone', plan_review)
    surface(worker, 'Answering an old question again', 're-answering from the Timeline', asked_again)
    surface(worker, 'Reply predictions', 'suggested replies in the composer', predictions)
    surface(terminal, 'agent.db', 'recent models in the picker', recent_models)
    surface(terminal, 'transcripts.db', 'finding older chats by their text', transcript_search)
finally:
    terminal.close()

if report := os.environ.get('OMP_PULSE_SURFACE_REPORT'):
    with open(report, 'a') as out:
        out.writelines(json.dumps(entry) + '\n' for entry in broken)
print(f'\nomp {OMP_VERSION}: {passed} surfaces work, {skipped} skipped, {len(broken)} broken')
for entry in broken:
    print(f'BROKEN on omp {OMP_VERSION}: {entry["surface"]}\n       Pulse loses: {entry["loses"]}\n       {entry["detail"]}')
raise SystemExit(1 if broken else 0)
