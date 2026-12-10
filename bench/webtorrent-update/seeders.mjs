// Seeds the benchmark torrent from many clients in one process (see run.mjs).
import WebTorrent from "webtorrent";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const [dir, countArg, sizeArg] = process.argv.slice(2);
const count = Number(countArg);
const size = Number(sizeArg) * 1024 * 1024;
const file = path.join(dir, "data.bin");

if (!fs.existsSync(file) || fs.statSync(file).size !== size) {
  const fd = fs.openSync(file, "w");
  const chunk = Buffer.alloc(16 * 1024 * 1024);
  for (let written = 0; written < size; written += chunk.length) {
    crypto.randomFillSync(chunk);
    fs.writeSync(fd, chunk, 0, Math.min(chunk.length, size - written));
  }
  fs.closeSync(fd);
}
const sourceHash = await new Promise((resolve) => {
  const hash = crypto.createHash("sha256");
  fs.createReadStream(file).on("data", (d) => hash.update(d)).on("end", () => resolve(hash.digest("hex")));
});

const opts = { dht: false, tracker: false, lsd: false, utp: false, webSeeds: false };
const first = new WebTorrent(opts);
first.seed(file, { announce: [], pieceLength: 4 * 1024 * 1024 }, (torrent) => {
  const torrentFile = torrent.torrentFile;
  const ports = [first.address().port];
  const report = () => process.send({ torrentFile, ports, sourceHash });
  if (count === 1) return report();
  for (let i = 1; i < count; i++) {
    const client = new WebTorrent(opts);
    client.add(torrentFile, { path: dir, skipVerify: true }, () => {
      ports.push(client.address().port);
      if (ports.length === count) report();
    });
  }
});
