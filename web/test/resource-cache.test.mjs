import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { bundleDomFixture, createDomFixture, root } from "./support/react-dom.mjs";

const code = await bundleDomFixture(`
  import * as rc from ${JSON.stringify(resolve(root, "web/src/runtime/resource-cache.ts"))};
  import { DaemonApi } from ${JSON.stringify(resolve(root, "web/src/runtime/rpc-client.ts"))};
  window.rc = rc;
  window.DaemonApi = DaemonApi;
`);

test("resource-cache: ETag 304, single-flight, optimistic rollback, mutation epoch fencing, and WS invalidation", async () => {
  const dom = createDomFixture(code);
  try {
    const { rc } = dom.window;
    rc.resetResourceCacheForTests();
    const token = "tok-device-a";
    const key = rc.resourceKeys.ompConfig();

    // 1. Single-flight coalesces concurrent cold misses into one fetch.
    let fetches = 0;
    const loader = async (_signal, etag) => {
      fetches++;
      await new Promise((r) => setTimeout(r, 15));
      if (etag === '"v1"') return { status: "not-modified", etag: '"v1"' };
      return { status: "ok", data: { ok: true, settings: [{ key: "retry.enabled", value: true }] }, etag: '"v1"' };
    };
    const [r1, r2, r3] = await Promise.all([
      rc.revalidateResource(token, key, loader),
      rc.revalidateResource(token, key, loader),
      rc.revalidateResource(token, key, loader),
    ]);
    assert.equal(fetches, 1, "concurrent cold misses must coalesce");
    assert.equal(r1.settings[0].value, true);
    assert.deepEqual(r1, r2);
    assert.deepEqual(r2, r3);

    // 2. Subsequent revalidation sends ETag and accepts 304 without replacing data.
    const before = rc.peekResource(token, key).data;
    await rc.revalidateResource(token, key, loader);
    assert.equal(fetches, 2);
    assert.equal(rc.peekResource(token, key).data, before, "304 keeps exact object identity");

    // 3. Optimistic mutation updates L1 immediately and rolls back cleanly on failure.
    let rejectWrite;
    const failedMutation = rc.mutateResourceOptimistic(
      token,
      key,
      (cur) => ({ ok: true, settings: [{ key: "retry.enabled", value: false }] }),
      () => new Promise((_, reject) => { rejectWrite = reject; }),
    );
    assert.equal(rc.peekResource(token, key).data.settings[0].value, false, "optimistic flip is synchronous");
    rejectWrite(new Error("boom"));
    await assert.rejects(failedMutation, /boom/);
    assert.equal(rc.peekResource(token, key).data.settings[0].value, true, "rollback restores pre-mutation value");

    // 4. Mutation epoch fencing: a slow background read started before a mutation cannot clobber it.
    let resolveSlowRead;
    const slowRead = rc.revalidateResource(
      token,
      key,
      () => new Promise((resolve) => { resolveSlowRead = resolve; }),
      { force: true },
    );
    await rc.mutateResourceOptimistic(
      token,
      key,
      () => ({ ok: true, settings: [{ key: "retry.enabled", value: false }] }),
      async () => ({ ok: true }),
    );
    assert.equal(rc.peekResource(token, key).data.settings[0].value, false);
    resolveSlowRead({ status: "ok", data: { ok: true, settings: [{ key: "retry.enabled", value: true }] }, etag: '"old"' });
    await slowRead;
    assert.equal(rc.peekResource(token, key).data.settings[0].value, false, "stale in-flight read must be fenced out");

    // 5. Credential isolation: another token cannot read token A's cache.
    assert.equal(rc.peekResource("tok-device-b", key), undefined);

    // 6. WS invalidation marks matching entries stale and clears their ETag.
    rc.invalidateResourceScopes(token, ["omp:config"]);
    const afterInvalidation = rc.peekResource(token, key);
    assert.equal(afterInvalidation.stale, true);
    assert.equal(afterInvalidation.etag, undefined);

    // A read under way when the change is announced is not taken for its answer.
    const answers = [];
    const slow = () => new Promise((resolve) => answers.push((value) => resolve({ status: "ok", data: value })));
    const early = rc.revalidateResource(token, key, slow);
    rc.invalidateResourceScopes(token, ["omp:config"]);
    const late = rc.revalidateResource(token, key, slow);
    assert.equal(answers.length, 2);
    answers[1]("after");
    await late;
    answers[0]("before");
    await early;
    assert.equal(rc.peekResource(token, key).data, "after");

    // 7. Clearing a namespace drops its entries without touching other tokens.
    rc.seedResource("tok-device-b", key, { ok: true, settings: [] });
    await rc.clearResourceCache(token);
    assert.equal(rc.peekResource(token, key), undefined);
    assert.notEqual(rc.peekResource("tok-device-b", key), undefined);
  } finally {
    dom.close();
  }
});

test("resource-cache: hydrateFromBootstrap seeds all core caches in one RTT", async () => {
  const dom = createDomFixture(code);
  try {
    const { rc, DaemonApi } = dom.window;
    rc.resetResourceCacheForTests();
    const token = "tok-boot";
    let calls = 0;
    DaemonApi.prototype.fetchConditionalJson = async (path, opts) => {
      calls++;
      assert.equal(path, "/api/bootstrap");
      if (opts?.etag === '"boot-1"') return { status: "not-modified", etag: '"boot-1"' };
      return {
        status: "ok",
        etag: '"boot-1"',
        data: {
          ok: true,
          releaseId: "rel-42",
          protocolVersion: 2,
          minClientProtocolVersion: 2,
          device: { id: "dev-1", name: "Pixel", role: "admin" },
          devices: [{ id: "dev-1", name: "Pixel", role: "admin" }],
          recentModels: ["anthropic/claude-sonnet-4"],
          models: [{ provider: "anthropic", id: "claude-sonnet-4", name: "Sonnet 4", contextWindow: 200000 }],
          ompConfig: [{ key: "retry.enabled", value: true, source: "default", schema: { type: "boolean", label: "Retry", description: "", projectScope: false } }],
          ompAgents: { agents: [], roles: [] },
          ompSkills: [{ name: "lint", source: "user", enabled: true }],
          ompPlugins: [{ name: "ext", scope: "user", enabled: true }],
          providers: [{ id: "anthropic", label: "Anthropic", signedIn: true }],
        },
      };
    };

    await rc.hydrateFromBootstrap(token);
    assert.equal(calls, 1);
    assert.equal(rc.peekResource(token, rc.resourceKeys.version())?.data?.releaseId, "rel-42");
    assert.equal(rc.peekResource(token, rc.resourceKeys.device())?.data?.role, "admin");
    assert.equal(rc.peekResource(token, rc.resourceKeys.devices())?.data?.length, 1);
    assert.equal(rc.peekResource(token, rc.resourceKeys.models())?.data?.length, 1);
    assert.equal(rc.peekResource(token, rc.resourceKeys.recentModels())?.data?.[0], "anthropic/claude-sonnet-4");
    assert.equal(rc.peekResource(token, rc.resourceKeys.ompConfig())?.data?.settings?.length, 1);
    assert.equal(rc.peekResource(token, rc.resourceKeys.ompSkills())?.data?.skills?.[0]?.name, "lint");
    assert.equal(rc.peekResource(token, rc.resourceKeys.ompPlugins())?.data?.plugins?.[0]?.name, "ext");
    assert.equal(rc.peekResource(token, rc.resourceKeys.providers())?.data?.[0]?.id, "anthropic");

    // Second call uses ETag and handles 304 seamlessly.
    await rc.hydrateFromBootstrap(token);
    assert.equal(calls, 2);
  } finally {
    dom.close();
  }
});

test("resource-cache: an older read never replaces a newer answer or a clear", async () => {
  const dom = createDomFixture(code);
  try {
    const { rc } = dom.window;
    rc.resetResourceCacheForTests();
    const token = "tok-order", key = rc.resourceKeys.models();
    const slow = () => {
      const { promise, resolve } = Promise.withResolvers();
      return { read: rc.revalidateResource(token, key, () => promise, { force: true }), answer: (data) => resolve({ status: "ok", data }) };
    };
    const first = slow(), second = slow();
    second.answer(["new"]);
    await second.read;
    first.answer(["old"]);
    await first.read;
    assert.deepEqual([...rc.peekResource(token, key).data], ["new"]);

    const beforeSeed = slow();
    rc.seedResource(token, key, ["seeded"]);
    beforeSeed.answer(["old"]);
    await beforeSeed.read;
    assert.deepEqual([...rc.peekResource(token, key).data], ["seeded"]);

    // A write that fails must not undo a read that landed while it was tried.
    const write = Promise.withResolvers();
    const failing = rc.mutateResourceOptimistic(token, key, () => ["optimistic"], () => write.promise);
    const during = slow();
    during.answer(["server"]);
    await during.read;
    write.reject(new Error("refused"));
    await assert.rejects(failing, /refused/);
    assert.deepEqual([...rc.peekResource(token, key).data], ["server"]);

    const beforeClear = slow();
    await rc.clearResourceCache(token);
    beforeClear.answer(["cleared account"]);
    await beforeClear.read;
    assert.equal(rc.peekResource(token, key), undefined);
  } finally {
    dom.close();
  }
});

test("a lost status read does not end the wait for a chat to open on the laptop", async () => {
  const dom = createDomFixture(code);
  try {
    const { DaemonApi } = dom.window;
    const reply = (body) => ({ ok: true, status: 200, headers: new Map(), json: async () => body });
    let reads = 0;
    dom.window.fetch = async (_url, init) => {
      if (init?.method === "POST") return reply({ ok: true, queued: true });
      if (++reads === 1) throw new dom.window.TypeError("Failed to fetch");
      return reply({ ok: true, opened: true });
    };
    const opened = await new DaemonApi("tok", "http://pulse.test").openOnLaptop("/s.jsonl", {
      signal: new dom.window.AbortController().signal, onQueued() {},
    });
    assert.equal(opened.opened, true);
    assert.equal(reads, 2);
  } finally {
    dom.close();
  }
});
