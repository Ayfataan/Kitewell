import { useState } from "react";
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as StellarSdk from "@stellar/stellar-sdk";
import { fixtures } from "./test-harness/fixtures";
import { createMockWallet } from "./test-harness/mockWallet";
import { createRpcTransport, createScriptedNetwork } from "./test-harness/scriptedNetwork";

const injected = vi.hoisted(() => ({ wallet: null, rpc: null }));
vi.mock("@stellar/freighter-api", () => ({
  isConnected: (...args) => injected.wallet.api.isConnected(...args),
  setAllowed: (...args) => injected.wallet.api.setAllowed(...args),
  getAddress: (...args) => injected.wallet.api.getAddress(...args),
  getNetwork: (...args) => injected.wallet.api.getNetwork(...args),
  getNetworkDetails: (...args) => injected.wallet.api.getNetworkDetails(...args),
  signTransaction: (...args) => injected.wallet.api.signTransaction(...args),
  signAuthEntry: (...args) => injected.wallet.api.signAuthEntry(...args),
}));
vi.mock("@stellar/stellar-sdk", async (importOriginal) => {
  const sdk = await importOriginal();
  return { ...sdk, rpc: { ...sdk.rpc, Server: function MockRpcServer() { return injected.rpc; } } };
});

const {
  connectFreighterWallet, buildPaymentEnvelope, submitEnvelopeWithFreighter,
  changeTrustWithFreighter, pathPaymentWithFreighter, simulateRegisterBuilder,
  registerBuilderWithFreighter, readKitewellState,
} = await import("./freighter");
const { fetchPathQuote } = await import("./paths");
const { fetchAccountViaApi } = await import("./api");
const { setActiveNetwork } = await import("./network");
const { resetHorizon429BackoffForTests } = await import("./stellar");

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/" });
for (const name of ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement", "Event", "KeyboardEvent", "localStorage"]) {
  Object.defineProperty(globalThis, name, { configurable: true, value: dom.window[name] });
}
const { renderFlow } = await import("./test-harness/renderFlow");

// A small mounted flow client uses the same production transaction handlers as App.
// Dependencies remain injected so the transport and wallet can be scripted per test.
function FlowClient() {
  const [address, setAddress] = useState("");
  const [destination, setDestination] = useState(fixtures.destination.publicKey());
  const [amount, setAmount] = useState("5");
  const [pathMode, setPathMode] = useState("strictSend");
  const [name, setName] = useState("Ada");
  const [outcome, setOutcome] = useState("");
  const run = (fn) => async () => {
    try { setOutcome(await fn()); } catch (error) { setOutcome(error.message); }
  };

  return <main>
    <button onClick={run(async () => {
      const next = await connectFreighterWallet();
      const account = await new StellarSdk.Horizon.Server("https://horizon-testnet.stellar.org").loadAccount(next);
      setAddress(next);
      return `Connected ${next} · ${account.balances[0].balance} XLM`;
    })}>Connect</button>
    <label>Destination<input value={destination} onChange={(event) => setDestination(event.target.value)} /></label>
    <label>Amount<input value={amount} onChange={(event) => setAmount(event.target.value)} /></label>
    <label>Path mode<select value={pathMode} onChange={(event) => setPathMode(event.target.value)}>
      <option value="strictSend">Strict send</option><option value="strictReceive">Strict receive</option>
    </select></label>
    <label>Builder name<input value={name} onChange={(event) => setName(event.target.value)} /></label>
    <button onClick={run(async () => {
      const xdr = await buildPaymentEnvelope(address, destination, amount);
      const result = await submitEnvelopeWithFreighter(xdr, address);
      return `Payment submitted ${result.hash}`;
    })}>Send</button>
    <button onClick={run(async () => {
      const result = await changeTrustWithFreighter(address, fixtures.asset.code, fixtures.asset.issuer);
      return `Trustline submitted ${result.hash}`;
    })}>Add trustline</button>
    <button onClick={run(async () => {
      const quotes = await fetchPathQuote({ mode: pathMode, sendAsset: { isNative: true },
        destAsset: { isNative: true }, destination, amount });
      return `Quote ${quotes[0].destinationAmount}`;
    })}>Quote path</button>
    <button onClick={run(async () => {
      const result = await pathPaymentWithFreighter({ publicKey: address, destination,
        mode: pathMode, sendAsset: { isNative: true }, destAsset: { isNative: true },
        amount, destMin: "4.9", sendMax: "5" });
      return `Path submitted ${result.hash}`;
    })}>Send path</button>
    <button onClick={run(async () => {
      const result = await simulateRegisterBuilder(address, fixtures.contractId, name);
      return `Simulation ${result.totalFee} stroops`;
    })}>Simulate registration</button>
    <button onClick={run(async () => {
      const result = await registerBuilderWithFreighter(address, fixtures.contractId, name);
      return `Registered ${result.hash}`;
    })}>Register</button>
    <output>{outcome}</output>
  </main>;
}

describe("mounted signing flows", () => {
  let wallet;
  let network;
  let restoreFetch;
  let view;
  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    setActiveNetwork("TESTNET");
    resetHorizon429BackoffForTests();
    wallet = createMockWallet();
    network = createScriptedNetwork();
    restoreFetch = network.install();
    injected.wallet = wallet;
    injected.rpc = createRpcTransport();
    view = renderFlow(FlowClient);
  });
  afterEach(() => {
    view.unmount();
    restoreFetch();
    vi.useRealTimers();
  });

  const connect = async (view) => { await view.click("Connect"); };

  it("connects and loads the account from Horizon", async () => {
    await connect(view);
    expect(view.host.textContent).toContain(`Connected ${fixtures.wallet.publicKey()} · 1000.0000000 XLM`);
    expect(network.requests).toContain(`GET https://horizon-testnet.stellar.org/accounts/${fixtures.wallet.publicKey()}`);
  });

  it("intercepts both SDK Horizon reads and direct backend fetches", async () => {
    await connect(view);
    const backend = await fetchAccountViaApi(wallet.address(), "TESTNET");
    expect(backend.balances[0]).toMatchObject({ key: "native", balance: "1000.0000000" });
    expect(network.requests.some((request) => request.startsWith("GET http://localhost:8787/api/account/"))).toBe(true);
    expect(network.requests.some((request) => request.startsWith("GET https://horizon-testnet.stellar.org/accounts/"))).toBe(true);
  });

  it("signs and submits a payment with a real signature and updated ledger", async () => {
    await connect(view);
    await view.type("Amount", "7");
    await view.click("Send");
    expect(view.host.textContent).toContain("Payment submitted");
    expect(wallet.signingRequests).toHaveLength(1);
    expect(network.submitted[0].operations[0].type).toBe("payment");
    expect(network.accounts.get(fixtures.destination.publicKey()).xlm).toBe(17);
  });

  it("adds a trustline using the signed changeTrust operation", async () => {
    await connect(view);
    await view.click("Add trustline");
    expect(view.host.textContent).toContain("Trustline submitted");
    expect(network.accounts.get(wallet.address()).trustlines).toEqual([{ code: "USDC", issuer: fixtures.asset.issuer }]);
  });

  it("shows a path quote and submits a signed path payment", async () => {
    await connect(view);
    await view.select("Path mode", "strictReceive");
    await view.type("Amount", "4.9");
    await view.click("Quote path");
    expect(view.host.textContent).toContain("Quote 4.9");
    await view.click("Send path");
    expect(view.host.textContent).toContain("Path submitted");
    expect(network.submitted[0].operations[0].type).toBe("pathPaymentStrictReceive");
  });

  it("simulates and signs a builder registration through RPC", async () => {
    await connect(view);
    await view.click("Simulate registration");
    expect(view.host.textContent).toContain("Simulation 200 stroops");
    await view.click("Register");
    expect(view.host.textContent).toContain("Registered");
    expect(network.submitted[0].operations[0].type).toBe("invokeHostFunction");
    expect(network.builders.get(wallet.address())).toBe("Ada");
    await expect(readKitewellState(fixtures.contractId, wallet.address())).resolves.toMatchObject({
      labName: "Kitewell", builderCount: 1, builder: "Ada", archived: false,
    });
  });

  it("shows a rejected signature and does not submit", async () => {
    await connect(view);
    wallet.rejectNext();
    await view.click("Send");
    expect(view.host.textContent).toContain("User rejected the transaction");
    expect(wallet.signingRequests).toHaveLength(1);
    expect(network.submitted).toHaveLength(0);
  });

  it("rejects a changed wallet network before signing", async () => {
    await connect(view);
    wallet.setNetwork(StellarSdk.Networks.FUTURENET);
    await view.click("Send");
    expect(view.host.textContent).toContain("Switch either side to match");
    expect(wallet.signingRequests).toHaveLength(0);
  });

  it("rejects an account switch at the signing prompt", async () => {
    await connect(view);
    wallet.switchAccount(fixtures.alternate);
    await view.click("Send");
    expect(view.host.textContent).toContain("Wallet account or network changed");
    expect(network.submitted).toHaveLength(0);
  });

  it("rejects invalid network signatures and stale sequences", () => {
    const build = (passphrase) => new StellarSdk.TransactionBuilder(new StellarSdk.Account(fixtures.wallet.publicKey(), "100"), {
      fee: StellarSdk.BASE_FEE, networkPassphrase: passphrase,
    }).addOperation(StellarSdk.Operation.payment({
      destination: fixtures.destination.publicKey(), asset: StellarSdk.Asset.native(), amount: "1",
    })).setTimeout(60).build();
    const wrongNetwork = build(StellarSdk.Networks.FUTURENET);
    wrongNetwork.sign(fixtures.wallet);
    expect(() => network.validate(wrongNetwork.toXDR())).toThrow("Invalid signature or network passphrase");
    const valid = build(fixtures.passphrase);
    valid.sign(fixtures.wallet);
    network.validate(valid.toXDR());
    expect(() => network.validate(valid.toXDR())).toThrow("Bad transaction sequence");
  });

  it("fails closed on unexpected requests and allows scripted failures", async () => {
    await expect(fetch("https://example.org/unexpected")).rejects.toThrow("Unexpected network request");
    network.script((url) => url.pathname === "/paths/strict-send", { status: 503, body: {} });
    await connect(view);
    await view.click("Quote path");
    expect(view.host.textContent).toContain("HTTP 503");
  });

  it("supports a scripted Horizon payment stream without opening a socket", async () => {
    const stream = new EventSource(`https://horizon-testnet.stellar.org/accounts/${wallet.address()}/payments`);
    await stream.ready;
    const messages = [];
    stream.onmessage = (event) => messages.push(JSON.parse(event.data));
    stream.emit({ id: "payment-1" });
    stream.close();
    expect(messages).toEqual([{ id: "payment-1" }]);
    expect(stream.closed).toBe(true);
  });

  it("holds a scripted response until its delay elapses", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    network.script((url) => url.pathname === "/paths/strict-send", {
      delay: 25, body: { _embedded: { records: [] } },
    });
    let answered = false;
    const pending = fetch("https://horizon-testnet.stellar.org/paths/strict-send")
      .then(() => { answered = true; });
    await vi.advanceTimersByTimeAsync(24);
    expect(answered).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(answered).toBe(true);
  });
});
