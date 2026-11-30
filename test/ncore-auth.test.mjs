import assert from "node:assert/strict";
import test from "node:test";

// Run after `pnpm build`; tests the compiled module.
const { parseNcoreTokens, resolveNcoreCredentials } = await import(
  "../dist/utils/ncore-auth.js"
);

const withEnv = (env, fn) => {
  const keys = ["NCORE_TOKENS", "NCORE_USER", "NCORE_PASSWORD"];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) {
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
  try {
    return fn();
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
};

const serverEnv = {
  NCORE_TOKENS: "token-a, token-b",
  NCORE_USER: "server-user",
  NCORE_PASSWORD: "server-pass",
};

test("parses comma separated and JSON array token lists", () => {
  assert.deepEqual(parseNcoreTokens(" a, b ,,c "), ["a", "b", "c"]);
  assert.deepEqual(parseNcoreTokens('["a", " b ", 3, ""]'), ["a", "b"]);
  assert.deepEqual(parseNcoreTokens("[not json"), []);
  assert.deepEqual(parseNcoreTokens(undefined), []);
});

test("valid token uses the server account", () => {
  withEnv(serverEnv, () => {
    assert.deepEqual(resolveNcoreCredentials({ token: "token-b" }), {
      user: "server-user",
      password: "server-pass",
    });
  });
});

test("valid token wins over credentials sent in the config", () => {
  withEnv(serverEnv, () => {
    assert.deepEqual(
      resolveNcoreCredentials({ token: "token-a", user: "u", password: "p" }),
      { user: "server-user", password: "server-pass" }
    );
  });
});

test("legacy username and password keep working", () => {
  withEnv(serverEnv, () => {
    assert.deepEqual(resolveNcoreCredentials({ user: "u", password: "p" }), {
      user: "u",
      password: "p",
    });
  });
  withEnv({}, () => {
    assert.deepEqual(resolveNcoreCredentials({ user: "u", password: "p" }), {
      user: "u",
      password: "p",
    });
  });
});

test("invalid token falls back to config credentials, or nothing", () => {
  withEnv(serverEnv, () => {
    assert.deepEqual(
      resolveNcoreCredentials({ token: "wrong", user: "u", password: "p" }),
      { user: "u", password: "p" }
    );
    assert.equal(resolveNcoreCredentials({ token: "wrong" }), undefined);
    assert.equal(resolveNcoreCredentials({ token: "token-a " }), undefined);
  });
});

test("server account is never used without a valid token", () => {
  withEnv(serverEnv, () => {
    assert.equal(resolveNcoreCredentials({}), undefined);
    assert.equal(resolveNcoreCredentials({ user: "u" }), undefined);
  });
});

test("valid token without server account configured gives nothing", () => {
  withEnv({ NCORE_TOKENS: "token-a" }, () => {
    assert.equal(resolveNcoreCredentials({ token: "token-a" }), undefined);
  });
});
