import { describe, expect, it, vi } from "vitest";
import * as StellarSdk from "@stellar/stellar-sdk";
import { createPaymentStreamController, gatewayPaymentsStreamUrl, openPaymentsStream } from "./paymentStream";
import { API_BASE } from "./config";

const account = StellarSdk.Keypair.random().publicKey();
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function source() {
  const handlers = new Map();
  return { addEventListener(name, handler) { handlers.set(name, handler); },
    close: vi.fn(), emit(name, data) { handlers.get(name)?.({ data }); } };
}

describe("gateway payments transport", () => {
  it("builds the backend URL with network and initial cursor", () => {
    const url = new URL(gatewayPaymentsStreamUrl(account, "FUTURENET", { cursor: "12" }));
    expect(url.origin).toBe(new URL(API_BASE).origin);
    expect(url.pathname).toBe(`/api/stream/account/${account}`);
    expect(url.searchParams.get("network")).toBe("FUTURENET");
    expect(url.searchParams.get("types")).toBe("payments");
    expect(url.searchParams.get("cursor")).toBe("12");
  });

  it("parses typed payment frames into the existing list", async () => {
    const transport = source();
    const controller = createPaymentStreamController({
      gatewayAvailable: async () => true,
      openStream: (options) => openPaymentsStream({ ...options, createEventSource: () => transport }),
    });
    controller.start({ publicKey: account, networkId: "TESTNET" });
    await tick();
    transport.emit("ready", '{}');
    transport.emit("payment", JSON.stringify({ id: "1", from: account, to: account, amount: "1", asset_type: "native", asset_code: "XLM", fee_charged: "100" }));
    expect(controller.getRecords()).toMatchObject([{ id: "1", fee_charged: "100" }]);
    controller.stop();
  });

  it("falls back to Horizon when health fails or the gateway connection fails", async () => {
    const opened = [];
    const controller = createPaymentStreamController({
      gatewayAvailable: async () => true,
      openStream: (options) => { opened.push(options); return { close: vi.fn() }; },
    });
    controller.start({ publicKey: account, networkId: "TESTNET" });
    await tick();
    expect(opened[0].url).toContain("/api/stream/account/");
    opened[0].onError(new Error("unreachable"));
    expect(opened[1].url).toContain("/accounts/");
    expect(controller.getState().status).toBe("open");
    controller.stop();

    const offline = [];
    const second = createPaymentStreamController({
      gatewayAvailable: async () => false,
      openStream: (options) => { offline.push(options); return { close: vi.fn() }; },
    });
    second.start({ publicKey: account, networkId: "TESTNET" });
    await tick();
    expect(offline[0].url).toContain("/accounts/");
    second.stop();
  });
});
