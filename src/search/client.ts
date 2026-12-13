import { ChildProcess, fork } from "child_process";
import { fileURLToPath } from "url";
import type { TorrentSearchOptions } from "../torrent/search.js";
import type { TorrentInfoOptions } from "../torrent/torrent-info.js";
import { getErrorMessage } from "../utils/error.js";
import type { SearchMethod, SearchMethods } from "./methods.js";
import type { SearchCall, SearchReply } from "./worker.js";

// The main process side of the search process (./worker.ts): searches, IMDb titles and
// .torrent files are handled there, so the downloads of this process can't hold them up.
// It runs in the same container; if it stops, the next call starts it again.

const WORKER_PATH = fileURLToPath(new URL("./worker.js", import.meta.url));

// A call gets no longer than this (ms). The requests in it have their own deadlines; this
// only keeps a stuck search process from holding requests forever.
const CALL_TIMEOUT = 2 * 60 * 1000;

type Result<M extends SearchMethod> = Awaited<ReturnType<SearchMethods[M]>>;

interface Worker {
  process: ChildProcess;
  ready: Promise<void>;
}

interface PendingCall {
  worker: Worker;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

let worker: Worker | undefined;
let nextId = 1;
const pending = new Map<number, PendingCall>();

const finish = (id: number) => {
  const call = pending.get(id);
  if (!call) return undefined;
  pending.delete(id);
  clearTimeout(call.timer);
  return call;
};

const start = (): Worker => {
  const child = fork(WORKER_PATH, [], { serialization: "advanced", stdio: "inherit" });
  let markReady = () => {};
  let markStopped = () => {};
  const started: Worker = {
    process: child,
    ready: new Promise<void>((resolve, reject) => {
      markReady = resolve;
      markStopped = () => reject(new Error("the search process stopped"));
    }),
  };
  worker = started;
  // Nobody may be waiting when it stops before starting; that must not end this process.
  started.ready.catch(() => {});

  // The calls of a stopped process get no answer anymore, including the ones still
  // waiting for it to start.
  const stopped = () => {
    if (worker === started) worker = undefined;
    markStopped();
    for (const [id, call] of pending) {
      if (call.worker === started) finish(id)?.reject(new Error("the search process stopped"));
    }
  };

  child.on("message", (message: SearchReply) => {
    if ("type" in message) {
      console.log(`Search process started (pid ${child.pid})`);
      return markReady();
    }

    const call = finish(message.id);
    if (!call) return;
    if ("error" in message) {
      call.reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
    } else {
      call.resolve(message.result);
    }
  });

  child.on("error", (error) => {
    console.error(`Search process error: ${getErrorMessage(error)}`);
    // It could not be started at all, so there will be no exit event.
    if (child.pid === undefined) stopped();
  });

  child.on("exit", (code, signal) => {
    console.error(
      `Search process stopped (${signal ?? `exit code ${code}`}), the next search starts it again`
    );
    stopped();
  });

  return started;
};

const call = async <M extends SearchMethod>(
  method: M,
  ...args: Parameters<SearchMethods[M]>
): Promise<Result<M>> => {
  const target = worker ?? start();

  return new Promise<Result<M>>((resolve, reject) => {
    const id = nextId++;
    // The time limit covers waiting for the process to start as well.
    const timer = setTimeout(() => {
      finish(id);
      reject(new Error(`no answer from the search process within ${CALL_TIMEOUT} ms`));
    }, CALL_TIMEOUT);

    pending.set(id, {
      worker: target,
      resolve: resolve as (result: unknown) => void,
      reject,
      timer,
    });

    target.ready.then(
      () => {
        // Timed out or stopped while waiting for the start.
        if (!pending.has(id)) return;
        const message: SearchCall = { id, method, args };
        target.process.send(message, (error) => {
          if (error) finish(id)?.reject(error);
        });
      },
      // A stopped process rejects its pending calls itself.
      () => {}
    );
  });
};

/** Starts the search process at startup, so the first search doesn't wait for it. */
export const startSearchProcess = () => {
  if (!worker) start();
};

/** Stops the search process (tests); the next call starts it again. */
export const stopSearchProcess = () => {
  const running = worker;
  worker = undefined;
  running?.process.kill();
};

export const searchTorrents = (query: string, options?: TorrentSearchOptions) =>
  call("searchTorrents", query, options);

export const getTitles = (imdbId: string) => call("getTitles", imdbId);

export const getTorrentFile = (uri: string) => call("getTorrentFile", uri);

/**
 * Name, info hash and files of a torrent, or undefined if they can't be read, also when
 * the search process doesn't answer.
 */
export const getTorrentInfo = (uri: string, options?: TorrentInfoOptions) =>
  call("getTorrentInfo", uri, options).catch((error) => {
    console.error(`Failed to get torrent info: ${getErrorMessage(error)}`);
    return undefined;
  });

/** How many of the torrents already have their info cached (for the timing logs). */
export const countCachedTorrentInfos = (uris: string[]) =>
  call("countCachedTorrentInfos", uris).catch(() => 0);
