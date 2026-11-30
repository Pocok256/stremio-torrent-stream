import crypto from "crypto";

export interface NcoreCredentials {
  user: string;
  password: string;
}

export interface NcoreAuthInput {
  user?: string;
  password?: string;
  token?: string;
}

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

/**
 * Picks the nCore account to log in with:
 * - a valid token uses the server's NCORE_USER / NCORE_PASSWORD,
 * - otherwise the username and password sent in the addon config (legacy setups),
 * - otherwise nCore search is skipped.
 * The server's own account is never used without a valid token.
 */
export const resolveNcoreCredentials = ({
  user,
  password,
  token,
}: NcoreAuthInput): NcoreCredentials | undefined => {
  if (token) {
    if (isValidNcoreToken(token)) {
      const envUser = process.env.NCORE_USER;
      const envPassword = process.env.NCORE_PASSWORD;
      if (envUser && envPassword) return { user: envUser, password: envPassword };
      console.warn("Valid nCore token received, but NCORE_USER or NCORE_PASSWORD is not set");
    } else {
      console.warn("Rejected invalid nCore token");
    }
  }

  if (user && password) return { user, password };

  return undefined;
};
