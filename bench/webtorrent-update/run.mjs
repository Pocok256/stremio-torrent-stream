// Benchmark of the WebTorrent update patch (patches/webtorrent@2.4.2.patch): downloads a
// torrent from many local seeders with the original and with the installed behaviour, and
// reports speed, CPU time per GB and event loop delay of the downloading process.
//
//   pnpm bench:webtorrent
//   SEEDERS=30 SIZE_MB=1024 REPEATS=2 LIMITS=0,80 pnpm bench:webtorrent
//
// LIMITS are download limits in MB/s, 0 is unlimited. Needs SIZE_MB of free space twice.
import { fork } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const here = path.dirname(new URL(import.meta.url).pathname);
// A directory of its own, so runs at the same time don't delete each other's files.
const work = fs.mkdtempSync(path.join(os.tmpdir(), "stremio-torrent-stream-bench-"));

// The first message (the result) of a child process. Stopping before it, with an exit
// code or a signal, or not starting at all, is an error, so nothing waits forever.
const firstMessage = (child, name) =>
  new Promise((resolve, reject) => {
    child.once("message", resolve);
    child.once("error", reject);
    child.once("exit", (code, signal) =>
      reject(new Error(`${name} stopped (${signal ?? `exit code ${code}`}) before sending its result`))
    );
  });

const SEEDERS = Number(process.env.SEEDERS || 30);
const SIZE_MB = Number(process.env.SIZE_MB || 1024);
const REPEATS = Number(process.env.REPEATS || 2);
const VARIANTS = (process.env.VARIANTS || "original,installed").split(",");
const LIMITS = (process.env.LIMITS || "0,80").split(",").map((mb) => Number(mb) * 1024 * 1024);

const results = [];
const seeders = fork(path.join(here, "seeders.mjs"), [work, String(SEEDERS), String(SIZE_MB)], { serialization: "advanced" });
try {
  const { torrentFile, ports, sourceHash } = await firstMessage(seeders, "seeders");
  console.log(`${ports.length} seeders, ${SIZE_MB} MB, 4 MB pieces, ${REPEATS} runs per case`);

  const leech = (variant, limit, run) => {
    const child = fork(path.join(here, "leecher.mjs"), [], { serialization: "advanced" });
    const finished = firstMessage(child, "leecher");
    child.send({ torrentFile, ports, variant, limit, sourceHash, dir: path.join(work, `leech-${variant}-${limit}-${run}`) });
    return finished;
  };

  for (const limit of LIMITS) {
    for (let run = 0; run < REPEATS; run++) {
      for (const variant of VARIANTS) {
        const result = await leech(variant, limit, run);
        results.push(result);
        console.log(JSON.stringify(result));
      }
    }
  }
} finally {
  // Also when a run fails, so no seeder or file is left behind.
  seeders.kill();
  fs.rmSync(work, { recursive: true, force: true });
}

console.log("\naverages:");
for (const limit of new Set(results.map((r) => r.limit))) {
  for (const variant of VARIANTS) {
    const rs = results.filter((r) => r.limit === limit && r.variant === variant);
    const avg = (key) => +(rs.reduce((sum, r) => sum + r[key], 0) / rs.length).toFixed(2);
    console.log(`${limit.padEnd(10)} ${variant.padEnd(10)} ${avg("mbPerSec")} MB/s | CPU ${avg("cpuPerGb")} s/GB | loop p50 ${avg("loopP50")} ms, p99 ${avg("loopP99")} ms, max ${avg("loopMax")} ms | ${avg("passesPerGb")} update passes/GB | correct: ${rs.every((r) => r.correct)}`);
  }
}
process.exit(0);
