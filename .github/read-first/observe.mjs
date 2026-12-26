// On a disposable hosted runner only. Watch a real writer in the isolated
// test daemon. Report sizes and parse outcomes, never a path or session data.
import { readFileSync, statSync } from 'node:fs';
import { sep } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { readSessionEntries } from '../lib/session-file.mjs';
const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: auth, OMP_PULSE_TEST_SESSIONS: root, HOME: cwd } = process.env;
if (!root || !auth || !cwd || !/^http:\/\/127\.0\.0\.1:\d+$/.test(base) || base.endsWith(':7682') || process.env.GITHUB_ACTIONS !== 'true') throw Error('needs the hosted test harness');
async function api(path, body) {
  const response = await fetch(`${base}/api/${path}`, {
    method:'POST', headers:{authorization:`Bearer ${auth}`, 'content-type':'application/json'}, body:JSON.stringify(body),
  });
  if (!response.ok) throw Error(`${path}: HTTP ${response.status}`);
  return response.json();
}
// Sample on each size change, not just once per animation frame. Keep a
// bounded number of snapshots to compare to the completed bytes in memory.
async function observe(file) {
  const partial = [];
  let last = -1;
  const end = performance.now()+30000;
  while (performance.now()<end) {
    await setImmediate();
    const info = statSync(file,{throwIfNoEntry:false});
    if (!info || info.size === last) continue;
    const data = readFileSync(file);
    last = data.length;
    if (!data.length) continue;
    let rows;
    try { rows = data.toString().trim().split('\n').map(line=>JSON.parse(line)); }
    catch (error) {
      if (data.at(-1) === 10) throw Error('invalid terminated record');
      if (partial.length < 16) partial.push(data);
      continue;
    }
    if (!rows.some(e=>e.message?.role === 'assistant')) continue;
    const completed = partial.filter(bytes=>data.subarray(0,bytes.length).equals(bytes));
    console.log('Observation:',partial.length,'partial reads,',completed.length,'exact prefixes of the completed',data.length,'bytes. Short read lengths:',completed.map(data=>data.length).join(','));
    return;
  }
  throw Error('no complete saved reply');
}
for (const n of [0, 32000, 128000]) {
  const { sessionPath } = await api('new',{cwd});
  if (!sessionPath.startsWith(root+sep)) throw Error('not a harness session');
  const text = 'Reply with exactly: saved\n' + 'x'.repeat(n);
  await Promise.all([observe(sessionPath), api('prompt',{sessionPath, text, commandId:crypto.randomUUID()})]);
  const rows = readSessionEntries(sessionPath);
  if (!rows?.some(e=>e.message?.role === 'assistant')) throw Error('no saved complete reply in final read');
}
console.log('PASS full replies in three isolated chats; no file written by this observer');
