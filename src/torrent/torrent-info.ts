import axios from "axios";
import https from "https";
import parseTorrent from "parse-torrent";
import { createCache } from "../utils/cache.js";
import { getErrorMessage } from "../utils/error.js";
import { getWithRetry, IDLE_SOCKET_TIMEOUT, withDeadline } from "../utils/http.js";
import { createLimiter } from "../utils/limit.js";
import { captureException } from "../utils/sentry.js";
import { redactTorrentUri } from "../utils/stream-ref.js";

export interface FileInfo {
  name: string;
  path: string;
  size: number;
  url?: string;
}

export interface TorrentInfo {
  name: string;
  infoHash: string;
  size: number;
  files: FileInfo[];
}

// The metadata of a torrent (name, files) is read from its .torrent file, without
// joining the swarm.

// Time (ms) downloading a .torrent file may take in all (default 10 seconds). It starts
// when the download gets its turn, so waiting in the queue doesn't count.
const TORRENT_FILE_TIMEOUT = Number(process.env.TORRENT_FILE_TIMEOUT) || 10 * 1000;

// .torrent files downloaded at the same time, over all requests
const TORRENT_FILE_CONCURRENCY = 12;

const MAX_TORRENT_FILE_SIZE = 10 * 1024 * 1024;

// A torrent whose info couldn't be read is tried again after this time (ms).
const FAILED_INFO_CACHE_TIME = 2 * 60 * 1000;

// Downloaded .torrent files are kept for this long (ms), so a stream that starts after
// listing doesn't download the file again. They contain the tracker key: memory only.
const TORRENT_FILE_CACHE_TIME = 60 * 60 * 1000;

const client = axios.create({
  responseType: "arraybuffer",
  maxContentLength: MAX_TORRENT_FILE_SIZE,
  httpsAgent: new https.Agent({
    keepAlive: true,
    maxSockets: TORRENT_FILE_CONCURRENCY,
    timeout: IDLE_SOCKET_TIMEOUT,
  }),
});

const limit = createLimiter(TORRENT_FILE_CONCURRENCY);

interface TorrentData {
  file: Uint8Array;
  info: TorrentInfo;
}

// Torrent metadata never changes, so it is kept until the cache is full.
const infoCache = createCache<TorrentInfo | null>(5000, Infinity);
const fileCache = createCache<TorrentData>(100, TORRENT_FILE_CACHE_TIME);

/**
 * Cache key of a torrent's metadata. nCore torrents are keyed by their id: the same
 * torrent has the same metadata whatever download key its link has.
 */
export const getTorrentKey = (uri: string) => {
  try {
    const url = new URL(uri);
    const id = url.searchParams.get("id");
    if (url.hostname.endsWith("ncore.pro") && id) return `ncore:${id}`;
  } catch {
    // not a URL: the link itself is the key
  }
  return uri;
};

export const parseTorrentInfo = async (torrentFile: Uint8Array): Promise<TorrentInfo> => {
  const parsed = await parseTorrent(torrentFile);
  if (!parsed?.infoHash || !parsed.files) throw new Error("Invalid torrent file");

  return {
    name: parsed.name || parsed.infoHash,
    infoHash: parsed.infoHash,
    size: parsed.length ?? 0,
    // The paths are the ones WebTorrent uses for the files of the same .torrent file.
    files: parsed.files.map((file) => ({ name: file.name, path: file.path, size: file.length })),
  };
};

const downloadTorrentFile = (uri: string) =>
  limit(async () => {
    const response = await getWithRetry(() =>
      withDeadline(TORRENT_FILE_TIMEOUT, (signal) => client.get<ArrayBuffer>(uri, { signal }))
    );
    return new Uint8Array(response.data);
  });

// Downloads and reads a .torrent file. Only a file that reads as a torrent is kept: an
// error page the tracker sends with status 200 must not stand in for the file.
const loadTorrent = (uri: string) =>
  fileCache.getOrLoad(uri, async () => {
    const file = await downloadTorrentFile(uri);
    return { file, info: await parseTorrentInfo(file) };
  });

/** The .torrent file of a link: downloaded, or the copy from the last hour. */
export const getTorrentFile = async (uri: string) => (await loadTorrent(uri)).file;

export const isTorrentInfoCached = (uri: string) => infoCache.has(getTorrentKey(uri));

export interface TorrentInfoOptions {
  /**
   * Try again even if reading the torrent failed in the last few minutes. For starting a
   * stream: that is one request the user asked for, unlike the many of a stream list.
   */
  retryFailed?: boolean;
}

/** Name, info hash and files of a torrent, or undefined if they can't be read. */
export const getTorrentInfo = async (
  uri: string,
  { retryFailed = false }: TorrentInfoOptions = {}
): Promise<TorrentInfo | undefined> => {
  const key = getTorrentKey(uri);
  // For the log: links of other trackers (in older stream links) may carry a private key.
  const label = key === uri ? redactTorrentUri(uri) : key;

  // A remembered failure is null; a new result replaces it, for the stream lists too.
  if (retryFailed && infoCache.get(key) === null) infoCache.delete(key);

  const info = await infoCache.getOrLoad(
    key,
    async () => {
      try {
        const { info } = await loadTorrent(uri);
        console.log(`Fetched info: ${info.name}`);
        return info;
      } catch (error) {
        console.error(`Failed to fetch torrent info (${label}): ${getErrorMessage(error)}`);
        captureException(error, {
          tags: {
            area: "torrent-info",
            operation: "fetch",
          },
          extra: {
            uri: redactTorrentUri(uri),
          },
        });
        return null;
      }
    },
    (info) => (info ? Infinity : FAILED_INFO_CACHE_TIME)
  );

  return info ?? undefined;
};
