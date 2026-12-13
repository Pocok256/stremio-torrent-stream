import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import test from "node:test";

// Run after `pnpm build`; starts the compiled search process. It inherits this
// environment: no nCore account, no Sentry, so nothing leaves this machine.
Object.assign(process.env, {
  SENTRY_DSN: "",
  NCORE_USER: "",
  NCORE_PASSWORD: "",
  NCORE_TOKENS: "",
  STREAM_URL_SECRET: "search-process-test-secret",
});

const client = await import("../dist/search/client.js");

const bencode = (value) => {
  if (typeof value === "number") return Buffer.from(`i${value}e`);
  if (typeof value === "string") value = Buffer.from(value);
  if (Buffer.isBuffer(value)) return Buffer.concat([Buffer.from(`${value.length}:`), value]);
  if (Array.isArray(value)) {
    return Buffer.concat([Buffer.from("l"), ...value.map(bencode), Buffer.from("e")]);
  }
  const keys = Object.keys(value).sort();
  return Buffer.concat([
    Buffer.from("d"),
    ...keys.flatMap((key) => [bencode(key), bencode(value[key])]),
    Buffer.from("e"),
  ]);
};

const info = { name: "Process.mkv", length: 5000, "piece length": 16384, pieces: Buffer.alloc(20) };
const torrentFile = bencode({ info });

// /file.torrent: a torrent, /error.torrent: HTTP 500, /slow.torrent: answers after 3 s.
const server = http.createServer((req, res) => {
  if (req.url === "/error.torrent") {
    res.writeHead(500);
    return res.end("error");
  }
  const send = () => {
    res.writeHead(200);
    res.end(torrentFile);
  };
  if (req.url === "/slow.torrent") setTimeout(send, 3000).unref();
  else send();
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = (path) => `http://127.0.0.1:${server.address().port}${path}`;

test.after(() => {
  client.stopSearchProcess();
  server.close();
  server.closeAllConnections();
});

test("searches run in the search process and answer through it", async () => {
  // No nCore account in this environment: an empty result, without any request.
  assert.deepEqual(await client.searchTorrents("tt0000001", { categories: ["movie"] }), []);
});

test("torrent info and the .torrent file come from the search process", async () => {
  const result = await client.getTorrentInfo(url("/file.torrent"));
  assert.equal(result.name, "Process.mkv");
  assert.equal(result.infoHash, crypto.createHash("sha1").update(bencode(info)).digest("hex"));

  const file = await client.getTorrentFile(url("/file.torrent"));
  assert.ok(file instanceof Uint8Array);
  assert.deepEqual(Buffer.from(file), torrentFile);

  assert.equal(await client.countCachedTorrentInfos([url("/file.torrent"), url("/other")]), 1);
});

test("errors of the search process reach the caller as plain errors", async () => {
  const error = await client.getTorrentFile(url("/error.torrent")).catch((error) => error);
  assert.match(error.message, /status code 500 \(HTTP 500\)/);
  assert.equal(error.code, "ERR_BAD_RESPONSE");

  // Torrent info reports a failure as "no info", as before.
  assert.equal(await client.getTorrentInfo(url("/error.torrent")), undefined);
});

test("a stopped search process fails its calls and starts again for the next one", async () => {
  const slow = client.getTorrentFile(url("/slow.torrent"));
  await new Promise((resolve) => setTimeout(resolve, 300));
  client.stopSearchProcess();

  await assert.rejects(slow, /the search process stopped/);
  assert.equal((await client.getTorrentInfo(url("/file.torrent")))?.name, "Process.mkv");
});
