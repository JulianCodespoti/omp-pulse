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

/** The string that a Java expression makes: literals, and between them `terms`, by how they are written there. */
function javaString(source, terms = {}) {
  let value = '';
  let rest = source.trimStart();
  for (;;) {
    const literal = /^"((?:\\.|[^"\\])*)"/.exec(rest);
    const written = literal?.[0] ?? Object.keys(terms).find((term) => rest.startsWith(term));
    if (written === undefined) throw new Error(`unexpected Java string near: ${rest.slice(0, 40)}`);
    value += literal ? javaUnescape(literal[1]) : terms[written];
    rest = rest.slice(written.length).trimStart();
    if (!rest.startsWith('+')) return value;
    rest = rest.slice(1).trimStart();
  }
}

/** What follows `mark` in NativeConfig.java, from `method` on. */
function configAfter(method, mark) {
  const at = CONFIG.indexOf(mark, CONFIG.indexOf(method));
  assert.ok(CONFIG.includes(method) && at > 0, `${method} has no ${mark}`);
  return CONFIG.slice(at + mark.length);
}

export function resetScript() {
  const method = SHELL.indexOf('private boolean resetStaleClient');
  const call = SHELL.indexOf('view.evaluateJavascript(', method) + 'view.evaluateJavascript('.length;
  const end = SHELL.indexOf(', result ->', call);
  assert.ok(method >= 0 && call > 0 && end > call, 'resetStaleClient evaluateJavascript call not found');
  return javaString(SHELL.slice(call, end));
}

/** As the shell injects it for the app at `pageUrl`, into every document that its WebView shows. */
export function probeScript(pageUrl) {
  const { origin, protocol, pathname } = new URL(pageUrl);
  const appDocument = javaString(configAfter('static String appDocument(', 'if (origin == null) return "false";').replace(/^.*?return /s, ''), {
    'JSONObject.quote(origin)': JSON.stringify(origin),
    'JSONObject.quote(app.getScheme().toLowerCase(Locale.ROOT) + ":")': JSON.stringify(protocol),
    'JSONObject.quote(app.getEncodedPath())': JSON.stringify(pathname),
  });
  return javaString(configAfter('public static ScriptHandler installServiceWorkerProbe', 'String script = '), {
    TOP_DOCUMENT: javaString(configAfter('static final String TOP_DOCUMENT', ' = ')),
    'appDocument(pageUrl)': appDocument,
  });
}
