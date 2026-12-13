// Seeds two torrents (A and B) for the bandwidth sharing benchmark (see run.mjs).
import WebTorrent from "webtorrent";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const [dir, sizeArg, aSeedersArg, bSeedersArg, bUploadArg] = process.argv.slice(2);
const size = Number(sizeArg) * 1024 * 1024;
const options = { dht: false, tracker: false, lsd: false, utp: false, webSeeds: false };

const makeFile = (name) => {
  const file = path.join(dir, name);
  if (!fs.existsSync(file) || fs.statSync(file).size !== size) {
    const fd = fs.openSync(file, "w");
    const chunk = Buffer.alloc(16 * 1024 * 1024);
    for (let written = 0; written < size; written += chunk.length) {
      crypto.randomFillSync(chunk);
      fs.writeSync(fd, chunk, 0, Math.min(chunk.length, size - written));
    }
    fs.closeSync(fd);
  }
  return file;
};

const hashFile = (file) =>
  new Promise((resolve) => {
    const hash = crypto.createHash("sha256");
    fs.createReadStream(file).on("data", (d) => hash.update(d)).on("end", () => resolve(hash.digest("hex")));
  });

// `count` clients seed the file; `uploadLimit` (bytes/s) is shared by them.
const seed = (file, count, uploadLimit) =>
  new Promise((resolve) => {
    const clientOptions = uploadLimit ? { ...options, uploadLimit: uploadLimit / count } : options;
    const first = new WebTorrent(clientOptions);
    first.seed(file, { announce: [], pieceLength: 4 * 1024 * 1024 }, (torrent) => {
      const torrentFile = torrent.torrentFile;
      const ports = [first.address().port];
      if (count === 1) return resolve({ torrentFile, ports });
      for (let i = 1; i < count; i++) {
        const client = new WebTorrent(clientOptions);
        client.add(torrentFile, { path: dir, skipVerify: true }, () => {
          ports.push(client.address().port);
          if (ports.length === count) resolve({ torrentFile, ports });
        });
      }
    });
  });

const fileA = makeFile("a.bin");
const fileB = makeFile("b.bin");
const [a, b, hashA, hashB] = await Promise.all([
  seed(fileA, Number(aSeedersArg), 0),
  seed(fileB, Number(bSeedersArg), Number(bUploadArg)),
  hashFile(fileA),
  hashFile(fileB),
]);
process.send({ a: { ...a, hash: hashA }, b: { ...b, hash: hashB } });
