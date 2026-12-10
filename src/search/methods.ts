import { searchTorrents } from "../torrent/search.js";
import { getTorrentFile, getTorrentInfo, isTorrentInfoCached } from "../torrent/torrent-info.js";
import { getTitles } from "../utils/imdb.js";

/** What the search process does. The main process calls these through ./client.ts. */
export const methods = {
  searchTorrents,
  getTitles,
  getTorrentInfo,
  getTorrentFile,
  countCachedTorrentInfos: async (uris: string[]) => uris.filter(isTorrentInfoCached).length,
};

export type SearchMethods = typeof methods;
export type SearchMethod = keyof SearchMethods;
