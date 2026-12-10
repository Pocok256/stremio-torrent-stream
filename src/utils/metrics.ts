import { monitorEventLoopDelay } from "perf_hooks";

// Event loop delay: how late the process gets to its timers and I/O because it is busy,
// e.g. with downloading. Everything (Stremio requests, searches, streams) shares this
// loop, so a high delay slows all of them down.

// Sampling interval (ms). The histogram records the time between two samples, so the
// interval itself is subtracted to get the delay.
const RESOLUTION = 20;

// Length (ms) of a measuring window; a warning is logged when its p99 reaches the limit.
const WINDOW = 60 * 1000;
const WARN_THRESHOLD = 100;

export interface EventLoopDelay {
  p50: number;
  p99: number;
  max: number;
}

const histogram = monitorEventLoopDelay({ resolution: RESOLUTION });
histogram.enable();

const toDelay = (nanoseconds: number) =>
  Math.max(0, Math.round(nanoseconds / 1e6 - RESOLUTION));

const read = (): EventLoopDelay => ({
  p50: toDelay(histogram.percentile(50)),
  p99: toDelay(histogram.percentile(99)),
  max: toDelay(histogram.max),
});

let lastWindow: EventLoopDelay | undefined;

const timer = setInterval(() => {
  lastWindow = read();
  histogram.reset();

  if (lastWindow.p99 >= WARN_THRESHOLD) {
    console.warn(
      `Event loop delay is high: p99 ${lastWindow.p99} ms, max ${lastWindow.max} ms in the last minute`
    );
  }
}, WINDOW);
timer.unref();

/** Event loop delay (ms) in the last full minute, or so far after startup. */
export const getEventLoopDelay = (): EventLoopDelay => lastWindow ?? read();

export const describeEventLoopDelay = (delay = getEventLoopDelay()) =>
  `event loop delay p50 ${delay.p50} ms, p99 ${delay.p99} ms, max ${delay.max} ms`;
