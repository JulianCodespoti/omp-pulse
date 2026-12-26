// Exercise the exact scripts Android injects, in a VM and on a running client.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SHELL = fs.readFileSync(
  path.join(ROOT, 'mobile/android/app/src/main/java/com/omppulse/app/ShellPage.java'),
  'utf8'
);
const CONFIG = fs.readFileSync(
  path.join(ROOT, 'mobile/android/app/src/main/java/com/omppulse/app/NativeConfig.java'),
  'utf8'
);

function javaUnescape(value) {
  return value.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (_, escape) => {
    if (escape[0] === 'u') return String.fromCharCode(parseInt(escape.slice(1), 16));
    switch (escape) {
      case 'n': return '\n';
      case 'r': return '\r';
      case 't': return '\t';
      case 'b': return '\b';
      case 'f': return '\f';
      default: return escape;
    }
  });
}

function extractJavaStringExpression(source) {
  const parts = [];
  let rest = source.trimStart();
  while (rest.startsWith('"')) {
    const match = /^"((?:\\.|[^"\\])*)"\s*/.exec(rest);
    if (!match) throw new Error(`unexpected Java string near: ${rest.slice(0, 40)}`);
    parts.push(javaUnescape(match[1]));
    rest = rest.slice(match[0].length);
    if (!rest.startsWith('+')) break;
    rest = rest.slice(1).trimStart();
  }
  if (!parts.length) throw new Error(`expected Java string expression near: ${source.slice(0, 40)}`);
  return parts.join('');
}

export function resetScript() {
  const method = SHELL.indexOf('private boolean resetStaleClient');
  const call = SHELL.indexOf('view.evaluateJavascript(', method) + 'view.evaluateJavascript('.length;
  const end = SHELL.indexOf(', result ->', call);
  assert.ok(method >= 0 && call > 0 && end > call, 'resetStaleClient evaluateJavascript call not found');
  return extractJavaStringExpression(SHELL.slice(call, end));
}

export function probeScript() {
  const method = CONFIG.indexOf('public static ScriptHandler installServiceWorkerProbe');
  const start = CONFIG.indexOf('String script = ', method) + 'String script = '.length;
  assert.ok(method >= 0 && start > 0, 'installServiceWorkerProbe script not found');
  return extractJavaStringExpression(CONFIG.slice(start));
}
