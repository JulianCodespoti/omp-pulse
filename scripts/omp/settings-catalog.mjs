#!/usr/bin/env node
// Bring src/omp/admin/omp_settings_catalog.json up to an omp binary's own
// settings registry, or report what it lacks.
//
//   node scripts/omp/settings-catalog.mjs --check [--omp <binary>]
//   node scripts/omp/settings-catalog.mjs --write [--omp <binary>]
//
// WHY: the phone's settings page shows only catalogued keys and refuses enum
// values the catalogue lacks, so each omp release left new settings invisible.
// Adds settings omp gives a panel label, and new choices of catalogued enums.
// Existing labels, bounds and order are kept, and nothing is removed: a key an
// older omp still has must keep working, and one the running omp lacks never
// shows. omp runs in a scratch HOME with a stub model; no request is made.
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CATALOG = resolve(dirname(fileURLToPath(import.meta.url)), "../../src/omp/admin/omp_settings_catalog.json");

/** Settings with an omp panel label that stay off the phone. Credentials are always left out. */
const LEFT_OUT = [
  /^magicKeywords\./, /^(?:claude|codex)Resets\./, /^dev\.autoqa/,
  "auth.unpausedProviders", "spotlight.model",
];
const TYPES = { boolean: "boolean", number: "number", string: "string", enum: "enum", array: "string[]", record: "record" };

/** The catalogue entries and enum choices `registry` has beyond `catalog`. */
export function catalogChanges(catalog, registry) {
  const known = new Map(catalog.map((entry) => [entry.key, entry]));
  const added = [];
  const choices = [];
  for (const { id, type, values, ui, secret } of registry) {
    const entry = known.get(id);
    if (entry) {
      // A list without choices takes any text; only a list that has them refuses new ones.
      const missing = entry.enum ? (values ?? []).filter((value) => !entry.enum.includes(value)) : [];
      if (missing.length) choices.push({ key: id, values: missing });
      continue;
    }
    if (!ui?.label || !ui.tab || secret || !TYPES[type]) continue;
    if (LEFT_OUT.some((rule) => typeof rule === "string" ? rule === id : rule.test(id))) continue;
    added.push({
      key: id, type: TYPES[type], ...(values?.length ? { enum: values } : {}),
      label: ui.label, description: ui.description ?? "", tab: ui.tab, group: ui.group ?? "General",
    });
  }
  return { added, choices };
}

export function applyChanges(catalog, { added, choices }) {
  const extra = new Map(choices.map(({ key, values }) => [key, values]));
  return [...catalog.map((entry) => extra.has(entry.key) ? { ...entry, enum: [...entry.enum, ...extra.get(entry.key)] } : entry), ...added];
}

const DUMP = `
import { all } from "@oh-my-pi/pi-coding-agent/config/registry";
import { renameSync, writeFileSync } from "node:fs";
export default (pi) => pi.on("session_start", () => {
  const out = all().map((setting) => {
    const d = setting.definition ?? setting.def ?? setting;
    const options = d.type === "array" && Array.isArray(d.ui?.options) ? d.ui.options.map((option) => option.value) : undefined;
    return { id: d.id, type: d.type, values: d.values ?? options, secret: Boolean(setting.isCredential || d.credential || d.ui?.secret),
      ui: d.ui && { tab: d.ui.tab, group: d.ui.group, label: d.ui.label, description: d.ui.description } };
  });
  writeFileSync(process.env.PULSE_DUMP + ".part", JSON.stringify(out));
  renameSync(process.env.PULSE_DUMP + ".part", process.env.PULSE_DUMP);
});
`;

async function readRegistry(omp) {
  const home = mkdtempSync(join(tmpdir(), "pulse-settings-"));
  const out = join(home, "registry.json");
  mkdirSync(join(home, ".omp/agent"), { recursive: true });
  writeFileSync(join(home, ".omp/agent/models.yml"), JSON.stringify({ providers: { stub: {
    baseUrl: "http://127.0.0.1:9/v1", auth: "none", api: "openai-completions", models: [{ id: "stub", name: "Stub", reasoning: false }],
  } } }));
  writeFileSync(join(home, "dump.ts"), DUMP);
  const child = spawn(omp, ["--mode", "rpc-ui", "--cwd", home, "--no-title", "--no-session", "--model", "stub/stub", "-e", join(home, "dump.ts")],
    { cwd: home, env: { PATH: process.env.PATH, HOME: home, PULSE_DUMP: out }, stdio: ["pipe", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-2000); });
  let ended = false;
  const exit = new Promise((done) => {
    child.on("exit", () => { ended = true; done(); });
    child.on("error", (error) => { stderr += String(error); ended = true; done(); });
  });
  try {
    for (let i = 0; i < 300 && !existsSync(out) && !ended; i++) await new Promise((next) => setTimeout(next, 200));
    if (!existsSync(out)) throw new Error(`omp did not report its settings registry. ${stderr}`);
    return JSON.parse(readFileSync(out, "utf8"));
  } finally {
    child.kill("SIGTERM");
    await exit;
    rmSync(home, { recursive: true, force: true });
  }
}

async function main(argv) {
  const at = argv.indexOf("--omp");
  const omp = at >= 0 ? resolve(argv[at + 1]) : process.env.OMP_BIN || "omp";
  const write = argv.includes("--write");
  if (write === argv.includes("--check")) throw new Error("use --check or --write");
  const version = execFileSync(omp, ["--version"], { encoding: "utf8" }).trim();
  const catalog = JSON.parse(readFileSync(CATALOG, "utf8"));
  const changes = catalogChanges(catalog, await readRegistry(omp));
  for (const { key, label } of changes.added) console.log(`+ ${key} (${label})`);
  for (const { key, values } of changes.choices) console.log(`+ ${key}: ${values.join(", ")}`);
  const count = changes.added.length + changes.choices.length;
  if (write && count) writeFileSync(CATALOG, `${JSON.stringify(applyChanges(catalog, changes), null, 2)}\n`);
  console.log(count ? `${version}: ${count} ${write ? "added" : "missing"}` : `${version}: the catalogue is current`);
  if (!write && count) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
