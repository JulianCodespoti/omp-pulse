import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { importBundled } from './support/bundle-module.mjs';
import { root } from './support/react-dom.mjs';

const { describeShell, intentFromThought, shellKind, shellSummary } = await importBundled(resolve(root, 'web/src/app/parts/tools/shell-describe.ts'));

// Freehand mode makes every step a bare bash call, and a row that showed the raw first line
// ("Ran cd ~/Coding/x; python3 - <<'EOF'") told a phone reader nothing. These are real commands
// from Freehand sessions and what a person would say they did.
const say = (command, max = 4) => shellSummary(describeShell(command), max);

test('reads, searches and listings name the file and what was looked for', () => {
  assert.equal(say("cd ~/Coding/x && sed -n '150,230p' src/background.js | cat"), 'Read background.js lines 150–230');
  assert.equal(say('grep -rn "toolFace\\|commandPreview" web/src --include=*.ts | head -20'), 'Searched for “toolFace” or “commandPreview” in src');
  assert.equal(say('ps aux | grep -v grep | grep chrome'), 'Checked running processes for “chrome”');
  assert.equal(say('cat notes.md | grep TODO'), 'Searched notes.md for “TODO”');
  assert.equal(say('ls -la ~/.config; head -40 README.md'), 'Listed .config · Read README.md (first 40 lines)');
});

test('plumbing says nothing: cd, echo, export, filters in a pipe, `[ … ]` tests', () => {
  assert.equal(say('cd /tmp; export A=1; echo hi | tr a-z A-Z; [ -f x ] && true'), '');
  assert.deepEqual(describeShell('echo "count: $(wc -l < f.txt)"; echo "$(jq .a data.json)"').map((a) => a.verb), ['Read']);
});

test('writes and edits name their files, heredoc bodies are not commands', () => {
  assert.equal(say("cat > /tmp/x.py <<'E'\nrm -rf /\nE\npython3 /tmp/x.py run --fast"), 'Wrote x.py · Ran x.py run');
  assert.equal(say("sed -i 's/a/b/' src/app.ts src/b.ts"), 'Edited app.ts and b.ts');
  assert.equal(say("python3 - <<'EOF'\np='web/src/styles.css'\ns=open(p).read()\nopen(p,'w').write(s.replace('a','b'))\nEOF"), 'Edited styles.css with a Python script');
  assert.equal(say("python3 - \"$F\" <<'EOF'\nimport json,sys\nprint(json.load(open(sys.argv[1])))\nEOF"), 'Ran a Python script');
  assert.equal(say('python3 -c "import json;print(json.load(open(\'a/b.json\')))"'), 'Read b.json with a Python script');
});

test('a picture added to transcript.json is looking at it; other transcript edits tidy context', () => {
  const look = `python3 - <<'EOF'\nimport json,base64\np='/s/freehand/transcript.json'\nt=json.load(open(p))\nt.append({"role":"user","content":[{"type":"text","text":"[lab screenshot: new flags]"},{"type":"image","data":base64.b64encode(open('/tmp/a.png','rb').read()).decode()}]})\njson.dump(t,open(p,'w'))\nEOF`;
  assert.equal(say(look), 'Looked at lab screenshot: new flags');
  assert.equal(shellKind(describeShell(look)), 'look');
  assert.equal(say("python3 - <<'EOF'\nimport json\np='/s/freehand/transcript.json'\nt=json.load(open(p))\ndel t[3:9]\njson.dump(t,open(p,'w'))\nEOF"), 'Tidied its own context');
});

test('builds, tests and git read as what they are for', () => {
  assert.equal(say('cd web && npx tsc --noEmit -p . && npm test'), 'Type-checked the code · Ran the tests');
  assert.equal(say('timeout 600 nice -n 10 cargo test --release 2>&1 | tail -5'), 'Ran the Rust tests');
  assert.equal(say('git add -A && git commit -m "fix: stop the double send"'), 'Staged changes · Committed “fix: stop the double send”');
  assert.equal(say('scripts/ci.sh --group web'), 'Ran ci.sh');
  assert.equal(say('curl -s http://127.0.0.1:7682/api/health'), 'Fetched the local server /api/health');
});

test('a long command keeps its weightiest actions and counts the rest', () => {
  const summary = shellSummary(describeShell('ls; cat a.md; grep x b.md; sed -i s/a/b/ c.ts; npm test'), 2);
  assert.equal(summary, 'Edited c.ts · Ran the tests · 3 more');
});

test('the first sentence of reasoning becomes the step title', () => {
  assert.equal(intentFromThought("I'm checking whether the HDMI sink's port is available, since the TV was off. Then I'll pick it."), "Checking whether the HDMI sink's port is available");
  assert.equal(intentFromThought('Next I need to rebuild `public/app` so cargo embeds it.'), 'Rebuilding public/app so cargo embeds it');
  assert.equal(intentFromThought("I've confirmed the icons look right: the RSM one is the favicon."), 'Confirmed the icons look right');
  assert.equal(intentFromThought('**Inspecting the fold**\n\nI want to see where steps split.'), 'Inspecting the fold');
  assert.equal(intentFromThought('   '), null);
});
