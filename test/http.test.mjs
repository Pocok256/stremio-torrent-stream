import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import axios from "axios";

// Run after `pnpm build`; tests the compiled module.
const { withDeadline } = await import("../dist/utils/http.js");

// /slow sends a small piece every 100 ms for 1 s, like a starved connection on a full line.
const startServer = async () => {
  const server = http.createServer((req, res) => {
    if (req.url === "/error") {
      res.writeHead(500);
      return res.end("error");
    }
    res.writeHead(200);
    if (req.url === "/fast") return res.end("ok");

    let pieces = 0;
    const timer = setInterval(() => {
      res.write("x");
      if (++pieces === 10) {
        clearInterval(timer);
        res.end();
      }
    }, 100);
    res.on("close", () => clearInterval(timer));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: (path) => `http://127.0.0.1:${server.address().port}${path}`,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
};

test("a slowly arriving response is aborted at the deadline", async () => {
  const server = await startServer();
  try {
    // axios' own timeout doesn't stop it: data keeps arriving.
    const slow = await axios.get(server.url("/slow"), { timeout: 300 });
    assert.equal(slow.data, "xxxxxxxxxx");

    const started = Date.now();
    const error = await withDeadline(300, (signal) =>
      axios.get(server.url("/slow"), { signal })
    ).catch((error) => error);
    assert.equal(error.message, "no complete response within 300 ms");
    assert.equal(error.code, "ETIMEDOUT");
    assert.ok(Date.now() - started < 800);
  } finally {
    server.close();
  }
});

test("responses within the deadline and other errors pass through", async () => {
  const server = await startServer();
  try {
    const response = await withDeadline(1000, (signal) =>
      axios.get(server.url("/fast"), { signal })
    );
    assert.equal(response.data, "ok");

    await assert.rejects(
      withDeadline(1000, (signal) => axios.get(server.url("/error"), { signal })),
      /status code 500/
    );
  } finally {
    server.close();
  }
});
