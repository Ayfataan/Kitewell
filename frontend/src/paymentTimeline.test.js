import { describe, expect, it, vi } from "vitest";
import {
  comparePaymentTokens,
  createPaymentTimeline,
  mapTimelineRecord,
} from "./paymentTimeline";

const ME = "GME";
const OTHER = "GOTHER";

/** A row in the shape getTransactions/mapStreamPayment already return. */
function rec(token, overrides = {}) {
  return {
    id: String(token),
    from: OTHER,
    to: ME,
    amount: "1.0000000",
    asset_type: "native",
    asset_code: "XLM",
    transaction_hash: `hash-${token}`,
    created_at: "2026-12-20T10:00:00Z",
    ...overrides,
  };
}

function rawPayment(token, overrides = {}) {
  return {
    id: String(token),
    paging_token: String(token),
    type: "payment",
    from: OTHER,
    to: ME,
    amount: "2.0000000",
    asset_type: "credit_alphanum4",
    asset_code: "USD",
    asset_issuer: "GISSUER",
    transaction_hash: `hash-${token}`,
    created_at: "2026-12-20T11:00:00Z",
    transaction: {
      fee_charged: "100",
      operation_count: 1,
      source_account: OTHER,
      memo_type: "text",
      memo: "hello",
    },
    ...overrides,
  };
}

function scopedTimeline(options) {
  const timeline = createPaymentTimeline(options);
  timeline.setScope({ networkId: "TESTNET", account: ME });
  return timeline;
}

describe("merge ordering", () => {
  it("orders by paging token numerically, beyond Number.MAX_SAFE_INTEGER", () => {
    const timeline = scopedTimeline();
    const big = "9007199254740993000";
    const bigger = "9007199254740993001";
    timeline.ingestPage([rec("90"), rec(big)], { nextCursor: "80" });
    timeline.ingestStream(rec(bigger));
    timeline.ingestStream(rec("100"));

    expect(timeline.list().map((row) => row.paging_token)).toEqual([
      bigger,
      big,
      "100",
      "90",
    ]);
    expect(comparePaymentTokens(big, bigger)).toBeLessThan(0);
    expect(comparePaymentTokens("100-2", "100-10")).toBeLessThan(0);
  });

  it("de-duplicates a streamed row that the page also contains", () => {
    const timeline = scopedTimeline();
    timeline.ingestPage([rec(90), rec(80)], { nextCursor: "70" });
    expect(timeline.ingestStream(rec(90))).toBe(false);
    expect(timeline.size()).toBe(2);
    expect(timeline.getGaps()).toEqual([]);
  });

  it("keys rows by paging_token when it differs from id", () => {
    const timeline = scopedTimeline();
    timeline.ingestPage([{ ...rec(50), id: "op-50", paging_token: "50" }], { nextCursor: null });
    expect(timeline.has("50")).toBe(true);
    expect(timeline.list()[0]).toMatchObject({ id: "op-50", paging_token: "50", type: "payment" });
  });
});

describe("forward gap fill", () => {
  it("opens a gap when the stream's first token is newer than the newest stored", () => {
    const timeline = scopedTimeline();
    timeline.ingestPage([rec(90), rec(80)], { nextCursor: "70" });
    timeline.beginStream(); // cursor=now
    timeline.ingestStream(rec(120));
    expect(timeline.getGaps()).toEqual([{ afterToken: "90", beforeToken: "120" }]);

    // The next streamed row is contiguous with the previous one: the gap
    // does not move or multiply.
    timeline.ingestStream(rec(130));
    expect(timeline.getGaps()).toEqual([{ afterToken: "90", beforeToken: "120" }]);
  });

  it("does not open a gap when the stream resumes from the newest stored token", () => {
    const timeline = scopedTimeline();
    timeline.ingestPage([rec(90), rec(80)], { nextCursor: "70" });
    timeline.beginStream({ cursorToken: "90" });
    timeline.ingestStream(rec(120));
    expect(timeline.getGaps()).toEqual([]);
  });

  it("fills a gap over multiple forward pages, tolerating sparse pages", async () => {
    const timeline = scopedTimeline();
    timeline.ingestPage([rec(90), rec(80)], { nextCursor: "70" });
    timeline.ingestStream(rec(200));
    expect(timeline.getGaps()).toEqual([{ afterToken: "90", beforeToken: "200" }]);

    const calls = [];
    const pages = new Map([
      // A page of only non-payment operations: no rows, cursor advances.
      ["90", { records: [{ id: "95", paging_token: "95", type: "create_account" }], nextCursor: "95" }],
      ["95", { records: [rec(110), rec(150)], nextCursor: "150" }],
      ["150", { records: [rec(200)], nextCursor: "200" }],
    ]);
    const result = await timeline.fillGap({
      fetchForwardPage: async (request) => {
        calls.push(request);
        return pages.get(request.cursor);
      },
    });

    expect(result).toMatchObject({ filled: true, added: 2, pages: 3 });
    expect(calls.map((call) => [call.cursor, call.order])).toEqual([
      ["90", "asc"],
      ["95", "asc"],
      ["150", "asc"],
    ]);
    expect(timeline.getGaps()).toEqual([]);
    expect(timeline.list().map((row) => row.paging_token)).toEqual([
      "200", "150", "110", "90", "80",
    ]);
  });

  it("clears the gap when the forward scan finds nothing in between", async () => {
    const timeline = scopedTimeline();
    timeline.ingestPage([rec(90)], { nextCursor: "70" });
    timeline.ingestStream(rec(120));

    const result = await timeline.fillGap({
      fetchForwardPage: async () => ({ records: [], nextCursor: null }),
    });
    expect(result.filled).toBe(true);
    expect(timeline.getGaps()).toEqual([]);
  });

  it("keeps the gap exposed when the fill fails, for a load-missing retry", async () => {
    const timeline = scopedTimeline();
    timeline.ingestPage([rec(90)], { nextCursor: "70" });
    timeline.ingestStream(rec(200));

    const failed = await timeline.fillGap({
      fetchForwardPage: async () => {
        throw new Error("Horizon unavailable");
      },
    });
    expect(failed.filled).toBe(false);
    expect(failed.error.message).toBe("Horizon unavailable");
    expect(failed.gap).toEqual({ afterToken: "90", beforeToken: "200" });
    expect(timeline.getGaps()).toEqual([{ afterToken: "90", beforeToken: "200" }]);

    // The retry the UI offers then succeeds against the same gap.
    const retried = await timeline.fillGap({
      gap: failed.gap,
      fetchForwardPage: async () => ({ records: [rec(150)], nextCursor: null }),
    });
    expect(retried.filled).toBe(true);
    expect(timeline.getGaps()).toEqual([]);
  });

  it("shrinks the gap by the pages that succeeded before a failure", async () => {
    const timeline = scopedTimeline();
    timeline.ingestPage([rec(90)], { nextCursor: "70" });
    timeline.ingestStream(rec(300));

    let call = 0;
    const result = await timeline.fillGap({
      fetchForwardPage: async () => {
        call += 1;
        if (call === 1) return { records: [rec(150)], nextCursor: "150" };
        throw new Error("boom");
      },
    });
    expect(result.filled).toBe(false);
    expect(timeline.getGaps()).toEqual([{ afterToken: "150", beforeToken: "300" }]);
  });

  it("fills from the beginning when the latest page was empty", async () => {
    const timeline = scopedTimeline();
    timeline.ingestPage([], { nextCursor: null });
    timeline.ingestStream(rec(50));
    expect(timeline.getGaps()).toEqual([{ afterToken: null, beforeToken: "50" }]);

    const cursors = [];
    const result = await timeline.fillGap({
      fetchForwardPage: async ({ cursor }) => {
        cursors.push(cursor);
        return { records: [rec(10)], nextCursor: null };
      },
    });
    expect(cursors).toEqual([null]);
    expect(result.filled).toBe(true);
    expect(timeline.getGaps()).toEqual([]);
  });

  it("supports explicit markGap/markFilled", () => {
    const timeline = scopedTimeline();
    timeline.ingestPage([rec(90)], { nextCursor: null });
    expect(timeline.markGap("90", "120")).toBe(true);
    expect(timeline.getGaps()).toEqual([{ afterToken: "90", beforeToken: "120" }]);
    timeline.markFilled({ afterToken: "90", beforeToken: "120" });
    expect(timeline.getGaps()).toEqual([]);
  });
});

describe("stream-before-page race", () => {
  it("opens a gap when the paged response lands after a newer streamed row", async () => {
    const timeline = scopedTimeline();
    // Stream opens first and delivers 120; the page requested earlier then
    // arrives with nothing newer than 90.
    timeline.ingestStream(rec(120));
    expect(timeline.getGaps()).toEqual([]);
    timeline.ingestPage({ records: [rec(90), rec(80)], nextCursor: "70" });
    expect(timeline.getGaps()).toEqual([{ afterToken: "90", beforeToken: "120" }]);
    expect(timeline.list().map((row) => row.paging_token)).toEqual(["120", "90", "80"]);

    const result = await timeline.fillGap({
      fetchForwardPage: async () => ({ records: [rec(100)], nextCursor: null }),
    });
    expect(result.filled).toBe(true);
    expect(timeline.getGaps()).toEqual([]);
  });

  it("merges the same payment delivered by stream then page without a gap", () => {
    const timeline = scopedTimeline();
    timeline.ingestStream(rawPayment(120));
    timeline.ingestPage(
      [rec(120, { amount: "2.0000000", asset_type: "credit_alphanum4", asset_code: "USD" }), rec(90)],
      { nextCursor: "70" }
    );
    expect(timeline.size()).toBe(2);
    expect(timeline.getGaps()).toEqual([]);
    // The streamed row's fee/memo survive the plainer paged copy.
    expect(timeline.getRecord("120")).toMatchObject({
      fee_charged: "100",
      memo: "hello",
      asset_code: "USD",
    });
  });
});

describe("loading older pages", () => {
  it("extends the oldest range and never duplicates a streamed row", () => {
    const timeline = scopedTimeline();
    timeline.ingestStream(rec(200));
    timeline.ingestPage([rec(190), rec(180)], { nextCursor: "170" });
    // 200 was streamed before paging reached it; the older page re-delivers
    // 180 and adds 160/150 below the previous cursor.
    const result = timeline.ingestOlderPage([rec(180), rec(160), rec(150)], {
      cursor: "170",
      nextCursor: "140",
    });
    expect(result.added).toBe(2);
    expect(timeline.list().map((row) => row.paging_token)).toEqual([
      "200", "190", "180", "160", "150",
    ]);
    expect(timeline.hasOlderHistory()).toBe(true);
    expect(timeline.olderCursor()).toBe("140");

    timeline.ingestOlderPage([rec(100)], { cursor: "140", nextCursor: null });
    expect(timeline.hasOlderHistory()).toBe(false);
    expect(timeline.olderCursor()).toBeNull();
  });
});

describe("bounded length", () => {
  it("drops the oldest rows beyond maxRecords and remembers older history", () => {
    const timeline = scopedTimeline({ maxRecords: 3 });
    timeline.ingestPage([rec(50), rec(40), rec(30)], { nextCursor: null });
    expect(timeline.hasOlderHistory()).toBe(false);

    timeline.beginStream({ cursorToken: "50" });
    timeline.ingestStream(rec(60));
    timeline.ingestStream(rec(70));
    expect(timeline.list().map((row) => row.paging_token)).toEqual(["70", "60", "50"]);
    expect(timeline.hasOlderHistory()).toBe(true);
    expect(timeline.oldestToken()).toBe("50");
    expect(timeline.getGaps()).toEqual([]);
  });
});

describe("scope isolation", () => {
  it("never shows another scope's rows and restores a scope on switch back", () => {
    const timeline = createPaymentTimeline();
    timeline.setScope({ networkId: "TESTNET", account: ME });
    timeline.ingestPage([rec(90), rec(80)], { nextCursor: "70" });
    timeline.ingestStream(rec(120)); // opens a gap in this scope

    timeline.setScope({ networkId: "FUTURENET", account: ME });
    expect(timeline.list()).toEqual([]);
    expect(timeline.getGaps()).toEqual([]);
    timeline.ingestPage([rec(10)], { nextCursor: null });

    timeline.setScope({ networkId: "TESTNET", account: OTHER });
    expect(timeline.list()).toEqual([]);

    timeline.setScope({ networkId: "TESTNET", account: ME });
    expect(timeline.list().map((row) => row.paging_token)).toEqual(["120", "90", "80"]);
    expect(timeline.getGaps()).toEqual([{ afterToken: "90", beforeToken: "120" }]);

    timeline.setScope({ networkId: "FUTURENET", account: ME });
    expect(timeline.list().map((row) => row.paging_token)).toEqual(["10"]);
  });

  it("drops stream events tagged with a previous scope", () => {
    const timeline = scopedTimeline();
    const accepted = timeline.ingestStream(rec(10), {
      scope: { networkId: "FUTURENET", account: ME },
    });
    expect(accepted).toBe(false);
    expect(timeline.size()).toBe(0);
  });
});

describe("late enrichment", () => {
  it("updates a stored row in place and never erases known fields", () => {
    const timeline = scopedTimeline();
    timeline.ingestPage([rec(90, { fee_charged: null, memo: null })], {
      nextCursor: null,
    });
    expect(timeline.updateRecord("90", { fee_charged: "200", memo: "rent" })).toBe(true);
    expect(timeline.getRecord("90")).toMatchObject({ fee_charged: "200", memo: "rent" });

    expect(timeline.updateRecord("90", { fee_charged: null, memo: "" })).toBe(false);
    expect(timeline.getRecord("90")).toMatchObject({ fee_charged: "200", memo: "rent" });
    expect(timeline.updateRecord("missing", { memo: "x" })).toBe(false);
  });

  it("applies getTransactionMemos results by hash", () => {
    const timeline = scopedTimeline();
    timeline.ingestPage([rec(90), rec(80)], { nextCursor: null });
    const changed = timeline.applyMemos(
      new Map([
        ["hash-90", "invoice 7"],
        ["hash-80", ""], // no memo: must not erase or count
      ])
    );
    expect(changed).toBe(1);
    expect(timeline.getRecord("90").memo).toBe("invoice 7");
  });

  it("merges backend and Horizon field sets for the same record, either order", () => {
    const backendRow = {
      ...rec(90),
      explorerUrl: "https://example.test/tx/hash-90",
      fee_charged: null,
      fee_bumped: false,
    };
    const horizonRow = {
      ...rec(90),
      fee_charged: "300",
      fee_bumped: true,
      memo_type: "text",
      memo: "hi",
    };
    for (const order of [
      [backendRow, horizonRow],
      [horizonRow, backendRow],
    ]) {
      const timeline = scopedTimeline();
      timeline.ingestPage([order[0]], { nextCursor: null });
      timeline.ingestPage([order[1]], { nextCursor: null });
      expect(timeline.size()).toBe(1);
      expect(timeline.getRecord("90")).toMatchObject({
        explorerUrl: "https://example.test/tx/hash-90",
        fee_charged: "300",
        fee_bumped: true,
        memo: "hi",
      });
    }
  });
});

describe("new-row count", () => {
  it("counts arrivals while not viewing latest and resets when viewing", () => {
    const timeline = scopedTimeline();
    timeline.ingestPage([rec(90), rec(80)], { nextCursor: "70" });
    timeline.ingestStream(rec(100));
    expect(timeline.newCount()).toBe(0); // viewing latest by default

    timeline.setViewingLatest(false);
    timeline.ingestStream(rec(110));
    timeline.ingestStream(rec(120));
    timeline.ingestStream(rec(120)); // duplicate: not new
    timeline.ingestOlderPage([rec(60)], { cursor: "70", nextCursor: null });
    expect(timeline.newCount()).toBe(2);

    timeline.markSeen();
    expect(timeline.newCount()).toBe(0);
    timeline.ingestStream(rec(130));
    expect(timeline.newCount()).toBe(1);

    timeline.setViewingLatest(true);
    expect(timeline.newCount()).toBe(0);
    timeline.ingestStream(rec(140));
    expect(timeline.newCount()).toBe(0);
  });
});

describe("path payments and account merges", () => {
  it("maps types the paged/stream mappers drop", () => {
    expect(
      mapTimelineRecord({
        id: "1", paging_token: "1", type: "path_payment_strict_receive",
        from: OTHER, to: ME, amount: "5.0000000", asset_type: "native",
        source_amount: "6.0000000", source_asset_type: "credit_alphanum4",
        source_asset_code: "USD", source_asset_issuer: "GISSUER",
        transaction_hash: "h1", created_at: "2026-12-20T10:00:00Z",
      })
    ).toMatchObject({
      type: "path_payment_strict_receive", amount: "5.0000000", asset_code: "XLM",
      source_amount: "6.0000000", source_asset_code: "USD",
    });
    expect(
      mapTimelineRecord({
        id: "2", paging_token: "2", type: "path_payment_strict_send",
        from: ME, to: OTHER, source_amount: "5.0000000", source_asset_type: "native",
        destination_amount: "4.5000000", destination_asset_type: "credit_alphanum4",
        destination_asset_code: "EUR", destination_asset_issuer: "GISSUER",
        transaction_hash: "h2", created_at: "2026-12-20T10:00:00Z",
      })
    ).toMatchObject({ amount: "4.5000000", asset_code: "EUR", source_asset_code: "XLM" });
    expect(
      mapTimelineRecord({
        id: "3", paging_token: "3", type: "account_merge",
        account: OTHER, into: ME, transaction_hash: "h3",
        created_at: "2026-12-20T10:00:00Z",
      })
    ).toMatchObject({ type: "account_merge", from: OTHER, to: ME, amount: null, asset_code: "XLM" });
    expect(mapTimelineRecord({ id: "4", type: "create_account" })).toBeNull();
  });

  it("accepts those types from the stream and ignores other operations", () => {
    const timeline = scopedTimeline();
    expect(
      timeline.ingestStream({
        id: "10", paging_token: "10", type: "account_merge",
        account: OTHER, into: ME, transaction_hash: "h10",
        created_at: "2026-12-20T10:00:00Z",
      })
    ).toBe(true);
    expect(
      timeline.ingestStream({ id: "11", paging_token: "11", type: "create_account" })
    ).toBe(false);
    expect(timeline.list().map((row) => row.type)).toEqual(["account_merge"]);
  });
});

describe("selectors", () => {
  function seeded() {
    const timeline = scopedTimeline();
    timeline.ingestPage(
      [
        rec(90, { created_at: "2026-12-21T09:00:00Z", memo: "newest, with comma" }),
        rec(80, {
          from: ME, to: OTHER, asset_type: "credit_alphanum4", asset_code: "USD",
          amount: "3.5000000", created_at: "2026-12-21T08:00:00Z",
        }),
        rec(70, { created_at: "2026-12-20T23:30:00Z" }),
        rec(60, { created_at: "not-a-date" }),
      ],
      { nextCursor: null }
    );
    // A streamed row is filtered/grouped/exported like a paged one.
    timeline.ingestStream(rec(100, { created_at: "2026-12-21T10:00:00Z" }));
    return timeline;
  }

  it("filters with filterTransactionHistory options or a predicate", () => {
    const timeline = seeded();
    expect(
      timeline.filtered({ direction: "sent" }).map((row) => row.paging_token)
    ).toEqual(["80"]);
    expect(
      timeline.filtered({ asset: "XLM" }).map((row) => row.paging_token)
    ).toEqual(["100", "90", "70", "60"]);
    expect(
      timeline.filtered({ type: "payment" }).map((row) => row.paging_token)
    ).toEqual(["100", "90", "80", "70", "60"]);
    expect(
      timeline.filtered((row) => row.amount === "3.5000000").map((row) => row.paging_token)
    ).toEqual(["80"]);
  });

  it("groups by UTC day, newest first, unknown dates last", () => {
    const timeline = seeded();
    const groups = timeline.groupedByDay();
    expect(groups.map((group) => group.day)).toEqual(["2026-12-21", "2026-12-20", null]);
    expect(groups[0].records.map((row) => row.paging_token)).toEqual(["100", "90", "80"]);
    expect(groups[2].records.map((row) => row.paging_token)).toEqual(["60"]);

    const groupFn = vi.fn((records) => [{ day: "custom", records }]);
    expect(timeline.groupedByDay({ groupFn })[0].day).toBe("custom");
    expect(groupFn).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ paging_token: "100" }),
    ]));
  });

  it("exports CSV with the buildPaymentsCsv columns and stored memos", () => {
    const timeline = seeded();
    const csv = timeline.toCsv();
    const lines = csv.trimEnd().split("\r\n");
    expect(lines[0]).toBe("time,direction,asset,amount,other_account,memo,hash");
    expect(lines[1]).toBe(
      `2026-12-21T10:00:00Z,received,XLM,1.0000000,${OTHER},,hash-100`
    );
    expect(lines[2]).toContain('"newest, with comma"');
    expect(lines[3]).toBe(
      `2026-12-21T08:00:00Z,sent,USD,3.5000000,${OTHER},,hash-80`
    );

    // An explicit memo map (getTransactionMemos) wins over the stored memo.
    const withMemos = timeline.toCsv(ME, new Map([["hash-90", "override"]]));
    expect(withMemos).toContain(",override,hash-90");

    const csvFn = vi.fn(() => "custom-csv");
    expect(timeline.toCsv({ csvFn })).toBe("custom-csv");
    expect(csvFn.mock.calls[0][1]).toBe(ME);
    expect(csvFn.mock.calls[0][2].get("hash-90")).toBe("newest, with comma");
  });
});

describe("subscriptions", () => {
  it("notifies with a snapshot and stops after unsubscribe", () => {
    const timeline = scopedTimeline();
    const snapshots = [];
    const unsubscribe = timeline.subscribe((snapshot) => snapshots.push(snapshot));

    timeline.ingestPage([rec(90)], { nextCursor: "70" });
    timeline.setViewingLatest(false);
    timeline.ingestStream(rec(120));

    const last = snapshots.at(-1);
    expect(last.records.map((row) => row.paging_token)).toEqual(["120", "90"]);
    expect(last.gaps).toEqual([{ afterToken: "90", beforeToken: "120" }]);
    expect(last.newCount).toBe(1);
    expect(last.hasOlder).toBe(true);
    expect(last.scope).toEqual({ networkId: "TESTNET", account: ME });

    unsubscribe();
    const count = snapshots.length;
    timeline.ingestStream(rec(130));
    expect(snapshots).toHaveLength(count);
  });
});
