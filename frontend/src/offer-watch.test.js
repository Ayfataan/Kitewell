import { describe, expect, it, vi } from "vitest";
import * as StellarSdk from "@stellar/stellar-sdk";
import { mapOfferRecord, readBaseReserve, watchOfferUntilGone } from "./stellar";

const SELLER = StellarSdk.Keypair.random().publicKey();
const ISSUER = StellarSdk.Keypair.random().publicKey();

function offerRecord(amount, price = "0.5000000") {
  return {
    id: "42",
    seller: SELLER,
    amount,
    price,
    price_r: { n: 1, d: 2 },
    selling: { asset_type: "native" },
    buying: {
      asset_type: "credit_alphanum4",
      asset_code: "USDC",
      asset_issuer: ISSUER,
    },
  };
}

function notFound() {
  const error = new Error("Request failed with status code 404");
  error.name = "NotFoundError";
  error.status = 404;
  error.response = { status: 404, data: {} };
  return error;
}

describe("mapOfferRecord", () => {
  it("maps the remaining amount, price, and both assets", () => {
    expect(mapOfferRecord(offerRecord("100.0000000"))).toEqual({
      id: "42",
      seller: SELLER,
      amount: "100.0000000",
      price: "0.5000000",
      selling: "XLM",
      buying: "USDC",
    });
  });
});

describe("watchOfferUntilGone", () => {
  it("walks a shrinking remaining amount and then ends on a 404", async () => {
    const responses = [
      offerRecord("100.0000000", "0.5000000"),
      offerRecord("60.0000000", "0.5100000"),
      offerRecord("25.0000000", "0.5200000"),
      notFound(),
    ];
    const fetchOffer = vi.fn(async () => {
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next;
    });
    const updates = [];

    const result = await watchOfferUntilGone("42", {
      publicKey: SELLER,
      fetchOffer,
      fetchAccountOffers: async () => ({ records: [{ id: 7 }, { id: 42 }] }),
      sleep: async () => {},
      onUpdate: (offer) =>
        updates.push(offer ? { amount: offer.amount, price: offer.price } : null),
    });

    expect(updates).toEqual([
      { amount: "100.0000000", price: "0.5000000" },
      { amount: "60.0000000", price: "0.5100000" },
      { amount: "25.0000000", price: "0.5200000" },
      null,
    ]);
    expect(fetchOffer).toHaveBeenCalledTimes(4);
    expect(result).toEqual({ status: "gone", stillListed: true });
  });

  it("reports that the account no longer lists a gone offer", async () => {
    const result = await watchOfferUntilGone("42", {
      publicKey: SELLER,
      fetchOffer: async () => {
        throw notFound();
      },
      fetchAccountOffers: async () => ({ records: [{ id: 7 }] }),
      sleep: async () => {},
    });

    expect(result).toEqual({ status: "gone", stillListed: false });
  });

  it("still ends with gone when the account check cannot be read", async () => {
    const result = await watchOfferUntilGone("42", {
      publicKey: SELLER,
      fetchOffer: async () => {
        throw notFound();
      },
      fetchAccountOffers: async () => {
        throw new Error("Horizon unavailable");
      },
      sleep: async () => {},
    });

    expect(result).toEqual({ status: "gone", stillListed: null });
  });

  it("stops on the abort signal without touching the offer", async () => {
    const controller = new AbortController();
    let polls = 0;

    await expect(
      watchOfferUntilGone("42", {
        publicKey: SELLER,
        signal: controller.signal,
        fetchOffer: async () => {
          polls += 1;
          return offerRecord("100.0000000");
        },
        fetchAccountOffers: async () => ({ records: [] }),
        sleep: async () => controller.abort(),
      })
    ).rejects.toMatchObject({ name: "AbortError" });

    // One read happened; stopping never sends a cancel or manage-offer op.
    expect(polls).toBe(1);
  });

  it("rejects a non-numeric offer id before polling", async () => {
    const fetchOffer = vi.fn();

    await expect(
      watchOfferUntilGone("not-an-id", { fetchOffer })
    ).rejects.toThrow(/Offer id must be a positive number/);
    expect(fetchOffer).not.toHaveBeenCalled();
  });

  it("passes a non-404 Horizon error through", async () => {
    const failure = new Error("Horizon is down");
    failure.status = 500;

    await expect(
      watchOfferUntilGone("42", {
        fetchOffer: async () => {
          throw failure;
        },
        sleep: async () => {},
      })
    ).rejects.toThrow("Horizon is down");
  });
});

describe("watchOfferUntilGone with a ledger clock (#772)", () => {
  const flush = async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  };

  function fakeClock() {
    const listeners = new Set();
    return {
      listeners,
      subscribe(cb) {
        listeners.add(cb);
        cb({ sequence: 1 }); // immediate delivery of current latest
        return () => listeners.delete(cb);
      },
      tick(sequence) {
        for (const cb of [...listeners]) cb({ sequence });
      },
    };
  }

  it("wakes on each ledger instead of sleeping on a private timer", async () => {
    const clock = fakeClock();
    const sleep = vi.fn(async () => {
      throw new Error("private timer must not run with a clock");
    });
    const responses = [offerRecord("100.0000000"), offerRecord("40.0000000"), notFound()];
    const fetchOffer = vi.fn(async () => {
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next;
    });
    const updates = [];
    const promise = watchOfferUntilGone("42", {
      publicKey: SELLER,
      clock,
      fetchOffer,
      fetchAccountOffers: async () => ({ records: [] }),
      sleep,
      onUpdate: (offer) => updates.push(offer ? offer.amount : null),
    });
    await flush();
    expect(fetchOffer).toHaveBeenCalledTimes(1);
    clock.tick(2);
    await flush();
    expect(fetchOffer).toHaveBeenCalledTimes(2);
    clock.tick(3);
    await expect(promise).resolves.toEqual({ status: "gone", stillListed: false });
    expect(updates).toEqual(["100.0000000", "40.0000000", null]);
    expect(sleep).not.toHaveBeenCalled();
    expect(clock.listeners.size).toBe(0);
  });

  it("aborts while waiting for the next ledger", async () => {
    const clock = fakeClock();
    const controller = new AbortController();
    const promise = watchOfferUntilGone("42", {
      clock,
      signal: controller.signal,
      fetchOffer: async () => offerRecord("100.0000000"),
      sleep: async () => {},
    });
    await flush();
    controller.abort();
    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    expect(clock.listeners.size).toBe(0);
  });

  it("readBaseReserve reuses the clock's latest ledger", async () => {
    const clock = { getLatest: () => ({ sequence: 5, baseReserve: "5000000" }) };
    await expect(readBaseReserve(clock)).resolves.toBe(0.5);
    await expect(readBaseReserve({ clock })).resolves.toBe(0.5);
    await expect(
      readBaseReserve({ latest: { baseReserveInStroops: "10000000" } })
    ).resolves.toBe(1);
  });
});
