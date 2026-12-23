import { describe, expect, it, vi } from "vitest";
import {
  INVALIDATION_MAP,
  createDataLayer,
  resourcesForOperations,
  resourceKey,
} from "./dataLayer";

function descriptor(resource, params = {}, network = "TESTNET", account = "GUSER") {
  return { network, account, resource, params };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("request sharing and caching", () => {
  it("shares one in-flight call between identical concurrent requests", async () => {
    const layer = createDataLayer({ defaultFreshnessMs: 1000, now: () => 0 });
    const pending = deferred();
    const fetcher = vi.fn(() => pending.promise);

    const a = layer.fetch(descriptor("balances"), fetcher);
    const b = layer.fetch(descriptor("balances"), fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    pending.resolve([{ code: "XLM" }]);
    await expect(Promise.all([a, b])).resolves.toEqual([[{ code: "XLM" }], [{ code: "XLM" }]]);
  });

  it("serves cached data inside the freshness window and revalidates after it", async () => {
    let clock = 1000;
    const layer = createDataLayer({ defaultFreshnessMs: 500, now: () => clock });
    const fetcher = vi.fn().mockResolvedValueOnce("first").mockResolvedValueOnce("second");

    await expect(layer.fetch(descriptor("details"), fetcher)).resolves.toBe("first");
    await expect(layer.fetch(descriptor("details"), fetcher)).resolves.toBe("first");
    expect(fetcher).toHaveBeenCalledTimes(1);

    clock += 600;
    await expect(layer.revalidate(descriptor("details"), fetcher)).resolves.toBe("second");
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(layer.snapshot(descriptor("details"))).toMatchObject({
      status: "success",
      data: "second",
      fetchedAt: 1600,
    });
  });

  it("lets two callers ask for different freshness windows", async () => {
    let clock = 0;
    const layer = createDataLayer({ now: () => clock });
    const fetcher = vi.fn().mockResolvedValueOnce("v1").mockResolvedValueOnce("v2");
    await layer.fetch(descriptor("history"), fetcher, { freshnessMs: 1000 });
    clock = 500;
    await expect(layer.fetch(descriptor("history"), fetcher, { freshnessMs: 1000 })).resolves.toBe("v1");
    // A stricter caller needs a fresh read even though the loose caller is happy.
    await expect(layer.fetch(descriptor("history"), fetcher, { freshnessMs: 100 })).resolves.toBe("v2");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("keeps the old data with an error flag after a failed refresh", async () => {
    const layer = createDataLayer({ now: () => 0 });
    const fetcher = vi.fn().mockResolvedValueOnce("good").mockRejectedValueOnce(new Error("boom"));
    await layer.fetch(descriptor("balances"), fetcher);
    await expect(layer.refresh(descriptor("balances"), fetcher)).rejects.toThrow("boom");
    expect(layer.snapshot(descriptor("balances"))).toMatchObject({
      status: "error",
      data: "good",
      error: expect.any(Error),
      rateLimited: false,
    });
  });

  it("surfaces a 429 slowdown per resource", async () => {
    const layer = createDataLayer({ now: () => 0 });
    const error = Object.assign(new Error("The network asked the lab to slow down."), { status: 429 });
    await expect(layer.fetch(descriptor("balances"), vi.fn().mockRejectedValue(error))).rejects.toThrow();
    expect(layer.snapshot(descriptor("balances"))).toMatchObject({
      status: "error",
      rateLimited: true,
    });
    expect(layer.snapshot(descriptor("offers")).rateLimited).toBe(false);
  });
});

describe("scope cancellation", () => {
  it("aborts in-flight requests and discards results for an old scope", async () => {
    const layer = createDataLayer({ now: () => 0 });
    const pending = deferred();
    let signal;
    const request = layer.fetch(descriptor("balances", {}, "TESTNET", "GOLD"), ({ signal: s }) => {
      signal = s;
      return pending.promise;
    });
    expect(signal.aborted).toBe(false);
    layer.cancelScope({ network: "TESTNET", account: "GOLD" });
    expect(signal.aborted).toBe(true);
    pending.resolve("late result");
    await expect(request).rejects.toMatchObject({ name: "AbortError" });
    expect(layer.snapshot(descriptor("balances", {}, "TESTNET", "GOLD")).status).toBe("idle");
  });

  it("discards a response for a stale generation even without abort", async () => {
    const layer = createDataLayer({ now: () => 0 });
    const pending = deferred();
    const request = layer.fetch(descriptor("balances", {}, "TESTNET", "GOLD"), () => pending.promise);
    layer.cancelScope({ network: "TESTNET", account: "GOLD" });
    pending.resolve("stale");
    await expect(request).rejects.toMatchObject({ name: "AbortError" });
  });

  it("clears the cache on disconnect", async () => {
    const layer = createDataLayer({ now: () => 0 });
    await layer.fetch(descriptor("balances"), vi.fn().mockResolvedValue("x"));
    expect(layer.size()).toBe(1);
    layer.clear();
    expect(layer.size()).toBe(0);
  });
});

describe("invalidation map", () => {
  it("covers every operation kind with its resources", () => {
    expect(INVALIDATION_MAP.payment).toEqual(expect.arrayContaining(["balances", "history"]));
    expect(INVALIDATION_MAP["change-trust"]).toEqual(expect.arrayContaining(["balances", "reserves"]));
    expect(INVALIDATION_MAP.offer).toEqual(expect.arrayContaining(["offers", "balances", "orderBook"]));
    for (const [kind, names] of Object.entries(INVALIDATION_MAP)) {
      expect(names.length, kind).toBeGreaterThan(0);
    }
  });

  it("unions resources for a multi-operation transaction", () => {
    expect(resourcesForOperations(["payment", "offer"])).toEqual(
      expect.arrayContaining(["balances", "history", "offers", "orderBook"])
    );
    expect(() => resourcesForOperations(["unknown-op"])).toThrow(/Unknown operation kind/);
  });

  it("waits for the ledger before invalidating after a submit", async () => {
    const order = [];
    const layer = createDataLayer({ now: () => 0 });
    await layer.fetch(descriptor("balances"), async () => {
      order.push("fetch");
      return "x";
    });
    order.length = 0;
    const waiter = vi.fn(async () => {
      order.push("ledger");
      return 42;
    });
    const names = await layer.invalidateAfterSubmit("payment", {
      waiter,
      network: "TESTNET",
      account: "GUSER",
      refetch: async () => order.push("refetch"),
    });
    expect(names).toEqual(expect.arrayContaining(["balances", "history"]));
    expect(order).toEqual(["ledger", "refetch"]);
    expect(layer.snapshot(descriptor("balances")).fetchedAt).toBe(0);
  });

  it("invalidates only the resources for the operation", async () => {
    const layer = createDataLayer({ now: () => 0 });
    await layer.fetch(descriptor("balances"), vi.fn().mockResolvedValue("b"));
    await layer.fetch(descriptor("offers"), vi.fn().mockResolvedValue("o"));
    layer.invalidate("balances", { network: "TESTNET", account: "GUSER" });
    expect(layer.snapshot(descriptor("balances")).stale).toBe(true);
    expect(layer.snapshot(descriptor("offers")).stale).toBeUndefined();
  });
});

describe("account bundle and bounded cache", () => {
  it("one account load feeds both details and balances", async () => {
    const layer = createDataLayer({ now: () => 0 });
    const loadAccount = vi.fn().mockResolvedValue({ id: "GUSER", balances: [{ code: "XLM" }] });
    const result = await layer.loadAccountBundle(
      { network: "TESTNET", account: "GUSER" },
      loadAccount
    );
    expect(loadAccount).toHaveBeenCalledTimes(1);
    expect(result.details.id).toBe("GUSER");
    expect(result.balances).toEqual([{ code: "XLM" }]);
    expect(layer.snapshot(descriptor("balances")).data).toEqual([{ code: "XLM" }]);
  });

  it("bounds the cache size", async () => {
    const layer = createDataLayer({ maxEntries: 2, now: () => 0 });
    for (const name of ["a", "b", "c"]) {
      await layer.fetch(descriptor(name), vi.fn().mockResolvedValue(name));
    }
    expect(layer.size()).toBeLessThanOrEqual(2);
  });

  it("serializes keys with sorted params", () => {
    expect(resourceKey(descriptor("history", { b: 2, a: 1 }))).toBe(
      resourceKey(descriptor("history", { a: 1, b: 2 }))
    );
  });
});
