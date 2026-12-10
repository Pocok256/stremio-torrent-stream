export const getErrorMessage = (error: unknown) => {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return "Unknown error";
};

interface HttpClientError extends Error {
  isAxiosError: true;
  code?: string;
  response?: { status?: number };
}

const isHttpClientError = (error: unknown): error is HttpClientError =>
  error instanceof Error && (error as Partial<HttpClientError>).isAxiosError === true;

/**
 * The error without what an HTTP client (axios) attaches to it: the request and the
 * response hold the sent headers (e.g. the nCore session cookie) and the full URL (with
 * download keys), so printing or reporting the error would show them. Keeps the message,
 * the error code and the HTTP status. Other errors are returned unchanged.
 */
export const toSafeError = (error: unknown): unknown => {
  if (!isHttpClientError(error)) return error;

  const status = error.response?.status;
  const safe: Error & { code?: string } = new Error(
    status ? `${error.message} (HTTP ${status})` : error.message
  );
  safe.name = error.name;
  if (error.code) safe.code = error.code;

  // The stack frames show where it failed; the first line is the message.
  const frames = error.stack?.split("\n").slice(1).join("\n");
  if (frames) safe.stack = `${safe.name}: ${safe.message}\n${frames}`;

  return safe;
};

/** An error for the log: its stack or message, never a request or response attached to it. */
export const formatError = (error: unknown) => {
  const safe = toSafeError(error);
  if (safe instanceof Error) return safe.stack || `${safe.name}: ${safe.message}`;
  return String(safe);
};
