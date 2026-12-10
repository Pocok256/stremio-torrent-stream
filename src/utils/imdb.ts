import axios from "axios";
import { createCache } from "./cache.js";
import { withDeadline } from "./http.js";
import { captureException } from "./sentry.js";

// Time (ms) an IMDb request may take in all
const IMDB_TIMEOUT = 10 * 1000;

// Titles don't change. A lookup where a request failed (or no title was found) may miss
// a title, so it is tried again after a while (ms).
const TITLE_CACHE_TIME = 7 * 24 * 60 * 60 * 1000;
const FAILED_TITLE_CACHE_TIME = 10 * 60 * 1000;

// The page's default language (the original or local title) and English.
const LANGUAGES = [undefined, "en"];

export type FetchTitle = (imdbId: string, language?: string) => Promise<string | undefined>;

/** The title on the IMDb page, or undefined if it has none. Throws if IMDb can't be reached. */
const fetchTitle: FetchTitle = async (imdbId, language) => {
  const response = await withDeadline(IMDB_TIMEOUT, (signal) =>
    axios.get(`https://www.imdb.com/title/${imdbId}`, {
      signal,
      headers: {
        "Accept-Language": language,
        "Accept-Encoding": "gzip,deflate,compress",
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/58.0.3029.110 Safari/537.3",
      },
    })
  );
  const data = response.data;

  const title = String(data).match(/<title>(.*?)<\/title>/)?.[1];
  return title?.split(" (")[0] || undefined;
};

interface TitleLookup {
  titles: string[];
  /** False when a request failed, so a title may be missing. */
  complete: boolean;
}

/** Title lookups with a cache. The parameters let tests replace IMDb and the retry time. */
export const createTitleLookup = (
  fetch: FetchTitle,
  failedCacheTime = FAILED_TITLE_CACHE_TIME
) => {
  const cache = createCache<TitleLookup>(2000, TITLE_CACHE_TIME);

  const lookUp = async (imdbId: string): Promise<TitleLookup> => {
    const results = await Promise.allSettled(
      LANGUAGES.map((language) => fetch(imdbId, language))
    );

    const titles = new Set<string>();
    let complete = true;

    results.forEach((result, index) => {
      if (result.status === "fulfilled") {
        if (result.value) titles.add(result.value);
        return;
      }

      complete = false;
      captureException(result.reason, {
        tags: {
          area: "imdb",
          operation: "get-title",
        },
        extra: {
          imdbId,
          language: LANGUAGES[index],
        },
      });
    });

    return { titles: [...titles], complete };
  };

  return async (imdbId: string) =>
    (
      await cache.getOrLoad(
        imdbId,
        () => lookUp(imdbId),
        (lookup) =>
          lookup.complete && lookup.titles.length ? TITLE_CACHE_TIME : failedCacheTime
      )
    ).titles;
};

/** The original and the English title of a movie or show; cached. */
export const getTitles = createTitleLookup(fetchTitle);

export const isImdbId = (str: string) =>
  /ev\d{7}\/\d{4}(-\d)?|(ch|co|ev|nm|tt)\d{7}/.test(str);
