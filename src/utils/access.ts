import type { NextFunction, Request, Response } from "express";
import { getAdminCredentials, isAdminRequest, sendAdminChallenge } from "./admin-auth.js";
import { isValidNcoreToken, parseNcoreTokens } from "./ncore-auth.js";
import {
  DecodedTorrentRef,
  findOwner,
  isOwnedByAny,
  ownerFingerprint,
  ownerIdFingerprint,
  StreamOwner,
} from "./stream-ref.js";

// The tokens in NCORE_TOKENS (one per user) are the access tokens of the addon. With
// REQUIRE_ACCESS_TOKEN=true every endpoint except the configuration page needs one;
// otherwise the addon stays open as before and a token only unlocks the server's
// tracker accounts.

export const isAccessTokenRequired = () =>
  process.env.REQUIRE_ACCESS_TOKEN?.trim().toLowerCase() === "true";

export const getValidToken = (token: unknown) =>
  typeof token === "string" && token && isValidNcoreToken(token) ? token : undefined;

export interface RequestAccess {
  token?: string;
  admin: boolean;
}

// REST API clients send the token as `Authorization: Bearer <token>` or `?token=<token>`.
const getRequestToken = (req: Request) => {
  const bearer = req.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  if (bearer) return bearer;
  return typeof req.query.token === "string" ? req.query.token : undefined;
};

export const getRequestAccess = (req: Request): RequestAccess => ({
  token: getValidToken(getRequestToken(req)),
  admin: isAdminRequest(req),
});

/** For /stats, /torrent and /torrents: a token or the admin login when tokens are required. */
export const requireApiAccess = (req: Request, res: Response, next: NextFunction) => {
  const access = getRequestAccess(req);
  res.locals.access = access;
  if (!isAccessTokenRequired() || access.token || access.admin) return next();

  if (getAdminCredentials()) return sendAdminChallenge(res);
  res.status(401).send("A valid access token is required");
};

/** The owner stream links are bound to for a REST API request. */
export const getRequestOwner = (access: RequestAccess | undefined): StreamOwner | undefined => {
  if (access?.token) return { token: access.token };
  const admin = access?.admin ? getAdminCredentials() : undefined;
  return admin ? { admin } : undefined;
};

/** Everyone a stream link may currently belong to: the configured tokens and the admin. */
export const getCurrentStreamOwners = (): StreamOwner[] => {
  const owners: StreamOwner[] = parseNcoreTokens(process.env.NCORE_TOKENS).map((token) => ({
    token,
  }));
  const admin = getAdminCredentials();
  if (admin) owners.push({ admin });
  return owners;
};

/**
 * Open mode accepts every link that decodes (raw, e1, e2). When tokens are required only
 * links bound to a token that is still configured (or to the current admin login) work.
 */
export const isStreamRefAllowed = (ref: DecodedTorrentRef) => {
  if (!isAccessTokenRequired()) return true;
  return ref.kind === "e2" && !!ref.ownerId && isOwnedByAny(ref.ownerId, getCurrentStreamOwners());
};

// Who a request or stream link belongs to, for logs. Never the token itself: logs are
// easy to share, and a logged token could be used by anyone who reads it.
export const describeToken = (token: string | undefined) =>
  token ? `token ${ownerFingerprint({ token })}` : "no token";

export const describeAccess = (access: RequestAccess | undefined) => {
  if (access?.token) return describeToken(access.token);
  return access?.admin ? "admin" : "no token";
};

export const describeStreamRef = (ref: DecodedTorrentRef) => {
  if (ref.kind !== "e2" || !ref.ownerId) return "no token";
  const owner = findOwner(ref.ownerId, getCurrentStreamOwners());
  if (!owner) return `removed owner ${ownerIdFingerprint(ref.ownerId)}`;
  return "admin" in owner ? "admin" : `token ${ownerIdFingerprint(ref.ownerId)}`;
};

export const logAccessMode = () => {
  if (!getAdminCredentials()) {
    console.warn("ADMIN_USER or ADMIN_PASSWORD is not set, the configuration page is open to everyone");
  }

  const tokens = parseNcoreTokens(process.env.NCORE_TOKENS);
  if (isAccessTokenRequired()) {
    console.log(`Access tokens are required, ${tokens.length} token(s) configured`);
    if (!tokens.length) {
      console.warn("REQUIRE_ACCESS_TOKEN is true but NCORE_TOKENS is empty, nobody can use the addon from Stremio");
    }
  } else {
    console.log(`Access tokens are optional (REQUIRE_ACCESS_TOKEN is not true), ${tokens.length} token(s) configured`);
  }

  // Maps the ids in the stream logs to the entries of NCORE_TOKENS, in their order.
  tokens.forEach((token, index) => {
    console.log(`Access token ${index + 1}/${tokens.length}: ${ownerFingerprint({ token })}`);
  });
};
