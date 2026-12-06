export interface CacheOptions {
  /** IndexedDB database name. Default: `"cache"`. */
  name?: string;
  /** Isolates keys; `clear()` only touches this namespace. Default: `"default"`. */
  namespace?: string;
  /** TTL in ms applied when `set` gets none. Default: no expiration. */
  defaultTtl?: number;
  /** Clock, in ms. Default: `Date.now`. */
  now?: () => number;
  /** Default: `globalThis.indexedDB`. */
  indexedDB?: IDBFactory;
  /** Cross-tab lock for `getOrSet`; `null` disables it. Default: `navigator.locks` when present. */
  locks?: LockManager | null;
  /** Schedules an idle `prune()` every N writes; `0` disables it. Default: `50`. */
  pruneEvery?: number;
}

export interface SetOptions {
  /** Time to live in ms. Default: the cache's `defaultTtl`. */
  ttl?: number;
}

export interface Cache {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set<T>(key: string, value: T, options?: SetOptions): Promise<void>;
  delete(key: string): Promise<void>;
  /** Removes every entry of this namespace. */
  clear(): Promise<void>;
  /** Returns the cached value, or computes and stores it once, even across tabs. */
  getOrSet<T>(key: string, compute: () => T | Promise<T>, options?: SetOptions): Promise<T>;
  /** Deletes up to `limit` expired entries, all namespaces included. Returns how many. */
  prune(options?: { limit?: number }): Promise<number>;
  close(): void;
}

interface Entry {
  ns: string;
  key: string;
  value: unknown;
  expiresAt: number;
}

const STORE = "entries";
const BY_EXPIRY = "expiresAt";

const request = <T>(r: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });

const committed = (tx: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error ?? new DOMException("Aborted", "AbortError"));
  });

/** Runs `task` when the browser is idle, or soon where `requestIdleCallback` is missing (Safari). */
const whenIdle = (task: () => void) =>
  typeof requestIdleCallback === "function"
    ? requestIdleCallback(task, { timeout: 5_000 })
    : setTimeout(task, 0);

export function createCache(options: CacheOptions = {}): Cache {
  const {
    name = "cache",
    namespace: ns = "default",
    defaultTtl,
    now = Date.now,
    indexedDB: factory = globalThis.indexedDB,
    locks = globalThis.navigator?.locks ?? null,
    pruneEvery = 50,
  } = options;
  const pending = new Map<string, Promise<unknown>>();
  let connection: Promise<IDBDatabase> | undefined;
  let writes = 0;
  let pruneScheduled = false;

  const schedulePrune = () => {
    if (pruneEvery <= 0 || ++writes % pruneEvery !== 0 || pruneScheduled) return;
    pruneScheduled = true;
    whenIdle(() => {
      // Closed meanwhile: do not reopen a connection nobody will close.
      if (!connection) {
        pruneScheduled = false;
        return;
      }
      prune()
        .catch(() => {})
        .finally(() => {
          pruneScheduled = false;
        });
    });
  };

  const db = () => {
    if (connection) return connection;
    const opening = (async () => {
      const open = factory.open(name, 1);
      open.onupgradeneeded = () => {
        open.result
          .createObjectStore(STORE, { keyPath: ["ns", "key"] })
          .createIndex(BY_EXPIRY, BY_EXPIRY);
      };
      const opened = await request(open);
      opened.onversionchange = () => {
        opened.close();
        connection = undefined;
      };
      prune().catch(() => {});
      return opened;
    })();
    connection = opening;
    opening.catch(() => {
      if (connection === opening) connection = undefined;
    });
    return opening;
  };

  const store = async (mode: IDBTransactionMode) => {
    const tx = (await db()).transaction(STORE, mode);
    return { tx, store: tx.objectStore(STORE) };
  };

  const isFresh = (e: Entry | undefined): e is Entry => e !== undefined && e.expiresAt > now();

  const get = async <T>(key: string): Promise<T | undefined> => {
    const read = await store("readonly");
    const entry = await request<Entry | undefined>(read.store.get([ns, key]));
    if (entry === undefined) return undefined;
    if (isFresh(entry)) return entry.value as T;
    // Expired: re-check and delete in one transaction, so a concurrent `set` survives.
    const write = await store("readwrite");
    let fresh: T | undefined;
    const again = write.store.get([ns, key]);
    again.onsuccess = () => {
      const current = again.result as Entry | undefined;
      if (isFresh(current)) fresh = current.value as T;
      else if (current) write.store.delete([ns, key]);
    };
    await committed(write.tx);
    return fresh;
  };

  const checkTtl = (ttl: number | undefined) => {
    if (ttl !== undefined && !(ttl > 0)) throw new RangeError(`Invalid ttl: ${ttl}`);
  };

  const set = async <T>(key: string, value: T, { ttl = defaultTtl }: SetOptions = {}) => {
    if (value === undefined) throw new TypeError("Cannot cache undefined");
    checkTtl(ttl);
    const { tx, store: s } = await store("readwrite");
    const entry: Entry = { ns, key, value, expiresAt: ttl === undefined ? Infinity : now() + ttl };
    s.put(entry);
    await committed(tx);
    schedulePrune();
  };

  const remove = async (keyOrRange: IDBValidKey | IDBKeyRange) => {
    const { tx, store: s } = await store("readwrite");
    s.delete(keyOrRange);
    await committed(tx);
  };

  const prune = async ({ limit = 100 } = {}) => {
    const { tx, store: s } = await store("readwrite");
    let count = 0;
    const cursor = s.index(BY_EXPIRY).openCursor(IDBKeyRange.upperBound(now()));
    cursor.onsuccess = () => {
      const c = cursor.result;
      if (!c || count >= limit) return;
      c.delete();
      count++;
      c.continue();
    };
    await committed(tx);
    return count;
  };

  // A storage failure (quota, no IndexedDB, uncloneable value) must not cost the caller a value
  // `compute` produced: read and write errors only mean a cache miss.
  const tryGet = <T>(key: string) => get<T>(key).catch(() => undefined);

  const getOrSet = <T>(key: string, compute: () => T | Promise<T>, opts: SetOptions = {}) => {
    let job = pending.get(key) as Promise<T> | undefined;
    if (job) return job;
    const fill = async () => {
      const value = await compute();
      if (value !== undefined) await set(key, value, opts).catch(() => {});
      return value;
    };
    job = (async () => {
      checkTtl(opts.ttl);
      const hit = await tryGet<T>(key);
      if (hit !== undefined) return hit;
      if (!locks) return fill();
      // Another tab may have filled it while we waited for the lock.
      return locks.request(`@efficimo/cache:${name}:${ns}:${key}`, async () => {
        const again = await tryGet<T>(key);
        return again !== undefined ? again : fill();
      });
    })().finally(() => pending.delete(key));
    pending.set(key, job);
    return job;
  };

  return {
    get,
    set,
    delete: (key) => remove([ns, key]),
    clear: () => remove(IDBKeyRange.bound([ns], [ns, []])),
    getOrSet,
    prune,
    close() {
      connection?.then((d) => d.close()).catch(() => {});
      connection = undefined;
    },
  };
}
