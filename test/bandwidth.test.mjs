import assert from "node:assert/strict";
import test from "node:test";

// Run after `pnpm build`; tests the compiled module.
const { allocateBandwidth, createBandwidthSharing } = await import("../dist/torrent/bandwidth.js");

const MB = 1024 * 1024;
const caps = (map) => Object.fromEntries([...map].map(([id, cap]) => [id, Math.round(cap / MB)]));

test("downloading torrents get equal parts", () => {
  assert.deepEqual(caps(allocateBandwidth(80 * MB, [{ id: "a", used: 50 * MB }, { id: "b", used: 5 * MB }])), {
    a: 40,
    b: 40,
  });
  assert.deepEqual(
    caps(allocateBandwidth(90 * MB, ["a", "b", "c"].map((id) => ({ id, used: MB })))),
    { a: 30, b: 30, c: 30 }
  );
});

test("a torrent its peers hold back leaves the rest to the others", () => {
  // "b" used a quarter of its part: it gets what it used plus room to grow.
  const result = allocateBandwidth(80 * MB, [
    { id: "a", used: 40 * MB, cap: 40 * MB },
    { id: "b", used: 10 * MB, cap: 40 * MB },
  ]);
  assert.equal(result.get("b"), 12.5 * MB);
  assert.equal(result.get("a"), 67.5 * MB);
});

test("a torrent below its part keeps it while the limit is used up", () => {
  // 70 + 10 MB/s: the limit is full, so "b" is held back by "a", not by its peers.
  const result = allocateBandwidth(80 * MB, [
    { id: "a", used: 70 * MB, cap: 40 * MB },
    { id: "b", used: 10 * MB, cap: 40 * MB },
  ]);
  assert.deepEqual(caps(result), { a: 40, b: 40 });
});

test("a torrent close to its part keeps it", () => {
  const result = allocateBandwidth(80 * MB, [
    { id: "a", used: 40 * MB, cap: 40 * MB },
    { id: "b", used: 32 * MB, cap: 40 * MB },
  ]);
  assert.deepEqual(caps(result), { a: 40, b: 40 });
});

test("bandwidth nobody asks for is still handed out", () => {
  const result = allocateBandwidth(80 * MB, [
    { id: "a", used: 5 * MB, cap: 40 * MB },
    { id: "b", used: 5 * MB, cap: 40 * MB },
  ]);
  assert.deepEqual(caps(result), { a: 40, b: 40 });
});

test("the parts never add up to more than the limit", () => {
  for (let round = 0; round < 500; round++) {
    const total = (10 + Math.random() * 100) * MB;
    const torrents = Array.from({ length: 2 + Math.floor(Math.random() * 5) }, (_, i) => {
      const cap = Math.random() < 0.3 ? undefined : Math.random() * total;
      return { id: `t${i}`, used: Math.random() * (cap ?? total), cap };
    });
    const sum = [...allocateBandwidth(total, torrents).values()].reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(sum - total) < 1, `${sum} != ${total}`);
  }
});

test("a torrent its part held back gets room to grow, even below its part", () => {
  // "a" used a quarter of its part but was held back most of the time: it gets 25% more.
  const result = allocateBandwidth(80 * MB, [
    { id: "a", used: 10 * MB, cap: 40 * MB, limited: true },
    { id: "b", used: 10 * MB, cap: 40 * MB },
  ]);
  assert.equal(result.get("a"), 58.75 * MB);
  assert.equal(result.get("b"), 21.25 * MB);
});

// A torrent as the sharing sees it: bytes received so far, the pieces it still wants
// and the update it triggers.
const fakeTorrent = (infoHash, { wanted = 1 } = {}) => ({
  infoHash,
  received: 0,
  _selections: { length: wanted },
  updates: 0,
  _update() {
    this.updates += 1;
  },
});

// Driven by hand with a fake clock: ticks of 100 ms, periods of 1 s.
const sharing = (total) => {
  const clock = { time: 0 };
  const shared = createBandwidthSharing(total, { timers: false, now: () => clock.time });
  const advance = (ms) => {
    clock.time += ms;
  };
  return { shared, advance };
};

const partsInMB = (shared) =>
  Object.fromEntries([...shared.caps()].map(([infoHash, cap]) => [infoHash, cap / MB]));

test("one downloading torrent is not held back", () => {
  const { shared, advance } = sharing(80 * MB);
  const a = fakeTorrent("a");
  const b = fakeTorrent("b");
  shared.track(a);
  shared.track(b);

  a.received += 50 * MB;
  advance(1000);
  shared.reallocate();
  assert.equal(a._downloadAllowed, undefined);
  assert.deepEqual(partsInMB(shared), {});
});

test("a seeding torrent doesn't take a part from the one that downloads", () => {
  const { shared, advance } = sharing(80 * MB);
  const viewer = fakeTorrent("viewer");
  const seeding = fakeTorrent("seeding", { wanted: 0 });
  shared.track(viewer);
  shared.track(seeding);

  // The seeding torrent receives only the requests of its peers (17 bytes each).
  viewer.received += 70 * MB;
  seeding.received += 17;
  advance(1000);
  shared.reallocate();
  assert.equal(viewer._downloadAllowed, undefined);
  assert.equal(seeding._downloadAllowed, undefined);
});

test("two downloading torrents share the limit and stop requesting over their part", () => {
  const { shared, advance } = sharing(80 * MB);
  const a = fakeTorrent("a");
  const b = fakeTorrent("b");
  shared.track(a);
  shared.track(b);

  a.received += 70 * MB;
  b.received += 10 * MB;
  advance(1000);
  shared.reallocate();
  assert.deepEqual(partsInMB(shared), { a: 40, b: 40 });

  // A tick hands out 4 MB (40 MB/s for 100 ms); 5 MB more is over it.
  assert.equal(a._downloadAllowed(), true);
  a.received += 5 * MB;
  assert.equal(a._downloadAllowed(), false);

  // The next tick pays back the extra MB, then requests start again.
  advance(100);
  shared.tick();
  assert.equal(a._downloadAllowed(), true);
  assert.equal(a.updates, 1);
});

test("a late tick hands out the part of the time that really passed", () => {
  const { shared, advance } = sharing(80 * MB);
  const a = fakeTorrent("a");
  const b = fakeTorrent("b");
  shared.track(a);
  shared.track(b);
  a.received += 40 * MB;
  b.received += 40 * MB;
  advance(1000);
  shared.reallocate();

  // Use up the first 4 MB, then the timer runs 200 ms later instead of 100 ms.
  a.received += 4 * MB;
  assert.equal(a._downloadAllowed(), false);
  advance(200);
  shared.tick();
  // 200 ms at 40 MB/s is 8 MB: room for 7.9 MB more, not 3.9.
  a.received += 7.9 * MB;
  assert.equal(a._downloadAllowed(), true);
});

test("a clock going back takes no tokens away", () => {
  const { shared, advance } = sharing(80 * MB);
  const a = fakeTorrent("a");
  const b = fakeTorrent("b");
  shared.track(a);
  shared.track(b);
  a.received += 40 * MB;
  b.received += 40 * MB;
  advance(1000);
  shared.reallocate();

  // 4 MB of tokens; the clock steps back half a second before the tick.
  a.received += 3.9 * MB;
  advance(-500);
  shared.tick();
  assert.equal(a._downloadAllowed(), true);
});

test("a late period measures speed over the time that really passed", () => {
  const { shared, advance } = sharing(80 * MB);
  const a = fakeTorrent("a");
  const b = fakeTorrent("b");
  shared.track(a);
  shared.track(b);
  a.received += 40 * MB;
  b.received += 40 * MB;
  advance(1000);
  shared.reallocate();

  // The next period runs after 2 s: "b" got 25 MB/s, below 70% of its 40 MB/s part
  // while the limit wasn't used up, so its peers are the limit: 31.25 MB/s. "a" (30 MB/s)
  // keeps 40, and the 8.75 MB/s left is shared. Counted as one second, both would look
  // hungry (60 and 50 MB/s) and get 40 each.
  a.received += 60 * MB;
  b.received += 50 * MB;
  advance(2000);
  shared.reallocate();
  assert.deepEqual(partsInMB(shared), { a: 44.375, b: 35.625 });
});

test("a torrent held back while paying back stays limited", () => {
  const { shared, advance } = sharing(90 * MB);
  const [a, b, c] = ["a", "b", "c"].map((id) => fakeTorrent(id));
  [a, b, c].forEach((torrent) => shared.track(torrent));
  a.received += 30 * MB;
  b.received += 30 * MB;
  c.received += 30 * MB;
  advance(1000);
  shared.reallocate();
  assert.deepEqual(partsInMB(shared), { a: 30, b: 30, c: 30 });

  // "a" receives far over its part at once (data it requested earlier) and has to pay
  // back 67 MB at 30 MB/s; the others keep downloading.
  a.received += 70 * MB;
  assert.equal(a._downloadAllowed(), false);
  const period = () => {
    for (let i = 0; i < 10; i++) {
      advance(100);
      shared.tick();
      b.received += 3 * MB;
      c.received += 3 * MB;
    }
    shared.reallocate();
  };
  period();

  // A whole period without any data for "a", still in debt at its end: it received
  // nothing because of its part, so it keeps it.
  period();
  assert.equal(a._downloadAllowed(), false);
  assert.deepEqual(partsInMB(shared), { a: 30, b: 30, c: 30 });
});

// Runs torrents for `seconds` with ticks every `tick` ms and returns what each received
// in the last `last` seconds (MB/s). `receive(torrent, step)` is called before every tick.
const simulate = ({ total, seconds, last, tick = 100, torrents }) => {
  const { shared, advance } = sharing(total);
  const fakes = torrents.map(({ id }) => fakeTorrent(id));
  fakes.forEach((torrent) => shared.track(torrent));
  const steps = (seconds * 1000) / tick;
  const startOfLast = steps - (last * 1000) / tick;
  const before = [];

  let sinceReallocation = 0;
  for (let step = 0; step < steps; step++) {
    if (step === startOfLast) fakes.forEach((torrent, i) => (before[i] = torrent.received));
    torrents.forEach(({ receive }, i) => receive(fakes[i], step));
    advance(tick);
    shared.tick();
    sinceReallocation += tick;
    if (sinceReallocation >= 1000) {
      sinceReallocation = 0;
      shared.reallocate();
    }
  }
  return fakes.map((torrent, i) => (torrent.received - before[i]) / MB / last);
};

// Downloads 1 MB blocks while its part allows, at most `rate` MB/s (its peers' speed).
const greedy = (rate, tick) => (torrent) => {
  for (let got = 0; got < (rate * tick) / 1000; got += 1) {
    if (torrent._downloadAllowed && !torrent._downloadAllowed()) break;
    torrent.received += MB;
  }
};

test("a torrent whose data arrives in bursts doesn't keep bandwidth it can't use", () => {
  // "b" gets 16 MB/s from its peers, in two bursts a second; "a" could take everything.
  const bursts = (torrent, step) => {
    if (step % 5 !== 0) return;
    torrent.received += 8 * MB;
    torrent._downloadAllowed?.();
  };
  const [a, b] = simulate({
    total: 80 * MB,
    seconds: 30,
    last: 10,
    torrents: [
      { id: "a", receive: greedy(80, 100) },
      { id: "b", receive: bursts },
    ],
  });
  assert.equal(Math.round(b), 16);
  assert.ok(a >= 55, `"a" only got ${a.toFixed(1)} MB/s`);
});

test("late timers still hand out the whole limit", () => {
  for (const tick of [100, 200, 400]) {
    const speeds = simulate({
      total: 80 * MB,
      seconds: 20,
      last: 10,
      tick,
      torrents: [
        { id: "a", receive: greedy(80, tick) },
        { id: "b", receive: greedy(80, tick) },
      ],
    });
    const sum = speeds[0] + speeds[1];
    assert.ok(sum >= 76, `${tick} ms ticks: only ${sum.toFixed(1)} of 80 MB/s`);
    assert.ok(Math.abs(speeds[0] - speeds[1]) <= 4, `${tick} ms ticks: ${speeds.map((x) => x.toFixed(1))}`);
  }
});

test("when one torrent stops downloading the other gets everything again", () => {
  const { shared, advance } = sharing(80 * MB);
  const a = fakeTorrent("a");
  const b = fakeTorrent("b");
  shared.track(a);
  shared.track(b);

  a.received += 40 * MB;
  b.received += 40 * MB;
  advance(1000);
  shared.reallocate();
  assert.equal(typeof a._downloadAllowed, "function");

  // "b" has what it wanted (its stream ended or its file is complete).
  b._selections.length = 0;
  a.received += 40 * MB;
  advance(1000);
  shared.reallocate();
  assert.equal(a._downloadAllowed, undefined);
  assert.equal(b._downloadAllowed, undefined);

  shared.untrack(a);
  shared.stop();
});
