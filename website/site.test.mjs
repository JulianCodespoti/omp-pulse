import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { buildSite, DOC_PAGES } from "./build.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const readme = readFileSync(join(ROOT, "README.md"), "utf8").replaceAll("\r\n", "\n");

// A Windows drive letter becomes a URL scheme in a bare import. A # in a
// Unix checkout exposes the same bug by turning the rest into a fragment.
test("the site generator loads its web dependencies from a path containing #", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pulse-site-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checkout = join(dir, "Project #1");
  symlinkSync(ROOT, checkout, "junction");
  // Keep the alias when Node resolves web/node_modules. Importing the builder
  // alone exercises its dependencies without writing to the checkout's dist.
  const url = pathToFileURL(join(checkout, "website", "build.mjs"));
  execFileSync(process.execPath, ["--preserve-symlinks", "--input-type=module", "-e", "await import(process.argv[1])", url.href]);
});

test("website builds cleanly and all internal links, anchors, and media resolve", () => {
  const out = mkdtempSync(join(tmpdir(), "omp-pulse-site-test-"));
  try {
    const { pages } = buildSite(out);
    assert.equal(pages.length, 2 + DOC_PAGES.length);

    const cargo = readFileSync(join(ROOT, "Cargo.toml"), "utf8");
    const repoSlug = cargo.match(/^repository\s*=\s*"https:\/\/github\.com\/([^"]+)"/m)?.[1];
    assert.ok(repoSlug, "Cargo.toml has a GitHub repository URL");

    // Pre-parse heading/element IDs in every built HTML page
    const pageIds = new Map();
    const pageHtml = new Map();
    for (const relPage of pages) {
      const full = join(out, relPage);
      assert.ok(existsSync(full), `expected page ${relPage} to exist`);
      const html = readFileSync(full, "utf8");
      pageHtml.set(relPage, html);
      const ids = new Set(Array.from(html.matchAll(/\bid="([^"]+)"/g), (m) => m[1]));
      pageIds.set(relPage, ids);
    }

    // Landing page contract checks
    const landing = pageHtml.get("index.html");
    assert.match(landing, new RegExp(repoSlug.replace("/", "\\/")));
    assert.match(landing, /Run on this phone/);
    const unix = [...readme.matchAll(/```sh\n([\s\S]*?)```/g)].find(([, body]) => body.includes("/main/install.sh"))[1];
    const copy = unix.trim().replace(/\n\s*/g, " ").replaceAll("&", "&amp;").replaceAll('"', "&quot;");
    assert.ok(landing.includes(`data-cmd="${copy}"`), "copy the README's complete download and PATH command");
    assert.match(landing, /install\.ps1 \| iex; \$env:Path = &quot;\$env:LOCALAPPDATA\\Programs\\omp-pulse;\$env:Path&quot;/);
    assert.match(landing, /Phone tools for the agent/);
    assert.doesNotMatch(landing, /SessionsScreen|all-chats-layer|screenshot-sessions\.png/);
    assert.doesNotMatch(landing, /\b[\w/]+\.rs\b/, "landing page shows no source file names");

    const guide = pageHtml.get("docs/getting-started.html");
    for (const shot of ["chat-tabs", "director-tabs", "chat-tab-menu"]) {
      assert.ok(guide.includes(`src="../assets/media/screenshot-${shot}.png"`), `missing inline screenshot: ${shot}`);
    }

    // Validate every href and src across every generated HTML page
    for (const [relPage, html] of pageHtml.entries()) {
      const pageDir = dirname(join(out, relPage));

      for (const match of html.matchAll(/\b(?:href|src)="([^"]+)"/g)) {
        const ref = match[1];
        if (/^(?:https?:|mailto:|data:)/i.test(ref)) continue;

        const [rawPath, fragment] = ref.split("#");
        const targetPath = rawPath ? resolve(pageDir, rawPath) : join(out, relPage);
        assert.ok(
          existsSync(targetPath) && statSync(targetPath).isFile(),
          `${relPage} references missing local path: ${ref} (-> ${targetPath})`,
        );

        if (fragment && targetPath.endsWith(".html")) {
          const relTarget = targetPath.slice(out.length + 1).replaceAll("\\", "/");
          const ids = pageIds.get(relTarget);
          assert.ok(ids?.has(fragment), `${relPage} references missing anchor #${fragment} in ${relTarget}`);
        }
      }
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("every page's og:image and twitter:image are absolute URLs of a card that exists in the build", () => {
  const out = mkdtempSync(join(tmpdir(), "omp-pulse-site-test-"));
  try {
    const { pages } = buildSite(out);

    const cargo = readFileSync(join(ROOT, "Cargo.toml"), "utf8");
    const repoSlug = cargo.match(/^repository\s*=\s*"https:\/\/github\.com\/([^"]+)"/m)?.[1];
    assert.ok(repoSlug, "Cargo.toml has a GitHub repository URL");
    const [owner, name] = repoSlug.replace(/\/+$/, "").split("/");
    const siteUrl = `https://${owner.toLowerCase()}.github.io/${name}/`;

    for (const relPage of pages) {
      const html = readFileSync(join(out, relPage), "utf8");
      for (const property of ["og:image", "twitter:image"]) {
        const attr = property.startsWith("og:") ? "property" : "name";
        const url = html.match(new RegExp(`<meta ${attr}="${property}" content="([^"]+)"`))?.[1];
        assert.ok(url, `${relPage} has ${property}`);
        assert.ok(url.startsWith(siteUrl), `${relPage} ${property} ${url} is under ${siteUrl}`);
        const file = join(out, url.slice(siteUrl.length));
        assert.ok(existsSync(file) && statSync(file).isFile(), `${relPage} ${property} points at ${url}, which the build does not contain`);
      }
      const ogUrl = html.match(/<meta property="og:url" content="([^"]+)"/)?.[1];
      assert.ok(ogUrl?.startsWith(siteUrl), `${relPage} og:url ${ogUrl} is under ${siteUrl}`);
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("SEO metadata, JSON-LD, sitemap.xml, robots.txt and llms.txt are valid and consistent", () => {
  const out = mkdtempSync(join(tmpdir(), "omp-pulse-site-test-"));
  const prevGoogle = process.env.OMP_PULSE_GOOGLE_SITE_VERIFICATION;
  const prevBing = process.env.OMP_PULSE_BING_SITE_VERIFICATION;
  delete process.env.OMP_PULSE_GOOGLE_SITE_VERIFICATION;
  delete process.env.OMP_PULSE_BING_SITE_VERIFICATION;
  try {
    const { pages } = buildSite(out);

    const cargo = readFileSync(join(ROOT, "Cargo.toml"), "utf8");
    const repoSlug = cargo.match(/^repository\s*=\s*"https:\/\/github\.com\/([^"]+)"/m)?.[1];
    assert.ok(repoSlug, "Cargo.toml has a GitHub repository URL");
    const [owner, name] = repoSlug.replace(/\/+$/, "").split("/");
    const siteUrl = `https://${owner.toLowerCase()}.github.io/${name}/`;

    // robots.txt
    const robots = readFileSync(join(out, "robots.txt"), "utf8");
    assert.match(robots, /^User-agent: \*/m);
    assert.match(robots, new RegExp(`^Sitemap: ${siteUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}sitemap\\.xml$`, "m"));

    // sitemap.xml: includes every indexable page and excludes 404.html
    const sitemap = readFileSync(join(out, "sitemap.xml"), "utf8");
    const locs = Array.from(sitemap.matchAll(/<loc>([^<]+)<\/loc>/g), (m) => m[1]);
    assert.equal(locs.length, 1 + DOC_PAGES.length);
    assert.ok(locs.includes(siteUrl), "sitemap includes root landing URL");
    assert.ok(locs.includes(`${siteUrl}docs/`), "sitemap includes canonical docs/ URL");
    assert.ok(!locs.some((u) => u.includes("404.html")), "sitemap excludes 404.html");

    // llms.txt
    const llms = readFileSync(join(out, "llms.txt"), "utf8");
    assert.match(llms, new RegExp(`https://github\\.com/${repoSlug.replace("/", "\\/")}`));
    assert.match(llms, new RegExp(siteUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    for (const doc of DOC_PAGES) {
      assert.ok(llms.includes(doc.title), `llms.txt lists ${doc.title}`);
    }

    // Per-page canonical, robots and JSON-LD checks
    for (const relPage of pages) {
      const html = readFileSync(join(out, relPage), "utf8");
      const canonical = html.match(/<link rel="canonical" href="([^"]+)">/)?.[1];
      const ogUrl = html.match(/<meta property="og:url" content="([^"]+)">/)?.[1];
      assert.doesNotMatch(html, /google-site-verification|msvalidate\.01/);

      if (relPage === "404.html") {
        assert.match(html, /<meta name="robots" content="noindex, follow">/);
        assert.equal(canonical, undefined, "404.html omits canonical link");
        continue;
      }

      assert.equal(canonical, ogUrl, `${relPage} canonical matches og:url`);
      assert.ok(locs.includes(canonical), `${relPage} canonical ${canonical} is listed in sitemap.xml`);

      const ldMatch = html.match(/<script type="application\/ld\+json">([\s\S]+?)<\/script>/);
      assert.ok(ldMatch, `${relPage} has JSON-LD structured data`);
      const parsed = JSON.parse(ldMatch[1]);
      assert.equal(parsed["@context"], "https://schema.org");
      assert.ok(Array.isArray(parsed["@graph"]) && parsed["@graph"].length >= 2);

      if (relPage === "index.html") {
        const types = parsed["@graph"].flatMap((node) => (Array.isArray(node["@type"]) ? node["@type"] : [node["@type"]]));
        assert.ok(types.includes("WebSite"));
        assert.ok(types.includes("SoftwareApplication"));
        assert.ok(types.includes("SoftwareSourceCode"));
        assert.ok(types.includes("VideoObject"));
        assert.ok(types.includes("FAQPage"));
      }
    }

    // Optional Search Console / Bing verification meta tags render only when configured
    process.env.OMP_PULSE_GOOGLE_SITE_VERIFICATION = "test-google-token";
    process.env.OMP_PULSE_BING_SITE_VERIFICATION = "test-bing-token";
    buildSite(out);
    const verifiedLanding = readFileSync(join(out, "index.html"), "utf8");
    assert.match(verifiedLanding, /<meta name="google-site-verification" content="test-google-token">/);
    assert.match(verifiedLanding, /<meta name="msvalidate\.01" content="test-bing-token">/);
  } finally {
    if (prevGoogle === undefined) delete process.env.OMP_PULSE_GOOGLE_SITE_VERIFICATION;
    else process.env.OMP_PULSE_GOOGLE_SITE_VERIFICATION = prevGoogle;
    if (prevBing === undefined) delete process.env.OMP_PULSE_BING_SITE_VERIFICATION;
    else process.env.OMP_PULSE_BING_SITE_VERIFICATION = prevBing;
    rmSync(out, { recursive: true, force: true });
  }
});

test("cached download links keep working when GitHub moves latest", (t) => {
  const out = mkdtempSync(join(tmpdir(), "omp-pulse-site-pins-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  buildSite(out);
  const html = readFileSync(join(out, "index.html"), "utf8");
  const version = html.match(/Download OMP Pulse v([^<]+)/)[1];
  const links = [...html.matchAll(/href="([^"]+\/omp-pulse-[^"]+\.(?:tar\.gz|zip))"/g)];
  assert.equal(links.length, 5);
  for (const [, url] of links) {
    assert.ok(url.includes(`/releases/download/v${version}/omp-pulse-${version}-`), `moving download: ${url}`);
  }
  assert.ok(html.includes(`/releases/tag/v${version}"`), "checksums must belong to the same release");
  assert.ok(html.includes(`/releases/download/v${version}/omp-pulse.apk"`));
});

test("Pages names the published version while the next one is still a draft", async (t) => {
  const out = mkdtempSync(join(tmpdir(), "omp-pulse-site-published-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const previous = process.env.OMP_PULSE_SITE_VERSION;
  try {
    process.env.OMP_PULSE_SITE_VERSION = "0.3.1";
    // Like Cargo.toml, the deployed version is read once per build process.
    const site = await import("./build.mjs?published");
    site.buildSite(out);
    const html = readFileSync(join(out, "index.html"), "utf8");
    assert.ok(html.includes("Download OMP Pulse v0.3.1<"), "the site offers the unreleased Cargo version");
    assert.ok(html.includes("/releases/download/v0.3.1/omp-pulse-0.3.1-x86_64-pc-windows-msvc.zip"));
    assert.ok(readFileSync(join(out, "llms.txt"), "utf8").includes("Current version: v0.3.1 "));
  } finally {
    if (previous === undefined) delete process.env.OMP_PULSE_SITE_VERSION;
    else process.env.OMP_PULSE_SITE_VERSION = previous;
  }
});

test("source installs use the README's web build before Cargo, including in PowerShell", (t) => {
  const out = mkdtempSync(join(tmpdir(), "omp-pulse-source-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  buildSite(out);
  const cargo = readFileSync(join(ROOT, "Cargo.toml"), "utf8");
  const repository = cargo.match(/^repository = "([^"]+)"/m)[1];
  for (const name of ["index.html", "llms.txt"]) {
    const page = readFileSync(join(out, name), "utf8");
    assert.ok(!page.includes("cargo install --git"), `${name} bypasses Vite and has no public/app to embed`);
    assert.ok(page.includes(`${repository}#build-from-source`), `${name} must point to the complete instructions`);
  }
  const block = readme.split("## Build from Source")[1].split("```")[1];
  assert.doesNotMatch(block, /\(cd |&&/, "not valid in Windows PowerShell 5.1");
  assert.match(block, /cd web\nnpm ci\nnpx vite build .*--outDir \.\.\/public\/app .*\ncd \.\.\ncargo install --path \. --locked\nomp-pulse --version/);
});

test("desktop security warnings are reachable before copying a command or taking an archive", (t) => {
  const out = mkdtempSync(join(tmpdir(), "omp-pulse-site-trust-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  buildSite(out);
  const html = readFileSync(join(out, "index.html"), "utf8");
  const repo = readFileSync(join(ROOT, "Cargo.toml"), "utf8").match(/^repository = "([^"]+)"/m)[1];
  const setup = html.split('id="setup"')[1].split("data-install-tab")[0];
  assert.ok(setup.includes('#desktop-security-warnings"'), "no warning before the copy button");
  const downloads = html.split('id="downloads"')[1].split('class="asset-pill"')[0];
  assert.ok(downloads.includes(`href="${repo}#desktop-security-warnings"`), "no help before the desktop archives");
});

// /collab opens a different service. Pulse connects through the bundled
// extension, including in terminals that cannot be controlled from outside.
for (const page of ["index.html", "docs/getting-started.html"]) {
  test(`${page}: a desktop chat needs the Pulse extension, not a relay`, (t) => {
    const out = mkdtempSync(join(tmpdir(), "omp-pulse-desktop-"));
    t.after(() => rmSync(out, { recursive: true, force: true }));
    buildSite(out);
    const html = readFileSync(join(out, page), "utf8");
    const steps = page === "index.html"
      ? html.match(/<summary>[^<]*terminal[^<]*<\/summary>([\s\S]*?)<\/details>/)?.[1]
      : html.split('id="5-start-a-conversation"')[1]?.split("<h3")[0];
    assert.ok(steps, "missing instructions for a session open in a terminal");
    assert.ok(!html.includes("/collab"), "sends the reader to a separate collab relay");
    assert.match(steps, /extension/i);
    assert.match(steps, /reopen|restart/i);
    assert.match(steps, /read-only/i);
  });
}
