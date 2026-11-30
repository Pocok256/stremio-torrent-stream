import crypto from "crypto";
import type { AdminCredentials } from "./admin-auth.js";

// Stream URLs handed to Stremio carry the torrent link encrypted, so private tracker
// download keys (e.g. nCore's `key=` parameter) never appear in player requests.
//
// Formats, both AES-256-GCM with keys derived from STREAM_URL_SECRET:
// - "e2." + base64url(iv | ciphertext | tag): the plaintext starts with the id of the
//   access token (or admin login) the link was issued for, so removing the token also
//   disables its links. The id is an HMAC, the token itself is not in the link.
// - "e1." + base64url(iv | ciphertext | tag): link without owner (open mode and links
//   issued before tokens were bound). Its keys and layout must not change, links that
//   are already in use depend on them.
// The IV is derived from the plaintext (HMAC), so the same input always gives the same
// URL; that only reveals whether two URLs point to the same torrent for the same owner.

const V1_PREFIX = "e1.";
const V2_PREFIX = "e2.";
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const OWNER_ID_LENGTH = 16;

export type StreamOwner = { token: string } | { admin: AdminCredentials };

export interface DecodedTorrentRef {
  uri: string;
  kind: "raw" | "e1" | "e2";
  ownerId?: Uint8Array;
}

// Plain Uint8Array copies keep the crypto calls compatible with the installed Node typings.
const bytes = (data: ArrayBuffer | ArrayLike<number>) => new Uint8Array(data);
const utf8 = (value: string) => new TextEncoder().encode(value);
const V2_AAD = utf8("e2");

const join = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

const loadSecret = () => {
  const secret = process.env.STREAM_URL_SECRET?.trim();
  if (secret) return secret;
  console.warn(
    "STREAM_URL_SECRET is not set, using a random key: stream URLs from before a restart will stop working"
  );
  return crypto.randomBytes(32).toString("hex");
};

let keys:
  | { v1Enc: Uint8Array; v1Iv: Uint8Array; v2Enc: Uint8Array; v2Iv: Uint8Array; owner: Uint8Array }
  | undefined;

const getKeys = () => {
  if (!keys) {
    const secret = loadSecret();
    const derive = (info: string) => bytes(crypto.hkdfSync("sha256", secret, "", info, 32));
    keys = {
      v1Enc: derive("stream-url-enc"),
      v1Iv: derive("stream-url-iv"),
      v2Enc: derive("stream-url-v2-enc"),
      v2Iv: derive("stream-url-v2-iv"),
      owner: derive("stream-url-owner"),
    };
  }
  return keys;
};

const hmac = (key: Uint8Array, data: Uint8Array | string) =>
  bytes(crypto.createHmac("sha256", key).update(data).digest());

const encrypt = (
  prefix: string,
  key: Uint8Array,
  ivKey: Uint8Array,
  plain: Uint8Array,
  aad?: Uint8Array
) => {
  const iv = hmac(ivKey, plain).subarray(0, IV_LENGTH);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  if (aad) cipher.setAAD(aad);
  const data = join(iv, bytes(cipher.update(plain)), bytes(cipher.final()), bytes(cipher.getAuthTag()));
  return prefix + Buffer.from(data).toString("base64url");
};

const decrypt = (
  encoded: string,
  key: Uint8Array,
  minPlainLength: number,
  aad?: Uint8Array
): Uint8Array | undefined => {
  const data = bytes(Buffer.from(encoded, "base64url"));
  if (data.length < IV_LENGTH + TAG_LENGTH + minPlainLength) return undefined;

  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, data.subarray(0, IV_LENGTH));
    if (aad) decipher.setAAD(aad);
    decipher.setAuthTag(data.subarray(data.length - TAG_LENGTH));
    return join(
      bytes(decipher.update(data.subarray(IV_LENGTH, data.length - TAG_LENGTH))),
      bytes(decipher.final())
    );
  } catch {
    return undefined;
  }
};

const ownerIdFor = (owner: StreamOwner) => {
  const secret =
    "token" in owner
      ? `token\u0000${owner.token}`
      : `admin\u0000${owner.admin.user}\u0000${owner.admin.password}`;
  return hmac(getKeys().owner, secret).subarray(0, OWNER_ID_LENGTH);
};

/** Encrypts a torrent link for a stream URL, bound to `owner` when given. */
export const encodeTorrentRef = (uri: string, owner?: StreamOwner) => {
  const { v1Enc, v1Iv, v2Enc, v2Iv } = getKeys();
  if (!owner) return encrypt(V1_PREFIX, v1Enc, v1Iv, utf8(uri));
  return encrypt(V2_PREFIX, v2Enc, v2Iv, join(ownerIdFor(owner), utf8(uri)), V2_AAD);
};

/**
 * Returns the torrent link of a reference from a stream URL. References without a
 * prefix are raw links from older URLs. Returns undefined for references that were
 * tampered with or encrypted with a different secret.
 */
export const decodeTorrentRef = (ref: string): DecodedTorrentRef | undefined => {
  if (ref.startsWith(V2_PREFIX)) {
    const plain = decrypt(ref.slice(V2_PREFIX.length), getKeys().v2Enc, OWNER_ID_LENGTH + 1, V2_AAD);
    if (!plain) return undefined;
    return {
      kind: "e2",
      ownerId: plain.slice(0, OWNER_ID_LENGTH),
      uri: new TextDecoder().decode(plain.subarray(OWNER_ID_LENGTH)),
    };
  }

  if (ref.startsWith(V1_PREFIX)) {
    const plain = decrypt(ref.slice(V1_PREFIX.length), getKeys().v1Enc, 1);
    return plain ? { kind: "e1", uri: new TextDecoder().decode(plain) } : undefined;
  }

  return { kind: "raw", uri: ref };
};

/** The owner a link owner id belongs to, if any of `owners` (constant time per owner). */
export const findOwner = (ownerId: Uint8Array, owners: StreamOwner[]) => {
  if (ownerId.length !== OWNER_ID_LENGTH) return undefined;
  let found: StreamOwner | undefined;
  for (const owner of owners) {
    if (crypto.timingSafeEqual(ownerIdFor(owner), ownerId)) found ??= owner;
  }
  return found;
};

export const isOwnedByAny = (ownerId: Uint8Array, owners: StreamOwner[]) =>
  !!findOwner(ownerId, owners);

// Short id of a link owner for logs. It is derived from the owner id (an HMAC with the
// server secret), so it can't be used as or turned back into the token, and links
// carry it too: a link still shows whose it was after its token was removed.
const FINGERPRINT_LENGTH = 8;

export const ownerIdFingerprint = (ownerId: Uint8Array) =>
  Buffer.from(ownerId).toString("hex").slice(0, FINGERPRINT_LENGTH);

export const ownerFingerprint = (owner: StreamOwner) => ownerIdFingerprint(ownerIdFor(owner));

// Masks private tracker keys in a torrent link before it is sent to error reporting,
// including keys inside percent-encoded tracker URLs of magnet links.
export const redactTorrentUri = (uri: string) =>
  uri
    .replace(/([?&](?:key|passkey|apikey|token|torrent_pass)=)[^&]*/gi, "$1***")
    .replace(/((?:%3F|%26)(?:key|passkey|apikey|token|torrent_pass)%3D)[^&%]*/gi, "$1***");
