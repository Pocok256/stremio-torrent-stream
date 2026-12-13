// Downloads the benchmark torrents at the same time and reports how the limit was shared.
import WebTorrent from "webtorrent";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { createBandwidthSharing } from "../../dist/torrent/bandwidth.js";

const hashFile = (file) =>
  new Promise((resolve) => {
    const hash = crypto.createHash("sha256");
    fs.createReadStream(file).on("data", (d) => hash.update(d)).on("end", () => resolve(hash.digest("hex")));
  });

process.once("message", async ({ torrents, sharing, limit, dir, window, warmup }) => {
  fs.rmSync(dir, { recursive: true, force: true });
  const client = new WebTorrent({ dht: false, tracker: false, lsd: false, utp: false, webSeeds: false, downloadLimit: limit });
  const shared = sharing ? createBandwidthSharing(limit) : undefined;

  const added = torrents.map(({ torrentFile, ports }) => {
    const torrent = client.add(Buffer.from(torrentFile), { path: dir });
    torrent.once("infoHash", () => ports.forEach((port) => torrent.addPeer(`127.0.0.1:${port}`)));
    torrent.once("ready", () => shared?.track(torrent));
    return torrent;
  });

  // Measures up to `window` seconds once every torrent is downloading, after `warmup`
  // seconds (the parts are worked out once a second, the first second nobody is held
  // back). The window ends when the first torrent completes: only the time all of them
  // are downloading counts.
  const firstDone = Promise.race(added.map((torrent) => new Promise((resolve) => torrent.once("done", resolve))));
  await Promise.all(added.map((torrent) => new Promise((resolve) => torrent.once("download", resolve))));
  await new Promise((resolve) => setTimeout(resolve, warmup * 1000));
  if (added.some((torrent) => torrent.done)) {
    throw new Error("a torrent completed during the warmup: use a larger SIZE_MB");
  }
  const histogram = monitorEventLoopDelay({ resolution: 10 });
  histogram.enable();
  const cpuStart = process.cpuUsage();
  const receivedStart = added.map((torrent) => torrent.received);
  const timeStart = performance.now();
  await Promise.race([firstDone, new Promise((resolve) => setTimeout(resolve, window * 1000))]);
  const seconds = (performance.now() - timeStart) / 1000;
  const cpu = process.cpuUsage(cpuStart);
  histogram.disable();
  const got = added.map((torrent, i) => torrent.received - receivedStart[i]);
  const total = got.reduce((sum, bytes) => sum + bytes, 0);

  const result = {
    seconds: +seconds.toFixed(1),
    speeds: got.map((bytes) => Math.round(bytes / 1048576 / seconds)),
    total: Math.round(total / 1048576 / seconds),
    cpuPerGb: +((cpu.user + cpu.system) / 1e6 / (total / 1024 ** 3)).toFixed(2),
    loopMax: Math.max(0, Math.round(histogram.max / 1e6 - 10)),
  };

  // Every download has to complete with the right data.
  await Promise.all(added.map((torrent) => (torrent.done ? null : new Promise((resolve) => torrent.once("done", resolve)))));
  shared?.stop();
  const names = added.map((torrent) => torrent.name);
  client.destroy(async () => {
    const hashes = await Promise.all(names.map((name) => hashFile(path.join(dir, name))));
    result.correct = hashes.every((hash, i) => hash === torrents[i].hash);
    fs.rmSync(dir, { recursive: true, force: true });
    process.send(result, () => process.exit(0));
  });
});
