import { JackettApi } from "ts-jackett-api";
import { JackettCategory } from "ts-jackett-api/lib/types/JackettCategory.js";
import { TorrentSearchResult } from "./search.js";
import { captureException } from "../utils/sentry.js";

const JACKETT_URL = process.env.JACKETT_URL;
const JACKETT_KEY = process.env.JACKETT_KEY;

export const searchJackett = async (
  searchQuery: string,
  categories: JackettCategory[],
  jackettUrl?: string,
  jackettKey?: string,
  allowServerAccount = false
): Promise<TorrentSearchResult[]> => {
  // The request's own Jackett comes first. The server's (JACKETT_URL / JACKETT_KEY) needs
  // a valid access token and is never mixed with request values: that could send the
  // server's API key to a URL chosen by the client.
  const [url, key] =
    jackettUrl && jackettKey
      ? [jackettUrl, jackettKey]
      : allowServerAccount && JACKETT_URL && JACKETT_KEY
        ? [JACKETT_URL, JACKETT_KEY]
        : [undefined, undefined];

  try {
    if (!url || !key) return [];

    const client = new JackettApi(url, key);

    const res = await client.search({
      query: searchQuery,
      category: categories,
    });

    return res.Results.map((result) => ({
      name: result.Title,
      tracker: result.Tracker,
      category: result.CategoryDesc || undefined,
      size: result.Size,
      seeds: result.Seeders,
      peers: result.Peers,
      torrent: result.Link || undefined,
      magnet: result.MagnetUri || undefined,
    }));
  } catch (error) {
    captureException(error, {
      tags: {
        area: "provider",
        provider: "jackett",
      },
      extra: {
        searchQuery,
        categories,
        url,
      },
    });
    return [];
  }
};
