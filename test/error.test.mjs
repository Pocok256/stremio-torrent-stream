import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import util from "node:util";
import axios from "axios";
import toughCookie from "tough-cookie";

// Run after `pnpm build`; tests the compiled module.
const { formatError, toSafeError } = await import("../dist/utils/error.js");
const cookieAgent = await import("http-cookie-agent/http");
const HttpCookieAgent = cookieAgent.HttpCookieAgent ?? cookieAgent.default.HttpCookieAgent;

// A real request error of an axios client that sends a session cookie, like the nCore one.
const failingRequest = async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(500, { "set-cookie": "PHPSESSID=SECRET_FROM_RESPONSE" });
    res.end("error");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const jar = new toughCookie.CookieJar();
  jar.setCookieSync("PHPSESSID=SECRET_SESSION", `${base}/`);
  const client = axios.create({ httpAgent: new HttpCookieAgent({ cookies: { jar } }) });

  try {
    await client.get(`${base}/torrents.php?key=SECRET_KEY`);
    throw new Error("the request should fail");
  } catch (error) {
    return error;
  } finally {
    server.close();
    server.closeAllConnections();
  }
};

const secrets = /SECRET_SESSION|SECRET_FROM_RESPONSE|SECRET_KEY/;

test("an axios error shows the cookie when printed, the safe error doesn't", async () => {
  const error = await failingRequest();
  // This is what console.error(error) would print.
  assert.match(util.inspect(error), secrets);

  const safe = toSafeError(error);
  assert.doesNotMatch(util.inspect(safe), secrets);
  assert.equal(safe.message, "Request failed with status code 500 (HTTP 500)");
  assert.equal(safe.code, "ERR_BAD_RESPONSE");
  assert.equal(safe.name, "AxiosError");
  assert.match(safe.stack, /^AxiosError: Request failed with status code 500 \(HTTP 500\)\n\s+at /);

  const logLine = formatError(error);
  assert.doesNotMatch(logLine, secrets);
  assert.match(logLine, /HTTP 500/);
});

test("other errors are left as they are", () => {
  const error = new Error("plain");
  assert.equal(toSafeError(error), error);
  assert.equal(toSafeError("text"), "text");
  assert.match(formatError(error), /^Error: plain\n/);
  assert.equal(formatError("text"), "text");
});
