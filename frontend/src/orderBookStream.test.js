import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HIGHLIGHT_DURATION_MS,
  addRational,
  aggregateDepth,
  checkPrefillDrift,
  compareRational,
  createOrderBookStream,
  diffBookRows,
  formatRational,
  highlightDurationMs,
  isStale,
  loadOrderBookOnce,
  makeRational,
  mapTradeRecord,
  orderBookRowKey,
  orderBookStreamDescriptors,
  parseRational,
  rationalToString,
  recordPrefill,
} from "./orderBookStream.js";

const ISSUER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const PAIR = {
  selling: { isNative: true },
  buying: { isNative: false, code: "USDC", issuer: ISSUER },
};
const OTHER_PAIR = {
  selling: { isNative: false, code: "USDC", issuer: ISSUER },
  buying: { isNative: true },
};

function bookPayload(overrides = {}) {
  return {
    bids: [
      { price: "0.5000000", amount: "120.0000000", price_r: { n: 1, d: 2 } },
      { price: "0.4900000", amount: "80.0000000", price_r: { n: 49, d: 100 } },
    ],
    asks: [
      { price: "0.5100000", amount: "60.0000000", price_r: { n: 51, d: 100 } },
      { price: "0.5200000", amount: "40.0000000", price_r: { n: 52, d: 100 } },
    ],
    ...overrides,
  };
}

function tradeRecord(overrides = {}) {
  return {
    id: "trade-1",
    paging_token: "100-1",
    ledger_close_time: "2026-12-22T22:00:00Z",
    offer_id: "42",
    base_account: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    base_amount: "10.0000000",
    base_asset_type: "native",
    counter_account: "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBRY",
    counter_amount: "5.1000000",
    counter_asset_type: "credit_alphanum4",
    counter_asset_code: "USDC",
    counter_asset_issuer: ISSUER,
    price: { n: 51, d: 100 },
    base_is_seller: true,
    ...overrides,
  };
}

/** Fake #770 stream manager: records subscriptions, delivers on demand. */
function fakeManager() {
  const subscriptions = [];
  return {
    subscriptions,
    subscribe(descriptor, handlers) {
      const subscription = {
        descriptor,
        handlers,
        unsubscribed: false,
        retried: false,
        key: `${descriptor.path}:${JSON.stringify(descriptor.query)}`,
        unsubscribe() {
          this.unsubscribed = true;
        },
        retry() {
          this.retried = true;
        },
        getState() {
          return { status: "open", attempt: 0, lastToken: null, error: null };
        },
      };
      subscriptions.push(subscription);
      return subscription;
    },
    byPath(path) {
      return subscriptions.filter((sub) => sub.descriptor.path === path);
    },
    latest(path) {
      return this.byPath(path).at(-1);
    },
  };
}

function makeStream(overrides = {}) {
  const manager = overrides.manager ?? fakeManager();
  const updates = [];
  const states = [];
  const stream = createOrderBookStream({
    manager,
    horizonUrl: "https://horizon-testnet.stellar.org",
    networkId: "testnet",
    pair: PAIR,
    onUpdate: (snapshot) => updates.push(snapshot),
    onState: (snapshot) => states.push(snapshot),
    ...overrides,
  });
  return { manager, stream, updates, states };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("exact rational arithmetic", () => {
  it("parses decimals, fractions, and price_r objects exactly", () => {
    expect(parseRational("0.5000000")).toEqual({ n: 1n, d: 2n });
    expect(parseRational("7/3")).toEqual({ n: 7n, d: 3n });
    expect(parseRational("-6/4")).toEqual({ n: -3n, d: 2n });
    expect(parseRational({ n: 51, d: 100 })).toEqual({ n: 51n, d: 100n });
    expect(parseRational("120.0000000")).toEqual({ n: 120n, d: 1n });
    expect(parseRational(".5")).toEqual({ n: 1n, d: 2n });
    expect(parseRational("1e-7")).toEqual({ n: 1n, d: 10000000n });
  });

  it("keeps large fraction terms exact beyond float precision", () => {
    const big = parseRational(
      "999999999999999999999999999989/999999999999999999999999999937"
    );
    expect(big.n).toBe(999999999999999999999999999989n);
    expect(big.d).toBe(999999999999999999999999999937n);
    // Indistinguishable from 1 as a float; exact comparison still orders it.
    expect(compareRational(big, "1")).toBe(1);
    expect(
      compareRational(
        big,
        "999999999999999999999999999988/999999999999999999999999999937"
      )
    ).toBe(1);
    expect(compareRational("1/3", "333333333333333333/1000000000000000000")).toBe(1);
  });

  it("adds and compares without floating point", () => {
    expect(addRational("0.1", "0.2")).toEqual({ n: 3n, d: 10n });
    expect(formatRational(addRational("0.1", "0.2"))).toBe("0.3");
    expect(compareRational("1/2", "0.5")).toBe(0);
    expect(compareRational("2/3", "3/4")).toBe(-1);
    expect(makeRational(6n, -4n)).toEqual({ n: -3n, d: 2n });
    expect(rationalToString("6/4")).toBe("3/2");
  });

  it("formats trimmed decimals, rounding half-up only for display", () => {
    expect(formatRational("0.5000000")).toBe("0.5");
    expect(formatRational("1/3", { decimals: 10 })).toBe("0.3333333333");
    expect(formatRational("2/3", { decimals: 4 })).toBe("0.6667");
    expect(formatRational("-1/8")).toBe("-0.125");
    expect(formatRational("5/2", { decimals: 2, trim: false })).toBe("2.50");
    expect(formatRational("0")).toBe("0");
  });

  it("refuses floats and malformed values", () => {
    expect(() => parseRational(0.5)).toThrow(/exact integer/);
    expect(() => parseRational("1/0")).toThrow(/denominator/);
    expect(() => parseRational("abc")).toThrow(/not an exact/);
    expect(() => parseRational(null)).toThrow(/must be/);
  });
});

describe("aggregateDepth", () => {
  it("aggregates cumulative depth with fraction prices", () => {
    const depth = aggregateDepth({
      bids: [
        { price: "0.3333333", amount: "10.0000000", price_r: { n: 1, d: 3 } },
        { price: "0.2500000", amount: "5.5000000", price_r: { n: 1, d: 4 } },
      ],
      asks: [
        { price: "0.5000000", amount: "4.0000000", price_r: { n: 1, d: 2 } },
        { price: "0.6666667", amount: "6.0000000", price_r: { n: 2, d: 3 } },
      ],
    });

    expect(depth.bids.map((row) => row.cumulativeAmount)).toEqual(["10", "15.5"]);
    expect(depth.asks.map((row) => row.cumulativeAmount)).toEqual(["4", "10"]);
    expect(depth.bids[0].priceRational).toEqual({ n: 1n, d: 3n });
    expect(depth.totalBidAmount).toEqual({ n: 31n, d: 2n });
    expect(depth.isEmpty).toBe(false);
    expect(depth.crossed).toBe(false);
    expect(depth.locked).toBe(false);
  });

  it("computes exact mid price, spread, and spread percentage", () => {
    // best bid 1/3, best ask 1/2 -> mid 5/12, spread 1/6, spread% 40%.
    const depth = aggregateDepth({
      bids: [{ price: "0.3333333", amount: "1", price_r: { n: 1, d: 3 } }],
      asks: [{ price: "0.5", amount: "1", price_r: { n: 1, d: 2 } }],
    });
    expect(depth.midPrice).toEqual({ n: 5n, d: 12n });
    expect(depth.spread).toEqual({ n: 1n, d: 6n });
    expect(depth.spreadPercent).toEqual({ n: 40n, d: 1n });
    expect(depth.spreadPercentText).toBe("40%");
    expect(depth.midPriceText).toBe("0.4166666667");
  });

  it("returns null mid/spread when a side is empty", () => {
    const oneSided = aggregateDepth({ bids: bookPayload().bids, asks: [] });
    expect(oneSided.bestAsk).toBeNull();
    expect(oneSided.midPrice).toBeNull();
    expect(oneSided.spread).toBeNull();
    expect(oneSided.spreadPercent).toBeNull();
    expect(oneSided.spreadText).toBeNull();
    expect(oneSided.isEmpty).toBe(false);

    const empty = aggregateDepth({ bids: [], asks: [] });
    expect(empty.isEmpty).toBe(true);
    expect(empty.midPrice).toBeNull();
    expect(empty.totalBidAmount).toEqual({ n: 0n, d: 1n });
  });

  it("flags crossed and locked books, keeping the signed spread", () => {
    const crossed = aggregateDepth({
      bids: [{ price: "0.52", amount: "1", price_r: { n: 52, d: 100 } }],
      asks: [{ price: "0.51", amount: "1", price_r: { n: 51, d: 100 } }],
    });
    expect(crossed.crossed).toBe(true);
    expect(crossed.locked).toBe(false);
    expect(crossed.spread).toEqual({ n: -1n, d: 100n });

    const locked = aggregateDepth({
      bids: [{ price: "0.51", amount: "1", price_r: { n: 51, d: 100 } }],
      asks: [{ price: "0.51", amount: "1", price_r: { n: 51, d: 100 } }],
    });
    expect(locked.locked).toBe(true);
    expect(locked.crossed).toBe(false);
    expect(locked.spread).toEqual({ n: 0n, d: 1n });
    expect(locked.spreadPercentText).toBe("0%");
  });

  it("caps levels and rejects non-positive prices", () => {
    const many = {
      bids: Array.from({ length: 15 }, (_, i) => ({
        price: `0.${90 - i}`,
        amount: "1",
      })),
      asks: [],
    };
    expect(aggregateDepth(many).bids).toHaveLength(10);
    expect(aggregateDepth(many, 3).bids).toHaveLength(3);
    expect(() =>
      aggregateDepth({ bids: [{ price: "0", amount: "1" }], asks: [] })
    ).toThrow(/positive/);
  });
});

describe("diffBookRows and highlight", () => {
  it("marks added, removed, and amount-changed rows by exact price", () => {
    const prev = aggregateDepth(bookPayload());
    const next = aggregateDepth(
      bookPayload({
        bids: [
          { price: "0.5", amount: "121.0000000", price_r: { n: 2, d: 4 } },
          { price: "0.48", amount: "10", price_r: { n: 48, d: 100 } },
        ],
      })
    );
    const changed = diffBookRows(prev, next);
    expect(changed.has("bid:1/2")).toBe(true); // amount changed, same price
    expect(changed.has("bid:49/100")).toBe(true); // removed
    expect(changed.has("bid:12/25")).toBe(true); // added (48/100 reduced)
    expect(changed.has("ask:51/100")).toBe(false); // untouched
    expect(diffBookRows(null, prev).size).toBe(4);
    expect(diffBookRows(prev, prev).size).toBe(0);
    expect(orderBookRowKey("ask", { price: "0.5100000" })).toBe("ask:51/100");
  });

  it("respects reduced motion", () => {
    expect(highlightDurationMs(true)).toBe(0);
    expect(highlightDurationMs({ matches: true })).toBe(0);
    expect(highlightDurationMs(false)).toBe(HIGHLIGHT_DURATION_MS);
    expect(highlightDurationMs(undefined)).toBe(HIGHLIGHT_DURATION_MS);
  });
});

describe("stream descriptors", () => {
  it("builds Horizon order_book and trades descriptors for a native pair", () => {
    const { book, trades, pair } = orderBookStreamDescriptors({
      horizonUrl: "https://horizon-testnet.stellar.org",
      pair: PAIR,
      networkId: "testnet",
    });
    expect(pair.pairKey).toBe(`native/USDC:${ISSUER}`);
    expect(book.path).toBe("/order_book");
    expect(book.query).toEqual({
      selling_asset_type: "native",
      buying_asset_type: "credit_alphanum4",
      buying_asset_code: "USDC",
      buying_asset_issuer: ISSUER,
      limit: "10",
    });
    expect(book.cursor).toBeNull(); // manager omits the param entirely
    expect(trades.path).toBe("/trades");
    expect(trades.query).toEqual({
      base_asset_type: "native",
      counter_asset_type: "credit_alphanum4",
      counter_asset_code: "USDC",
      counter_asset_issuer: ISSUER,
    });
    expect(trades.cursor).toBe("now");
    expect(book.networkId).toBe("testnet");
  });

  it("accepts SDK-asset-shaped and string descriptors, refuses same asset", () => {
    const sdkNative = {
      isNative: () => true,
      getCode: () => "XLM",
      getIssuer: () => null,
    };
    const { pair } = orderBookStreamDescriptors({
      horizonUrl: "https://example.org",
      pair: { selling: sdkNative, buying: `LONGASSETCODE:${ISSUER}` },
    });
    expect(pair.buying.assetType).toBe("credit_alphanum12");
    expect(() =>
      orderBookStreamDescriptors({
        horizonUrl: "https://example.org",
        pair: { selling: "XLM", buying: { isNative: true } },
      })
    ).toThrow(/different assets/);
  });
});

describe("createOrderBookStream", () => {
  it("subscribes both streams and replaces the book atomically per update", () => {
    const { manager, stream, updates } = makeStream();
    expect(manager.subscriptions).toHaveLength(2);
    expect(stream.getState().status).toBe("connecting");
    expect(stream.getState().book).toBeNull();

    manager.latest("/order_book").handlers.onRecord(bookPayload());
    let state = stream.getState();
    expect(state.version).toBe(1);
    expect(state.bookStatus).toBe("open");
    // Combined status is the worst of the two sub-streams: the tape is
    // still connecting until the manager reports it open.
    expect(state.status).toBe("connecting");
    manager.latest("/trades").handlers.onState({ status: "open", attempt: 0 });
    expect(stream.getState().status).toBe("open");
    expect(state.book.bestBid.priceText).toBe("0.5");
    expect(state.book.spreadText).toBe("0.01");
    expect(state.changedKeys.size).toBe(4);
    expect(updates.at(-1).version).toBe(1);

    // A malformed record must not clobber the good book or bump version.
    manager.latest("/order_book").handlers.onRecord({ bids: [{ price: "x" }], asks: [] });
    state = stream.getState();
    expect(state.version).toBe(1);
    expect(state.book.bestBid.priceText).toBe("0.5");
    expect(state.error).toBeInstanceOf(Error);

    manager.latest("/order_book").handlers.onRecord(
      bookPayload({
        asks: [{ price: "0.53", amount: "1", price_r: { n: 53, d: 100 } }],
      })
    );
    state = stream.getState();
    expect(state.version).toBe(2);
    expect(state.book.bestAsk.priceText).toBe("0.53");
    expect(state.changedKeys.has("ask:53/100")).toBe(true);
    expect(state.changedKeys.has("bid:1/2")).toBe(false);
    stream.stop();
  });

  it("throttles onUpdate with trailing delivery of the latest state", () => {
    vi.useFakeTimers();
    vi.setSystemTime(100000);
    const { manager, stream, updates } = makeStream({ throttleMs: 250 });
    const deliver = (askPrice) =>
      manager.latest("/order_book").handlers.onRecord(
        bookPayload({
          asks: [{ price: askPrice, amount: "1", price_r: undefined }],
        })
      );

    deliver("0.51"); // leading edge: immediate
    expect(updates).toHaveLength(1);
    expect(updates[0].version).toBe(1);

    vi.advanceTimersByTime(50);
    deliver("0.52");
    vi.advanceTimersByTime(50);
    deliver("0.53");
    deliver("0.54");
    expect(updates).toHaveLength(1); // burst coalesced

    vi.advanceTimersByTime(150); // trailing edge at 250ms from first emit
    expect(updates).toHaveLength(2);
    expect(updates[1].version).toBe(4); // latest, not an intermediate
    expect(updates[1].book.bestAsk.priceText).toBe("0.54");

    vi.advanceTimersByTime(1000);
    expect(updates).toHaveLength(2); // no phantom trailing emit
    stream.stop();
  });

  it("bounds the trade tape, newest first, with side/price/amount/time", () => {
    const { manager, stream } = makeStream({ tapeLimit: 3, throttleMs: 0 });
    const tradesSub = manager.latest("/trades");
    for (let i = 1; i <= 5; i += 1) {
      tradesSub.handlers.onRecord(
        tradeRecord({ id: `trade-${i}`, paging_token: `${100 + i}-1` })
      );
    }
    const { trades } = stream.getState();
    expect(trades.map((trade) => trade.id)).toEqual(["trade-5", "trade-4", "trade-3"]);
    expect(trades[0].side).toBe("sell"); // base (selling) asset was sold
    expect(trades[0].price).toEqual({ n: 51n, d: 100n });
    expect(trades[0].amountText).toBe("10");
    expect(trades[0].counterAmountText).toBe("5.1");
    expect(trades[0].time).toBe("2026-12-22T22:00:00Z");

    // Duplicate delivery (reconnect overlap) is dropped.
    tradesSub.handlers.onRecord(tradeRecord({ id: "trade-5" }));
    expect(stream.getState().trades).toHaveLength(3);

    tradesSub.handlers.onRecord(
      tradeRecord({ id: "trade-6", base_is_seller: false })
    );
    expect(stream.getState().trades[0].side).toBe("buy");
    stream.stop();
  });

  it("flips reversed-orientation trade records into the pair convention", () => {
    const trade = mapTradeRecord(
      tradeRecord({
        base_asset_type: "credit_alphanum4",
        base_asset_code: "USDC",
        base_asset_issuer: ISSUER,
        base_amount: "5.1000000",
        counter_asset_type: "native",
        counter_asset_code: undefined,
        counter_asset_issuer: undefined,
        counter_amount: "10.0000000",
        price: { n: 100, d: 51 },
        base_is_seller: true,
      }),
      PAIR
    );
    expect(trade.price).toEqual({ n: 51n, d: 100n });
    expect(trade.amountText).toBe("10");
    expect(trade.side).toBe("buy"); // counter (selling asset) was bought
  });

  it("pair switch unsubscribes old first, clears state, ignores late records", () => {
    const { manager, stream, states } = makeStream({ throttleMs: 0 });
    manager.latest("/order_book").handlers.onRecord(bookPayload());
    manager.latest("/trades").handlers.onRecord(tradeRecord());
    expect(stream.getState().book).not.toBeNull();
    const oldSubs = [...manager.subscriptions];

    stream.setPair(OTHER_PAIR, { networkId: "public" });

    expect(oldSubs.every((sub) => sub.unsubscribed)).toBe(true);
    const cleared = states.at(-1);
    expect(cleared.book).toBeNull();
    expect(cleared.trades).toEqual([]);
    expect(cleared.pairKey).toBe(`USDC:${ISSUER}/native`);
    expect(cleared.networkId).toBe("public");
    expect(manager.subscriptions).toHaveLength(4);
    expect(manager.latest("/order_book").descriptor.query.selling_asset_code).toBe("USDC");
    expect(manager.latest("/order_book").descriptor.networkId).toBe("public");

    // A late record from the old pair must never surface.
    const versionBefore = stream.getState().version;
    oldSubs[0].handlers.onRecord(bookPayload());
    oldSubs[1].handlers.onRecord(tradeRecord({ id: "stale-trade" }));
    expect(stream.getState().book).toBeNull();
    expect(stream.getState().trades).toEqual([]);
    expect(stream.getState().version).toBe(versionBefore);

    manager.latest("/order_book").handlers.onRecord(bookPayload());
    expect(stream.getState().version).toBe(versionBefore + 1); // monotonic
    stream.stop();
  });

  it("stop tears down and ignores late records; retry delegates", () => {
    const { manager, stream } = makeStream();
    stream.retry();
    expect(manager.subscriptions.every((sub) => sub.retried)).toBe(true);

    stream.stop();
    expect(manager.subscriptions.every((sub) => sub.unsubscribed)).toBe(true);
    expect(stream.getState().status).toBe("closed");
    manager.latest("/order_book").handlers.onRecord(bookPayload());
    expect(stream.getState().book).toBeNull();
  });

  it("reports unavailable when subscribe throws, tearing down partial opens", () => {
    const opened = [];
    const subscribe = (descriptor) => {
      if (descriptor.path === "/trades") throw new Error("streaming unsupported");
      const sub = { descriptor, unsubscribed: false, unsubscribe() { this.unsubscribed = true; } };
      opened.push(sub);
      return sub;
    };
    const states = [];
    const stream = createOrderBookStream({
      subscribe,
      horizonUrl: "https://custom.example.org",
      pair: PAIR,
      onState: (snapshot) => states.push(snapshot),
    });
    expect(stream.getState().status).toBe("unavailable");
    expect(stream.getState().stale).toBe(true);
    expect(opened).toHaveLength(1);
    expect(opened[0].unsubscribed).toBe(true);
    expect(states.at(-1).status).toBe("unavailable");
    expect(states.at(-1).error.message).toMatch(/streaming unsupported/);
  });

  it("requires an injected manager or subscribe function", () => {
    expect(() =>
      createOrderBookStream({ horizonUrl: "https://example.org", pair: PAIR })
    ).toThrow(/injected stream manager/);
  });

  it("accepts a bare subscribe function as manager", () => {
    const manager = fakeManager();
    const stream = createOrderBookStream({
      manager: manager.subscribe.bind(manager),
      horizonUrl: "https://example.org",
      pair: PAIR,
    });
    expect(manager.subscriptions).toHaveLength(2);
    stream.stop();
  });
});

describe("staleness", () => {
  it("is stale when never updated, too old, or reconnecting/failed", () => {
    expect(isStale(null, 1000, "open")).toBe(true);
    expect(isStale(1000, 1000 + 15000, "open")).toBe(false);
    expect(isStale(1000, 1000 + 15001, "open")).toBe(true);
    expect(isStale(1000, 1001, "reconnecting")).toBe(true);
    expect(isStale(1000, 1001, { status: "failed" })).toBe(true);
    expect(isStale(1000, 1001, { status: "open", staleMs: 0 })).toBe(true);
  });

  it("tracks staleness through the stream state", () => {
    vi.useFakeTimers();
    vi.setSystemTime(500000);
    const { manager, stream } = makeStream({ staleMs: 10000 });
    expect(stream.getState().stale).toBe(true); // nothing yet
    manager.latest("/order_book").handlers.onRecord(bookPayload());
    expect(stream.getState().stale).toBe(false);
    expect(stream.isStale()).toBe(false);

    vi.advanceTimersByTime(10001);
    expect(stream.getState().stale).toBe(true);

    manager.latest("/order_book").handlers.onRecord(bookPayload());
    expect(stream.getState().stale).toBe(false);
    manager.latest("/order_book").handlers.onState({
      status: "reconnecting",
      attempt: 2,
      lastToken: null,
      error: new Error("dropped"),
    });
    const state = stream.getState();
    expect(state.status).toBe("reconnecting");
    expect(state.attempt).toBe(2);
    expect(state.stale).toBe(true);
    stream.stop();
  });
});

describe("pre-fill drift", () => {
  it("warns when the best ask moves past an ask pre-fill", () => {
    const before = aggregateDepth(bookPayload());
    const prefill = recordPrefill(before.asks[0], 7);
    expect(prefill).toMatchObject({ price: "0.5100000", side: "ask", version: 7 });
    expect(prefill.priceRational).toEqual({ n: 51n, d: 100n });

    expect(checkPrefillDrift(prefill, before).drifted).toBe(false);

    const moved = aggregateDepth(
      bookPayload({
        asks: [{ price: "0.53", amount: "1", price_r: { n: 53, d: 100 } }],
      })
    );
    const drift = checkPrefillDrift(prefill, moved);
    expect(drift.drifted).toBe(true);
    expect(drift.warning).toMatch(/best ask has moved to 0\.53/);
    expect(drift.currentBestPrice).toEqual({ n: 53n, d: 100n });
    expect(drift.movedBy).toEqual({ n: 1n, d: 50n });
  });

  it("warns when the best bid falls below a bid pre-fill or the side empties", () => {
    const before = aggregateDepth(bookPayload());
    const prefill = recordPrefill(before.bids[0], 3);

    const moved = aggregateDepth(
      bookPayload({
        bids: [{ price: "0.49", amount: "1", price_r: { n: 49, d: 100 } }],
      })
    );
    expect(checkPrefillDrift(prefill, moved).drifted).toBe(true);

    const emptied = aggregateDepth(bookPayload({ bids: [] }));
    const drift = checkPrefillDrift(prefill, emptied);
    expect(drift.drifted).toBe(true);
    expect(drift.warning).toMatch(/bid side .* empty/);
    expect(drift.currentBestPrice).toBeNull();
  });

  it("does not warn when the book improves or stays inside the pre-fill", () => {
    const before = aggregateDepth(bookPayload());
    const askPrefill = recordPrefill(before.asks[1], 1); // 0.52, not best
    expect(checkPrefillDrift(askPrefill, before).drifted).toBe(false);

    const unknownSide = recordPrefill({ price: "0.505" }, 1);
    expect(unknownSide.side).toBeNull();
    expect(checkPrefillDrift(unknownSide, before).drifted).toBe(false);
    const shifted = aggregateDepth({
      bids: [{ price: "0.51", amount: "1" }],
      asks: [{ price: "0.52", amount: "1" }],
    });
    expect(checkPrefillDrift(unknownSide, shifted).drifted).toBe(true);
    expect(checkPrefillDrift(unknownSide, null).drifted).toBe(false);
  });

  it("binds recordPrefill/checkPrefillDrift to the stream version and book", () => {
    const { manager, stream } = makeStream({ throttleMs: 0 });
    manager.latest("/order_book").handlers.onRecord(bookPayload());
    const prefill = stream.recordPrefill(stream.getState().asks[0]);
    expect(prefill.version).toBe(1);
    expect(stream.checkPrefillDrift(prefill).drifted).toBe(false);

    manager.latest("/order_book").handlers.onRecord(
      bookPayload({
        asks: [{ price: "0.60", amount: "1", price_r: { n: 3, d: 5 } }],
      })
    );
    const drift = stream.checkPrefillDrift(prefill);
    expect(drift.drifted).toBe(true);
    expect(drift.currentVersion).toBe(2);
    stream.stop();
  });
});

describe("one-shot fallback", () => {
  it("aggregates a fetched snapshot like a streamed book", async () => {
    const result = await loadOrderBookOnce({
      fetchBook: async (pair) => {
        expect(pair).toBe(PAIR);
        return bookPayload();
      },
      pair: PAIR,
      now: () => 123456,
    });
    expect(result.source).toBe("snapshot");
    expect(result.book.bestBid.priceText).toBe("0.5");
    expect(result.book.spreadPercentText).toBe("1.9802%");
    expect(result.lastUpdateAt).toBe(123456);
    expect(result.trades).toEqual([]);
  });

  it("propagates fetch errors for orderBookFailureMessage", async () => {
    await expect(
      loadOrderBookOnce({
        fetchBook: async () => {
          throw new Error("Horizon 500");
        },
        pair: PAIR,
      })
    ).rejects.toThrow("Horizon 500");
    await expect(loadOrderBookOnce({})).rejects.toThrow(/fetchBook/);
  });
});
