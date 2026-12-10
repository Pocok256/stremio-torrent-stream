import { Request } from "express";
import Stremio from "stremio-addon-sdk";
import {
  countCachedTorrentInfos,
  getTitles,
  getTorrentInfo,
  searchTorrents,
} from "../search/client.js";
import type { TorrentCategory, TorrentSearchResult } from "../torrent/search.js";
import type { TorrentInfo } from "../torrent/torrent-info.js";
import { describeToken, getValidToken } from "../utils/access.js";
import { getErrorMessage } from "../utils/error.js";
import { encodeTorrentRef, StreamOwner } from "../utils/stream-ref.js";
import { getReadableSize, isSubtitleFile, isVideoFile } from "../utils/file.js";
import { guessLanguage } from "../utils/language.js";
import { guessQuality } from "../utils/quality.js";
import { captureException } from "../utils/sentry.js";
import { isFileNameMatch, isTorrentNameMatch } from "../utils/shows.js";

interface HandlerArgs {
  type: string;
  id: string;
  config?: {
    nCoreToken: string;
    searchByTitle: string;
    disableHdr: string;
    disableHevc: string;
    disable4k: string;
    disableCam: string;
    disable3d: string;
  };
  req: Request;
}

export const streamHandler = async ({
  type,
  id,
  config = {} as NonNullable<HandlerArgs["config"]>,
  req,
}: HandlerArgs) => {
  const accessToken = getValidToken(config.nCoreToken);
  if (!accessToken) {
    console.warn("Rejected stream list request without a valid access token");
    return { streams: [] };
  }
  // Stream links are bound to the token, so removing the token disables them.
  const owner: StreamOwner = { token: accessToken };
  const started = Date.now();

  const categories: TorrentCategory[] = [];
  if (type === "movie") categories.push("movie");
  if (type === "series") categories.push("show");

  const [imdbId, season, episode] = id.split(":");

  const search = (query: string) =>
    searchTorrents(query, { categories }).catch((error) => {
      console.error(`Search failed for ${query}: ${getErrorMessage(error)}`);
      captureException(error, {
        tags: {
          area: "addon",
          operation: "search",
        },
        extra: {
          imdbId,
          query,
          type,
        },
      });
      return [] as TorrentSearchResult[];
    });

  // The IMDb id search starts right away, the title searches once the titles are known.
  const [idResults, titleResults] = await Promise.all([
    search(imdbId),
    config.searchByTitle === "on"
      ? getTitles(imdbId)
          .catch(() => [] as string[])
          .then((titles) => Promise.all(titles.map(search)))
      : Promise.resolve([] as TorrentSearchResult[][]),
  ]);
  const searchTime = Date.now() - started;

  const torrents = dedupeTorrents([...idResults, ...titleResults.flat()]).filter((torrent) => {
    if (!torrent.seeds) return false;
    if (!isAllowedFormat(config, torrent.name)) return false;
    if (!isAllowedQuality(config, guessQuality(torrent.name).quality))
      return false;

    if (
      season &&
      episode &&
      !isTorrentNameMatch(torrent.name, Number(season), Number(episode))
    )
      return false;

    return true;
  });

  const infoStarted = Date.now();
  const cachedInfos = await countCachedTorrentInfos(torrents.map((torrent) => torrent.torrent));
  const infos = await Promise.all(torrents.map((torrent) => getTorrentInfo(torrent.torrent)));
  const infoTime = Date.now() - infoStarted;
  const failedInfos = infos.filter((info) => !info).length;

  let streams = torrents.flatMap((torrent, index) => {
    const info = infos[index];
    if (!info) return [];

    try {
      return getStreamsFromTorrent(req, torrent, info, owner, season, episode);
    } catch (error) {
      captureException(error, {
        tags: {
          area: "addon",
          operation: "stream-build",
        },
        extra: {
          imdbId,
          torrent: torrent.name,
          season,
          episode,
        },
      });
      return [];
    }
  });

  streams = streams.filter((stream) => {
    if (!isAllowedFormat(config, stream.fileName)) return false;
    if (!isAllowedQuality(config, stream.quality)) return false;
    return true;
  });

  streams.sort((a, b) => b.score - a.score);

  console.log(
    `Stream list ${type} ${id}: ${streams.length} stream(s) from ${torrents.length} torrent(s) | ` +
      `search ${searchTime} ms | info ${infoTime} ms (${cachedInfos} cached, ${failedInfos} failed) | ` +
      `total ${Date.now() - started} ms [${describeToken(accessToken)}]`
  );

  return { streams: streams.map((stream) => stream.stream) };
};

const dedupeTorrents = (torrents: TorrentSearchResult[]) => {
  const map = new Map(
    torrents.map((torrent) => [`${torrent.tracker}:${torrent.name}`, torrent])
  );

  return [...map.values()];
};

export const getStreamsFromTorrent = (
  req: Request,
  torrent: TorrentSearchResult,
  torrentInfo: TorrentInfo,
  owner: StreamOwner,
  season?: string,
  episode?: string
): {
  stream: Stremio.Stream;
  torrentName: string;
  fileName: string;
  quality: string;
  score: number;
}[] => {
  let videos = torrentInfo.files.filter((file) => isVideoFile(file.name));

  if (season && episode) {
    videos = videos.filter((file) =>
      isFileNameMatch(file.name, Number(season), Number(episode))
    );
  }

  const videosSize = videos.reduce((acc, file) => acc + file.size, 0);

  videos = videos.filter(
    (file) => file.size > videosSize / (videos.length + 1)
  );

  const subs = torrentInfo.files.filter((file) => isSubtitleFile(file.name));

  const torrentQuality = guessQuality(torrent.name);
  const language = guessLanguage(torrent.name, torrent.category);

  const streamEndpoint = `${req.protocol}://${req.get("host")}/stream`;

  // The torrent link contains the tracker's download key, so it is encrypted.
  const torrentRef = encodeTorrentRef(torrent.torrent, owner);

  // @ts-ignore
  return videos.map((file) => {
    const fileQuality = guessQuality(file.name);

    const { quality, score } =
      fileQuality.score > torrentQuality.score ? fileQuality : torrentQuality;

    const description = [
      ...(season && episode ? [torrent.name, file.name] : [torrent.name]),
      [
        `💾 ${getReadableSize(file.size)}`,
        `⬆️ ${torrent.seeds}`,
        `⬇️ ${torrent.peers}`,
      ].join(" "),
      [`🔊 ${language}`, `⚙️ ${torrent.tracker}`].join(" "),
    ].join("\n");

    const url = [
      streamEndpoint,
      torrentRef,
      encodeURIComponent(file.path),
    ].join("/");

    const subtitles = subs.map((sub, index) => ({
      id: index.toString(),
      url: [
        streamEndpoint,
        torrentRef,
        encodeURIComponent(sub.path),
      ].join("/"),
      lang: sub.name,
    }));

    return {
      stream: {
        name: quality,
        description,
        url,
        subtitles,
        behaviorHints: {
          bingeGroup: torrent.name,
        },
      },
      torrentName: torrent.name,
      fileName: file.name,
      quality,
      score,
    };
  });
};

const isAllowedQuality = (config: HandlerArgs["config"], quality: string) => {
  if (config?.disable4k === "on" && quality.includes("4K")) return false;

  if (config?.disableCam === "on" && quality.includes("CAM")) return false;

  if (
    config?.disableHdr === "on" &&
    (quality.includes("HDR") || quality.includes("Dolby Vision"))
  )
    return false;

  if (config?.disable3d === "on" && quality.includes("3D")) return false;

  return true;
};

const isAllowedFormat = (config: HandlerArgs["config"], name: string) => {
  if (config?.disableHevc === "on") {
    const str = name.replace(/\W/g, "").toLowerCase();
    if (str.includes("x265") || str.includes("h265") || str.includes("hevc"))
      return false;
  }

  return true;
};
