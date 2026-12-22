import { beforeEach, describe, expect, it } from "vitest";
import * as StellarSdk from "@stellar/stellar-sdk";
import {
  allocateSequence,
  beginOrderedSubmit,
  getSequenceSnapshot,
  observeExternalSequence,
  resetSequenceCoordinator,
  settleSequence,
  takeBadSequenceRetry,
} from "./sequenceCoordinator";

const ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const OTHER = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";

function scriptedHorizon(sequence = "10") {
  const state = { sequence, loads: 0 };
  return {
    state,
    async loadAccount() {
      state.loads += 1;
      const account = new StellarSdk.Account(ACCOUNT, state.sequence);
      account.balances = [{ asset_type: "native", balance: "10" }];
      return account;
    },
  };
}

beforeEach(() => {
  resetSequenceCoordinator();
});

describe("sequence coordinator", () => {
  it("loads once and increments locally for concurrent builds", async () => {
    const horizon = scriptedHorizon("10");
    const [first, second] = await Promise.all([
      allocateSequence(ACCOUNT, () => horizon.loadAccount(), { networkId: "TESTNET" }),
      allocateSequence(ACCOUNT, () => horizon.loadAccount(), { networkId: "TESTNET" }),
    ]);

    expect(horizon.state.loads).toBe(1);
    expect(first.sequenceNumber()).toBe("10");
    expect(second.sequenceNumber()).toBe("11");
    expect(getSequenceSnapshot("TESTNET", ACCOUNT)).toEqual({
      nextSequence: "13",
      queuedCount: 2,
    });
  });

  it("sends submissions in sequence order", async () => {
    const horizon = scriptedHorizon("4");
    const first = await allocateSequence(ACCOUNT, () => horizon.loadAccount(), { networkId: "TESTNET" });
    const second = await allocateSequence(ACCOUNT, () => horizon.loadAccount(), { networkId: "TESTNET" });
    const order = [];

    const later = beginOrderedSubmit(
      ACCOUNT,
      { sequence: "6" },
      { networkId: "TESTNET", reservationId: second.sequenceReservation }
    ).then(() => order.push("second"));

    const earlier = beginOrderedSubmit(
      ACCOUNT,
      { sequence: "5" },
      { networkId: "TESTNET", reservationId: first.sequenceReservation }
    ).then((reservation) => {
      order.push("first");
      settleSequence(ACCOUNT, reservation, { ok: true }, { networkId: "TESTNET" });
    });

    await Promise.all([later, earlier]);
    expect(order).toEqual(["first", "second"]);
  });

  it("invalidates later builds when an earlier failure does not consume the sequence", async () => {
    const horizon = scriptedHorizon("20");
    const first = await allocateSequence(ACCOUNT, () => horizon.loadAccount(), { networkId: "TESTNET" });
    const second = await allocateSequence(ACCOUNT, () => horizon.loadAccount(), { networkId: "TESTNET" });

    const firstSend = beginOrderedSubmit(
      ACCOUNT,
      { sequence: "21" },
      { networkId: "TESTNET", reservationId: first.sequenceReservation }
    );
    const secondSend = beginOrderedSubmit(
      ACCOUNT,
      { sequence: "22" },
      { networkId: "TESTNET", reservationId: second.sequenceReservation }
    );

    const reservation = await firstSend;
    const cancelled = new Error("Transaction signing was rejected in Freighter.");
    cancelled.code = "FREIGHTER_CANCELLED";
    const settled = settleSequence(ACCOUNT, reservation, { error: cancelled }, { networkId: "TESTNET" });

    expect(settled.invalidated).toEqual(["22"]);
    await expect(secondSend).rejects.toMatchObject({ code: "SEQUENCE_INVALIDATED" });
  });

  it("allows one bad-sequence rebuild and then refuses to loop", () => {
    expect(takeBadSequenceRetry(ACCOUNT, "TESTNET")).toBe(true);
    expect(takeBadSequenceRetry(ACCOUNT, "TESTNET")).toBe(false);
  });

  it("invalidates local numbering when the sequence changes outside the lab", async () => {
    const horizon = scriptedHorizon("8");
    const first = await allocateSequence(ACCOUNT, () => horizon.loadAccount(), { networkId: "TESTNET" });
    await allocateSequence(ACCOUNT, () => horizon.loadAccount(), { networkId: "TESTNET" });

    observeExternalSequence(ACCOUNT, "9", "TESTNET");

    await expect(
      beginOrderedSubmit(
        ACCOUNT,
        { sequence: "10" },
        { networkId: "TESTNET", reservationId: first.sequenceReservation }
      )
    ).rejects.toThrow(/outside this session/);
  });

  it("resets numbering when the account or network changes", async () => {
    const horizon = scriptedHorizon("3");
    await allocateSequence(ACCOUNT, () => horizon.loadAccount(), { networkId: "TESTNET" });
    resetSequenceCoordinator("TESTNET", ACCOUNT);

    const other = scriptedHorizon("30");
    const account = await allocateSequence(OTHER, () => other.loadAccount(), { networkId: "PUBLIC" });
    expect(account.sequenceNumber()).toBe("30");
    expect(getSequenceSnapshot("TESTNET", ACCOUNT)).toEqual({
      nextSequence: null,
      queuedCount: 0,
    });
  });

  it("keeps balances from the loaded account on a reserved sequence", async () => {
    const horizon = scriptedHorizon("1");
    await allocateSequence(ACCOUNT, () => horizon.loadAccount(), { networkId: "TESTNET" });
    const second = await allocateSequence(ACCOUNT, () => horizon.loadAccount(), { networkId: "TESTNET" });
    expect(second.balances[0].balance).toBe("10");
    expect(horizon.state.loads).toBe(1);
  });
});
