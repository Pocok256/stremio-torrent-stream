import fs from "fs-extra";
import os from "os";
import path from "path";
import WebTorrent, { Torrent } from "webtorrent";
import { createBandwidthSharing, SharedTorrent } from "./bandwidth.js";
import type { FileInfo, TorrentInfo } from "./torrent-info.js";
import { getTorrentFile, getTorrentInfo } from "../search/client.js";
import { getErrorMessage } from "../utils/error.js";
import { getReadableDuration, getReadableSize } from "../utils/file.js";
import { describeEventLoopDelay, getEventLoopDelay } from "../utils/metrics.js";
import { captureException } from "../utils/sentry.js";
import { redactTorrentUri } from "../utils/stream-ref.js";

interface ActiveFileInfo extends FileInfo {
  progress: number;
  downloaded: number;
}

interface ActiveTorrentInfo extends TorrentInfo {
  progress: number;
  downloaded: number;
  uploaded: number;
  downloadSpeed: number;
  uploadSpeed: number;
  peers: number;
  openStreams: number;
  /** Its part of the download limit (bytes/s) while it shares it with others, or null. */
  downloadShare: number | null;
  files: ActiveFileInfo[];
}

interface FileProgressTracker {
  torrent: Torrent;
  file: Torrent["files"][number];
  onDownload: () => void;
  onDone: () => void;
  nextThreshold: number;
  completed: boolean;
}

// Directory to store downloaded files (default OS temp directory)
const DOWNLOAD_DIR =
  process.env.DOWNLOAD_DIR || path.join(os.tmpdir(), "torrent-stream-server");

// Keep downloaded files after all streams are closed (default false)
const KEEP_DOWNLOADED_FILES = process.env.KEEP_DOWNLOADED_FILES
  ? process.env.KEEP_DOWNLOADED_FILES === "true"
  : false;

if (!KEEP_DOWNLOADED_FILES) fs.emptyDirSync(DOWNLOAD_DIR);

// Maximum number of connections per torrent (default 50)
const MAX_CONNS_PER_TORRENT = Number(process.env.MAX_CONNS_PER_TORRENT) || 50;

// Max download speed (bytes/s) over all torrents (default 20MB/s)
const DOWNLOAD_SPEED_LIMIT =
  Number(process.env.DOWNLOAD_SPEED_LIMIT) || 20 * 1024 * 1024;

// Max upload speed (bytes/s) over all torrents (default 1MB/s)
const UPLOAD_SPEED_LIMIT =
  Number(process.env.UPLOAD_SPEED_LIMIT) || 1 * 1024 * 1024;

// Time (ms) to seed torrents after all streams are closed (default 1 minute)
const SEED_TIME = Number(process.env.SEED_TIME) || 60 * 1000;

// Timeout (ms) when adding torrents if no metadata is received (default 5 seconds)
const TORRENT_TIMEOUT = Number(process.env.TORRENT_TIMEOUT) || 5 * 1000;

// Periodically report torrents that have completed downloading and are seeding.
const SEED_REPORT_INTERVAL = 30 * 60 * 1000;

// Use uTP peer connections in addition to TCP (default true). utp-native opens a
// separate UDP socket for every outgoing uTP connection, so disable it if the
// number of UDP sockets keeps growing with many long-seeding torrents.
const ENABLE_UTP = process.env.ENABLE_UTP !== "false";

// Minimum time (ms) between file progress checks; file.progress iterates every piece.
const PROGRESS_CHECK_INTERVAL = 1000;

// Share the download limit equally between the torrents downloading at the same time
// (default true), so one download can't take the whole limit from another viewer.
const SHARE_DOWNLOAD_LIMIT = process.env.SHARE_DOWNLOAD_LIMIT !== "false";

const streamClient = new WebTorrent({
  // @ts-ignore
  downloadLimit: DOWNLOAD_SPEED_LIMIT,
  uploadLimit: UPLOAD_SPEED_LIMIT,
  maxConns: MAX_CONNS_PER_TORRENT,
  utp: ENABLE_UTP,
});

const bandwidth = SHARE_DOWNLOAD_LIMIT ? createBandwidthSharing(DOWNLOAD_SPEED_LIMIT) : undefined;

// The fields the bandwidth sharing reads and sets exist at runtime (some added by the patch).
const asShared = (torrent: Torrent) => torrent as unknown as SharedTorrent;

const seedStartedAt = new Map<
  string,
  { since: number; uploadedAtStart: number }
>();

const fileProgressTrackers = new Map<string, FileProgressTracker>();

// WebTorrent emits this at runtime; the installed @types/webtorrent version omits it.
// @ts-expect-error - runtime WebTorrent remove event
streamClient.on("remove", (torrent) => {
  seedStartedAt.delete(torrent.infoHash);
  bandwidth?.untrack(asShared(torrent));

  for (const [key, tracker] of fileProgressTrackers) {
    if (tracker.torrent !== torrent) continue;
    torrent.removeListener("download", tracker.onDownload);
    tracker.file.removeListener("done", tracker.onDone);
    fileProgressTrackers.delete(key);
  }
});

streamClient.on("error", (error) => {
  if (typeof error === "string") {
    console.error(`Error: ${error}`);
    captureException(new Error(error), {
      tags: {
        area: "webtorrent",
        client: "stream",
      },
    });
  } else {
    if (error.message.startsWith("Cannot add duplicate torrent")) return;
    console.error(`Error: ${error.message}`);
    captureException(error, {
      tags: {
        area: "webtorrent",
        client: "stream",
      },
    });
  }
});

const destroyTorrent = (torrent: Torrent | undefined) => {
  if (!torrent) return;

  try {
    torrent.destroy();
  } catch (error) {
    console.error(`Error destroying torrent: ${getErrorMessage(error)}`);
    captureException(error, {
      tags: {
        area: "webtorrent",
        operation: "destroy",
      },
    });
  }
};

const launchTime = Date.now();

const reportSeedingTorrents = () => {
  const seedingTorrents = streamClient.torrents.filter(
    (torrent) => seedStartedAt.has(torrent.infoHash) && !openStreams.has(torrent.infoHash)
  );
  const memory = process.memoryUsage();
  console.info(
    `Seeding report: ${seedingTorrents.length} seeding / ` +
      `${streamClient.torrents.length} active torrent(s) | ` +
      `memory RSS ${getReadableSize(memory.rss)}, heap ${getReadableSize(memory.heapUsed)} | ` +
      describeEventLoopDelay()
  );

  for (const torrent of seedingTorrents) {
    const seedInfo = seedStartedAt.get(torrent.infoHash);
    const seededFor = seedInfo ? Date.now() - seedInfo.since : 0;
    const uploaded = Math.max(
      0,
      torrent.uploaded - (seedInfo?.uploadedAtStart ?? torrent.uploaded)
    );

    console.info(
      `Seeding: ${torrent.name || torrent.infoHash} | ` +
        `uploaded ${getReadableSize(uploaded)} | ` +
        `seeding for ${getReadableDuration(seededFor)} | ` +
        `${torrent.numPeers} peer(s)`
    );
  }
};

const seedReportTimer = setInterval(reportSeedingTorrents, SEED_REPORT_INTERVAL);
seedReportTimer.unref();

export const getStats = () => {
  const downloadShares = bandwidth?.caps();

  return {
    uptime: getReadableDuration(Date.now() - launchTime),
    openStreams: [...openStreams.values()].reduce((a, b) => a + b, 0),
    // How late (ms) the shared event loop runs; high values slow down every request.
    eventLoopDelay: getEventLoopDelay(),
    downloadSpeed: streamClient.downloadSpeed,
    uploadSpeed: streamClient.uploadSpeed,
    activeTorrents: streamClient.torrents.map<ActiveTorrentInfo>((torrent) => ({
      name: torrent.name,
      infoHash: torrent.infoHash,
      size: torrent.length,
      progress: torrent.progress,
      downloaded: torrent.downloaded,
      uploaded: torrent.uploaded,
      downloadSpeed: torrent.downloadSpeed,
      uploadSpeed: torrent.uploadSpeed,
      peers: torrent.numPeers,
      openStreams: openStreams.get(torrent.infoHash) || 0,
      downloadShare: downloadShares?.get(torrent.infoHash) ?? null,
      files: torrent.files.map((file) => ({
        name: file.name,
        path: file.path,
        size: file.length,
        progress: file.progress,
        downloaded: file.downloaded,
      })),
    })),
  };
};

const pendingTorrents = new Map<string, Promise<Torrent | undefined>>();

// By info hash: WebTorrent's get() can't find a torrent by its http(s) link.
const getExistingTorrent = async (infoHash: string) => {
  try {
    return (await streamClient.get(infoHash)) || undefined;
  } catch {
    return undefined;
  }
};

const findTorrent = (infoHash: string) =>
  streamClient.torrents.find((torrent) => torrent.infoHash === infoHash);

// A torrent that another request added a moment ago may still be loading.
const whenReady = (torrent: Torrent) =>
  torrent.ready
    ? Promise.resolve(torrent)
    : new Promise<Torrent | undefined>((resolve) => {
        const onReady = () => {
          clearTimeout(timeout);
          resolve(torrent);
        };
        const timeout = setTimeout(() => {
          torrent.removeListener("ready", onReady);
          resolve(undefined);
        }, TORRENT_TIMEOUT);
        torrent.once("ready", onReady);
      });

const addTorrent = (uri: string, torrentFile: Uint8Array, requester: string) =>
  new Promise<Torrent | undefined>((resolve) => {
    let settled = false;
    let timeout: NodeJS.Timeout | undefined;
    let addedTorrent: Torrent | undefined;

    const settle = (value: Torrent | undefined) => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      addedTorrent?.removeListener("error", onError);
      resolve(value);
    };

    const onError = (error: unknown) => {
      if (settled) return;

      const message = getErrorMessage(error);
      // WebTorrent passes the torrent that is already there to the add callback.
      if (message.startsWith("Cannot add duplicate torrent")) return;

      console.error(`Failed to add torrent: ${message}`);
      captureException(error, {
        tags: {
          area: "webtorrent",
          operation: "add",
        },
        extra: {
          uri: redactTorrentUri(uri),
        },
      });
      settle(undefined);
      destroyTorrent(addedTorrent);
    };

    try {
      addedTorrent = streamClient.add(
        Buffer.from(torrentFile.buffer, torrentFile.byteOffset, torrentFile.byteLength),
        {
          path: DOWNLOAD_DIR,
          destroyStoreOnDestroy: !KEEP_DOWNLOADED_FILES,
          // @ts-ignore
          deselect: true,
        },
        (torrent) => {
          if (torrent !== addedTorrent) {
            // A duplicate (another link of the same torrent, added at the same time):
            // WebTorrent passes the torrent that is already there, which may still be
            // loading. Nothing is added here, so only waiting for it is left.
            if (timeout) clearTimeout(timeout);
            void whenReady(torrent).then(settle);
            return;
          }

          console.log(`Added torrent: ${torrent.name || torrent.infoHash} [${requester}]`);
          bandwidth?.track(asShared(torrent));
          settle(torrent);
        }
      );
    } catch (error) {
      console.error(`Failed to add torrent: ${getErrorMessage(error)}`);
      captureException(error, {
        tags: {
          area: "webtorrent",
          operation: "add",
        },
        extra: {
          uri: redactTorrentUri(uri),
        },
      });
      settle(undefined);
      return;
    }

    addedTorrent.once("error", onError);

    timeout = setTimeout(() => {
      settle(undefined);
      destroyTorrent(addedTorrent);
    }, TORRENT_TIMEOUT);

    if (settled) clearTimeout(timeout);
  });

/**
 * The torrent of a link, added to the stream client if needed. Every range request of a
 * player comes here: a torrent that is already added is found by the info hash from the
 * cached metadata, without downloading anything. `requester` says in the logs who
 * started a download, e.g. "token 3f9a1c2b".
 */
export const getOrAddTorrent = async (uri: string, requester = "no token") => {
  const pendingTorrent = pendingTorrents.get(uri);
  if (pendingTorrent) return pendingTorrent;

  const torrentPromise = (async () => {
    // A stream is started on purpose, so a recent failure (e.g. nCore was slow a minute
    // ago) is tried again instead of refusing the stream for minutes.
    const info = await getTorrentInfo(uri, { retryFailed: true });
    if (!info) return undefined;

    const existingTorrent = findTorrent(info.infoHash);
    if (existingTorrent) return whenReady(existingTorrent);

    let torrentFile: Uint8Array;
    try {
      torrentFile = await getTorrentFile(uri);
    } catch (error) {
      console.error(`Failed to add torrent: ${getErrorMessage(error)}`);
      captureException(error, {
        tags: {
          area: "webtorrent",
          operation: "add",
        },
        extra: {
          uri: redactTorrentUri(uri),
        },
      });
      return undefined;
    }

    // Another request may have added it while the file was downloading.
    const addedMeanwhile = findTorrent(info.infoHash);
    if (addedMeanwhile) return whenReady(addedMeanwhile);

    return await addTorrent(uri, torrentFile, requester);
  })();

  pendingTorrents.set(uri, torrentPromise);

  try {
    return await torrentPromise;
  } finally {
    if (pendingTorrents.get(uri) === torrentPromise) {
      pendingTorrents.delete(uri);
    }
  }
};

export const getFile = (torrent: Torrent, path: string) =>
  torrent.files.find((file) => file.path === path);

const timeouts = new Map<string, NodeJS.Timeout>();
const openStreams = new Map<string, number>();

const scheduleTorrentRemoval = (hash: string, fileName: string) => {
  if ((openStreams.get(hash) || 0) > 0 || timeouts.has(hash)) return;

  const timeout = setTimeout(() => {
    timeouts.delete(hash);

    void getExistingTorrent(hash).then((torrent) => {
      if (!torrent || (openStreams.get(hash) || 0) > 0) return;

      try {
        torrent.destroy(undefined, () => {
          console.log(`Removed torrent: ${torrent.name}`);
        });
      } catch (error) {
        console.error(`Error destroying torrent: ${getErrorMessage(error)}`);
        captureException(error, {
          tags: {
            area: "webtorrent",
            operation: "seed-destroy",
          },
          extra: {
            hash,
            fileName,
          },
        });
        destroyTorrent(torrent);
      }
    });
  }, SEED_TIME);

  timeouts.set(hash, timeout);
};

// Called when a request obtains a torrent but fails before opening a stream.
export const streamRequestAborted = (hash: string, fileName: string) => {
  if ((openStreams.get(hash) || 0) > 0) return;

  const timeout = timeouts.get(hash);
  if (timeout) {
    clearTimeout(timeout);
    timeouts.delete(hash);
  }

  void getExistingTorrent(hash).then((torrent) => {
    if (!torrent || (openStreams.get(hash) || 0) > 0) return;

    try {
      torrent.destroy(undefined, () => {
        console.log(`Removed unused torrent after failed stream request: ${fileName}`);
      });
    } catch (error) {
      console.error(`Error removing unused torrent: ${getErrorMessage(error)}`);
      captureException(error, {
        tags: {
          area: "webtorrent",
          operation: "aborted-stream-cleanup",
        },
        extra: { hash, fileName },
      });
      destroyTorrent(torrent);
    }
  });
};

const trackFileProgress = (torrent: Torrent, file: Torrent["files"][number]) => {
  const key = `${torrent.infoHash}:${file.path}`;
  if (fileProgressTrackers.has(key)) return;

  const tracker: FileProgressTracker = {
    torrent,
    file,
    nextThreshold: 10,
    completed: false,
    onDownload: () => {},
    onDone: () => {},
  };

  let lastProgressCheck = 0;

  // "download" fires for every received block, so only sample progress periodically.
  tracker.onDownload = () => {
    const now = Date.now();
    if (now - lastProgressCheck < PROGRESS_CHECK_INTERVAL) return;
    lastProgressCheck = now;

    const progress = Math.floor(file.progress * 100);
    while (progress >= tracker.nextThreshold && tracker.nextThreshold < 100) {
      const remainingBytes = Math.max(0, file.length - file.downloaded);
      const eta =
        torrent.downloadSpeed > 0
          ? getReadableDuration((remainingBytes / torrent.downloadSpeed) * 1000)
          : "unavailable (download speed is currently zero)";

      console.log(
        `File download progress: ${file.name} reached ${tracker.nextThreshold}% ` +
          `(currently ${progress}%, ${getReadableSize(file.downloaded)} / ` +
          `${getReadableSize(file.length)}); ETA ${eta}`
      );
      tracker.nextThreshold += 10;
    }
  };

  tracker.onDone = () => {
    if (tracker.completed) return;
    tracker.completed = true;
    torrent.removeListener("download", tracker.onDownload);
    file.removeListener("done", tracker.onDone);
    console.log(
      `File download complete: ${file.name} reached 100% (${getReadableSize(file.length)})`
    );
  };

  fileProgressTrackers.set(key, tracker);
  torrent.on("download", tracker.onDownload);
  file.once("done", tracker.onDone);

  // The file may already be complete when a later stream opens it.
  if (file.progress >= 1) tracker.onDone();
};

export const streamOpened = (
  torrent: Torrent,
  file: Torrent["files"][number],
  requester = "no token"
) => {
  const hash = torrent.infoHash;
  console.log(`Stream opened: ${file.name} [${requester}]`);

  const count = openStreams.get(hash) || 0;
  openStreams.set(hash, count + 1);
  seedStartedAt.delete(hash);
  trackFileProgress(torrent, file);

  const timeout = timeouts.get(hash);

  if (timeout) {
    clearTimeout(timeout);
    timeouts.delete(hash);
  }
};

export const streamClosed = (torrent: Torrent, fileName: string, requester = "no token") => {
  const hash = torrent.infoHash;
  console.log(`Stream closed: ${fileName} [${requester}]`);

  const count = openStreams.get(hash) || 1;
  openStreams.set(hash, count - 1);

  if (count > 1) return;

  openStreams.delete(hash);
  seedStartedAt.set(hash, {
    since: Date.now(),
    uploadedAtStart: torrent.uploaded,
  });
  console.log(`Seeding retention started: ${torrent.name || hash}`);
  scheduleTorrentRemoval(hash, fileName);
};
