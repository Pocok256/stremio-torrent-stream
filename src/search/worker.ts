// The search process: the nCore and IMDb requests and the .torrent files run here, with
// an event loop and a libuv thread pool of their own. In the main process the downloads
// fill the thread pool with disk writes, and DNS lookups or unpacking responses queued
// behind them made searches time out. The main process starts this one (./client.ts).
import "../utils/logger.js";
import "../utils/sentry.js";

import { getErrorMessage, toSafeError } from "../utils/error.js";
import { methods, SearchMethod } from "./methods.js";

export interface SearchCall {
  id: number;
  method: SearchMethod;
  args: unknown[];
}

export type SearchReply =
  | { type: "ready" }
  | { id: number; result: unknown }
  | { id: number; error: { message: string; code?: string } };

const reply = (message: SearchReply) => {
  if (process.connected) process.send?.(message);
};

process.on("message", async ({ id, method, args }: SearchCall) => {
  try {
    if (!Object.hasOwn(methods, method)) throw new Error(`Unknown search method: ${method}`);
    const run = methods[method] as (...args: unknown[]) => Promise<unknown>;
    reply({ id, result: await run(...args) });
  } catch (error) {
    // Only the message and code cross over, never a request or response of an HTTP client.
    const safe = toSafeError(error) as { code?: unknown };
    reply({
      id,
      error: {
        message: getErrorMessage(safe),
        code: typeof safe?.code === "string" ? safe.code : undefined,
      },
    });
  }
});

// The main process is gone (stopped or crashed): nothing to do here anymore.
process.on("disconnect", () => process.exit(0));

reply({ type: "ready" });
