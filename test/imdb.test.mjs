import assert from "node:assert/strict";
import test from "node:test";

// Run after `pnpm build`; tests the compiled module. Keeps the local .env (loaded by the
// Sentry module) out of the tests.
process.env.SENTRY_DSN = "";
const { createTitleLookup } = await import("../dist/utils/imdb.js");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("a lookup where one title request failed is tried again soon, a full one is kept", async () => {
  let requests = 0;
  let englishDown = true;
  const lookUp = createTitleLookup(async (imdbId, language) => {
    requests += 1;
    if (language === "en" && englishDown) throw new Error("timeout of 10000ms exceeded");
    return language === "en" ? "The Movie" : "A film";
  }, 30);

  // Only the original title: kept for a short time.
  assert.deepEqual(await lookUp("tt0000001"), ["A film"]);
  assert.deepEqual(await lookUp("tt0000001"), ["A film"]);
  assert.equal(requests, 2);

  englishDown = false;
  await sleep(40);
  assert.deepEqual(await lookUp("tt0000001"), ["A film", "The Movie"]);
  assert.equal(requests, 4);

  // Both titles: kept.
  await sleep(40);
  assert.deepEqual(await lookUp("tt0000001"), ["A film", "The Movie"]);
  assert.equal(requests, 4);
});

test("the same title in both languages counts once, and is kept", async () => {
  let requests = 0;
  const lookUp = createTitleLookup(async () => {
    requests += 1;
    return "Same Title";
  }, 30);

  assert.deepEqual(await lookUp("tt0000002"), ["Same Title"]);
  await sleep(40);
  assert.deepEqual(await lookUp("tt0000002"), ["Same Title"]);
  assert.equal(requests, 2);
});

test("a lookup that found no title at all is tried again soon", async () => {
  let requests = 0;
  const lookUp = createTitleLookup(async () => {
    requests += 1;
    return undefined;
  }, 30);

  assert.deepEqual(await lookUp("tt0000003"), []);
  await sleep(40);
  assert.deepEqual(await lookUp("tt0000003"), []);
  assert.equal(requests, 4);
});
