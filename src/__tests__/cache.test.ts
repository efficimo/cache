import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { type CacheOptions, createCache } from "../index.ts";

/** Fresh database and a hand-driven clock for every test. */
function setup(options: CacheOptions = {}) {
  const clock = { t: 1_000 };
  const indexedDB = options.indexedDB ?? new IDBFactory();
  const cache = createCache({ indexedDB, locks: null, now: () => clock.t, ...options });
  return { cache, clock, indexedDB };
}

/** Minimal LockManager: callbacks on the same name run one after the other. */
function fakeLocks(): LockManager {
  const tails = new Map<string, Promise<unknown>>();
  return {
    request(name: string, callback: (lock: Lock | null) => unknown) {
      const run = (tails.get(name) ?? Promise.resolve()).then(() =>
        callback({ name, mode: "exclusive" } as Lock),
      );
      tails.set(
        name,
        run.catch(() => {}),
      );
      return run;
    },
  } as unknown as LockManager;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("get / set / delete", () => {
  it("returns undefined for a missing key", async () => {
    const { cache } = setup();
    expect(await cache.get("nope")).toBeUndefined();
  });

  it("round-trips structured values", async () => {
    const { cache } = setup();
    const value = { when: new Date(0), tags: new Map([["a", 1]]), n: null };
    await cache.set("k", value);
    expect(await cache.get("k")).toEqual(value);
  });

  it("keeps null and falsy values", async () => {
    const { cache } = setup();
    await cache.set("null", null);
    await cache.set("zero", 0);
    expect(await cache.get("null")).toBeNull();
    expect(await cache.get("zero")).toBe(0);
  });

  it("deletes a key", async () => {
    const { cache } = setup();
    await cache.set("k", 1);
    await cache.delete("k");
    expect(await cache.get("k")).toBeUndefined();
  });

  it("rejects undefined values and invalid ttl", async () => {
    const { cache } = setup();
    await expect(cache.set("k", undefined)).rejects.toThrow(TypeError);
    await expect(cache.set("k", 1, { ttl: 0 })).rejects.toThrow(RangeError);
    await expect(cache.set("k", 1, { ttl: Number.NaN })).rejects.toThrow(RangeError);
  });

  it("survives a new instance on the same database", async () => {
    const { cache, indexedDB } = setup();
    await cache.set("k", "persisted");
    cache.close();
    const { cache: reopened } = setup({ indexedDB });
    expect(await reopened.get("k")).toBe("persisted");
  });
});

describe("expiration", () => {
  it("expires a value after its ttl and deletes it on read", async () => {
    const { cache, clock } = setup();
    await cache.set("k", "v", { ttl: 100 });
    clock.t += 99;
    expect(await cache.get("k")).toBe("v");
    clock.t += 1;
    expect(await cache.get("k")).toBeUndefined();
    clock.t -= 100; // the entry would be fresh again, had it not been deleted
    expect(await cache.get("k")).toBeUndefined();
  });

  it("applies defaultTtl, overridden per set", async () => {
    const { cache, clock } = setup({ defaultTtl: 10 });
    await cache.set("short", 1);
    await cache.set("long", 2, { ttl: 1_000 });
    clock.t += 10;
    expect(await cache.get("short")).toBeUndefined();
    expect(await cache.get("long")).toBe(2);
  });

  it("never expires without ttl", async () => {
    const { cache, clock } = setup();
    await cache.set("k", "v");
    clock.t = Number.MAX_SAFE_INTEGER;
    expect(await cache.get("k")).toBe("v");
  });
});

describe("namespaces", () => {
  it("isolates keys and clear() only empties its own namespace", async () => {
    const indexedDB = new IDBFactory();
    const { cache: a } = setup({ indexedDB, namespace: "a" });
    const { cache: b } = setup({ indexedDB, namespace: "b" });
    await a.set("k", "a");
    await b.set("k", "b");
    expect(await a.get("k")).toBe("a");
    expect(await b.get("k")).toBe("b");
    await a.clear();
    expect(await a.get("k")).toBeUndefined();
    expect(await b.get("k")).toBe("b");
  });
});

describe("prune", () => {
  it("deletes expired entries only, bounded by limit", async () => {
    const { cache, clock } = setup();
    for (let i = 0; i < 5; i++) await cache.set(`old${i}`, i, { ttl: 10 });
    await cache.set("fresh", "f", { ttl: 1_000 });
    await cache.set("forever", "f");
    clock.t += 10;
    expect(await cache.prune({ limit: 3 })).toBe(3);
    expect(await cache.prune()).toBe(2);
    expect(await cache.prune()).toBe(0);
    expect(await cache.get("fresh")).toBe("f");
    expect(await cache.get("forever")).toBe("f");
  });

  it("runs on its own every pruneEvery writes", async () => {
    const { cache, clock } = setup({ pruneEvery: 3 });
    await cache.set("old1", 1, { ttl: 10 });
    await cache.set("old2", 2, { ttl: 10 });
    clock.t += 10;
    await cache.set("fresh", 3); // third write: schedules a prune
    await sleep(20);
    expect(await cache.prune()).toBe(0);
    expect(await cache.get("fresh")).toBe(3);
  });

  it("does not reopen the database when close() came before the scheduled prune", async () => {
    const base = new IDBFactory();
    let opens = 0;
    const counting = {
      open: (name: string, version?: number) => {
        opens++;
        return base.open(name, version);
      },
    } as IDBFactory;
    const { cache } = setup({ indexedDB: counting, pruneEvery: 1 });
    await cache.set("k", 1); // schedules a prune for the next idle time
    cache.close();
    await sleep(20);
    expect(opens).toBe(1);
  });

  it("does not run on its own when pruneEvery is 0", async () => {
    const { cache, clock } = setup({ pruneEvery: 0 });
    await cache.set("old1", 1, { ttl: 10 });
    await cache.set("old2", 2, { ttl: 10 });
    clock.t += 10;
    await cache.set("fresh", 3);
    await sleep(20);
    expect(await cache.prune()).toBe(2);
  });
});

describe("getOrSet", () => {
  it("computes once, then serves the cached value", async () => {
    const { cache } = setup();
    let calls = 0;
    const compute = () => ++calls;
    expect(await cache.getOrSet("k", compute)).toBe(1);
    expect(await cache.getOrSet("k", compute)).toBe(1);
    expect(calls).toBe(1);
  });

  it("shares one computation between concurrent calls in a tab", async () => {
    const { cache } = setup();
    let calls = 0;
    const compute = async () => {
      calls++;
      await sleep(10);
      return "v";
    };
    const results = await Promise.all([1, 2, 3].map(() => cache.getOrSet("k", compute)));
    expect(results).toEqual(["v", "v", "v"]);
    expect(calls).toBe(1);
  });

  it("shares one computation between tabs through the lock", async () => {
    const indexedDB = new IDBFactory();
    const locks = fakeLocks();
    const { cache: tab1 } = setup({ indexedDB, locks });
    const { cache: tab2 } = setup({ indexedDB, locks });
    let calls = 0;
    const compute = async () => {
      calls++;
      await sleep(10);
      return calls;
    };
    const results = await Promise.all([tab1.getOrSet("k", compute), tab2.getOrSet("k", compute)]);
    expect(calls).toBe(1);
    expect(results).toEqual([1, 1]);
  });

  it("recomputes after expiration, with the given ttl", async () => {
    const { cache, clock } = setup();
    let calls = 0;
    await cache.getOrSet("k", () => ++calls, { ttl: 10 });
    clock.t += 10;
    expect(await cache.getOrSet("k", () => ++calls, { ttl: 10 })).toBe(2);
  });

  it("caches nothing when compute fails, and retries next time", async () => {
    const { cache } = setup();
    await expect(cache.getOrSet("k", () => Promise.reject(new Error("boom")))).rejects.toThrow(
      "boom",
    );
    expect(await cache.get("k")).toBeUndefined();
    expect(await cache.getOrSet("k", () => "ok")).toBe("ok");
  });

  it("still returns the computed value when IndexedDB is unavailable", async () => {
    const broken = {
      open: () => {
        throw new DOMException("IndexedDB disabled", "InvalidStateError");
      },
    } as unknown as IDBFactory;
    const { cache } = setup({ indexedDB: broken });
    let calls = 0;
    expect(await cache.getOrSet("k", () => ++calls)).toBe(1);
    expect(await cache.getOrSet("k", () => ++calls)).toBe(2); // nothing could be cached
    await expect(cache.get("k")).rejects.toThrow("IndexedDB disabled");
  });

  it("still returns the computed value when it cannot be stored", async () => {
    const { cache } = setup();
    const uncloneable = () => "a function";
    expect(await cache.getOrSet("k", () => uncloneable)).toBe(uncloneable);
    expect(await cache.get("k")).toBeUndefined();
  });

  it("returns undefined from compute without caching it", async () => {
    const { cache } = setup();
    let calls = 0;
    const compute = () => {
      calls++;
      return undefined;
    };
    expect(await cache.getOrSet("k", compute)).toBeUndefined();
    expect(await cache.getOrSet("k", compute)).toBeUndefined();
    expect(calls).toBe(2);
  });

  it("rejects an invalid ttl before computing", async () => {
    const { cache } = setup();
    let calls = 0;
    await expect(cache.getOrSet("k", () => ++calls, { ttl: -1 })).rejects.toThrow(RangeError);
    expect(calls).toBe(0);
  });
});
