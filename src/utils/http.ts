// Kept-alive connections are closed after this long without use (ms), before the server
// or a router drops them silently.
export const IDLE_SOCKET_TIMEOUT = 30 * 1000;

const isConnectionReset = (error: unknown) =>
  (error as { code?: string } | undefined)?.code === "ECONNRESET";

/**
 * Runs a GET request, and once more if it failed with ECONNRESET: the server may close
 * a kept-alive connection just as it is reused. Only for requests that are safe to repeat.
 */
export const getWithRetry = async <T>(get: () => Promise<T>) => {
  try {
    return await get();
  } catch (error) {
    if (!isConnectionReset(error)) throw error;
    return await get();
  }
};

/**
 * Runs a request that has to finish within `ms`, response included. axios' `timeout`
 * only counts the time without any received data, so a response that arrives slowly
 * (e.g. on a full line) could take minutes; this aborts it at the deadline.
 */
export const withDeadline = async <T>(ms: number, request: (signal: AbortSignal) => Promise<T>) => {
  const signal = AbortSignal.timeout(ms);
  try {
    return await request(signal);
  } catch (error) {
    if (!signal.aborted) throw error;
    throw Object.assign(new Error(`no complete response within ${ms} ms`), { code: "ETIMEDOUT" });
  }
};
