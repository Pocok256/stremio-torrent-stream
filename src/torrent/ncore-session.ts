import axios, { AxiosInstance } from "axios";
import * as cheerio from "cheerio";
import { FormData } from "formdata-node";
import { HttpsCookieAgent } from "http-cookie-agent/http";
import { CookieJar } from "tough-cookie";
import { getErrorMessage, toSafeError } from "../utils/error.js";
import { IDLE_SOCKET_TIMEOUT, withDeadline } from "../utils/http.js";

// Every user with a token searches with the server's nCore account (NCORE_USER /
// NCORE_PASSWORD), so all requests share one logged in session instead of logging in
// for each search.

export const NCORE_URL = "https://ncore.pro";

// Time (ms) a request to nCore may take in all, response included (default 10 seconds)
export const NCORE_TIMEOUT = Number(process.env.NCORE_TIMEOUT) || 10 * 1000;

// After a failed login nobody tries again for this long (ms), so a wrong password or a
// captcha doesn't turn every request into a new login attempt.
const LOGIN_RETRY_DELAY = 30 * 1000;

export interface NcoreSession {
  client: Pick<AxiosInstance, "get">;
}

export type NcoreLogin = (user: string, password: string) => Promise<NcoreSession>;

/** The error nCore shows after a failed login (wrong password, captcha, ...), if any. */
export const getLoginError = (html: string) => {
  const $ = cheerio.load(html);
  const rows = $("div#hibauzenet table tbody tr");
  if (!rows.length) return undefined;
  return rows.text().replace(/\s+/g, " ").trim() || "unknown error";
};

const login: NcoreLogin = async (user, password) => {
  const jar = new CookieJar();
  const client = axios.create({
    baseURL: NCORE_URL,
    // One agent per session: it keeps the connections open and holds the login cookies.
    httpsAgent: new HttpsCookieAgent({
      cookies: { jar },
      keepAlive: true,
      timeout: IDLE_SOCKET_TIMEOUT,
    }),
  });

  const form = new FormData();
  form.append("nev", user);
  form.append("pass", password);
  // "Stay logged in", so the shared session lasts.
  form.append("ne_leptessen_ki", "1");
  form.append("set_lang", "hu");
  form.append("submitted", "1");

  const response = await withDeadline(NCORE_TIMEOUT, (signal) =>
    client.post("/login.php", form, { signal })
  );
  const error = getLoginError(String(response.data));
  if (error) throw new Error(error);

  return { client };
};

/** Keeps one shared session. `login` is a parameter so tests can replace it. */
export const createNcoreSessions = (doLogin: NcoreLogin, retryDelay = LOGIN_RETRY_DELAY) => {
  let current: Promise<NcoreSession> | undefined;
  let retryAfter = 0;

  return {
    /**
     * The shared session; logs in when there is none yet. Requests that come while the
     * login runs wait for the same login. Undefined when no nCore account is configured.
     */
    get(): Promise<NcoreSession> | undefined {
      const user = process.env.NCORE_USER;
      const password = process.env.NCORE_PASSWORD;
      if (!user || !password) return undefined;

      if (current) return current;
      if (Date.now() < retryAfter) {
        return Promise.reject(new Error("nCore login failed recently, not trying again yet"));
      }

      // A new error without the original as cause: the login request and response
      // (cookies, the password form) must not end up in logs.
      const attempt = doLogin(user, password).catch((error) => {
        throw new Error(`nCore login failed: ${getErrorMessage(toSafeError(error))}`);
      });
      current = attempt;
      attempt.then(
        () => console.log("nCore: logged in"),
        (error) => {
          if (current === attempt) current = undefined;
          retryAfter = Date.now() + retryDelay;
          console.error(getErrorMessage(error));
        }
      );
      return attempt;
    },

    /** Drops a session that turned out to be logged out, unless a newer one replaced it. */
    invalidate(session: Promise<NcoreSession>) {
      if (current === session) current = undefined;
    },

    /** A new login that still isn't logged in (e.g. a wrong account): waits before the next try. */
    reject(session: Promise<NcoreSession>) {
      if (current === session) current = undefined;
      retryAfter = Date.now() + retryDelay;
    },
  };
};

export type NcoreSessions = ReturnType<typeof createNcoreSessions>;

export const ncoreSessions = createNcoreSessions(login);
