// Shares the download limit between the torrents that are downloading at the same time:
// each gets an equal part, and the part a torrent can't use (its peers are slow) goes to
// the others. One downloading torrent gets everything and isn't held back at all.
//
// The limit itself is enforced by WebTorrent for all torrents together; this only decides
// how it is split. A torrent over its part makes no new block requests for a moment (the
// patched Torrent#_updateWireWrapper asks `_downloadAllowed`), data already requested
// still arrives and is paid back from the next part.

/** What a torrent received in the last period and the part it had (bytes per second). */
export interface BandwidthUsage {
  id: string;
  used: number;
  /** Undefined when the torrent was not held back. */
  cap?: number;
  /** Its part held it back for most of the period: it could have used more. */
  limited?: boolean;
}

// Used at least this much of its part: it was held back by its part and could use more.
const HUNGRY = 0.9;

// Used less than this much while the limit wasn't used up: its peers are the limit, a
// larger part wouldn't help. While the limit is used up, a torrent below its part is held
// back by the others (the data they requested earlier still arriving), so it keeps it.
const PEER_LIMITED = 0.7;
const USED_UP = 0.9;

// A torrent receiving less than this (bytes per second) isn't downloading: protocol
// messages alone (requests, HAVEs) stay far below one 16 KiB block per second.
const MIN_DOWNLOADING = 16 * 1024;

// Room a peer-limited torrent gets above what it used, to grow when its peers get faster.
const GROWTH = 1.25;
const MIN_HEADROOM = 1024 * 1024;

/**
 * Splits `total` (bytes per second) between the downloading torrents. Hungry torrents get
 * equal parts of what the others leave; the parts add up to `total`.
 */
export const allocateBandwidth = (total: number, torrents: BandwidthUsage[]) => {
  const usedUp = torrents.reduce((sum, { used }) => sum + used, 0) >= total * USED_UP;

  const demands = torrents
    .map(({ id, used, cap, limited }) => {
      if (cap === undefined || used >= cap * HUNGRY) return { id, demand: Infinity };
      // Held back by its part although it used less of it (data arriving in bursts, or
      // paying back data that arrived over its part): it keeps its part and gets room to
      // grow, step by step.
      if (limited) return { id, demand: cap * GROWTH };
      if (used < cap * PEER_LIMITED && !usedUp) {
        return { id, demand: Math.max(used * GROWTH, used + MIN_HEADROOM) };
      }
      return { id, demand: cap };
    })
    .sort((a, b) => a.demand - b.demand);

  // Small demands are met first; whatever is left is shared by the rest.
  const caps = new Map<string, number>();
  let remaining = total;
  demands.forEach(({ id, demand }, index) => {
    const cap = Math.min(demand, remaining / (demands.length - index));
    caps.set(id, cap);
    remaining -= cap;
  });

  // Bandwidth nobody asked for is shared too, so every torrent has room to grow into it.
  if (remaining > 0) {
    for (const [id, cap] of caps) caps.set(id, cap + remaining / caps.size);
  }

  return caps;
};

/** The parts of a WebTorrent torrent used here (some of them added by the patch). */
export interface SharedTorrent {
  infoHash: string;
  /** Bytes received from peers so far, including protocol messages. */
  received: number;
  /** Pieces still wanted (streams being read); empty while only seeding. */
  _selections: { length: number };
  _downloadAllowed?: () => boolean;
  _update(): void;
}

interface TorrentState {
  torrent: SharedTorrent;
  cap?: number;
  tokens: number;
  receivedAtTick: number;
  /** When tokens were last handed out (ms), so they follow the time that really passed. */
  creditedAt: number;
  receivedAtPeriod: number;
  /** Requests are being held back right now, since `heldSince`. */
  heldBack: boolean;
  heldSince: number;
  /** How long (ms) requests were held back in the current period. */
  heldTime: number;
}

export interface BandwidthSharingOptions {
  /** How often (ms) parts are handed out as tokens. */
  tick?: number;
  /** How often (ms) the parts are worked out again. */
  period?: number;
  /** False runs no timers: tests call tick() and reallocate() themselves. */
  timers?: boolean;
  /** A clock (ms) that never goes back; tests replace it. */
  now?: () => number;
}

/**
 * Tokens saved while a torrent didn't use them are limited to this much of its part
 * (seconds), so an idle moment isn't a burst later. Tokens that piled up while it was
 * held back are what it waited for, so they aren't limited.
 */
const MAX_SAVED = 0.2;

/**
 * A torrent held back by its part for at least this much of a period could use more. A
 * short hold now and then is only data arriving in bursts, not a lasting need.
 */
const HELD_MOST_OF_THE_TIME = 0.5;

export const createBandwidthSharing = (
  total: number,
  {
    tick = 100,
    period = 1000,
    timers = true,
    now = () => performance.now(),
  }: BandwidthSharingOptions = {}
) => {
  const states = new Map<SharedTorrent, TorrentState>();
  let lastPeriod = now();

  // Only torrents that still want data share the limit. Bytes alone don't tell it: a
  // seeding torrent receives the requests of its peers too.
  const wantsData = (torrent: SharedTorrent) => torrent._selections.length > 0;

  const resume = (state: TorrentState, time: number) => {
    state.heldTime += time - state.heldSince;
    state.heldBack = false;
    state.torrent._update();
  };

  const release = (state: TorrentState) => {
    state.cap = undefined;
    delete state.torrent._downloadAllowed;
    if (state.heldBack) resume(state, now());
  };

  const limit = (state: TorrentState, cap: number) => {
    if (state.cap === undefined) {
      state.tokens = (cap * tick) / 1000;
      state.receivedAtTick = state.torrent.received;
      state.creditedAt = now();
      // Counts what arrived since the last tick, so a torrent stops requesting as soon
      // as it is over its part, not only at the next tick.
      state.torrent._downloadAllowed = () => {
        const allowed = state.tokens - (state.torrent.received - state.receivedAtTick) > 0;
        if (!allowed && !state.heldBack) {
          state.heldBack = true;
          state.heldSince = now();
        }
        return allowed;
      };
    }
    state.cap = cap;
  };

  const onTick = () => {
    const time = now();

    for (const state of states.values()) {
      if (state.cap === undefined) continue;
      // The tokens follow the time that really passed: a busy event loop runs timers late.
      const elapsed = Math.max(time - state.creditedAt, 0);
      state.creditedAt = time;
      const received = state.torrent.received;
      const got = received - state.receivedAtTick;
      state.receivedAtTick = received;
      state.tokens += (state.cap * elapsed) / 1000 - got;
      if (!state.heldBack) state.tokens = Math.min(state.tokens, state.cap * MAX_SAVED);

      // A held back torrent asks for blocks again once it has tokens.
      if (state.heldBack && state.tokens > 0) resume(state, time);
    }
  };

  const onPeriod = () => {
    const time = now();
    const elapsed = Math.max(time - lastPeriod, 1);
    lastPeriod = time;

    const usage: BandwidthUsage[] = [];
    for (const state of states.values()) {
      const received = state.torrent.received;
      const used = ((received - state.receivedAtPeriod) * 1000) / elapsed;
      state.receivedAtPeriod = received;

      // Held back for most of the period, e.g. paying back data that arrived over its
      // part: it received little because of its part, not because it needs little.
      if (state.heldBack) {
        state.heldTime += time - state.heldSince;
        state.heldSince = time;
      }
      const limited = state.heldTime >= elapsed * HELD_MOST_OF_THE_TIME;
      state.heldTime = 0;

      if (wantsData(state.torrent) && (limited || used >= MIN_DOWNLOADING)) {
        usage.push({ id: state.torrent.infoHash, used, cap: state.cap, limited });
      } else {
        release(state);
      }
    }

    // Nothing to share with one (or no) downloading torrent.
    if (usage.length < 2) {
      for (const state of states.values()) release(state);
      return;
    }

    const caps = allocateBandwidth(total, usage);
    for (const state of states.values()) {
      const cap = caps.get(state.torrent.infoHash);
      if (cap !== undefined) limit(state, cap);
    }
  };

  const tickTimer = timers ? setInterval(onTick, tick) : undefined;
  const periodTimer = timers ? setInterval(onPeriod, period) : undefined;
  tickTimer?.unref();
  periodTimer?.unref();

  return {
    tick: onTick,
    reallocate: onPeriod,
    track(torrent: SharedTorrent) {
      if (states.has(torrent)) return;
      states.set(torrent, {
        torrent,
        tokens: 0,
        receivedAtTick: torrent.received,
        creditedAt: now(),
        receivedAtPeriod: torrent.received,
        heldBack: false,
        heldSince: 0,
        heldTime: 0,
      });
    },
    untrack(torrent: SharedTorrent) {
      const state = states.get(torrent);
      if (!state) return;
      release(state);
      states.delete(torrent);
    },
    /** The current part of each held back torrent (bytes per second), for /stats. */
    caps() {
      const caps = new Map<string, number>();
      for (const state of states.values()) {
        if (state.cap !== undefined) caps.set(state.torrent.infoHash, state.cap);
      }
      return caps;
    },
    stop() {
      if (tickTimer) clearInterval(tickTimer);
      if (periodTimer) clearInterval(periodTimer);
      for (const state of states.values()) release(state);
      states.clear();
    },
  };
};

export type BandwidthSharing = ReturnType<typeof createBandwidthSharing>;
