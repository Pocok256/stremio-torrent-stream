interface Entry<T> {
  value: T;
  expires: number;
}

export interface Cache<T> {
  /** The cached value, or undefined when it is missing or expired. */
  get(key: string): T | undefined;
  has(key: string): boolean;
  /** Stores a value for `ttl` ms (the cache default when omitted); 0 or less stores nothing. */
  set(key: string, value: T, ttl?: number): void;
  delete(key: string): void;
  /**
   * Returns the cached value or loads it. Requests that arrive while a load runs wait for
   * the same load. A load that fails is not cached; `ttlFor` sets the time per value,
   * e.g. shorter for a "not found" result.
   */
  getOrLoad(key: string, load: () => Promise<T>, ttlFor?: (value: T) => number): Promise<T>;
  readonly size: number;
}

/**
 * In-memory cache with a time to live and a size limit: when it is full, the least
 * recently used entry goes first. `undefined` means "not cached", so store `null` for
 * a negative result.
 */
export const createCache = <T>(maxEntries: number, ttl: number): Cache<T> => {
  const entries = new Map<string, Entry<T>>();
  const pending = new Map<string, Promise<T>>();

  const get = (key: string) => {
    const entry = entries.get(key);
    if (!entry) return undefined;

    entries.delete(key);
    if (entry.expires <= Date.now()) return undefined;

    // Map keeps insertion order, so re-inserting marks the entry as most recently used.
    entries.set(key, entry);
    return entry.value;
  };

  const set = (key: string, value: T, entryTtl = ttl) => {
    entries.delete(key);
    if (entryTtl <= 0) return;

    entries.set(key, { value, expires: Date.now() + entryTtl });
    while (entries.size > maxEntries) {
      entries.delete(entries.keys().next().value as string);
    }
  };

  const getOrLoad = (key: string, load: () => Promise<T>, ttlFor?: (value: T) => number) => {
    const cached = get(key);
    if (cached !== undefined) return Promise.resolve(cached);

    const running = pending.get(key);
    if (running) return running;

    // `load` runs on a later tick, after the promise is registered as pending.
    const promise: Promise<T> = Promise.resolve()
      .then(load)
      .then((value) => {
        set(key, value, ttlFor ? ttlFor(value) : ttl);
        return value;
      })
      .finally(() => {
        if (pending.get(key) === promise) pending.delete(key);
      });

    pending.set(key, promise);
    return promise;
  };

  return {
    get,
    has: (key) => get(key) !== undefined,
    set,
    delete: (key) => {
      entries.delete(key);
    },
    getOrLoad,
    get size() {
      return entries.size;
    },
  };
};
