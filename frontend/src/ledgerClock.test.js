import { describe, expect, it, vi } from "vitest";
import { createLedgerClock, parseLedgerRecord } from "./ledgerClock";

function ledgerRecord(sequence, patch = {}) {
  return {
    sequence,
    closed_at: "2026-12-22T12:00:00Z",
    base_fee_in_stroops: 100,
    base_reserve_in_stroops: 5000000,
    paging_token: String(sequence),
    ...patch,
  };
}

/** Fake stream manager capturing descriptors/handlers per subscription. */
function fakeManager() {
  const subscriptions = [];
  return {
    subscriptions,
    subscribe: vi.fn((descriptor, handlers) => {
      const sub = {
        descriptor,
        handlers,
        unsubscribed: false,
        retry: vi.fn(),
        unsubscribe: vi.fn(() => {
          sub.unsubscribed = true;
        }),
        getState: vi.fn(() => ({ status: "open" })),
      };
      subscriptions.push(sub);
      return sub;
    }),
    latest() {
      return subscriptions[subscriptions.length - 1];
    },
    emit(sequence, patch) {
      this.latest().handlers.onRecord(ledgerRecord(sequence, patch));
    },
    setState(state) {
      this.latest().handlers.onState(state);
    },
  };
}

function fakeVisibility(initial = "visible") {
  const listeners = new Set();
  return {
    visibilityState: initial,
    addEventListener: (type, fn) => {
      if (type === "visibilitychange") listeners.add(fn);
    },
    removeEventListener: (type, fn) => listeners.delete(fn),
    set(state) {
      this.visibilityState = state;
      for (const fn of [...listeners]) fn();
    },
  };
}

function fakeTimers() {
  let nextId = 1;
  const pending = new Map();
  return {
    setTimeoutFn: (fn, ms) => {
      const id = nextId++;
      pending.set(id, { fn, ms });
      return id;
    },
    clearTimeoutFn: (id) => pending.delete(id),
    pendingCount: () => pending.size,
    async runByMs(ms) {
      const entry = [...pending.entries()].find(([, timer]) => timer.ms === ms);
      if (!entry) return false;
      pending.delete(entry[0]);
      entry[1].fn();
      await Promise.resolve();
      await Promise.resolve();
      return true;
    },
    async runNext() {
      const entry = [...pending.entries()].sort((a, b) => a[1].ms - b[1].ms)[0];
      if (!entry) return false;
      pending.delete(entry[0]);
      entry[1].fn();
      await Promise.resolve();
      await Promise.resolve();
      return true;
    },
  };
}

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

describe("parseLedgerRecord", () => {
  it("parses Horizon fields and normalised shapes", () => {
    expect(parseLedgerRecord(ledgerRecord(7), "TESTNET")).toEqual({
      sequence: 7,
      closedAt: "2026-12-22T12:00:00.000Z",
      baseFee: "100",
      baseReserve: "5000000",
      baseFeeInStroops: "100",
      baseReserveInStroops: "5000000",
      networkId: "TESTNET",
    });
    expect(
      parseLedgerRecord({ sequence: 8, closedAt: "2026-12-22T12:00:05Z", baseFeeInStroops: "200" })
    ).toMatchObject({ sequence: 8, baseFee: "200", baseReserve: null });
    expect(parseLedgerRecord(9)).toMatchObject({ sequence: 9, baseFee: null });
    expect(parseLedgerRecord({ sequence: "nope" })).toBeNull();
    expect(parseLedgerRecord(null)).toBeNull();
  });
});

describe("createLedgerClock", () => {
  it("fans one stream out to many consumers with cadence and condition", () => {
    const manager = fakeManager();
    const clock = createLedgerClock({
      manager,
      horizonUrl: "https://horizon-testnet.stellar.org",
      networkId: "TESTNET",
      visibilityTarget: fakeVisibility(),
    });
    const every = [];
    const everyThree = [];
    const evenOnly = [];
    clock.subscribe((ledger) => every.push(ledger.sequence));
    clock.subscribe((ledger) => everyThree.push(ledger.sequence), { every: 3 });
    clock.subscribe((ledger) => evenOnly.push(ledger.sequence), {
      condition: (ledger) => ledger.sequence % 2 === 0,
    });

    clock.start();
    expect(manager.subscribe).toHaveBeenCalledTimes(1);
    expect(manager.latest().descriptor).toMatchObject({
      horizonUrl: "https://horizon-testnet.stellar.org",
      path: "/ledgers",
      cursor: "now",
      networkId: "TESTNET",
      essential: true,
    });
    manager.setState({ status: "open" });
    for (const sequence of [10, 11, 12, 13, 14, 15, 16]) manager.emit(sequence);

    expect(every).toEqual([10, 11, 12, 13, 14, 15, 16]);
    expect(everyThree).toEqual([10, 13, 16]);
    expect(evenOnly).toEqual([10, 12, 14, 16]);
    expect(clock.getLatest()).toMatchObject({
      sequence: 16,
      baseFee: "100",
      baseReserve: "5000000",
      networkId: "TESTNET",
    });
    expect(clock.getState()).toMatchObject({ mode: "stream", status: "open" });
    clock.stop();
  });

  it("ignores duplicate and out-of-order ledgers and reports skipped", () => {
    const manager = fakeManager();
    const clock = createLedgerClock({ manager, networkId: "TESTNET", visibilityTarget: null });
    const seen = [];
    clock.subscribe((ledger) => seen.push([ledger.sequence, ledger.skipped]));
    clock.start();
    manager.emit(10);
    manager.emit(10);
    manager.emit(9);
    manager.emit(14);
    expect(seen).toEqual([
      [10, 0],
      [14, 3],
    ]);
    clock.stop();
  });

  it("isolates a throwing consumer and unsubscribes cleanly", () => {
    const manager = fakeManager();
    const clock = createLedgerClock({ manager, visibilityTarget: null });
    const seen = [];
    clock.subscribe(() => {
      throw new Error("consumer bug");
    });
    const unsubscribe = clock.subscribe((ledger) => seen.push(ledger.sequence));
    clock.start();
    manager.emit(1);
    manager.emit(2);
    expect(seen).toEqual([1, 2]);
    unsubscribe();
    manager.emit(3);
    expect(seen).toEqual([1, 2]);
    clock.stop();
  });

  it("coalesces ticks while a consumer promise is pending", async () => {
    const manager = fakeManager();
    const clock = createLedgerClock({ manager, visibilityTarget: null });
    const seen = [];
    let release;
    clock.subscribe((ledger) => {
      seen.push(ledger.sequence);
      if (ledger.sequence === 1) {
        return new Promise((resolve) => {
          release = resolve;
        });
      }
      return undefined;
    });
    clock.start();
    manager.emit(1);
    manager.emit(2);
    manager.emit(3);
    manager.emit(4);
    expect(seen).toEqual([1]);
    release();
    await flush();
    // One coalesced delivery of the newest ledger, no stacking of 2 and 3.
    expect(seen).toEqual([1, 4]);
    manager.emit(5);
    expect(seen).toEqual([1, 4, 5]);
    clock.stop();
  });

  it("delivers the current latest immediately to a late subscriber", () => {
    const manager = fakeManager();
    const clock = createLedgerClock({ manager, visibilityTarget: null });
    clock.start();
    manager.emit(20);
    const seen = [];
    clock.subscribe((ledger) => seen.push(ledger.sequence));
    const waiting = [];
    clock.subscribe((ledger) => waiting.push(ledger.sequence), { immediate: false });
    expect(seen).toEqual([20]);
    expect(waiting).toEqual([]);
    manager.emit(21);
    expect(seen).toEqual([20, 21]);
    expect(waiting).toEqual([21]);
    clock.stop();
  });

  it("falls back to a single polling loop when the stream fails, then recovers", async () => {
    const manager = fakeManager();
    const timers = fakeTimers();
    let sequence = 100;
    const fetchLatestLedger = vi.fn(async () => ledgerRecord(sequence));
    const clock = createLedgerClock({
      manager,
      networkId: "TESTNET",
      fetchLatestLedger,
      pollMs: 5000,
      streamRetryMs: 30000,
      visibilityTarget: null,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });
    const seen = [];
    clock.subscribe((ledger) => seen.push(ledger.sequence));
    clock.start();
    await flush(); // seed fetch
    expect(seen).toEqual([100]);

    manager.setState({ status: "failed", error: new Error("stream down") });
    await flush(); // entry poll, same ledger deduped
    expect(clock.getState()).toMatchObject({ mode: "polling", status: "polling" });
    expect(seen).toEqual([100]);

    sequence = 101;
    await timers.runNext(); // poll timer (scheduled before the retry timer)
    expect(seen).toEqual([100, 101]);

    // The retry timer asks the manager to reconnect; an open state ends polling.
    await timers.runByMs(30000); // stream retry
    expect(manager.latest().retry).toHaveBeenCalled();
    manager.setState({ status: "open" });
    expect(clock.getState()).toMatchObject({ mode: "stream", status: "open" });
    const fetches = fetchLatestLedger.mock.calls.length;
    sequence = 102;
    manager.emit(102);
    expect(seen).toEqual([100, 101, 102]);
    expect(fetchLatestLedger.mock.calls.length).toBe(fetches);
    clock.stop();
  });

  it("polls from the start when subscribing throws or no manager exists", async () => {
    const timers = fakeTimers();
    const fetchLatestLedger = vi.fn(async () => ledgerRecord(50));
    const clock = createLedgerClock({
      manager: {
        subscribe: () => {
          throw new Error("no streaming here");
        },
      },
      fetchLatestLedger,
      visibilityTarget: null,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });
    const seen = [];
    clock.subscribe((ledger) => seen.push(ledger.sequence));
    clock.start();
    expect(clock.getState().error).toContain("no streaming here");
    await flush();
    expect(seen).toEqual([50]);
    expect(clock.getState()).toMatchObject({ mode: "polling", error: null });
    clock.stop();

    const bare = createLedgerClock({
      fetchLatestLedger: async () => 60,
      visibilityTarget: null,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });
    const bareSeen = [];
    bare.subscribe((ledger) => bareSeen.push(ledger.sequence));
    bare.start();
    await flush();
    expect(bareSeen).toEqual([60]);
    expect(bare.getState().mode).toBe("polling");
    bare.stop();
  });

  it("pauses while hidden and delivers one catch-up tick when visible", async () => {
    const manager = fakeManager();
    const visibility = fakeVisibility();
    let sequence = 10;
    const fetchLatestLedger = vi.fn(async () => ledgerRecord(sequence));
    const clock = createLedgerClock({
      manager,
      networkId: "TESTNET",
      fetchLatestLedger,
      visibilityTarget: visibility,
    });
    const seen = [];
    clock.subscribe((ledger) =>
      seen.push([ledger.sequence, ledger.skipped, ledger.catchUp])
    );
    clock.start();
    await flush();
    manager.emit(11);
    expect(seen).toEqual([
      [10, 0, false],
      [11, 0, false],
    ]);

    visibility.set("hidden");
    expect(manager.latest().unsubscribed).toBe(true);
    expect(clock.getState()).toMatchObject({ paused: true, status: "paused" });
    // A record racing the pause is never delivered.
    manager.emit(12);
    expect(seen).toHaveLength(2);

    sequence = 20; // nine ledgers close while hidden
    visibility.set("visible");
    await flush();
    expect(manager.subscribe).toHaveBeenCalledTimes(2);
    expect(seen).toEqual([
      [10, 0, false],
      [11, 0, false],
      [20, 8, true],
    ]);
    clock.stop();
  });

  it("restarts on network change and never delivers the old network", async () => {
    const manager = fakeManager();
    const clock = createLedgerClock({
      manager,
      horizonUrl: "https://horizon-testnet.stellar.org",
      networkId: "TESTNET",
      visibilityTarget: null,
    });
    const seen = [];
    clock.subscribe((ledger) => seen.push([ledger.networkId, ledger.sequence]));
    clock.start();
    manager.emit(500);
    const oldSubscription = manager.latest();

    clock.restart({
      networkId: "FUTURENET",
      horizonUrl: "https://horizon-futurenet.stellar.org",
    });
    expect(oldSubscription.unsubscribed).toBe(true);
    expect(clock.getLatest()).toBeNull();
    expect(manager.latest().descriptor).toMatchObject({
      networkId: "FUTURENET",
      horizonUrl: "https://horizon-futurenet.stellar.org",
    });

    // Late record on the old subscription and an old-network tagged record
    // on the new one are both dropped.
    oldSubscription.handlers.onRecord(ledgerRecord(501));
    manager.emit(502, { networkId: "TESTNET" });
    expect(seen).toEqual([["TESTNET", 500]]);

    // The new network's sequence may be lower; it still delivers.
    manager.emit(42);
    expect(seen).toEqual([
      ["TESTNET", 500],
      ["FUTURENET", 42],
    ]);
    expect(clock.getState()).toMatchObject({ networkId: "FUTURENET" });
    clock.stop();
  });

  it("reports age from the close time and stops cleanly", () => {
    const manager = fakeManager();
    let nowMs = Date.parse("2026-12-22T12:00:07Z");
    const clock = createLedgerClock({
      manager,
      visibilityTarget: null,
      now: () => nowMs,
    });
    clock.start();
    manager.emit(1);
    expect(clock.getState().ageMs).toBe(7000);
    nowMs += 5000;
    expect(clock.getState().ageMs).toBe(12000);
    clock.stop();
    expect(manager.latest().unsubscribed).toBe(true);
    expect(clock.getState().status).toBe("stopped");
    manager.emit(2);
    expect(clock.getLatest().sequence).toBe(1);
  });
});
