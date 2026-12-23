import { describe, expect, it, vi } from "vitest";
import * as StellarSdk from "@stellar/stellar-sdk";
import { createStreamManager, streamDescriptorKey } from "./streamManager";
import { createPaymentStreamController } from "./paymentStream";
import { createAccountEffectsStream } from "./accountEffects";

const HORIZON = "https://horizon-testnet.stellar.org";
const OTHER_HORIZON = "https://horizon-futurenet.stellar.org";
const ACCOUNT = StellarSdk.Keypair.random().publicKey();

function fakeTransport() {
  const sources = [];
  const createEventSource = vi.fn((url) => {
    const listeners = new Map();
    const source = {
      url,
      readyState: 0,
      closed: 0,
      addEventListener(type, handler) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(handler);
      },
      close() {
        source.closed += 1;
        source.readyState = 2;
      },
      emit(type, event = {}) {
        for (const handler of listeners.get(type) ?? []) handler(event);
      },
      record(token, extra = {}) {
        source.emit("message", {
          data: JSON.stringify({ id: token, paging_token: token, type: "payment", ...extra }),
        });
      },
    };
    sources.push(source);
    return source;
  });
  return { sources, createEventSource };
}

function fakeScheduler() {
  const timers = [];
  let nextId = 1;
  return {
    timers,
    setTimeoutFn: (fn, delay) => {
      const id = nextId++;
      timers.push({ id, fn, delay });
      return id;
    },
    clearTimeoutFn: (id) => {
      const index = timers.findIndex((timer) => timer.id === id);
      if (index >= 0) timers.splice(index, 1);
    },
    runNext() {
      const timer = timers.shift();
      timer?.fn();
      return timer;
    },
  };
}

function fakeVisibility() {
  const listeners = new Set();
  return {
    hidden: false,
    addEventListener: (type, handler) => listeners.add(handler),
    removeEventListener: (type, handler) => listeners.delete(handler),
    setHidden(hidden) {
      this.hidden = hidden;
      for (const handler of [...listeners]) handler();
    },
    listenerCount: () => listeners.size,
  };
}

function harness(options = {}) {
  const transport = fakeTransport();
  const scheduler = fakeScheduler();
  const visibility = fakeVisibility();
  const manager = createStreamManager({
    createEventSource: transport.createEventSource,
    visibilityTarget: visibility,
    setTimeoutFn: scheduler.setTimeoutFn,
    clearTimeoutFn: scheduler.clearTimeoutFn,
    random: () => 0,
    ...options,
  });
  return { manager, scheduler, visibility, ...transport };
}

const descriptor = (extra = {}) => ({
  horizonUrl: HORIZON,
  path: `/accounts/${ACCOUNT}/payments`,
  account: ACCOUNT,
  networkId: "TESTNET",
  ...extra,
});

describe("streamDescriptorKey", () => {
  it("ignores cursor and query order, but not account or network", () => {
    const a = descriptor({ query: { limit: 50, join: "transactions" }, cursor: "1" });
    const b = descriptor({ query: { join: "transactions", limit: 50 }, cursor: "999" });
    expect(streamDescriptorKey(a)).toBe(streamDescriptorKey(b));
    expect(streamDescriptorKey(descriptor({ account: "GOTHER" }))).not.toBe(streamDescriptorKey(a));
    expect(streamDescriptorKey(descriptor({ networkId: "FUTURENET" }))).not.toBe(
      streamDescriptorKey(a)
    );
    expect(streamDescriptorKey(descriptor({ key: "mine" }))).toBe("mine");
  });
});

describe("sharing one connection", () => {
  it("multiplexes subscribers of the same descriptor onto one EventSource", () => {
    const { manager, sources } = harness();
    const first = [];
    const second = [];
    const states = [];
    const handleA = manager.subscribe(descriptor({ cursor: "10" }), {
      onRecord: (record) => first.push(record.paging_token),
      onState: (state) => states.push(state.status),
    });
    const handleB = manager.subscribe(descriptor({ cursor: "999" }), {
      onRecord: (record) => second.push(record.paging_token),
    });

    expect(sources).toHaveLength(1);
    expect(sources[0].url).toContain("cursor=10");
    expect(manager.size()).toBe(1);
    expect(handleA.key).toBe(handleB.key);
    expect(states).toEqual(["connecting"]);

    sources[0].emit("open");
    sources[0].record("11");
    expect(first).toEqual(["11"]);
    expect(second).toEqual(["11"]);
    expect(states).toEqual(["connecting", "open"]);
    expect(handleA.getState()).toMatchObject({ status: "open", lastToken: "11", attempt: 0 });

    expect(handleA.unsubscribe()).toBe(true);
    expect(sources[0].closed).toBe(0);
    sources[0].record("12");
    expect(first).toEqual(["11"]);
    expect(second).toEqual(["11", "12"]);

    expect(handleB.unsubscribe()).toBe(true);
    expect(sources[0].closed).toBe(1);
    expect(manager.size()).toBe(0);
    expect(manager.getState(descriptor())).toBeNull();
  });

  it("defaults the cursor to now, and omits it when cursor is null", () => {
    const { manager, sources } = harness();
    manager.subscribe(descriptor({ query: { limit: 50 } }), {});
    expect(sources[0].url).toBe(
      `${HORIZON}/accounts/${ACCOUNT}/payments?limit=50&cursor=now`
    );
    manager.subscribe(descriptor({ path: "/ledgers", cursor: null }), {});
    expect(sources[1].url).toBe(`${HORIZON}/ledgers`);
  });

  it("delivers a burst emitted synchronously while subscribing", () => {
    const scheduler = fakeScheduler();
    const manager = createStreamManager({
      visibilityTarget: null,
      setTimeoutFn: scheduler.setTimeoutFn,
      clearTimeoutFn: scheduler.clearTimeoutFn,
      createEventSource: () => ({
        addEventListener(type, handler) {
          if (type === "message") {
            handler({ data: JSON.stringify({ paging_token: "1", type: "payment" }) });
          }
        },
        close() {},
      }),
    });
    const records = [];
    manager.subscribe(descriptor(), { onRecord: (record) => records.push(record) });
    expect(records).toHaveLength(1);
  });

  it("delivers named event types besides message", () => {
    const { manager, sources } = harness();
    const records = [];
    manager.subscribe(descriptor({ eventTypes: ["trade"] }), {
      onRecord: (record) => records.push(record.paging_token),
    });
    sources[0].emit("trade", { data: JSON.stringify({ paging_token: "7" }) });
    expect(records).toEqual(["7"]);
  });
});

describe("reconnect, resume and de-duplication", () => {
  it("reconnects from the last token and drops replayed records", () => {
    const { manager, sources, scheduler } = harness();
    const records = [];
    const states = [];
    manager.subscribe(descriptor(), {
      onRecord: (record) => records.push(record.paging_token),
      onState: (state) => states.push(state),
    });
    sources[0].record("10");
    sources[0].record("11");
    sources[0].emit("error", { message: "connection reset" });

    expect(sources[0].closed).toBe(1); // manager closes it: no browser auto-reconnect race
    expect(states.at(-1)).toMatchObject({ status: "reconnecting", attempt: 1, lastToken: "11" });
    expect(manager.size()).toBe(0);

    scheduler.runNext();
    expect(sources).toHaveLength(2);
    expect(sources[1].url).toContain("cursor=11");

    sources[1].record("11"); // replayed after reconnect
    sources[1].record("12");
    expect(records).toEqual(["10", "11", "12"]);
    expect(states.at(-1)).toMatchObject({ status: "open", attempt: 0, error: null });
  });

  it("backs off exponentially with jitter, capped at maxDelayMs", () => {
    const { manager, sources, scheduler } = harness({
      baseDelayMs: 500,
      maxDelayMs: 1200,
      random: () => 0.5, // +250ms jitter each time
    });
    manager.subscribe(descriptor(), {});
    const delays = [];
    for (let i = 0; i < 4; i += 1) {
      sources.at(-1).emit("error", {});
      delays.push(scheduler.timers.at(-1).delay);
      scheduler.runNext();
    }
    // 500+250 jitter, then 1000+250 and 2000+250 both capped at 1200.
    expect(delays).toEqual([750, 1200, 1200, 1200]);
    expect(sources).toHaveLength(5);
  });

  it("treats unreadable JSON and a normal close as reconnectable failures", () => {
    const { manager, sources, scheduler } = harness();
    const states = [];
    manager.subscribe(descriptor(), { onState: (state) => states.push(state.status) });
    sources[0].emit("message", { data: "{not json" });
    expect(states.at(-1)).toBe("reconnecting");
    scheduler.runNext();
    sources[1].readyState = 2; // Horizon stream timeout
    sources[1].emit("error", {});
    expect(states.at(-1)).toBe("reconnecting");
    scheduler.runNext();
    sources[2].emit("close", {});
    expect(states.at(-1)).toBe("reconnecting");
  });

  it("reports failed after maxAttempts reconnects and manual retry clears it", () => {
    const { manager, sources, scheduler } = harness({ maxAttempts: 2 });
    const records = [];
    const handle = manager.subscribe(descriptor(), {
      onRecord: (record) => records.push(record.paging_token),
    });
    sources[0].record("5");
    sources[0].emit("error", {});
    scheduler.runNext();
    sources[1].emit("error", {});
    scheduler.runNext();
    sources[2].emit("error", { message: "still down" });

    expect(handle.getState()).toMatchObject({ status: "failed", attempt: 3 });
    expect(scheduler.timers).toHaveLength(0);

    expect(handle.retry()).toBe(true);
    expect(sources).toHaveLength(4);
    expect(sources[3].url).toContain("cursor=5"); // resume token kept
    expect(handle.getState()).toMatchObject({ status: "connecting", attempt: 0 });
    sources[3].record("6");
    expect(records).toEqual(["5", "6"]);
    expect(handle.retry()).toBe(false); // already live

    sources[3].emit("error", {});
    scheduler.runNext();
    sources[4].emit("error", {});
    scheduler.runNext();
    sources[5].emit("error", {});
    expect(handle.getState().status).toBe("failed");
    expect(manager.retry(descriptor())).toBe(true);
    expect(sources).toHaveLength(7);
    expect(manager.retry(descriptor({ path: "/nope" }))).toBe(false);
  });

  it("resets a rejected cursor to now once, then backs off normally", () => {
    const { manager, sources, scheduler } = harness();
    const states = [];
    manager.subscribe(descriptor({ cursor: "999999" }), {
      onState: (state) => states.push(state),
    });
    expect(sources[0].url).toContain("cursor=999999");
    sources[0].emit("error", { status: 400, message: "bad cursor" });

    expect(sources).toHaveLength(2); // immediate reconnect, no backoff timer
    expect(sources[1].url).toContain("cursor=now");
    expect(states.at(-1)).toMatchObject({ status: "connecting", cursorReset: true, attempt: 0 });

    sources[1].emit("error", { status: 400, message: "bad cursor" });
    expect(sources).toHaveLength(2);
    expect(states.at(-1)).toMatchObject({ status: "reconnecting", attempt: 1 });
    expect(scheduler.timers).toHaveLength(1);
  });
});

describe("tab visibility", () => {
  it("pauses hidden streams and resumes from the last token when visible", () => {
    const { manager, sources, visibility } = harness();
    const records = [];
    const states = [];
    manager.subscribe(descriptor(), {
      onRecord: (record) => records.push(record.paging_token),
      onState: (state) => states.push(state.status),
    });
    sources[0].record("10");

    visibility.setHidden(true);
    expect(sources[0].closed).toBe(1);
    expect(states.at(-1)).toBe("paused");
    expect(manager.size()).toBe(0);

    visibility.setHidden(false);
    expect(sources).toHaveLength(2);
    expect(sources[1].url).toContain("cursor=10");
    sources[1].record("11"); // arrived while hidden, delivered on resume
    expect(records).toEqual(["10", "11"]);
  });

  it("starts paused when subscribing while hidden", () => {
    const { manager, sources, visibility } = harness();
    visibility.hidden = true;
    const handle = manager.subscribe(descriptor(), {});
    expect(sources).toHaveLength(0);
    expect(handle.getState().status).toBe("paused");
    visibility.setHidden(false);
    expect(sources).toHaveLength(1);
  });
});

describe("account and network teardown", () => {
  it("closeAccount closes only that account's streams", () => {
    const { manager, sources } = harness();
    const states = [];
    manager.subscribe(descriptor(), { onState: (state) => states.push(state.status) });
    manager.subscribe(descriptor({ account: "GOTHER", path: "/accounts/GOTHER/payments" }), {});
    expect(manager.closeAccount(ACCOUNT)).toBe(1);
    expect(states.at(-1)).toBe("closed");
    expect(sources[0].closed).toBe(1);
    expect(sources[1].closed).toBe(0);
    expect(manager.closeAll()).toBe(1);
    expect(manager.size()).toBe(0);
  });

  it("setNetwork reopens against the new Horizon and isolates old records", () => {
    const { manager, sources } = harness();
    const records = [];
    const handle = manager.subscribe(descriptor(), {
      onRecord: (record) => records.push(record.paging_token),
    });
    // Already on the target network: untouched by the switch.
    manager.subscribe(
      descriptor({ horizonUrl: OTHER_HORIZON, networkId: "FUTURENET", path: "/ledgers" }),
      {}
    );
    sources[0].record("10");

    expect(manager.setNetwork("FUTURENET", OTHER_HORIZON)).toBe(1);
    expect(sources[0].closed).toBe(1);
    expect(sources[1].closed).toBe(0);
    expect(sources).toHaveLength(3);
    expect(sources[2].url).toContain(`${OTHER_HORIZON}/accounts/${ACCOUNT}/payments`);
    expect(sources[2].url).toContain("cursor=now"); // resume state reset
    expect(handle.getState()).toMatchObject({ networkId: "FUTURENET", lastToken: null });

    sources[0].record("11"); // late record from the previous network
    expect(records).toEqual(["10"]);
    sources[2].record("10"); // same token on the new network is not a duplicate
    expect(records).toEqual(["10", "10"]);
  });
});

describe("connection cap", () => {
  it("closes the LRU non-essential stream first", () => {
    const { manager, sources } = harness({ maxConnections: 2 });
    const evicted = [];
    manager.subscribe(descriptor({ path: "/a" }), {
      onState: (state) => evicted.push(state.status),
    });
    manager.subscribe(descriptor({ path: "/b", essential: true }), {});
    sources[0].record("1"); // /a is now most-recently used... but /b is essential
    manager.subscribe(descriptor({ path: "/c" }), {});

    expect(evicted.at(-1)).toBe("closed");
    expect(sources[0].closed).toBe(1);
    expect(sources[1].closed).toBe(0);
    expect(manager.size()).toBe(2);
    expect(manager.getState(descriptor({ path: "/a" }))).toBeNull();
  });

  it("refuses a non-essential stream when all active streams are essential", () => {
    const { manager, sources } = harness({ maxConnections: 1 });
    const essential = manager.subscribe(descriptor({ path: "/a", essential: true }), {});
    const states = [];
    const refused = manager.subscribe(descriptor({ path: "/b" }), {
      onState: (state) => states.push(state),
    });
    expect(sources).toHaveLength(1);
    expect(refused.getState().status).toBe("failed");
    expect(refused.getState().error.message).toContain("connection cap");
    expect(states.at(-1).status).toBe("failed");

    // An essential subscriber may exceed the cap instead.
    const extra = manager.subscribe(descriptor({ path: "/c", essential: true }), {});
    expect(extra.getState().status).toBe("connecting");
    expect(manager.size()).toBe(2);

    essential.unsubscribe();
    extra.unsubscribe();
    expect(refused.retry()).toBe(true); // slot freed: subscription now binds
    expect(refused.getState().status).toBe("connecting");
    expect(sources.at(-1).url).toContain("/b");
  });
});

describe("payment controller on the manager", () => {
  it("maps manager states onto open/error/closed and resumes after failure", () => {
    const { manager, sources, scheduler, visibility } = harness();
    const controller = createPaymentStreamController({
      manager,
      gatewayAvailable: async () => false,
      horizonUrlFor: () => HORIZON,
    });
    controller.start({ publicKey: ACCOUNT, networkId: "TESTNET" });
    return Promise.resolve().then(() => {
      expect(sources).toHaveLength(1);
      expect(sources[0].url).toContain(`/accounts/${ACCOUNT}/payments`);
      expect(controller.getState()).toMatchObject({ status: "open", failure: null });

      const payment = (token) => ({
        id: token,
        paging_token: token,
        type: "payment",
        from: ACCOUNT,
        to: ACCOUNT,
        amount: "1.0000000",
        asset_type: "native",
        transaction_hash: "a".repeat(64),
        created_at: "2026-11-20T12:00:00Z",
      });
      sources[0].emit("message", { data: JSON.stringify(payment("1-0")) });
      expect(controller.getRecords().map((record) => record.id)).toEqual(["1-0"]);

      sources[0].emit("error", { message: "connection reset" });
      expect(controller.getState().status).toBe("error");
      expect(controller.getState().failure).toContain("reconnecting, attempt 1");
      expect(controller.isOpen()).toBe(true);

      scheduler.runNext();
      expect(sources[1].url).toContain("cursor=1-0");
      sources[1].emit("message", { data: JSON.stringify(payment("1-0")) }); // replay
      sources[1].emit("message", { data: JSON.stringify(payment("2-0")) });
      expect(controller.getRecords().map((record) => record.id)).toEqual(["2-0", "1-0"]);
      expect(controller.getState()).toMatchObject({ status: "open", failure: null });

      visibility.setHidden(true);
      expect(controller.getState()).toMatchObject({ status: "closed", reason: "tab-hidden" });
      visibility.setHidden(false);
      expect(controller.getState()).toMatchObject({ status: "open", reason: null });
      expect(sources.at(-1).url).toContain("cursor=2-0");

      expect(controller.stop("disconnect")).toBe(true);
      expect(controller.isOpen()).toBe(false);
      expect(manager.size()).toBe(0);
    });
  });
});

describe("account effects stream", () => {
  it("streams labelled effects for the account and de-duplicates them", () => {
    const { manager, sources } = harness();
    const changes = [];
    const stream = createAccountEffectsStream({
      manager,
      horizonUrl: HORIZON,
      publicKey: ACCOUNT,
      networkId: "TESTNET",
      onChange: (effects, state) => changes.push({ effects, state }),
    });
    expect(stream.getState().status).toBe("idle");
    stream.start();
    stream.start(); // idempotent
    expect(sources).toHaveLength(1);
    expect(sources[0].url).toContain(`/accounts/${ACCOUNT}/effects`);

    const effect = {
      type: "trustline_created",
      paging_token: "9-1",
      asset_type: "credit_alphanum4",
      asset_code: "USDC",
      asset_issuer: "GISSUER",
    };
    sources[0].emit("message", { data: JSON.stringify(effect) });
    sources[0].emit("message", { data: JSON.stringify(effect) });

    expect(stream.getEffects()).toHaveLength(1);
    expect(stream.getEffects()[0].label).toBe("Trustline created for USDC:GISSUER");
    expect(stream.getState().status).toBe("open");
    expect(changes.at(-1).effects).toHaveLength(1);

    expect(stream.stop()).toBe(true);
    expect(stream.getState().status).toBe("closed");
    expect(manager.size()).toBe(0);
  });
});
