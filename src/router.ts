import { NextFunction, Request, Response, Router } from "express";
import { getTorrentInfo, searchTorrents } from "./search/client.js";
import { parseSearchOptions, toApiSearchResult } from "./torrent/search-api.js";
import {
  getFile,
  getOrAddTorrent,
  getStats,
  streamClosed,
  streamOpened,
  streamRequestAborted,
} from "./torrent/webtorrent.js";
import { getStreamingMimeType } from "./utils/file.js";
import {
  describeStreamRef,
  getRequestOwner,
  isStreamRefAllowed,
  RequestAccess,
  requireApiAccess,
} from "./utils/access.js";
import { decodeTorrentRef, encodeTorrentRef } from "./utils/stream-ref.js";
import { captureException } from "./utils/sentry.js";

export const router = Router();

type AsyncRouteHandler = (
  req: Request,
  res: Response,
  next: NextFunction
) => Promise<unknown>;

const asyncRoute = (handler: AsyncRouteHandler) =>
  (req: Request, res: Response, next: NextFunction) => {
    void Promise.resolve(handler(req, res, next)).catch(next);
  };

// The token or admin login of a REST API request; requireApiAccess makes sure there is one.
const getOwner = (res: Response) =>
  getRequestOwner(res.locals.access as RequestAccess | undefined);

router.get("/stats", requireApiAccess, (req, res) => {
  const stats = getStats();
  res.json(stats);
});

// The results carry a reference (for /torrent/:ref) instead of the download link, which
// contains the server account's download key.
const sendSearchResults = async (res: Response, query: string, body?: unknown) => {
  const owner = getOwner(res);
  if (!owner) return res.status(401).send("A valid access token is required");

  const torrents = await searchTorrents(query, parseSearchOptions(body));
  res.json(torrents.map((torrent) => toApiSearchResult(torrent, owner)));
};

router.get("/torrents/:query", requireApiAccess, asyncRoute(async (req, res) => {
  await sendSearchResults(res, req.params.query);
}));

router.post("/torrents/:query", requireApiAccess, asyncRoute(async (req, res) => {
  await sendSearchResults(res, req.params.query, req.body);
}));

router.get("/torrent/:torrentRef", requireApiAccess, asyncRoute(async (req, res) => {
  const owner = getOwner(res);
  if (!owner) return res.status(401).send("A valid access token is required");

  const ref = decodeTorrentRef(req.params.torrentRef);
  if (!ref || !isStreamRefAllowed(ref)) return res.status(400).send("Invalid torrent reference");

  const torrent = await getTorrentInfo(ref.uri);
  if (!torrent) return res.status(500).send("Failed to get torrent");

  // Links are bound to the token or admin login of this request.
  const streamRef = encodeTorrentRef(ref.uri, owner);

  // The info is shared through the cache, so the links go into a copy.
  res.json({
    ...torrent,
    files: torrent.files.map((file) => ({
      ...file,
      url: [
        `${req.protocol}://${req.get("host")}`,
        "stream",
        streamRef,
        encodeURIComponent(file.path),
      ].join("/"),
    })),
  });
}));

router.get("/stream/:torrentRef/:filePath", asyncRoute(async (req, res) => {
  const { torrentRef, filePath } = req.params;
  // Stream URLs carry the torrent link encrypted and bound to a token (or the admin login).
  const ref = decodeTorrentRef(torrentRef);
  if (!ref) return res.status(404).send("Unknown torrent reference");
  // Who the link belongs to, for the logs (a token id, never the token itself).
  const requester = describeStreamRef(ref);
  if (!isStreamRefAllowed(ref)) {
    console.warn(`Rejected stream link [${requester}]: access token missing or revoked`);
    return res.status(403).send("Access token missing or revoked");
  }
  const torrentUri = ref.uri;

  const torrent = await getOrAddTorrent(torrentUri, requester);
  if (!torrent) return res.status(500).send("Failed to add torrent");

  const file = getFile(torrent, filePath);
  if (!file) {
    streamRequestAborted(torrent.infoHash, filePath);
    return res.status(404).send("File not found");
  }

  const { range } = req.headers;
  const positions = (range || "").replace(/bytes=/, "").split("-");
  const start = positions[0] ? Number(positions[0]) : 0;
  const end = positions[1] ? Number(positions[1]) : file.length - 1;

  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) {
    streamRequestAborted(torrent.infoHash, file.name);
    return res.status(416).end();
  }

  if (start >= file.length || end >= file.length) {
    streamRequestAborted(torrent.infoHash, file.name);
    res.writeHead(416, {
      "Content-Range": `bytes */${file.length}`,
    });
    return res.end();
  }

  const videoStream = file.createReadStream({ start, end }) as NodeJS.ReadableStream & {
    destroy?: () => void;
  };

  const headers = {
    "Content-Range": `bytes ${start}-${end}/${file.length}`,
    "Accept-Ranges": "bytes",
    "Content-Length": end - start + 1,
    "Content-Type": getStreamingMimeType(file.name),
  };

  let streamOpenedOnce = false;
  let streamClosedOnce = false;
  let streamFailed = false;
  let noDataTimeout: NodeJS.Timeout | undefined;
  let noReadTimeout: NodeJS.Timeout | undefined;

  const cleanupTimeouts = () => {
    if (noDataTimeout) clearTimeout(noDataTimeout);
    if (noReadTimeout) clearTimeout(noReadTimeout);
  };

  const closeStream = () => {
    if (streamClosedOnce) return;
    streamClosedOnce = true;
    cleanupTimeouts();
    videoStream.destroy?.();

    if (streamOpenedOnce) {
      streamClosed(torrent, file.name, requester);
    }
  };

  const failStream = () => {
    if (streamFailed) return;
    streamFailed = true;
    cleanupTimeouts();
    videoStream.destroy?.();

    if (!res.headersSent) {
      return res.status(500).end();
    }

    res.destroy();
  };

  const refreshReadTimeout = () => {
    if (noDataTimeout) {
      clearTimeout(noDataTimeout);
      noDataTimeout = undefined;
    }

    noReadTimeout?.refresh();
  };

  noDataTimeout = setTimeout(() => {
    failStream();
  }, 10000);

  noReadTimeout = setTimeout(() => {
    failStream();
  }, 60000);

  videoStream.on("data", refreshReadTimeout);
  videoStream.on("readable", refreshReadTimeout);
  videoStream.once("error", (error) => {
    captureException(error, {
      tags: {
        area: "stream",
        operation: "read",
      },
      extra: {
        torrentRef,
        filePath,
        start,
        end,
      },
    });
    failStream();
  });

  res.once("close", closeStream);
  res.once("finish", closeStream);

  streamOpened(torrent, file, requester);
  streamOpenedOnce = true;

  res.writeHead(206, headers);
  videoStream.pipe(res);
}));
