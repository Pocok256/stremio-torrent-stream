import crypto from "crypto";

// Access tokens (NCORE_TOKENS): one per user. A request with a valid token may use the
// addon and the server's nCore account (NCORE_USER / NCORE_PASSWORD).

// Accepts a JSON array (["a","b"]) or a comma separated list (a,b).
export const parseNcoreTokens = (value: string | undefined): string[] => {
  const trimmed = value?.trim();
  if (!trimmed) return [];

  let tokens: unknown;
  if (trimmed.startsWith("[")) {
    try {
      tokens = JSON.parse(trimmed);
    } catch {
      console.error("NCORE_TOKENS is not a valid JSON array, nCore tokens are disabled");
      return [];
    }
    if (!Array.isArray(tokens)) return [];
  } else {
    tokens = trimmed.split(",");
  }

  return (tokens as unknown[])
    .filter((token): token is string => typeof token === "string")
    .map((token) => token.trim())
    .filter(Boolean);
};

const sha256 = (value: string) =>
  new Uint8Array(crypto.createHash("sha256").update(value).digest());

// Compares hashes in constant time so the response time does not leak the token.
export const isValidNcoreToken = (token: string) => {
  const hash = sha256(token);
  let valid = false;
  for (const allowed of parseNcoreTokens(process.env.NCORE_TOKENS)) {
    if (crypto.timingSafeEqual(sha256(allowed), hash)) valid = true;
  }
  return valid;
};
