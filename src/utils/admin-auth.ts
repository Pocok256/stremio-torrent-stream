import crypto from "crypto";
import type { NextFunction, Request, Response } from "express";

const REALM = "Stremio Torrent Stream";

export interface AdminCredentials {
  user: string;
  password: string;
}

// The admin login protects the configuration page; both values must be set.
export const getAdminCredentials = (): AdminCredentials | undefined => {
  const user = process.env.ADMIN_USER;
  const password = process.env.ADMIN_PASSWORD;
  return user && password ? { user, password } : undefined;
};

export const parseBasicAuth = (header: string | undefined) => {
  const match = header?.match(/^Basic\s+([A-Za-z0-9+/=]+)\s*$/i);
  if (!match) return undefined;

  const decoded = Buffer.from(match[1], "base64").toString("utf8");
  const separator = decoded.indexOf(":");
  if (separator < 0) return undefined;

  return { user: decoded.slice(0, separator), password: decoded.slice(separator + 1) };
};

const sha256 = (value: string) =>
  new Uint8Array(crypto.createHash("sha256").update(value).digest());

// Compares hashes in constant time so the response time does not leak the credentials.
const safeEqual = (a: string, b: string) => crypto.timingSafeEqual(sha256(a), sha256(b));

export const isAdminRequest = (req: Request) => {
  const admin = getAdminCredentials();
  const given = parseBasicAuth(req.get("authorization"));
  if (!admin || !given) return false;

  const userMatches = safeEqual(given.user, admin.user);
  const passwordMatches = safeEqual(given.password, admin.password);
  return userMatches && passwordMatches;
};

// Makes the browser show its login dialog.
export const sendAdminChallenge = (res: Response) => {
  res.setHeader("WWW-Authenticate", `Basic realm="${REALM}", charset="UTF-8"`);
  res.status(401).send("Authentication required");
};

// Lets the request through when no admin login is configured (open, as before).
export const requireAdmin = (req: Request, res: Response, next: NextFunction) => {
  if (!getAdminCredentials() || isAdminRequest(req)) return next();
  sendAdminChallenge(res);
};
