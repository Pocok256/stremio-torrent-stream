import { NcoreCategory, NcoreSearchResult, searchNcore } from "./ncore.js";
import { createCache } from "../utils/cache.js";

export type TorrentCategory = "movie" | "show";

export interface TorrentSearchOptions {
  categories?: TorrentCategory[];
}

export interface TorrentSearchResult {
  name: string;
  tracker: string;
  category?: string;
  size?: number;
  seeds?: number;
  peers?: number;
  /** Download link of the .torrent file. It contains the account's download key. */
  torrent: string;
}

const CATEGORIES: Record<TorrentCategory, NcoreCategory[]> = {
  movie: [
    NcoreCategory.Film_HD_HU,
    NcoreCategory.Film_HD_EN,
    NcoreCategory.Film_SD_HU,
    NcoreCategory.Film_SD_EN,
  ],
  show: [
    NcoreCategory.Sorozat_HD_HU,
    NcoreCategory.Sorozat_HD_EN,
    NcoreCategory.Sorozat_SD_HU,
    NcoreCategory.Sorozat_SD_EN,
  ],
};

// Search results are reused for this long (ms): new uploads and seed counts show up
// with at most this delay.
const SEARCH_CACHE_TIME = 10 * 60 * 1000;

// Results of a search where a later page failed are kept for a shorter time (ms).
const PARTIAL_SEARCH_CACHE_TIME = 60 * 1000;

const searchCache = createCache<NcoreSearchResult>(500, SEARCH_CACHE_TIME);

export const getNcoreCategories = (categories?: TorrentCategory[]) => {
  const wanted: TorrentCategory[] = categories?.length ? categories : ["movie", "show"];
  return (["movie", "show"] as const).flatMap((category) =>
    wanted.includes(category) ? CATEGORIES[category] : []
  );
};

/**
 * Searches nCore (all categories when none are given). Results are reused for a few
 * minutes, for every user, since everyone searches with the same account. Throws when
 * the search fails.
 */
export const searchTorrents = async (query: string, options?: TorrentSearchOptions) => {
  const categories = getNcoreCategories(options?.categories);
  const key = `${query}\u0000${categories.join(",")}`;

  const cached = searchCache.get(key);
  if (cached) {
    console.log(`Search: ${cached.torrents.length} result(s) for ${query} (cached)`);
    return cached.torrents;
  }

  const started = Date.now();
  const result = await searchCache.getOrLoad(
    key,
    () => searchNcore(query, categories),
    (result) => (result.complete ? SEARCH_CACHE_TIME : PARTIAL_SEARCH_CACHE_TIME)
  );
  console.log(
    `Search: ${result.torrents.length} result(s) for ${query} in ${Date.now() - started} ms`
  );
  return result.torrents;
};
