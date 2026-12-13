import assert from "node:assert/strict";
import test from "node:test";

// Run after `pnpm build`; tests the compiled modules.
const { createCache } = await import("../dist/utils/cache.js");
const { createLimiter } = await import("../dist/utils/limit.js");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("cache returns values until they expire", async () => {
  const cache = createCache(10, 30);
  cache.set("a", 1);
  cache.set("b", 2, 1000);
  cache.set("c", 3, 0); // a time of 0 stores nothing

  assert.equal(cache.get("a"), 1);
  assert.equal(cache.has("c"), false);

  await sleep(50);
  assert.equal(cache.get("a"), undefined);
  assert.equal(cache.get("b"), 2);

  cache.delete("b");
  assert.equal(cache.has("b"), false);
});

test("cache drops the least recently used entry when full", () => {
  const cache = createCache(2, 1000);
  cache.set("a", 1);
  cache.set("b", 2);
  cache.get("a"); // "b" is now the least recently used
  cache.set("c", 3);

  assert.equal(cache.size, 2);
  assert.equal(cache.get("a"), 1);
  assert.equal(cache.get("b"), undefined);
  assert.equal(cache.get("c"), 3);
});

test("requests that come while a value loads share the load", async () => {
  const cache = createCache(10, 1000);
  let loads = 0;
  const load = async () => {
    loads += 1;
    await sleep(10);
    return "value";
  };

  const results = await Promise.all([cache.getOrLoad("k", load), cache.getOrLoad("k", load)]);
  assert.deepEqual(results, ["value", "value"]);
  assert.equal(await cache.getOrLoad("k", load), "value");
  assert.equal(loads, 1);
});

test("a failed load is not cached", async () => {
  const cache = createCache(10, 1000);
  await assert.rejects(cache.getOrLoad("k", async () => { throw new Error("down"); }), /down/);
  await assert.rejects(cache.getOrLoad("k", () => { throw new Error("sync"); }), /sync/);
  assert.equal(await cache.getOrLoad("k", async () => "ok"), "ok");
});

test("the time of a loaded value can depend on the value", async () => {
  const cache = createCache(10, 1000);
  const ttlFor = (value) => (value ? 1000 : 0);

  assert.equal(await cache.getOrLoad("found", async () => "x", ttlFor), "x");
  assert.equal(await cache.getOrLoad("missing", async () => null, ttlFor), null);
  assert.equal(cache.has("found"), true);
  assert.equal(cache.has("missing"), false);
});

test("limiter runs at most the given number of tasks at once, in order", async () => {
  const limit = createLimiter(2);
  let running = 0;
  let maxRunning = 0;
  const started = [];

  const task = (id) => async () => {
    started.push(id);
    running += 1;
    maxRunning = Math.max(maxRunning, running);
    await sleep(5);
    running -= 1;
    return id;
  };

  const results = await Promise.all([1, 2, 3, 4, 5].map((id) => limit(task(id))));
  assert.deepEqual(results, [1, 2, 3, 4, 5]);
  assert.deepEqual(started, [1, 2, 3, 4, 5]);
  assert.equal(maxRunning, 2);

  // A slot is freed after a failure as well.
  await assert.rejects(limit(async () => { throw new Error("fail"); }), /fail/);
  assert.equal(await limit(async () => "after"), "after");
});
