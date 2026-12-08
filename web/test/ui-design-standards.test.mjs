import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const appDir = join(root, "src/app");

function walkTsx(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      if (name === "dev") continue;
      out.push(...walkTsx(full));
    } else if (name.endsWith(".tsx") || name.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

test("production UI uses shared ChoiceRow/ChoiceChip/Segmented instead of raw HTML <select> elements", () => {
  const offenders = [];
  for (const file of walkTsx(appDir)) {
    const src = stripComments(readFileSync(file, "utf8"));
    if (/<select\b/.test(src)) offenders.push(relative(root, file));
  }
  assert.deepEqual(offenders, [], `raw <select> found in: ${offenders.join(", ")}`);
});

test("production UI uses shared SearchField instead of raw <Input type=\"search\">", () => {
  const offenders = [];
  for (const file of walkTsx(appDir)) {
    if (file.endsWith("SearchField.tsx") || file.endsWith("CodeReaderPage.tsx")) continue;
    const src = readFileSync(file, "utf8");
    if (/<Input\b[^>]*type=["']search["']/.test(src)) offenders.push(relative(root, file));
  }
  assert.deepEqual(offenders, [], `raw search Input found in: ${offenders.join(", ")}`);
});

test("Android bridge callers do not keep legacy older-shell typeof checks", () => {
  const offenders = [];
  for (const file of walkTsx(appDir)) {
    const src = readFileSync(file, "utf8");
    if (/typeof\s+(?:bridge|getOmpLocal\(\))\??\.\w+\s*===\s*["']function["']/.test(src)) {
      offenders.push(relative(root, file));
    }
  }
  assert.deepEqual(offenders, [], `legacy bridge typeof checks found in: ${offenders.join(", ")}`);
});

test("Switch stays sleek and compact (<= 38×21px) while expanding its touch target", () => {
  const src = readFileSync(join(root, "src/components/ui/switch.tsx"), "utf8");
  const wMatch = src.match(/w-\[(\d+)px\]/);
  const hMatch = src.match(/h-\[(\d+)px\]/);
  assert.ok(wMatch && hMatch, "Switch sets explicit px track dimensions");
  assert.ok(Number(wMatch[1]) <= 38, `Switch width ${wMatch[1]}px should stay <= 38px`);
  assert.ok(Number(hMatch[1]) <= 21, `Switch height ${hMatch[1]}px should stay <= 21px`);
  assert.match(src, /after:-inset-y-/, "Switch preserves expanded vertical touch target");
});

test("RowGroup inset cards use unified 18px rounded cards and ChatGPT 1.2026.328 type scale", () => {
  const rowSrc = readFileSync(join(root, "src/app/ui/Row.tsx"), "utf8");
  const cssSrc = readFileSync(join(root, "src/styles.css"), "utf8");
  assert.match(rowSrc, /data-slot="row-group-list"/);
  assert.match(rowSrc, /overflow-hidden rounded-lg border border-border-subtle/);
  assert.doesNotMatch(rowSrc, /gap-\[2px\]/);
  assert.match(cssSrc, /--text-ui:\s*0\.875rem;/);
  assert.match(cssSrc, /--text-meta:\s*0\.75rem;/);
  assert.doesNotMatch(cssSrc, /data-slot="row-group-list"\]\[data-inset\] > \*/);
});

test("Settings and session control cards use ChoiceRow dropdowns instead of inline Segmented bars", () => {
  const checked = [
    "src/app/chat/OmpSessionDefaults.tsx",
    "src/app/chat/ConversationControls.tsx",
    "src/app/chat/CompactSheet.tsx",
    "src/app/tools/SessionSettingsSheet.tsx",
    "src/app/plugins/PluginsSettings.tsx",
  ];
  const offenders = [];
  for (const rel of checked) {
    const src = stripComments(readFileSync(join(root, rel), "utf8"));
    if (/<Segmented\b/.test(src)) offenders.push(rel);
  }
  assert.deepEqual(offenders, [], `inline <Segmented> found inside settings/modal cards: ${offenders.join(", ")}`);
});
