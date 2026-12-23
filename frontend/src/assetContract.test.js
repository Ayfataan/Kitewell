import { describe, expect, it, vi } from "vitest";
import * as StellarSdk from "@stellar/stellar-sdk";
import {
  assertIssuerOrAdmin,
  buildSacApproveTx,
  buildSacClawbackTx,
  buildSacMintTx,
  buildSacSetAuthorizedTx,
  buildSacTransferTx,
  decodeSacFailure,
  deployAssetContract,
  deriveAssetContractId,
  isIssuerOrAdmin,
  mapSacEvents,
  previewSacTransaction,
  readAssetContractStatus,
  readSacAllowance,
  readSacBalance,
  readSacMetadata,
} from "./assetContract";
import { amountToStroopsExact, I128_MAX, validateExpirationLedger } from "./sacAmount";

const PASSPHRASE = StellarSdk.Networks.TESTNET;
const OTHER_PASSPHRASE = StellarSdk.Networks.FUTURENET;
const USER = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const ISSUER = "GBDEVU63Y6NTHJQQZIKVTC23NWLQVP3WJ2RI2OTSJTNYOIGICST6DUXR";
const CONTRACT_ID = "CCWLNS5HECRJ2GM3Q6JZZDV334ZXYO6EKZLFPLQRXO6SUDAKMS4U3E3X";
const USDC = { isNative: false, code: "USDC", issuer: ISSUER };

function rpcMock(overrides = {}) {
  return {
    getLedgerEntries: vi.fn(),
    getAccount: vi.fn(),
    simulateTransaction: vi.fn(),
    prepareTransaction: vi.fn(async (tx) => tx),
    sendTransaction: vi.fn(),
    getTransaction: vi.fn(),
    getLatestLedger: vi.fn(),
    getEvents: vi.fn(),
    ...overrides,
  };
}

function i128Retval(value) {
  return {
    result: {
      retval: StellarSdk.nativeToScVal(BigInt(value), { type: "i128" }),
      auth: [],
    },
    minResourceFee: "100",
  };
}

describe("asset contract id derivation", () => {
  it("derives the native asset contract id for the network", () => {
    expect(deriveAssetContractId({ isNative: true }, PASSPHRASE)).toBe(
      StellarSdk.Asset.native().contractId(PASSPHRASE)
    );
  });

  it("derives a credit asset contract id and changes with the network", () => {
    const testnet = deriveAssetContractId(USDC, PASSPHRASE);
    const futurenet = deriveAssetContractId(USDC, OTHER_PASSPHRASE);
    const sdk = new StellarSdk.Asset("USDC", ISSUER);
    expect(testnet).toBe(sdk.contractId(PASSPHRASE));
    expect(futurenet).toBe(sdk.contractId(OTHER_PASSPHRASE));
    expect(testnet).not.toBe(futurenet);
    expect(StellarSdk.StrKey.isValidContract(testnet)).toBe(true);
  });

  it("refuses a missing passphrase", () => {
    expect(() => deriveAssetContractId(USDC, "")).toThrow(/passphrase/);
  });
});

describe("existence check and TTL", () => {
  it("reports a missing contract instance", async () => {
    const server = rpcMock({
      getLedgerEntries: vi.fn().mockResolvedValue({ latestLedger: 100, entries: [] }),
    });
    await expect(readAssetContractStatus(CONTRACT_ID, { server })).resolves.toMatchObject({
      contractId: CONTRACT_ID,
      exists: false,
      archived: true,
      latestLedger: 100,
      liveUntilLedgerSeq: null,
      ledgersRemaining: 0,
    });
  });

  it("reports the live instance and its TTL", async () => {
    const server = rpcMock({
      getLedgerEntries: vi.fn().mockResolvedValue({
        latestLedger: 100,
        entries: [{ liveUntilLedgerSeq: 600 }],
      }),
    });
    await expect(readAssetContractStatus(CONTRACT_ID, { server })).resolves.toMatchObject({
      exists: true,
      archived: false,
      liveUntilLedgerSeq: 600,
      ledgersRemaining: 500,
    });
  });
});

describe("deploy idempotence", () => {
  it("does not submit when the contract already exists", async () => {
    const server = rpcMock({
      getLedgerEntries: vi.fn().mockResolvedValue({
        latestLedger: 100,
        entries: [{ liveUntilLedgerSeq: 600 }],
      }),
    });
    const signer = vi.fn();
    const result = await deployAssetContract({
      asset: USDC,
      publicKey: USER,
      signer,
      server,
      passphrase: PASSPHRASE,
    });
    expect(result).toMatchObject({
      deployed: false,
      alreadyDeployed: true,
      contractId: deriveAssetContractId(USDC, PASSPHRASE),
    });
    expect(signer).not.toHaveBeenCalled();
    expect(server.sendTransaction).not.toHaveBeenCalled();
  });

  it("deploys a missing contract with createStellarAssetContract", async () => {
    const server = rpcMock({
      getLedgerEntries: vi
        .fn()
        .mockResolvedValueOnce({ latestLedger: 100, entries: [] })
        .mockResolvedValue({ latestLedger: 101, entries: [{ liveUntilLedgerSeq: 600 }] }),
      getAccount: vi.fn().mockResolvedValue(new StellarSdk.Account(USER, "5")),
      sendTransaction: vi.fn().mockResolvedValue({ status: "PENDING", hash: "abc" }),
      getTransaction: vi.fn().mockResolvedValue({ status: "SUCCESS" }),
      prepareTransaction: vi.fn(async (tx) => tx),
    });
    const signer = vi.fn(async (xdr) => xdr);
    const result = await deployAssetContract({
      asset: { isNative: true },
      publicKey: USER,
      signer,
      server,
      passphrase: PASSPHRASE,
    });
    expect(result).toMatchObject({ deployed: true, alreadyDeployed: false, hash: "abc", confirmed: true });
    expect(signer).toHaveBeenCalledTimes(1);
    const signedXdr = signer.mock.calls[0][0];
    const tx = StellarSdk.TransactionBuilder.fromXDR(signedXdr, PASSPHRASE);
    expect(tx.operations[0].type).toBe("invokeHostFunction");
  });

  it("is idempotent when someone else deploys while our tx fails", async () => {
    const server = rpcMock({
      getLedgerEntries: vi
        .fn()
        .mockResolvedValueOnce({ latestLedger: 100, entries: [] })
        .mockResolvedValue({ latestLedger: 101, entries: [{ liveUntilLedgerSeq: 600 }] }),
      getAccount: vi.fn().mockResolvedValue(new StellarSdk.Account(USER, "5")),
      prepareTransaction: vi.fn().mockRejectedValue(new Error("ExistingValue")),
      sendTransaction: vi.fn(),
    });
    const result = await deployAssetContract({
      asset: USDC,
      publicKey: USER,
      signer: vi.fn(),
      server,
      passphrase: PASSPHRASE,
    });
    expect(result).toMatchObject({ deployed: false, alreadyDeployed: true });
  });
});

describe("balance and allowance decoding", () => {
  it("decodes a balance for an account address", async () => {
    const server = rpcMock({
      simulateTransaction: vi.fn().mockResolvedValue(i128Retval(1234567)),
    });
    const result = await readSacBalance({
      contractId: CONTRACT_ID,
      address: USER,
      server,
      passphrase: PASSPHRASE,
    });
    expect(result.amountStroops).toBe(1234567n);
  });

  it("decodes a balance for a contract address", async () => {
    const server = rpcMock({
      simulateTransaction: vi.fn().mockResolvedValue(i128Retval(42)),
    });
    const result = await readSacBalance({
      contractId: CONTRACT_ID,
      address: "CADQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQP5KR",
      server,
      passphrase: PASSPHRASE,
    });
    expect(result.amountStroops).toBe(42n);
  });

  it("decodes an allowance map with expiry and an i128-only form", async () => {
    const server = rpcMock({
      simulateTransaction: vi.fn().mockResolvedValueOnce({
        result: {
          retval: StellarSdk.nativeToScVal(
            { amount: 500n, expiration_ledger: 777 },
            {
              type: {
                amount: ["symbol", "i128"],
                expiration_ledger: ["symbol", "u32"],
              },
            }
          ),
        },
      }).mockResolvedValueOnce(i128Retval(77)),
    });
    await expect(
      readSacAllowance({ contractId: CONTRACT_ID, from: USER, spender: ISSUER, server, passphrase: PASSPHRASE })
    ).resolves.toEqual({ amountStroops: 500n, expirationLedger: 777 });
    await expect(
      readSacAllowance({ contractId: CONTRACT_ID, from: USER, spender: ISSUER, server, passphrase: PASSPHRASE })
    ).resolves.toEqual({ amountStroops: 77n, expirationLedger: null });
  });

  it("reads token metadata", async () => {
    const server = rpcMock({
      simulateTransaction: vi
        .fn()
        .mockResolvedValueOnce({ result: { retval: StellarSdk.xdr.ScVal.scvString("USD Coin") } })
        .mockResolvedValueOnce({ result: { retval: StellarSdk.xdr.ScVal.scvSymbol("USDC") } })
        .mockResolvedValueOnce({ result: { retval: StellarSdk.xdr.ScVal.scvU32(7) } }),
    });
    await expect(readSacMetadata({ contractId: CONTRACT_ID, server, passphrase: PASSPHRASE }))
      .resolves.toEqual({ name: "USD Coin", symbol: "USDC", decimals: 7 });
  });
});

describe("amount conversion limits", () => {
  it("converts exact decimal strings without floating point", () => {
    expect(amountToStroopsExact("0.0000001")).toBe(1n);
    expect(amountToStroopsExact("1.2345678")).toBe(12345678n);
    expect(amountToStroopsExact("12345678901234567890.1234567")).toBe(123456789012345678901234567n);
  });

  it("rejects malformed, zero and out-of-range amounts", () => {
    expect(() => amountToStroopsExact("1.12345678")).toThrow(/7 decimals/);
    expect(() => amountToStroopsExact("-1")).toThrow();
    expect(() => amountToStroopsExact("0")).toThrow(/greater than zero/);
    expect(() => amountToStroopsExact("1", { max: 5n })).toThrow(/range/);
    expect(I128_MAX > (1n << 63n)).toBe(true);
  });

  it("builds a transfer with the exact i128 arg, including contract destinations", () => {
    const tx = buildSacTransferTx({
      publicKey: USER,
      destination: CONTRACT_ID,
      amount: "922337203685.4775808",
      contractId: CONTRACT_ID,
      passphrase: PASSPHRASE,
      sequence: "9",
    });
    expect(tx.operations[0].type).toBe("invokeHostFunction");
    expect(tx.operations[0].func.invokeContract().functionName().toString()).toBe("transfer");
  });

  it("validates approval expiration within the TTL window", () => {
    expect(validateExpirationLedger(200, { latestLedger: 100, maxTtl: 5000 })).toBe(200);
    expect(() => validateExpirationLedger(50, { latestLedger: 100 })).toThrow(/latest ledger/);
    expect(() => validateExpirationLedger(9000, { latestLedger: 100, maxTtl: 5000 })).toThrow(/maximum TTL/);
    expect(() =>
      buildSacApproveTx({
        publicKey: USER,
        spender: ISSUER,
        amount: "1",
        expirationLedger: 50,
        contractId: CONTRACT_ID,
        passphrase: PASSPHRASE,
        latestLedger: 100,
      })
    ).toThrow(/latest ledger/);
  });
});

describe("issuer-only gating", () => {
  it("allows only the issuer or contract admin", () => {
    expect(isIssuerOrAdmin({ account: ISSUER, issuer: ISSUER })).toBe(true);
    expect(isIssuerOrAdmin({ account: USER, issuer: ISSUER, admin: USER })).toBe(true);
    expect(isIssuerOrAdmin({ account: USER, issuer: ISSUER, admin: ISSUER })).toBe(false);
    expect(() => assertIssuerOrAdmin({ account: USER, issuer: ISSUER })).toThrow(/Only the asset issuer/);
  });

  it("builds mint, clawback and set_authorized for the issuer only", () => {
    const base = {
      publicKey: ISSUER,
      contractId: CONTRACT_ID,
      passphrase: PASSPHRASE,
      issuer: ISSUER,
    };
    expect(buildSacMintTx({ ...base, to: USER, amount: "1" }).operations[0].type).toBe("invokeHostFunction");
    expect(buildSacClawbackTx({ ...base, from: USER, amount: "1" }).operations[0].type).toBe("invokeHostFunction");
    expect(buildSacSetAuthorizedTx({ ...base, account: USER, authorized: true }).operations[0].type).toBe("invokeHostFunction");
    expect(() => buildSacMintTx({ ...base, publicKey: USER, to: USER, amount: "1" })).toThrow(/Only the asset issuer/);
  });
});

describe("simulation preview and failure decoding", () => {
  it("returns fees and authorization addresses before signing", async () => {
    const tx = buildSacTransferTx({
      publicKey: USER,
      destination: ISSUER,
      amount: "1",
      contractId: CONTRACT_ID,
      passphrase: PASSPHRASE,
    });
    const server = rpcMock({
      simulateTransaction: vi.fn().mockResolvedValue({
        ...i128Retval(1),
        minResourceFee: "250",
      }),
    });
    const preview = await previewSacTransaction({ transaction: tx, server });
    expect(preview.fees).toMatchObject({ resourceFee: "250" });
    expect(Array.isArray(preview.authAddresses)).toBe(true);
  });

  it("decodes missing trustline and authorization failures", () => {
    expect(decodeSacFailure("HostError: trustline entry is missing")).toMatch(/trustline/);
    expect(decodeSacFailure("HostError: unauthorized")).toMatch(/not authorized/);
  });
});

describe("asset contract events", () => {
  it("filters transfer, approve, mint and clawback topics to the connected address", () => {
    const events = [
      {
        id: "1",
        ledger: 10,
        contractId: new StellarSdk.Contract(CONTRACT_ID),
        topic: [
          StellarSdk.xdr.ScVal.scvSymbol("transfer"),
          StellarSdk.Address.fromString(USER).toScVal(),
        ],
        value: StellarSdk.nativeToScVal(5n, { type: "i128" }),
      },
      {
        id: "2",
        ledger: 10,
        contractId: new StellarSdk.Contract(CONTRACT_ID),
        topic: [StellarSdk.xdr.ScVal.scvSymbol("other")],
        value: StellarSdk.xdr.ScVal.scvBool(true),
      },
    ];
    const mapped = mapSacEvents(events, { contractId: CONTRACT_ID, address: USER });
    expect(mapped).toHaveLength(1);
    expect(mapped[0]).toMatchObject({ id: "1", type: "transfer", ledger: 10 });
  });
});
