// Downloads the benchmark torrent once and reports what it cost (see run.mjs).
import WebTorrent from "webtorrent";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";

// "original": an update pass right after every block, as unpatched WebTorrent does in Node.
// "installed": whatever the installed (patched) WebTorrent does.
const behaviours = {
  original(torrent) {
    torrent._update = function () { this._updateWireWrapper(); };
  },
  installed() {},
};

process.once("message", ({ torrentFile, ports, variant, limit, dir, sourceHash }) => {
  fs.rmSync(dir, { recursive: true, force: true });
  const client = new WebTorrent({ dht: false, tracker: false, lsd: false, utp: false, webSeeds: false, downloadLimit: limit || -1 });
  const torrent = client.add(Buffer.from(torrentFile), { path: dir });

  let passes = 0;
  const pass = torrent._updateWireWrapper;
  torrent._updateWireWrapper = function () { passes += 1; return pass.call(this); };
  behaviours[variant](torrent);

  torrent.once("infoHash", () => ports.forEach((port) => torrent.addPeer(`127.0.0.1:${port}`)));

  let cpuStart, timeStart, histogram;
  torrent.once("download", () => {
    cpuStart = process.cpuUsage();
    timeStart = performance.now();
    histogram = monitorEventLoopDelay({ resolution: 10 });
    histogram.enable();
  });

  torrent.once("done", () => {
    const seconds = (performance.now() - timeStart) / 1000;
    const cpu = process.cpuUsage(cpuStart);
    histogram.disable();
    const delay = (ns) => Math.max(0, Math.round(ns / 1e6 - 10));
    const gb = torrent.length / 1024 ** 3;
    const result = {
      variant,
      limit: limit ? `${limit / 1048576} MB/s` : "unlimited",
      mbPerSec: Math.round(torrent.length / 1048576 / seconds),
      cpuPerGb: +((cpu.user + cpu.system) / 1e6 / gb).toFixed(2),
      loopP50: delay(histogram.percentile(50)),
      loopP99: delay(histogram.percentile(99)),
      loopMax: delay(histogram.max),
      passesPerGb: Math.round(passes / gb),
      peers: torrent.numPeers,
    };
    const name = torrent.name;
    client.destroy(() => {
      const hash = crypto.createHash("sha256");
      fs.createReadStream(path.join(dir, name)).on("data", (d) => hash.update(d)).on("end", () => {
        result.correct = hash.digest("hex") === sourceHash;
        fs.rmSync(dir, { recursive: true, force: true });
        process.send(result, () => process.exit(0));
      });
    });
  });
});
