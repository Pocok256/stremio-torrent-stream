import assert from "node:assert/strict";
import test from "node:test";

// Run after `pnpm build`; tests the compiled module.
const { parseNcoreTokens, isValidNcoreToken } = await import("../dist/utils/ncore-auth.js");

const withEnv = (env, fn) => {
  const keys = ["NCORE_TOKENS"];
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

test("parses comma separated and JSON array token lists", () => {
  assert.deepEqual(parseNcoreTokens(" a, b ,,c "), ["a", "b", "c"]);
  assert.deepEqual(parseNcoreTokens('["a", " b ", 3, ""]'), ["a", "b"]);
  assert.deepEqual(parseNcoreTokens("[not json"), []);
  assert.deepEqual(parseNcoreTokens(undefined), []);
});

test("only the configured tokens are valid", () => {
  withEnv({ NCORE_TOKENS: "token-a, token-b" }, () => {
    assert.equal(isValidNcoreToken("token-a"), true);
    assert.equal(isValidNcoreToken("token-b"), true);
    assert.equal(isValidNcoreToken("token-a "), false);
    assert.equal(isValidNcoreToken("wrong"), false);
    assert.equal(isValidNcoreToken(""), false);
  });

  withEnv({}, () => {
    assert.equal(isValidNcoreToken("token-a"), false);
  });
});
