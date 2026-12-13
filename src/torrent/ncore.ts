import * as cheerio from "cheerio";
import type { TorrentSearchResult } from "./search.js";
import {
  NCORE_TIMEOUT,
  NCORE_URL,
  NcoreSession,
  NcoreSessions,
  ncoreSessions,
} from "./ncore-session.js";
import { getErrorMessage, toSafeError } from "../utils/error.js";
import { getWithRetry, withDeadline } from "../utils/http.js";
import { isImdbId } from "../utils/imdb.js";
import { captureException } from "../utils/sentry.js";

export enum NcoreCategory {
  Film_SD_HU = "xvid_hun",
  Film_SD_EN = "xvid",
  Film_HD_HU = "hd_hun",
  Film_HD_EN = "hd",
  Sorozat_SD_HU = "xvidser_hun",
  Sorozat_SD_EN = "xvidser",
  Sorozat_HD_HU = "hdser_hun",
  Sorozat_HD_EN = "hdser",
}

// nCore lists 25 torrents per page by default; at most this many pages are read.
const PAGE_SIZE = 25;
const MAX_PAGES = 6;

export interface NcoreSearchResult {
  torrents: TorrentSearchResult[];
  /** False when a later page failed, so only the first pages are in `torrents`. */
  complete: boolean;
}

export interface NcorePage {
  /** Pages of a logged in user link the user's profile; the login page doesn't. */
  loggedIn: boolean;
  /** Whether the page has the download key needed for the torrent links. */
  hasDownloadKey: boolean;
  /** Torrent rows on the page, including ones that couldn't be read. */
  rows: number;
  torrents: TorrentSearchResult[];
}

const getTorrentId = (detailsHref: string | undefined) => detailsHref?.match(/[?&]id=(\d+)/)?.[1];

/** Reads a torrents.php page. */
export const parseNcorePage = (html: string): NcorePage => {
  const $ = cheerio.load(html);

  const loggedIn = $('a[href*="profile.php"]').length > 0;

  // The RSS link carries the account's download key (`rss.php?key=...`).
  const rssUrl = $("link[rel=alternate]").attr("href");
  const downloadKey = rssUrl?.split("=")[1];

  const rows = $("div.box_torrent");
  const torrents: TorrentSearchResult[] = [];

  for (const el of rows) {
    if (!downloadKey) break;

    // The title is in div.torrent_txt or div.torrent_txt2, depending on the row.
    const anchor = $(el).find('div[class^="torrent_txt"] > a').first();
    const name = anchor.attr("title");
    const torrentId = $(el).next().next().attr("id") || getTorrentId(anchor.attr("href"));
    if (!name || !torrentId) continue;

    const categoryHref = $(el).find("a > img.categ_link").parent().attr("href");

    torrents.push({
      name,
      tracker: "nCore",
      category: parseCategory(categoryHref?.split("=")[1]),
      size: parseSize($(el).find("div.box_meret2").text()),
      seeds: Number($(el).find("div.box_s2").text()),
      peers: Number($(el).find("div.box_l2").text()),
      torrent: `${NCORE_URL}/torrents.php?action=download&id=${torrentId}&key=${downloadKey}`,
    });
  }

  return { loggedIn, hasDownloadKey: !!downloadKey, rows: rows.length, torrents };
};

const getSearchPath = (searchQuery: string, categories: NcoreCategory[], page: number) => {
  const params = new URLSearchParams({
    oldal: page.toString(),
    tipus: "kivalasztottak_kozott",
    kivalasztott_tipus: categories.join(","),
    mire: searchQuery,
    miben: isImdbId(searchQuery) ? "imdb" : "name",
    miszerint: "ctime",
    hogyan: "DESC",
  });
  return `/torrents.php?${params.toString()}`;
};

/**
 * Searches nCore with the shared session (no results when no nCore account is
 * configured). Throws when the search fails, so a failure is never mistaken for
 * "no results".
 */
export const searchNcore = async (
  searchQuery: string,
  categories: NcoreCategory[],
  sessions: NcoreSessions = ncoreSessions
): Promise<NcoreSearchResult> => {
  let session: Promise<NcoreSession> | undefined = sessions.get();
  if (!session) return { torrents: [], complete: true };

  const fetchPage = async (page: number) => {
    const { client } = await session!;
    const path = getSearchPath(searchQuery, categories, page);
    const response = await getWithRetry(() =>
      withDeadline(NCORE_TIMEOUT, (signal) => client.get(path, { signal }))
    );
    return parseNcorePage(String(response.data));
  };

  const torrents: TorrentSearchResult[] = [];

  for (let page = 1; page <= MAX_PAGES; page++) {
    let result: NcorePage;

    try {
      result = await fetchPage(page);

      if (!result.loggedIn && page === 1) {
        // The shared session has expired: log in again once and repeat the page.
        sessions.invalidate(session);
        session = sessions.get() ?? Promise.reject(new Error("nCore account is not configured"));
        result = await fetchPage(page);

        if (!result.loggedIn) {
          sessions.reject(session);
          throw new Error("not logged in to nCore, even after logging in again");
        }
      }

      if (!result.loggedIn) throw new Error("the nCore session ended during the search");
      if (result.rows && !result.hasDownloadKey) {
        throw new Error("the nCore page has no download key for the torrent links");
      }
    } catch (error) {
      // Without the first page there is nothing to show; later pages are only extra.
      // The error goes to the callers' logs: it must not carry the session cookie.
      if (page === 1) throw toSafeError(error);

      console.warn(`nCore search: page ${page} for ${searchQuery} failed: ${getErrorMessage(error)}`);
      captureException(error, {
        tags: { area: "provider", provider: "ncore" },
        extra: { searchQuery, categories, page },
      });
      return { torrents, complete: false };
    }

    torrents.push(...result.torrents);
    if (result.rows < PAGE_SIZE) break;
  }

  return { torrents, complete: true };
};

const parseCategory = (category: string | undefined) => {
  const categories: Record<NcoreCategory, string> = {
    [NcoreCategory.Film_SD_HU]: "Movies/SD/HU",
    [NcoreCategory.Film_SD_EN]: "Movies/SD/EN",
    [NcoreCategory.Film_HD_HU]: "Movies/HD/HU",
    [NcoreCategory.Film_HD_EN]: "Movies/HD/EN",
    [NcoreCategory.Sorozat_SD_HU]: "TV/SD/HU",
    [NcoreCategory.Sorozat_SD_EN]: "TV/SD/EN",
    [NcoreCategory.Sorozat_HD_HU]: "TV/HD/HU",
    [NcoreCategory.Sorozat_HD_EN]: "TV/HD/EN",
  };

  return categories[category as NcoreCategory];
};

const parseSize = (size: string) => {
  const units: Record<string, number> = {
    TiB: 1024 ** 4,
    GiB: 1024 ** 3,
    MiB: 1024 ** 2,
    KiB: 1024,
    B: 1,
  };

  const [sizeStr, unit] = size.split(" ");
  const sizeNum = Number(sizeStr);

  if (!sizeNum || !units[unit]) return 0;

  return Math.ceil(sizeNum * units[unit]);
};
