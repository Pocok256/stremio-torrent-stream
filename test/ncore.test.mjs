import assert from "node:assert/strict";
import test from "node:test";
import util from "node:util";

// Run after `pnpm build`; tests the compiled modules. The values below keep the local
// .env (loaded by the Sentry module) out of the tests: no real account, no Sentry.
Object.assign(process.env, {
  SENTRY_DSN: "",
  NCORE_USER: "server-user",
  NCORE_PASSWORD: "server-pass",
  NCORE_TOKENS: "",
  STREAM_URL_SECRET: "ncore-test-secret",
});

const { parseNcorePage, searchNcore, NcoreCategory } = await import("../dist/torrent/ncore.js");
const { createNcoreSessions, getLoginError } = await import("../dist/torrent/ncore-session.js");
const { getNcoreCategories } = await import("../dist/torrent/search.js");
const { parseSearchOptions, toApiSearchResult } = await import("../dist/torrent/search-api.js");
const { decodeTorrentRef } = await import("../dist/utils/stream-ref.js");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const row = (id, { txtClass = "torrent_txt", siblingId = true, seeds = 10 } = {}) => `
  <div class="box_torrent">
    <div class="box_alap_img"><a href="torrents.php?tipus=hd_hun"><img class="categ_link" src="c.png"></a></div>
    <div class="${txtClass}"><a href="torrents.php?action=details&id=${id}" title="Movie ${id} 1080p"><nobr>Movie ${id}</nobr></a></div>
    <div class="box_meret2">4.37 GiB</div>
    <div class="box_s2">${seeds}</div>
    <div class="box_l2">2</div>
  </div>
  <div class="box_nagy"></div>
  ${siblingId ? `<div id="${id}" class="torrent_lenyilo"></div>` : ""}`;

const page = (rows, { key = "secretkey123" } = {}) => `<html><head>
  ${key ? `<link rel="alternate" type="application/rss+xml" href="/rss.php?key=${key}">` : ""}
  </head><body><a href="profile.php?id=42">Profil</a>
  <div class="box_torrent_all">${rows.join("")}</div></body></html>`;

const loginPage = `<html><body><form action="login.php" method="post">
  <input name="nev"><input name="pass" type="password"></form></body></html>`;

const rows = (count, from = 1) => Array.from({ length: count }, (_, i) => row(from + i));

// Sessions with a fake login; `respond(path, loginNumber)` gives the page HTML.
const fakeSessions = (respond, retryDelay = 1000) => {
  const state = { logins: 0, requests: [] };
  const sessions = createNcoreSessions(async (user, password) => {
    assert.deepEqual([user, password], ["server-user", "server-pass"]);
    const loginNumber = ++state.logins;
    return {
      client: {
        get: async (path) => {
          state.requests.push({ path, loginNumber });
          return { data: respond(path, loginNumber) };
        },
      },
    };
  }, retryDelay);
  return { sessions, state };
};

const categories = [NcoreCategory.Film_HD_HU];

test("reads torrent rows and builds download links with the account key", () => {
  const result = parseNcorePage(
    page([row(111), row(222, { txtClass: "torrent_txt2", siblingId: false })])
  );

  assert.equal(result.loggedIn, true);
  assert.equal(result.hasDownloadKey, true);
  assert.equal(result.rows, 2);
  assert.deepEqual(result.torrents[0], {
    name: "Movie 111 1080p",
    tracker: "nCore",
    category: "Movies/HD/HU",
    size: Math.ceil(4.37 * 1024 ** 3),
    seeds: 10,
    peers: 2,
    torrent: "https://ncore.pro/torrents.php?action=download&id=111&key=secretkey123",
  });
  // Rows with div.torrent_txt2 used to be skipped; the id comes from the details link.
  assert.equal(result.torrents[1].name, "Movie 222 1080p");
  assert.match(result.torrents[1].torrent, /id=222&key=secretkey123$/);
});

test("recognizes the login page and pages without results", () => {
  assert.equal(parseNcorePage(loginPage).loggedIn, false);

  const empty = parseNcorePage(page([], { key: "" }));
  assert.equal(empty.loggedIn, true);
  assert.equal(empty.rows, 0);
  assert.deepEqual(empty.torrents, []);
});

test("reads the error nCore shows after a failed login", () => {
  const html = `<div id="hibauzenet"><table><tbody><tr><td> Hibás  jelszó! </td></tr></tbody></table></div>`;
  assert.equal(getLoginError(html), "Hibás jelszó!");
  assert.equal(getLoginError(page([])), undefined);
});

test("all searches share one login", async () => {
  const { sessions, state } = fakeSessions(() => page([row(1)]));

  const results = await Promise.all([
    searchNcore("tt0000001", categories, sessions),
    searchNcore("tt0000002", categories, sessions),
  ]);
  await searchNcore("tt0000003", categories, sessions);

  assert.equal(state.logins, 1);
  assert.deepEqual(results.map((result) => result.torrents.length), [1, 1]);
  assert.equal(results[0].complete, true);
});

test("an expired session logs in again once and repeats the page", async () => {
  // The first session is logged out by nCore, the second one works.
  const { sessions, state } = fakeSessions((path, loginNumber) =>
    loginNumber === 1 ? loginPage : page([row(7)])
  );

  const result = await searchNcore("tt0000001", categories, sessions);
  assert.equal(state.logins, 2);
  assert.deepEqual(result.torrents.map((torrent) => torrent.name), ["Movie 7 1080p"]);
});

test("a login that doesn't work fails the search and waits before the next try", async () => {
  const { sessions, state } = fakeSessions(() => loginPage, 30);

  await assert.rejects(searchNcore("tt0000001", categories, sessions), /not logged in/);
  assert.equal(state.logins, 2);

  // Within the waiting time no new login is attempted.
  await assert.rejects(searchNcore("tt0000001", categories, sessions), /not trying again yet/);
  assert.equal(state.logins, 2);

  await sleep(40);
  await assert.rejects(searchNcore("tt0000001", categories, sessions), /not logged in/);
  assert.equal(state.logins, 4);
});

test("a failed login is reported and tried again after the waiting time", async () => {
  let attempts = 0;
  const sessions = createNcoreSessions(async () => {
    attempts += 1;
    throw new Error("wrong password");
  }, 30);

  await assert.rejects(
    searchNcore("tt0000001", categories, sessions),
    /^Error: nCore login failed: wrong password$/
  );
  await assert.rejects(searchNcore("tt0000001", categories, sessions), /not trying again yet/);
  await sleep(40);
  await assert.rejects(searchNcore("tt0000001", categories, sessions), /wrong password/);
  assert.equal(attempts, 2);
});

test("later pages are read while pages are full, and a failed later page keeps the first ones", async () => {
  const { sessions } = fakeSessions((path) => {
    const pageNumber = Number(new URLSearchParams(path.split("?")[1]).get("oldal"));
    if (pageNumber === 1) return page(rows(25));
    if (pageNumber === 2) return page(rows(3, 26));
    throw new Error("unexpected page");
  });
  const full = await searchNcore("tt0000001", categories, sessions);
  assert.equal(full.torrents.length, 28);
  assert.equal(full.complete, true);

  const failing = fakeSessions((path) => {
    if (path.includes("oldal=1&")) return page(rows(25));
    throw new Error("timeout of 10000ms exceeded");
  });
  const partial = await searchNcore("tt0000001", categories, failing.sessions);
  assert.equal(partial.torrents.length, 25);
  assert.equal(partial.complete, false);
});

test("a first page that can't be read fails the search instead of giving no results", async () => {
  const noKey = fakeSessions(() => page([row(1)], { key: "" }));
  await assert.rejects(searchNcore("tt0000001", categories, noKey.sessions), /no download key/);

  const down = fakeSessions(() => {
    throw new Error("socket hang up");
  });
  await assert.rejects(searchNcore("tt0000001", categories, down.sessions), /socket hang up/);
});

// The shape of an axios error: the request and response it carries hold the cookies.
const httpError = (status) =>
  Object.assign(new Error(`Request failed with status code ${status}`), {
    isAxiosError: true,
    code: "ERR_BAD_RESPONSE",
    config: { headers: { Cookie: "PHPSESSID=SECRET_SESSION" } },
    request: { _header: "GET /torrents.php HTTP/1.1\r\nCookie: PHPSESSID=SECRET_SESSION\r\n" },
    response: { status, headers: { "set-cookie": "PHPSESSID=SECRET_SESSION" } },
  });

test("a failed search doesn't hand the session cookie to the callers' logs", async () => {
  const { sessions } = fakeSessions(() => {
    throw httpError(503);
  });

  const error = await searchNcore("tt0000001", categories, sessions).catch((error) => error);
  assert.match(error.message, /status code 503 \(HTTP 503\)/);
  assert.doesNotMatch(util.inspect(error), /SECRET_SESSION/);
});

test("a failed login doesn't hand the login request to the callers' logs", async () => {
  const sessions = createNcoreSessions(async () => {
    throw httpError(500);
  });

  const error = await searchNcore("tt0000001", categories, sessions).catch((error) => error);
  assert.match(error.message, /^nCore login failed: Request failed with status code 500 \(HTTP 500\)$/);
  assert.equal(error.cause, undefined);
  assert.doesNotMatch(util.inspect(error), /SECRET_SESSION/);
});

test("a reset kept-alive connection is retried once", async () => {
  let calls = 0;
  const { sessions } = fakeSessions(() => {
    calls += 1;
    if (calls === 1) throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    return page([row(1)]);
  });

  const result = await searchNcore("tt0000001", categories, sessions);
  assert.equal(result.torrents.length, 1);
  assert.equal(calls, 2);
});

test("without an nCore account there are no results and no login", async () => {
  const { sessions, state } = fakeSessions(() => page([row(1)]));
  const saved = process.env.NCORE_USER;
  delete process.env.NCORE_USER;
  try {
    assert.deepEqual(await searchNcore("tt0000001", categories, sessions), {
      torrents: [],
      complete: true,
    });
    assert.equal(state.logins, 0);
  } finally {
    process.env.NCORE_USER = saved;
  }
});

test("search options and categories", () => {
  assert.deepEqual(parseSearchOptions({ categories: ["movie", "bogus", 3] }), {
    categories: ["movie"],
  });
  assert.deepEqual(parseSearchOptions({ categories: "movie" }), {});
  assert.deepEqual(parseSearchOptions(undefined), {});

  assert.deepEqual(getNcoreCategories(["show"]), ["hdser_hun", "hdser", "xvidser_hun", "xvidser"]);
  assert.equal(getNcoreCategories([]).length, 8);
  assert.equal(getNcoreCategories(undefined).length, 8);
});

test("REST search results carry a reference instead of the download link", () => {
  const link = "https://ncore.pro/torrents.php?action=download&id=111&key=secretkey123";
  const owner = { token: "token-anna" };
  const result = toApiSearchResult(
    { name: "Movie", tracker: "nCore", seeds: 3, torrent: link },
    owner
  );

  assert.equal(result.torrent, undefined);
  assert.ok(!JSON.stringify(result).includes("secretkey123"));
  assert.equal(result.name, "Movie");
  assert.equal(decodeTorrentRef(result.ref).uri, link);
});
