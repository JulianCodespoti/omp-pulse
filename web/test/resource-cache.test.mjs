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
