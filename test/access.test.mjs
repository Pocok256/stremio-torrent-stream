import assert from "node:assert/strict";
import test from "node:test";

// Run after `pnpm build`; tests the compiled modules.
process.env.STREAM_URL_SECRET = "access-test-secret";
const access = await import("../dist/utils/access.js");
const adminAuth = await import("../dist/utils/admin-auth.js");
const { encodeTorrentRef, decodeTorrentRef, ownerFingerprint } = await import(
  "../dist/utils/stream-ref.js"
);

const ENV_KEYS = ["NCORE_TOKENS", "ADMIN_USER", "ADMIN_PASSWORD", "REQUIRE_ACCESS_TOKEN"];

const withEnv = async (env, fn) => {
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) {
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
  try {
    return await fn();
  } finally {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
};

const basic = (user, password) => "Basic " + Buffer.from(`${user}:${password}`).toString("base64");

const fakeReq = ({ authorization, query = {} } = {}) => ({
  get: (name) => (name.toLowerCase() === "authorization" ? authorization : undefined),
  query,
});

const fakeRes = () => ({
  locals: {},
  headers: {},
  statusCode: 200,
  body: undefined,
  setHeader(name, value) {
    this.headers[name.toLowerCase()] = value;
  },
  status(code) {
    this.statusCode = code;
    return this;
  },
  send(body) {
    this.body = body;
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
});

const run = (middleware, req) => {
  const res = fakeRes();
  let passed = false;
  middleware(req, res, () => {
    passed = true;
  });
  return { res, passed };
};

const tokens = { NCORE_TOKENS: "token-anna,token-peter" };
const adminEnv = { ADMIN_USER: "admin", ADMIN_PASSWORD: "admin-pass" };

test("basic auth header parsing", () => {
  assert.deepEqual(adminAuth.parseBasicAuth(basic("admin", "pa:ss")), {
    user: "admin",
    password: "pa:ss",
  });
  assert.equal(adminAuth.parseBasicAuth("Bearer abc"), undefined);
  assert.equal(adminAuth.parseBasicAuth("Basic bm9jb2xvbg=="), undefined); // "nocolon"
  assert.equal(adminAuth.parseBasicAuth(undefined), undefined);
});

test("configuration page is open without admin login configured", async () => {
  await withEnv({}, () => {
    assert.equal(run(adminAuth.requireAdmin, fakeReq()).passed, true);
  });
  await withEnv({ ADMIN_USER: "admin" }, () => {
    assert.equal(run(adminAuth.requireAdmin, fakeReq()).passed, true);
  });
});

test("configuration page asks for the admin login when configured", async () => {
  await withEnv(adminEnv, () => {
    const denied = run(adminAuth.requireAdmin, fakeReq());
    assert.equal(denied.passed, false);
    assert.equal(denied.res.statusCode, 401);
    assert.match(denied.res.headers["www-authenticate"], /^Basic realm=/);

    for (const authorization of [basic("admin", "wrong"), basic("other", "admin-pass"), "Bearer token-anna"]) {
      assert.equal(run(adminAuth.requireAdmin, fakeReq({ authorization })).passed, false);
    }
    assert.equal(
      run(adminAuth.requireAdmin, fakeReq({ authorization: basic("admin", "admin-pass") })).passed,
      true
    );
  });
});

test("access token switch", async () => {
  for (const [value, expected] of [["true", true], [" TRUE ", true], ["false", false], ["1", false], [undefined, false]]) {
    await withEnv({ REQUIRE_ACCESS_TOKEN: value }, () => {
      assert.equal(access.isAccessTokenRequired(), expected, String(value));
    });
  }
});

test("REST API is open while tokens are optional, and remembers a valid token", async () => {
  await withEnv({ ...tokens }, () => {
    const open = run(access.requireApiAccess, fakeReq());
    assert.equal(open.passed, true);
    assert.deepEqual(open.res.locals.access, { token: undefined, admin: false });

    const withToken = run(access.requireApiAccess, fakeReq({ query: { token: "token-anna" } }));
    assert.equal(withToken.res.locals.access.token, "token-anna");
  });
});

test("REST API needs a token or the admin login when tokens are required", async () => {
  await withEnv({ ...tokens, ...adminEnv, REQUIRE_ACCESS_TOKEN: "true" }, () => {
    const denied = run(access.requireApiAccess, fakeReq());
    assert.equal(denied.passed, false);
    assert.equal(denied.res.statusCode, 401);
    assert.match(denied.res.headers["www-authenticate"], /^Basic realm=/);

    assert.equal(run(access.requireApiAccess, fakeReq({ query: { token: "wrong" } })).passed, false);
    assert.equal(run(access.requireApiAccess, fakeReq({ query: { token: ["token-anna"] } })).passed, false);

    const query = run(access.requireApiAccess, fakeReq({ query: { token: "token-peter" } }));
    assert.equal(query.passed, true);
    assert.equal(query.res.locals.access.token, "token-peter");

    const bearer = run(access.requireApiAccess, fakeReq({ authorization: "Bearer token-anna" }));
    assert.equal(bearer.passed, true);

    const adminLogin = run(access.requireApiAccess, fakeReq({ authorization: basic("admin", "admin-pass") }));
    assert.equal(adminLogin.passed, true);
    assert.equal(adminLogin.res.locals.access.admin, true);
  });

  await withEnv({ ...tokens, REQUIRE_ACCESS_TOKEN: "true" }, () => {
    const denied = run(access.requireApiAccess, fakeReq());
    assert.equal(denied.res.statusCode, 401);
    assert.equal(denied.res.headers["www-authenticate"], undefined);
  });
});

test("stream link owner of a REST API request", async () => {
  await withEnv({ ...adminEnv }, () => {
    assert.deepEqual(access.getRequestOwner({ token: "token-anna", admin: true }), { token: "token-anna" });
    assert.deepEqual(access.getRequestOwner({ admin: true }), {
      admin: { user: "admin", password: "admin-pass" },
    });
    assert.equal(access.getRequestOwner({ admin: false }), undefined);
    assert.equal(access.getRequestOwner(undefined), undefined);
  });
});

test("stream links: every link works while tokens are optional", async () => {
  const raw = decodeTorrentRef("magnet:?xt=urn:btih:abc");
  const e1 = decodeTorrentRef(encodeTorrentRef("magnet:?xt=urn:btih:abc"));
  const revoked = decodeTorrentRef(encodeTorrentRef("magnet:?xt=urn:btih:abc", { token: "gone" }));
  await withEnv({ ...tokens }, () => {
    for (const ref of [raw, e1, revoked]) assert.equal(access.isStreamRefAllowed(ref), true);
  });
});

test("stream links: only links of current tokens or the admin work when tokens are required", async () => {
  const uri = "magnet:?xt=urn:btih:abc";
  const anna = decodeTorrentRef(encodeTorrentRef(uri, { token: "token-anna" }));
  const peter = decodeTorrentRef(encodeTorrentRef(uri, { token: "token-peter" }));
  const adminLink = decodeTorrentRef(
    encodeTorrentRef(uri, { admin: { user: "admin", password: "admin-pass" } })
  );

  await withEnv({ ...tokens, ...adminEnv, REQUIRE_ACCESS_TOKEN: "true" }, () => {
    assert.equal(access.isStreamRefAllowed(decodeTorrentRef(uri)), false);
    assert.equal(access.isStreamRefAllowed(decodeTorrentRef(encodeTorrentRef(uri))), false);
    assert.equal(access.isStreamRefAllowed(anna), true);
    assert.equal(access.isStreamRefAllowed(peter), true);
    assert.equal(access.isStreamRefAllowed(adminLink), true);
  });

  // Removing Anna's token and changing the admin password disables their links.
  await withEnv(
    { NCORE_TOKENS: "token-peter", ADMIN_USER: "admin", ADMIN_PASSWORD: "new-pass", REQUIRE_ACCESS_TOKEN: "true" },
    () => {
      assert.equal(access.isStreamRefAllowed(anna), false);
      assert.equal(access.isStreamRefAllowed(peter), true);
      assert.equal(access.isStreamRefAllowed(adminLink), false);
    }
  );
});

test("log labels name the token id, the admin or nobody, never the token", async () => {
  const uri = "magnet:?xt=urn:btih:abc";
  const annaId = ownerFingerprint({ token: "token-anna" });
  const annaLink = decodeTorrentRef(encodeTorrentRef(uri, { token: "token-anna" }));
  const adminLink = decodeTorrentRef(
    encodeTorrentRef(uri, { admin: { user: "admin", password: "admin-pass" } })
  );

  await withEnv({ ...tokens, ...adminEnv }, () => {
    assert.equal(access.describeToken("token-anna"), `token ${annaId}`);
    assert.equal(access.describeToken(undefined), "no token");
    assert.equal(access.describeAccess({ token: "token-anna", admin: true }), `token ${annaId}`);
    assert.equal(access.describeAccess({ admin: true }), "admin");
    assert.equal(access.describeAccess(undefined), "no token");

    assert.equal(access.describeStreamRef(annaLink), `token ${annaId}`);
    assert.equal(access.describeStreamRef(adminLink), "admin");
    assert.equal(access.describeStreamRef(decodeTorrentRef(uri)), "no token");
    assert.equal(access.describeStreamRef(decodeTorrentRef(encodeTorrentRef(uri))), "no token");
  });

  // After Anna's token is removed her links still show whose they were.
  await withEnv({ NCORE_TOKENS: "token-peter" }, () => {
    assert.equal(access.describeStreamRef(annaLink), `removed owner ${annaId}`);
  });

  for (const label of [access.describeToken("token-anna"), access.describeStreamRef(annaLink)]) {
    assert.ok(!label.includes("token-anna"));
  }
});

test("startup log lists the token ids in NCORE_TOKENS order", async () => {
  const lines = [];
  const original = { log: console.log, warn: console.warn };
  console.log = console.warn = (line) => lines.push(line);
  try {
    await withEnv({ ...tokens, ...adminEnv }, () => access.logAccessMode());
  } finally {
    Object.assign(console, original);
  }

  assert.ok(lines.includes(`Access token 1/2: ${ownerFingerprint({ token: "token-anna" })}`));
  assert.ok(lines.includes(`Access token 2/2: ${ownerFingerprint({ token: "token-peter" })}`));
  assert.ok(lines.every((line) => !line.includes("token-anna") && !line.includes("token-peter")));
});
