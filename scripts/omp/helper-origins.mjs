#!/usr/bin/env node
// Offline, read-only recovery for sessions that predate the extension.
// Review stdout before using it as .pulse-origins.json. Never emit prompts,
// command lines or log lines. No log or transcript scan in the daemon.
import { open, readdir } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

async function* lines(path) {
  const file = await open(path);
  try {
    for await (const line of file.readLines()) {
      let record;
      try { record = JSON.parse(line); } catch { continue; } // torn tail
      if (record && typeof record === 'object') yield record;
    }
  } finally {
    await file.close();
  }
}

const entries = path => readdir(path, { withFileTypes: true });
const id = value => typeof value === 'string' && /^[\w.:-]+$/.test(value);

async function transcript(path, spawns) {
  const starts = new Map();
  let header, prompt;
  for await (const entry of lines(path)) {
    if (entry.type === 'session' && !header) header = entry;
    if (!id(header?.id)) continue;
    const message = entry.message;
    if (entry.type !== 'message' || !message) continue;
    if (message.role === 'user' && prompt === undefined) {
      const content = message.content;
      prompt = typeof content === 'string' ? content : Array.isArray(content) && content.length === 1
        ? content[0]?.text : '';
    }
    if (message.role === 'assistant' && Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part?.type === 'toolCall' && part.name === 'bash' && id(part.id)) {
          starts.set(part.id, Date.parse(entry.timestamp));
        }
      }
    }
    if (message.role !== 'toolResult' || message.toolName !== 'bash') continue;
    const { toolCallId } = message;
    const start = starts.get(toolCallId);
    starts.delete(toolCallId);
    const end = Date.parse(entry.timestamp);
    const history = message.details?.trace?.history;
    if (!(Date.parse(header.timestamp) <= start && start <= end) || !Array.isArray(history)) continue;
    for (const event of history) {
      if (event?.kind !== 'Spawn' || !Number.isSafeInteger(event.pid)) continue;
      spawns.push({ start, end, pid: event.pid, parentId: header.id, toolCallId,
        argv: Array.isArray(event.argv) ? event.argv : [] });
    }
  }
  if (id(header?.id) && !header.parentSession && !header.continuationOf && header.origin !== 'chrome') {
    return { sessionId: header.id, created: Date.parse(header.timestamp), prompt };
  }
}

async function prepared(logs) {
  const byPid = new Map();
  if (!logs) return byPid;
  for (const file of await entries(logs)) {
    if (!file.isFile() || !/^omp\..+\.log$/.test(file.name)) continue;
    for await (const row of lines(join(logs, file.name))) {
      if (row.message !== 'Agent start prepared' || !id(row.sessionId)) continue;
      if (!byPid.has(row.pid)) byPid.set(row.pid, []);
      byPid.get(row.pid).push({ sessionId: row.sessionId, time: Date.parse(row.timestamp) });
    }
  }
  return byPid;
}

export async function recover(root, logs) {
  const sessions = [], spawns = [];
  for (const project of await entries(root)) {
    if (!project.isDirectory()) continue;
    const dir = join(root, project.name);
    for (const file of await entries(dir)) {
      if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
      const session = await transcript(join(dir, file.name), spawns);
      if (session && !['.pulse-director', '.pulse-jobs'].includes(project.name)) sessions.push(session);
    }
  }
  const byPid = await prepared(logs);
  const matches = new Map();
  for (const { start, end, parentId, toolCallId, pid, argv } of spawns) {
    // PIDs are recycled. Both the new session and omp's own start record
    // must fall inside the same completed tool call. Older traces instead
    // have expanded argv, which we can compare without evaluating any shell.
    const launches = byPid.get(pid) ?? [];
    const print = typeof argv[0] === 'string' && basename(argv[0]) === 'omp' &&
      (argv.includes('-p') || argv.includes('--print')) && !argv.includes('--no-session');
    if (!launches.length && !print) continue;
    const during = sessions.filter(s => start <= s.created && s.created <= end && s.sessionId !== parentId);
    const logged = during.filter(s => launches.some(l => l.sessionId === s.sessionId && s.created <= l.time && l.time <= end));
    const candidates = logged.length ? logged : during.filter(s => print && s.prompt && argv.includes(s.prompt));
    if (candidates.length !== 1) continue;
    const { sessionId } = candidates[0];
    const match = { sessionId, parentId, toolCallId, via: logged.length ? 'pid' : 'argv' };
    // Discard conflicting attributions, including duplicated traces in forks.
    if (!matches.has(sessionId)) matches.set(sessionId, match);
    else if (matches.get(sessionId)?.toolCallId !== toolCallId || matches.get(sessionId)?.parentId !== parentId) {
      matches.set(sessionId, null);
    }
  }
  const helpers = [...matches.values()].filter(Boolean).sort((a, b) => a.sessionId.localeCompare(b.sessionId));
  return { helpers };
}

if (resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , root, logs] = process.argv;
  if (!root) throw new Error('Usage: node scripts/omp/helper-origins.mjs SESSIONS_ROOT [OMP_LOG_DIR]');
  console.log(JSON.stringify(await recover(root, logs), null, 2));
}
