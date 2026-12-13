import type { TorrentCategory, TorrentSearchOptions, TorrentSearchResult } from "./search.js";
import { encodeTorrentRef, StreamOwner } from "../utils/stream-ref.js";

// Search helpers of the REST API. They run in the main process; the search itself runs
// in the search process (see search/client.ts).

const isCategory = (value: unknown): value is TorrentCategory =>
  value === "movie" || value === "show";

/** Search options from an untrusted request body: only known categories are kept. */
export const parseSearchOptions = (body: unknown): TorrentSearchOptions => {
  const categories = (body as TorrentSearchOptions | undefined)?.categories;
  return Array.isArray(categories) ? { categories: categories.filter(isCategory) } : {};
};

/**
 * A search result for the REST API. The download link contains the server account's
 * download key, so it is replaced by a reference bound to the requester; /torrent/:ref
 * gives the files and stream links for it.
 */
export const toApiSearchResult = (
  { torrent, ...result }: TorrentSearchResult,
  owner: StreamOwner
) => ({
  ...result,
  ref: encodeTorrentRef(torrent, owner),
});
