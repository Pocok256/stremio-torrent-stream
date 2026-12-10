import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import path from "node:path";
import test from "node:test";

// Run after `pnpm build`; tests the compiled module. Keeps the local .env (loaded by
// the Sentry module) out of the tests.
process.env.SENTRY_DSN = "";
process.env.STREAM_URL_SECRET = "torrent-info-test-secret";

const { getTorrentInfo, getTorrentKey, parseTorrentInfo } = await import(
  "../dist/torrent/torrent-info.js"
);

// Minimal bencode encoder for building .torrent files.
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

const infoHashOf = (info) => crypto.createHash("sha1").update(bencode(info)).digest("hex");

test("reads name, info hash and files of a multi-file torrent", async () => {
  const info = {
    name: "Movie.2024.1080p",
    "piece length": 262144,
    pieces: Buffer.alloc(20),
    files: [
      { length: 1000, path: ["Movie.2024.1080p.mkv"] },
      { length: 10, path: ["Subs", "hun.srt"] },
    ],
  };
  const torrentFile = bencode({ announce: "https://ncore.pro/announce?passkey=x", info });

  assert.deepEqual(await parseTorrentInfo(new Uint8Array(torrentFile)), {
    name: "Movie.2024.1080p",
    infoHash: infoHashOf(info),
    size: 1010,
    files: [
      {
        name: "Movie.2024.1080p.mkv",
        path: path.join("Movie.2024.1080p", "Movie.2024.1080p.mkv"),
        size: 1000,
      },
      { name: "hun.srt", path: path.join("Movie.2024.1080p", "Subs", "hun.srt"), size: 10 },
    ],
  });
});

test("reads a single-file torrent", async () => {
  const info = { name: "Movie.mkv", length: 5000, "piece length": 16384, pieces: Buffer.alloc(20) };
  const result = await parseTorrentInfo(new Uint8Array(bencode({ info })));

  assert.equal(result.infoHash, infoHashOf(info));
  assert.deepEqual(result.files, [{ name: "Movie.mkv", path: "Movie.mkv", size: 5000 }]);
});

test("rejects data that is not a torrent file", async () => {
  // e.g. the HTML page nCore sends for an invalid download key
  await assert.rejects(parseTorrentInfo(new Uint8Array(Buffer.from("<html>Hiba</html>"))));
});

test("a recent failure is tried again only when a stream is started", async () => {
  const info = { name: "Retry.mkv", length: 5000, "piece length": 16384, pieces: Buffer.alloc(20) };
  let available = false;
  let requests = 0;

  const server = http.createServer((req, res) => {
    requests += 1;
    if (!available) {
      res.writeHead(503);
      res.end("busy");
      return;
    }
    res.writeHead(200, { "content-type": "application/x-bittorrent" });
    res.end(bencode({ info }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const uri = `http://127.0.0.1:${server.address().port}/retry.torrent`;

  try {
    // The tracker doesn't answer: the failure is remembered.
    assert.equal(await getTorrentInfo(uri), undefined);
    assert.equal(requests, 1);

    // It works again, but a stream list doesn't try again yet.
    available = true;
    assert.equal(await getTorrentInfo(uri), undefined);
    assert.equal(requests, 1);

    // Starting a stream does, and its result replaces the failure for the lists too.
    assert.equal((await getTorrentInfo(uri, { retryFailed: true }))?.infoHash, infoHashOf(info));
    assert.equal(requests, 2);
    assert.equal((await getTorrentInfo(uri))?.infoHash, infoHashOf(info));
    assert.equal(requests, 2);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

// A tracker that answers each request with the next response in `responses`.
const startTracker = async (responses) => {
  let requests = 0;
  const server = http.createServer((req, res) => {
    const [status, body] = responses[Math.min(requests, responses.length - 1)];
    requests += 1;
    res.writeHead(status);
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    requests: () => requests,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
};

test("an error page sent with status 200 is not kept as the torrent file", async () => {
  const info = { name: "Page.mkv", length: 5000, "piece length": 16384, pieces: Buffer.alloc(20) };
  const tracker = await startTracker([
    [200, "<html>Karbantartás</html>"],
    [200, bencode({ info })],
  ]);
  const uri = `${tracker.base}/page.torrent`;

  try {
    assert.equal(await getTorrentInfo(uri), undefined);
    // Starting a stream downloads the file again instead of reading the error page again.
    assert.equal((await getTorrentInfo(uri, { retryFailed: true }))?.infoHash, infoHashOf(info));
    assert.equal(tracker.requests(), 2);
  } finally {
    tracker.close();
  }
});

test("failures of links with a private key don't put the key in the log", async () => {
  const tracker = await startTracker([[500, "error"]]);
  const lines = [];
  const original = console.error;
  console.error = (...args) => lines.push(args.join(" "));

  try {
    await getTorrentInfo(`${tracker.base}/download.php?id=5&passkey=SECRET_HTTP_KEY`);
  } finally {
    console.error = original;
    tracker.close();
  }

  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0], /SECRET_HTTP_KEY/);
  assert.match(lines[0], /passkey=\*\*\*/);
});

test("nCore torrents are cached by id, whatever download key the link has", () => {
  assert.equal(
    getTorrentKey("https://ncore.pro/torrents.php?action=download&id=123&key=aaa"),
    "ncore:123"
  );
  assert.equal(
    getTorrentKey("https://ncore.pro/torrents.php?action=download&id=123&key=bbb"),
    "ncore:123"
  );
  assert.equal(getTorrentKey("https://example.com/a.torrent"), "https://example.com/a.torrent");
  assert.equal(getTorrentKey("not a url"), "not a url");
});
