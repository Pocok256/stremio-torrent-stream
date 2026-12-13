// Benchmark of sharing the download limit between torrents (src/torrent/bandwidth.ts):
// downloads two torrents at the same time under one limit, with and without sharing,
// and reports the speed of each, CPU time per GB and event loop delay. Run `pnpm build`
// first.
//
//   pnpm bench:bandwidth
//   SIZE_MB=512 LIMIT=80 REPEATS=2 WARMUP=2 WINDOW=6 pnpm bench:bandwidth
//
// Needs SIZE_MB of free space four times.
import { fork } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const here = path.dirname(new URL(import.meta.url).pathname);
// A directory of its own, so runs at the same time don't delete each other's files.
const work = fs.mkdtempSync(path.join(os.tmpdir(), "stremio-torrent-stream-bench-sharing-"));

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

const SIZE_MB = Number(process.env.SIZE_MB || 512);
const LIMIT = Number(process.env.LIMIT || 80) * 1024 * 1024;
const REPEATS = Number(process.env.REPEATS || 2);
const WINDOW = Number(process.env.WINDOW || 6);
const WARMUP = Number(process.env.WARMUP || 2);

const scenarios = [
  { name: "uneven swarms (A: 20 seeders, B: 2)", aSeeders: 20, bSeeders: 2, bUpload: 0, torrents: ["a", "b"] },
  { name: "slow swarm (B: 2 seeders, 6 MB/s)", aSeeders: 20, bSeeders: 2, bUpload: 6 * 1024 * 1024, torrents: ["a", "b"] },
  { name: "one torrent (A: 20 seeders)", aSeeders: 20, bSeeders: 1, bUpload: 0, torrents: ["a"] },
];

console.log(`${SIZE_MB} MB per torrent, limit ${LIMIT / 1048576} MB/s, ${WINDOW} s measured after ${WARMUP} s, ${REPEATS} runs per case\n`);

// Runs every case of a scenario; the seeders stop also when a run fails.
const runScenario = async (scenario) => {
  const seeders = fork(
    path.join(here, "seeders.mjs"),
    [work, SIZE_MB, scenario.aSeeders, scenario.bSeeders, scenario.bUpload].map(String),
    { serialization: "advanced" }
  );
  try {
    const seeded = await firstMessage(seeders, "seeders");
    const rows = { off: [], on: [] };
    for (let run = 0; run < REPEATS; run++) {
      for (const mode of ["off", "on"]) {
        const child = fork(path.join(here, "leecher.mjs"), [], { serialization: "advanced" });
        const finished = firstMessage(child, "leecher");
        child.send({
            torrents: scenario.torrents.map((id) => seeded[id]),
            sharing: mode === "on",
            limit: LIMIT,
            window: WINDOW,
            warmup: WARMUP,
          dir: path.join(work, `leech-${mode}-${run}`),
        });
        rows[mode].push(await finished);
      }
    }
    return rows;
  } finally {
    seeders.kill();
  }
};

try {
  for (const scenario of scenarios) {
    const rows = await runScenario(scenario);

    console.log(scenario.name);
    for (const mode of ["off", "on"]) {
      const rs = rows[mode];
      const avg = (pick) => +(rs.reduce((sum, r) => sum + pick(r), 0) / rs.length).toFixed(1);
      const speeds = scenario.torrents.map((id, i) => `${id.toUpperCase()} ${avg((r) => r.speeds[i])} MB/s`).join(", ");
      console.log(`  sharing ${mode.padEnd(3)} ${speeds} | total ${avg((r) => r.total)} MB/s | ${avg((r) => r.seconds)} s measured | CPU ${avg((r) => r.cpuPerGb)} s/GB | loop max ${avg((r) => r.loopMax)} ms | correct: ${rs.every((r) => r.correct)}`);
    }
  }
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
process.exit(0);
