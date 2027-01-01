#!/usr/bin/env node
// Reading what an agent made, on the phone: a reply lists the files its turn
// produced, and a tap shows each one (picture, PDF, Word, Excel, CSV, STL,
// Markdown, video). A file outside the chat's folder opens read-only when the
// chat names it and stays closed when it does not. Watching keeps one chat on
// screen over the others.
//
// Asserts what only a real browser and a real daemon can: a PDF page has ink
// on it, a model is drawn, a picture decodes, nothing in a document runs, the
// daemon's refusals, and where the watch card lands after a real drag.
//
// Runs under e2e/with-test-daemon.sh. No model call. Exit = failure count.
// OMP_PULSE_SHOTS=<dir> also saves a picture of each file as opened.

import { mkdirSync, mkdtempSync, statSync, symlinkSync, utimesSync, writeFileSync } from "fs";
import { createRequire } from "module";
import { join } from "path";
import { deflateSync } from "zlib";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { showSessionsList } from "../lib/chat-nav.mjs";
import { launchBrowser, startWebApp } from "../lib/env.mjs";
import { atRest, until } from "../lib/wait.mjs";

const { strToU8, zipSync } = createRequire(new URL("../../web/package.json", import.meta.url))("fflate");

const BASE = process.env.OMP_PULSE_TEST_BASE;
const TOKEN = process.env.OMP_PULSE_TEST_TOKEN;
const SESSIONS = process.env.OMP_PULSE_TEST_SESSIONS;
const SCRATCH = process.env.OMP_PULSE_TEST_TMP;
const SHOTS = process.env.OMP_PULSE_SHOTS;
if (!BASE || !TOKEN || !SESSIONS || !SCRATCH) {
  console.error("run through e2e/with-test-daemon.sh");
  process.exit(2);
}
if (BASE.includes("7682")) {
  console.error("refusing to run against the live daemon on 7682");
  process.exit(2);
}

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(ok ? `ok    ${name}` : `FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

// ── fixtures: a project, and a folder beside it ─────────────────────────────
const ROOT = mkdtempSync(`${SCRATCH}/file-viewers-`);
const CWD = join(ROOT, "project");
const OUTSIDE = join(ROOT, "elsewhere");
for (const dir of [join(CWD, "out"), join(CWD, "docs"), OUTSIDE]) mkdirSync(dir, { recursive: true });
const put = (path, bytes) => { writeFileSync(path, bytes); return path; };
const zip = (parts) => zipSync(Object.fromEntries(Object.entries(parts).map(([name, body]) => [name, typeof body === "string" ? strToU8(body) : body])));

/** A solid-colour PNG, big enough to see. */
function png(width, height, [r, g, b]) {
  const table = Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
  const crc = (bytes) => { let c = 0xffffffff; for (const byte of bytes) c = table[(c ^ byte) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0); head.writeUInt32BE(height, 4); head.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.concat(Array(width).fill(Buffer.from([r, g, b])))]);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(Buffer.concat(Array(height).fill(row)))), chunk("IEND", Buffer.alloc(0))]);
}

/** Pages with text in a font the file does not carry (as reportlab writes them) and a filled box. */
function pdf(pages) {
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", `<< /Type /Pages /Count ${pages} /Kids [${Array.from({ length: pages }, (_, i) => `${4 + i * 2} 0 R`).join(" ")}] >>`, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  for (let i = 0; i < pages; i++) {
    const stream = `0.1 0.3 0.8 rg 60 300 240 200 re f 0 g BT /F1 28 Tf 60 700 Td (Page ${i + 1} of the report) Tj ET`;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`, `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  }
  let text = "%PDF-1.4\n";
  const offsets = objects.map((body, i) => { const at = text.length; text += `${i + 1} 0 obj\n${body}\nendobj\n`; return at; });
  const xref = text.length;
  return `${text}xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("")}trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const paragraph = (text, style = "") => `<w:p><w:pPr>${style}</w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
const docx = zip({
  "word/document.xml": `<w:document ${W}><w:body>${paragraph("Harbour review", '<w:pStyle w:val="Title"/>')}${paragraph("&lt;img src=x onerror=&quot;window.documentRan = true&quot;&gt; stays text")}<w:tbl><w:tr><w:tc>${paragraph("Quarter")}</w:tc><w:tc>${paragraph("Boxes")}</w:tc></w:tr></w:tbl></w:body></w:document>`,
  "word/styles.xml": `<w:styles ${W}><w:style w:styleId="Title"><w:name w:val="Title"/></w:style></w:styles>`,
});
const S = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const xlsx = zip({
  "xl/workbook.xml": `<workbook ${S}><sheets><sheet name="Figures" r:id="a"/><sheet name="Totals" r:id="b"/></sheets></workbook>`,
  "xl/_rels/workbook.xml.rels": '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="a" Target="worksheets/a.xml"/><Relationship Id="b" Target="worksheets/b.xml"/></Relationships>',
  "xl/worksheets/a.xml": `<worksheet ${S}><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>A long part name that a phone column cannot hold without clipping it</t></is></c><c r="B1"><v>1204</v></c></row></sheetData></worksheet>`,
  "xl/worksheets/b.xml": `<worksheet ${S}><sheetData><row r="1"><c r="A1"><f>SUM(B1:B9)</f></c></row></sheetData></worksheet>`,
});
/** A binary STL of a 40 × 30 × 20 box. */
function stl() {
  const corner = (n) => [n & 1 ? 40 : 0, n & 2 ? 30 : 0, n & 4 ? 20 : 0];
  const faces = [[0, 2, 3, 1], [4, 5, 7, 6], [0, 1, 5, 4], [2, 6, 7, 3], [0, 4, 6, 2], [1, 3, 7, 5]].flatMap(([a, b, c, d]) => [[a, b, c], [a, c, d]]);
  const out = Buffer.alloc(84 + faces.length * 50);
  out.write("solid written by a binary exporter"); out.writeUInt32LE(faces.length, 80);
  faces.forEach((face, i) => face.flatMap(corner).forEach((value, n) => out.writeFloatLE(value, 84 + i * 50 + 12 + n * 4)));
  return out;
}

const STARTED = Date.now() - 60_000;
put(join(CWD, "out", "shot.png"), png(600, 900, [30, 120, 220]));
put(join(CWD, "out", "report.pdf"), pdf(9));
put(join(CWD, "out", "report.docx"), docx);
put(join(CWD, "out", "figures.xlsx"), xlsx);
put(join(CWD, "out", "figures.csv"), `id,note\n1,"said ""hi"", twice"\n${"2,x\n".repeat(400)}`);
put(join(CWD, "out", "box.stl"), stl());
put(join(CWD, "out", "broken.docx"), "not a zip at all");
put(join(CWD, "docs", "notes.md"), "---\ntitle: hidden settings\n---\n# Harbour notes\n\nSome **bold** text, the [other page](more.md) and a picture:\n\n![Shot](../out/shot.png)\n\n```\n<b>fence</b>\n```\n");
put(join(CWD, "docs", "more.md"), "# The other page\n");
put(join(CWD, "docs", "old.md"), "# Not from this turn\n");
utimesSync(join(CWD, "docs", "old.md"), new Date(STARTED - 3_600_000), new Date(STARTED - 3_600_000));
const PLAN = put(join(OUTSIDE, "plan.md"), "# Plan from elsewhere\n");
const SECRET = put(join(OUTSIDE, "secret.md"), "# Secret\n");
put(join(CWD, "out", "plan.html"), "<h1>Berth plan</h1>");
symlinkSync(SECRET, join(CWD, "docs", "link.md"));

const IN_REPLY = ["out/shot.png", "out/report.pdf", "out/report.docx", "out/figures.xlsx", "out/figures.csv", "out/box.stl", "out/broken.docx", "docs/notes.md", "docs/old.md", "docs/link.md"];
const REPLY = `Done.\n\n${IN_REPLY.map((path) => `- \`${path}\``).join("\n")}\n- \`${PLAN}\`\n\nSee [the figures](out/figures.csv) too.`;
const DIR = "-tmp-verify-file-viewers";
const session = (n, title, text, wrote = []) => {
  const id = `019ff400-0000-7000-0000-0000000006e${n}`;
  const at = (offset) => new Date(STARTED + offset).toISOString();
  const path = `${SESSIONS}/${DIR}/2026-08-21T02-00-00-000Z_${id}.jsonl`;
  mkdirSync(`${SESSIONS}/${DIR}`, { recursive: true });
  writeFileSync(path, `${[
    { type: "session", id, cwd: CWD, title },
    { id: `u-${n}`, type: "message", timestamp: at(0), message: { id: `mu-${n}`, role: "user", content: [{ type: "text", text: "Make the report." }] } },
    // omp's own record of a saved file: where it went, and no diff.
    ...wrote.flatMap((path, i) => [
      { id: `w-${n}-${i}`, type: "message", timestamp: at(300), message: { id: `mw-${n}-${i}`, role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "Writing it up." }, { type: "toolCall", id: `call-${n}-${i}`, name: "write", arguments: { path, content: "x" } }] } },
      { id: `r-${n}-${i}`, type: "message", timestamp: at(400), message: { role: "toolResult", toolCallId: `call-${n}-${i}`, toolName: "write", content: [{ type: "text", text: `Successfully wrote 1 bytes to ${path}` }], details: { resolvedPath: join(CWD, path) }, isError: false } },
    ]),
    { id: `a-${n}`, type: "message", timestamp: at(1000), message: { id: `ma-${n}`, role: "assistant", stopReason: "stop", content: [{ type: "text", text }] } },
  ].map((entry) => JSON.stringify(entry)).join("\n")}\n`);
  return path;
};
const SESSION = session(1, "File viewers fixture Zinnia", REPLY, ["out/plan.html"]);
session(2, "Watched fixture Marigold", "Survey finished with nine berths checked.");

// ── what the daemon serves ──────────────────────────────────────────────────
const auth = { Authorization: `Bearer ${TOKEN}` };
const read = (path) => fetch(`${BASE}/api/file?${new URLSearchParams({ session: SESSION, path })}`, { headers: auth }).then((r) => r.json());
const raw = (path) => fetch(`${BASE}/api/raw?${new URLSearchParams({ session: SESSION, path })}`, { headers: auth });
const save = (path, content, expectedContent) => fetch(`${BASE}/api/file`, { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ sessionPath: SESSION, path, content, expectedContent }) }).then((r) => r.json());
const plan = await read(PLAN);
check("a file elsewhere that the chat names opens read-only", plan.ok === true && plan.readOnly === true && plan.content.includes("Plan from elsewhere"), JSON.stringify(plan).slice(0, 120));
check("and saving it is refused", (await save(PLAN, "x", plan.content)).ok === false && statSync(PLAN).size > 1);
check("its neighbour, which the chat never names, is refused", (await read(SECRET)).ok === false && (await raw(SECRET)).status === 403);
check("a link inside the project to it is refused even though it is named", (await read("docs/link.md")).ok === false && (await raw("docs/link.md")).status === 403);
check("a project file still opens for editing", (await read("docs/notes.md")).readOnly === false);
check("a PDF is served as one, sandboxed", await raw("out/report.pdf").then((r) => r.headers.get("content-type") === "application/pdf" && /^sandbox/.test(r.headers.get("content-security-policy") ?? "")));

const webApp = await startWebApp({ base: BASE });
try {
  const browser = await launchBrowser({ args: ["--enable-unsafe-swiftshader"] });
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: SHOTS ? 2 : 1, isMobile: true, hasTouch: true });
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error).slice(0, 160)));
  const wait = (ms) => new Promise((done) => setTimeout(done, ms));
  const shot = async (name) => { if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await wait(500); await page.screenshot({ path: join(SHOTS, `${name}.png`) }); } };
  const seen = (selector, timeout = 20_000) => page.waitForSelector(selector, { visible: true, timeout }).then(() => true, () => false);
  /** Tap once the element is under the finger: a sheet is still sliding in when its contents first show. */
  const tap = async (selector) => {
    await page.waitForFunction((s) => {
      const element = document.querySelector(s), box = element?.getBoundingClientRect();
      return !!box && element.contains(document.elementFromPoint(box.left + box.width / 2, box.top + Math.min(box.height, innerHeight - box.top) / 2));
    }, { timeout: 20_000 }, selector);
    await page.click(selector);
  };
  const text = (selector) => page.evaluate((s) => document.querySelector(s)?.textContent ?? "", selector);
  const openChat = async (needle) => {
    await showSessionsList(page);
    await page.waitForFunction((n) => [...document.querySelectorAll("[data-testid='session-row']")].some((row) => row.textContent.includes(n)), { timeout: 20_000 }, needle);
    await page.evaluate((n) => [...document.querySelectorAll("[data-testid='session-row']")].find((row) => row.textContent.includes(n)).click(), needle);
    await page.waitForSelector("[data-testid='composer-input']", { timeout: 20_000 });
    await page.waitForFunction((n) => [...document.querySelectorAll("[data-testid='chat-heading']")].some((heading) => heading.textContent.includes(n))
      && !document.querySelector("[data-testid='session-switcher'][data-open]"), { timeout: 20_000 }, needle);
    await atRest(page);
  };
  /** Colours in the middle of an element, counted from a real screenshot. */
  const colours = async (selector) => {
    const element = await page.$(selector);
    const data = await element.screenshot({ encoding: "base64" });
    return page.evaluate(async (source) => {
      const image = new Image();
      image.src = `data:image/png;base64,${source}`;
      await image.decode();
      const canvas = new OffscreenCanvas(image.width, image.height);
      const context = canvas.getContext("2d");
      context.drawImage(image, 0, 0);
      const { data: pixels } = context.getImageData(0, 0, image.width, image.height);
      const found = new Map();
      for (let i = 0; i < pixels.length; i += 4) {
        const key = `${pixels[i] >> 5},${pixels[i + 1] >> 5},${pixels[i + 2] >> 5}`;
        found.set(key, (found.get(key) ?? 0) + 1);
      }
      return [...found].filter(([, count]) => count > pixels.length / 4 / 500).map(([key]) => key);
    }, data);
  };

  await openPairedPage(page, webApp.url, TOKEN, { waitUntil: "domcontentloaded" });
  await openChat("Zinnia");

  // ── the list under the reply ──────────────────────────────────────────────
  check("the reply lists the files its turn made", await seen("[data-testid='made-files']"));
  await page.evaluate(() => document.querySelector("[data-testid='made-files-all']")?.click());
  await page.waitForFunction(() => document.querySelectorAll("[data-testid='made-file']").length >= 10, { timeout: 10_000 }).catch(() => undefined);
  await atRest(page);
  const listed = await page.evaluate(() => [...document.querySelectorAll("[data-testid='made-file']")].map((row) => row.getAttribute("aria-label").replace("Open ", "")));
  check("every file it made is there once, in the reply's order, then the one it wrote without naming", listed.join() === "shot.png,report.pdf,report.docx,figures.xlsx,figures.csv,box.stl,broken.docx,notes.md,plan.md,plan.html", listed.join());
  check("a picture shows itself in the list", await page.waitForFunction(() => document.querySelector("[data-testid='made-file'] img")?.naturalWidth === 600, { timeout: 10_000 }).then(() => true, () => false));
  await shot("list");

  const openMade = (name) => page.evaluate((n) => [...document.querySelectorAll("[data-testid='made-file']")].find((row) => row.getAttribute("aria-label") === `Open ${n}`).click(), name);
  const closeFile = async () => {
    // The chat's own drawers are dialogs too, mounted and hidden: only one that is shown is there to close.
    const shown = () => page.$$eval("[data-slot='dialog-content'], [role='dialog']", (all) => all.filter((dialog) => !dialog.closest("[hidden]") && dialog.getClientRects().length).length);
    for (let i = 0, open; i < 4 && (open = await shown()); i++) {
      await page.keyboard.press("Escape");
      await until("the dialog to close", async () => await shown() < open, { timeout: 3_000 }).catch(() => undefined);
    }
  };

  // A path in a reply opens the same reader as a file in the list. Watch
  // the first exit paint: the file used to turn into 'No file selected'.
  for (const [path, image, back] of [
    ["out/shot.png", "[data-testid='file-image'] img", true],
    ["docs/notes.md", "[data-testid='file-markdown'] img", false],
  ]) {
    const chip = await page.waitForSelector(`[data-testid='path-chip'][aria-label="Open file ${path}"]`);
    await chip.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await atRest(page);
    await chip.tap();
    await page.waitForFunction((s) => document.querySelector(s)?.naturalWidth === 600, {}, image);
    await atRest(page);
    const panel = await page.waitForSelector("[data-sheet-panel][data-open]");
    const painted = () => panel.evaluate((el, selector) => new Promise((resolve) => {
      const observer = new IntersectionObserver(([{ intersectionRect }]) => {
        observer.disconnect();
        resolve({
          top: Math.round(intersectionRect.top), visible: intersectionRect.height,
          picture: el.querySelector(selector)?.naturalWidth === 600
        });
      });
      observer.observe(el);
    }), image);
    // Pause the exit so a slow test machine cannot miss its first frame.
    await panel.evaluate((el) => { el.style.animationPlayState = "paused"; });
    if (back) await page.evaluate(() => {
      window.__ompNativeBack("start");
      window.__ompNativeBack("progress", 0.75);
    });
    const before = await painted();
    if (back) await page.evaluate(() => window.__ompNativeBack("commit"));
    else await page.tap("[data-sheet-panel][data-open] [data-testid='sheet-close']");
    await page.waitForFunction((el) => el.hasAttribute("data-closed"), {}, panel);
    const after = await painted();
    console.log(`${path} on ${back ? "Back" : "Close"}: ${before.top} to ${after.top} px, picture still there: ${after.picture}`);
    check("the file slides away intact", before.visible > 0 && before.picture && after.picture
      && Math.abs(after.top - before.top) <= 1);
    await panel.evaluate((el) => { el.style.animationPlayState = "running"; });
    await page.waitForFunction((el) => !el.isConnected, {}, panel);
  }

  // ── each kind of file ─────────────────────────────────────────────────────
  await openMade("shot.png");
  check("a picture opens decoded", await page.waitForFunction(() => document.querySelector("[data-testid='file-image'] img")?.naturalWidth === 600, { timeout: 15_000 }).then(() => true, () => false));
  await shot("picture");
  await tap("[data-testid='file-image']");
  check("a tap opens it full screen", await seen("[data-testid='image-viewer-stage']", 8_000));
  await closeFile();

  await openMade("report.pdf");
  check("a PDF opens as its nine pages", await seen("[data-testid='file-pdf']") && await page.$$eval("[data-testid='pdf-page']", (pages) => pages.length) === 9);
  await seen("[data-testid='pdf-page'][data-state='drawn']");
  await atRest(page);
  const ink = await colours("[data-testid='pdf-page']");
  check("its first page has its blue box on white", ink.some((c) => { const [r, , b] = c.split(",").map(Number); return b > r + 2; }) && ink.includes("7,7,7"), ink.join(" "));
  check("pages far down are not drawn yet", await page.$$eval("[data-testid='pdf-page']", (pages) => pages.at(-1).querySelector("canvas") === null));
  await shot("pdf");
  await page.$$eval("[data-testid='pdf-page']", (pages) => pages.at(-1).scrollIntoView());
  check("scrolling to the last page draws it and frees the first", await page.waitForFunction(() => {
    const pages = [...document.querySelectorAll("[data-testid='pdf-page']")];
    return pages.at(-1).dataset.state === "drawn" && pages[0].querySelector("canvas") === null;
  }, { timeout: 15_000 }).then(() => true, () => false));
  await page.$$eval("[data-testid='pdf-page']", (pages) => pages.at(-1).click());
  check("a tap on a page opens it large", await page.waitForFunction(() => document.querySelector("[data-testid='image-viewer-stage'] img")?.naturalHeight > 3_000, { timeout: 15_000 }).then(() => true, () => false));
  await closeFile();

  await openMade("report.docx");
  check("a Word file opens as headings, text and a table", await seen("[data-testid='file-word'] h1") && /Harbour review/.test(await text("[data-testid='file-word'] h1")) && (await page.$("[data-testid='file-word'] table")) !== null);
  check("markup inside it stays text and never runs", (await text("[data-testid='file-word']")).includes("<img src=x") && (await page.evaluate(() => window.documentRan)) === undefined);
  await shot("word");
  await closeFile();

  await openMade("figures.xlsx");
  check("an Excel file opens as a grid", await seen("[data-testid='sheet-grid']") && /A long part name/.test(await text("[data-testid='sheet-grid']")));
  await page.evaluate(() => document.querySelector("[data-testid='sheet-grid'] td").click());
  await page.waitForFunction(() => document.querySelector("[data-testid='sheet-cell']")?.textContent.startsWith("A1"), { timeout: 5_000 }).catch(() => undefined);
  check("a tapped cell is written out whole", /^A1A long part name .* clipping it$/.test(await text("[data-testid='sheet-cell']")), await text("[data-testid='sheet-cell']"));
  await shot("excel");
  await page.evaluate(() => document.querySelectorAll("[data-testid='file-sheet'] [role='tab']")[1].click());
  await page.waitForFunction(() => /=SUM/.test(document.querySelector("[data-testid='sheet-grid']")?.textContent), { timeout: 5_000 }).catch(() => undefined);
  check("the second sheet shows its formula, which has no saved result", /=SUM\(B1:B9\)/.test(await text("[data-testid='sheet-grid']")));
  await closeFile();

  await openMade("figures.csv");
  check("a CSV opens as a grid with its quotes undone", await seen("[data-testid='sheet-grid']") && /said "hi", twice/.test(await text("[data-testid='sheet-grid']")));
  check("a long one shows its first rows and offers more", await page.$$eval("[data-testid='sheet-grid'] tbody tr", (rows) => rows.length) === 200);
  await page.evaluate(() => document.querySelector("[data-testid='file-table-toggle'] [data-value='source']").click());
  check("Source shows its text", await seen("[data-testid='file-content']"));
  await closeFile();

  await openMade("box.stl");
  check("a model opens full screen with its size", await seen("[data-testid='file-model'] canvas")
    && await text("[data-testid='model-size']") === "40 × 30 × 20 mm"
    && await page.$eval("[data-testid='file-model'] canvas", (canvas) => canvas.clientWidth === innerWidth && canvas.clientHeight === innerHeight),
    await text("[data-testid='model-size']"));
  await atRest(page);
  await until("the model to be drawn", async () => (await colours("[data-testid='file-model'] canvas")).length >= 3, { timeout: 5_000 }).catch(() => undefined);
  const solid = (await colours("[data-testid='file-model'] canvas")).length;
  check("it is drawn, with more than one face lit", solid >= 3, `${solid} colours`);
  await shot("model");
  await closeFile();

  await openMade("broken.docx");
  check("a damaged file says so and offers another app", await seen("[data-testid='file-unreadable']") && /damaged/.test(await text("[data-testid='file-unreadable']")) && /Download|Share/.test(await text("[data-testid='file-unreadable'] button")));
  await shot("damaged");
  await closeFile();

  await openMade("notes.md");
  check("a Markdown file opens formatted, without its settings block", await seen("[data-testid='file-markdown'] h1") && !/hidden settings/.test(await text("[data-testid='file-markdown']")) && (await page.$("[data-testid='file-markdown'] [data-streamdown='strong']")) !== null);
  check("its picture loads from beside it", await page.waitForFunction(() => [...document.querySelectorAll("[data-testid='file-markdown'] img")].some((img) => img.naturalWidth === 600), { timeout: 15_000 }).then(() => true, () => false));
  check("it can still be edited", (await page.$("[data-testid='file-edit']")) !== null);
  await shot("markdown");
  check("its heading stands above its text", await page.evaluate(() => { const size = (at) => parseFloat(getComputedStyle(document.querySelector(`[data-testid='file-markdown'] ${at}`)).fontSize); return size("h1") > size("p"); }));
  await page.evaluate(() => [...document.querySelectorAll("[data-testid='file-markdown'] button")].find((b) => b.textContent === "other page").click());
  check("its link opens the page beside it", await page.waitForFunction(() => [...document.querySelectorAll("[data-testid='file-markdown'] h1")].some((h) => h.textContent === "The other page"), { timeout: 15_000 }).then(() => true, () => false));
  await closeFile();

  await openMade("plan.md");
  const elsewhere = await seen("[data-testid='file-markdown'] h1") && await page.evaluate(() => ({ edit: document.querySelector("[data-testid='file-edit']") !== null, sheets: [...document.querySelectorAll("[role='dialog']")].map((sheet) => sheet.textContent.slice(0, 80)) }));
  check("a file from another folder opens, without Edit", elsewhere && !elsewhere.edit && elsewhere.sheets.some((sheet) => /plan\.md.*Read-only/.test(sheet)), JSON.stringify(elsewhere));
  await shot("outside");
  await closeFile();

  await page.evaluate(() => [...document.querySelectorAll("[data-testid='path-chip']")].find((chip) => chip.textContent === "docs/old.md").click());
  check("a path in backticks opens too", await page.waitForFunction(() => document.querySelector("[data-testid='file-markdown'] h1")?.textContent === "Not from this turn", { timeout: 15_000 }).then(() => true, () => false));
  await closeFile();
  await page.evaluate(() => [...document.querySelectorAll("button")].find((b) => b.textContent === "the figures").click());
  check("a Markdown link to a file opens it here, not as a web page", await seen("[data-testid='sheet-grid']"));
  await closeFile();

  // ── watching a chat ───────────────────────────────────────────────────────
  await openChat("Marigold");
  // Watch is in the menu of a held row.
  await showSessionsList(page);
  const held = await page.evaluateHandle(() => [...document.querySelectorAll("[data-testid='session-row']")].find((row) => row.textContent.includes("Marigold")));
  await held.evaluate((row) => {
    const { x, y } = row.getBoundingClientRect();
    row.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, clientX: x + 40, clientY: y + 20, pointerType: "touch" }));
  });
  const watch = await page.waitForSelector("[data-testid='drawer-action-watch']", { visible: true, timeout: 8_000 });
  await held.evaluate((row) => {
    row.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, pointerType: "touch" }));
    row.click(); // The click of the release, which the row takes for the hold's own.
  });
  await watch.evaluate((item) => item.click());
  await page.waitForSelector("[data-testid='drawer-actions']", { hidden: true, timeout: 5_000 });
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.querySelector("[data-testid='session-switcher'][data-open]"), { timeout: 5_000 });
  await atRest(page);
  check("the chat being watched does not cover itself", (await page.$("[data-testid='watch-card']")) === null);
  await openChat("Zinnia");
  check("it stays on screen over another chat, with its last words", await seen("[data-testid='watch-card']") && /Marigold[\s\S]*Done[\s\S]*nine berths checked/.test(await text("[data-testid='watch-card']")), await text("[data-testid='watch-card']"));
  // Other notices sit over the card for the seconds they last. Drag it once they have gone.
  await page.waitForFunction(() => { const card = document.querySelector("[data-testid='watch-card']"), { left, top } = card.getBoundingClientRect(); return card.contains(document.elementFromPoint(left + 60, top + 30)); }, { timeout: 20_000 });
  await shot("watch");
  const box = await (await page.$("[data-testid='watch-card']")).boundingBox();
  await page.mouse.move(box.x + 60, box.y + 30);
  await page.mouse.down();
  // In one jump off the card, as a quick flick is reported.
  await page.mouse.move(box.x - 40, box.y + 300);
  await page.mouse.move(20, 640, { steps: 6 });
  await page.mouse.up();
  await page.waitForSelector("[data-testid='watch-card'][data-corner='bottom-left']", { timeout: 5_000 }).catch(() => undefined);
  await atRest(page);
  const [card, composer] = await Promise.all(["[data-testid='watch-card']", "[data-testid='composer-input']"].map(async (s) => (await page.$(s)).boundingBox()));
  check("a drag moves it to the nearest corner, clear of the composer, and opens nothing", (await page.$eval("[data-testid='watch-card']", (c) => c.dataset.corner)) === "bottom-left" && card.x < 20 && card.y + card.height <= composer.y, JSON.stringify({ card, composer }));
  await shot("watch-moved");
  await page.reload({ waitUntil: "domcontentloaded" });
  check("it is still there, in that corner, after a reload", await seen("[data-testid='watch-card'][data-corner='bottom-left']"));
  await tap("[data-testid='watch-open']");
  check("a tap opens the watched chat", await page.waitForFunction(() => /nine berths checked/.test(document.querySelector(".chat-scroll")?.textContent ?? ""), { timeout: 15_000 }).then(() => true, () => false));
  await openChat("Zinnia");
  await seen("[data-testid='watch-stop']");
  await tap("[data-testid='watch-stop']");
  await page.waitForSelector("[data-testid='watch-card']", { hidden: true, timeout: 5_000 }).catch(() => undefined);
  check("its close button ends the watch", (await page.$("[data-testid='watch-card']")) === null);

  check("no page errors", pageErrors.length === 0, pageErrors[0] ?? "");
  await browser.close();
} finally {
  webApp.stop();
}

console.log(failures === 0 ? "\nall checks passed" : `\n${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
