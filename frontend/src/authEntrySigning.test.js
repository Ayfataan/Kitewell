import { describe, expect, it, vi } from "vitest";
import * as StellarSdk from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import {
  AuthEntryError,
  MIN_EXPIRATION_MARGIN_LEDGERS,
  applyAuthEntries,
  assertAuthEntriesSigned,
  assertExpirationLedger,
  buildEntryPreimage,
  chooseExpirationLedger,
  collectAuthRequirements,
  exportAuthEntry,
  importAuthEntry,
  resimulateEnforcing,
  signAuthEntries,
  signAuthEntry,
  toSourceCredentials,
  verifySignedAuthEntry,
} from "./authEntrySigning";

/**
 * Real keypairs sign through an in-memory wallet adapter shaped like
 * Freighter's `signAuthEntry`, so every signature is checked by the SDK.
 */

const PASSPHRASE = StellarSdk.Networks.TESTNET;
const CONTRACT_ID = "CCWLNS5HECRJ2GM3Q6JZZDV334ZXYO6EKZLFPLQRXO6SUDAKMS4U3E3X";
const OTHER_CONTRACT = "CA3D5KRYM6CB7OWQ6TWYRR3Z4T7GNZLKERYNZGGA5SOAOPIFY6YQGAXE";
const LATEST = 50_000;

const builder = StellarSdk.Keypair.random();
const admin = StellarSdk.Keypair.random();
const submitter = StellarSdk.Keypair.random();

function memoryAdapter(...keypairs) {
  const byAddress = new Map(keypairs.map((kp) => [kp.publicKey(), kp]));
  return {
    signAuthEntry: vi.fn(async (preimageXdr, { address }) => {
      const kp = byAddress.get(address);
      if (!kp) return { signedAuthEntry: null, error: { message: "no key" } };
      const payload = StellarSdk.hash(Buffer.from(preimageXdr, "base64"));
      return { signedAuthEntry: kp.sign(payload).toString("base64"), signerAddress: address };
    }),
  };
}

function invocation(contractId, fn, args = [], subInvocations = []) {
  return new StellarSdk.xdr.SorobanAuthorizedInvocation({
    function: StellarSdk.xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new StellarSdk.xdr.InvokeContractArgs({
        contractAddress: new StellarSdk.Address(contractId).toScAddress(),
        functionName: fn,
        args,
      })
    ),
    subInvocations,
  });
}

function unsignedEntry(address, { nonce = 42n, root } = {}) {
  return new StellarSdk.xdr.SorobanAuthorizationEntry({
    rootInvocation:
      root ??
      invocation(CONTRACT_ID, "register", [
        StellarSdk.nativeToScVal(address, { type: "address" }),
        StellarSdk.nativeToScVal("ada", { type: "string" }),
      ]),
    credentials: StellarSdk.xdr.SorobanCredentials.sorobanCredentialsAddress(
      new StellarSdk.xdr.SorobanAddressCredentials({
        address: new StellarSdk.Address(address).toScAddress(),
        nonce: StellarSdk.xdr.Int64.fromString(nonce.toString()),
        signatureExpirationLedger: 0,
        signature: StellarSdk.xdr.ScVal.scvVoid(),
      })
    ),
  });
}

function sourceEntry() {
  return toSourceCredentials(unsignedEntry(submitter.publicKey()));
}

function invokeTransaction(auth = []) {
  const account = new StellarSdk.Account(submitter.publicKey(), "1");
  const tx = new StellarSdk.TransactionBuilder(account, {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase: PASSPHRASE,
  })
    .addOperation(
      StellarSdk.Operation.invokeContractFunction({
        contract: CONTRACT_ID,
        function: "register",
        args: [
          StellarSdk.nativeToScVal(builder.publicKey(), { type: "address" }),
          StellarSdk.nativeToScVal("ada", { type: "string" }),
        ],
        auth,
      })
    )
    .setTimeout(60)
    .build();
  return tx;
}

describe("preimage construction", () => {
  it("hashes the network id, nonce, invocation and expiration like the SDK", () => {
    const entry = unsignedEntry(builder.publicKey());
    const { preimage, preimageXdr, payload } = buildEntryPreimage(entry, LATEST + 100, PASSPHRASE);

    const auth = preimage.sorobanAuthorization();
    expect(auth.networkId()).toEqual(StellarSdk.hash(Buffer.from(PASSPHRASE)));
    expect(auth.nonce().toString()).toBe("42");
    expect(auth.signatureExpirationLedger()).toBe(LATEST + 100);
    expect(auth.invocation().toXDR("base64")).toBe(entry.rootInvocation().toXDR("base64"));
    expect(Buffer.from(payload)).toEqual(StellarSdk.hash(Buffer.from(preimageXdr, "base64")));
  });

  it("differs per network so a signature cannot be replayed elsewhere", () => {
    const entry = unsignedEntry(builder.publicKey());
    const testnet = buildEntryPreimage(entry, LATEST + 100, PASSPHRASE).payload;
    const pubnet = buildEntryPreimage(entry, LATEST + 100, StellarSdk.Networks.PUBLIC).payload;
    expect(Buffer.from(testnet).equals(Buffer.from(pubnet))).toBe(false);
  });
});

describe("collectAuthRequirements", () => {
  it("reports who signs each entry, with nonce and nested sub-invocations", () => {
    const nested = invocation(CONTRACT_ID, "rename", [], [invocation(OTHER_CONTRACT, "transfer")]);
    const reqs = collectAuthRequirements(
      [
        sourceEntry(),
        unsignedEntry(builder.publicKey()),
        unsignedEntry(admin.publicKey(), { nonce: 7n, root: nested }),
        unsignedEntry(submitter.publicKey()),
        unsignedEntry(OTHER_CONTRACT),
      ],
      { sourceAddress: submitter.publicKey(), connectedAddress: builder.publicKey() }
    );

    expect(reqs.map((r) => r.action)).toEqual(["source", "connected", "external", "source", "unsupported"]);
    expect(reqs[1]).toMatchObject({ address: builder.publicKey(), nonce: "42", signed: false });
    expect(reqs[2].invocation).toMatchObject({
      contractId: CONTRACT_ID,
      functionName: "rename",
      subInvocations: [{ contractId: OTHER_CONTRACT, functionName: "transfer" }],
    });
    expect(reqs[4].addressType).toBe("contract");
  });
});

describe("expiration rules", () => {
  it("refuses an expiration that passed or is too close to the latest ledger", () => {
    expect(() => assertExpirationLedger(LATEST, LATEST)).toThrow(/expired/);
    expect(() => assertExpirationLedger(LATEST - 5, LATEST)).toThrow(/expired/);
    expect(() => assertExpirationLedger(LATEST + MIN_EXPIRATION_MARGIN_LEDGERS - 1, LATEST)).toThrow(
      /within 12 ledgers/
    );
    expect(() => assertExpirationLedger(LATEST + MIN_EXPIRATION_MARGIN_LEDGERS, LATEST)).not.toThrow();
    expect(() => assertExpirationLedger(1.5, LATEST)).toThrow(AuthEntryError);
    expect(chooseExpirationLedger(LATEST)).toBeGreaterThan(LATEST + MIN_EXPIRATION_MARGIN_LEDGERS);
  });

  it("refuses to sign with a too-close expiration before asking the wallet", async () => {
    const signer = memoryAdapter(builder);
    await expect(
      signAuthEntry(unsignedEntry(builder.publicKey()), {
        signer,
        address: builder.publicKey(),
        expirationLedger: LATEST + 1,
        latestLedger: LATEST,
        networkPassphrase: PASSPHRASE,
      })
    ).rejects.toMatchObject({ code: "expiration" });
    expect(signer.signAuthEntry).not.toHaveBeenCalled();
  });
});

describe("signAuthEntry", () => {
  it("signs the preimage and writes back a signature the SDK verifies", async () => {
    const entry = unsignedEntry(builder.publicKey());
    const signer = memoryAdapter(builder);
    const signed = await signAuthEntry(entry, {
      signer,
      address: builder.publicKey(),
      expirationLedger: LATEST + 100,
      latestLedger: LATEST,
      networkPassphrase: PASSPHRASE,
    });

    expect(signer.signAuthEntry).toHaveBeenCalledWith(
      buildEntryPreimage(entry, LATEST + 100, PASSPHRASE).preimageXdr,
      { address: builder.publicKey(), networkPassphrase: PASSPHRASE }
    );

    const info = StellarSdk.inspectAuthEntry(signed);
    expect(info.signatureExpirationLedger).toBe(LATEST + 100);
    expect(info.signers[0].signatures).toHaveLength(1);
    const [{ publicKey, signature }] = info.signers[0].signatures;
    expect(publicKey).toBe(builder.publicKey());
    const { payload } = buildEntryPreimage(signed, LATEST + 100, PASSPHRASE);
    expect(builder.verify(payload, signature)).toBe(true);
    expect(StellarSdk.checkAuthEntryReadiness(signed, LATEST).ready).toBe(true);

    // The input entry is not mutated.
    expect(StellarSdk.inspectAuthEntry(entry).signed).toBe(false);
  });

  it("names the entry and address when the wallet signs with the wrong key", async () => {
    const wrong = {
      signAuthEntry: async (xdr) =>
        admin.sign(StellarSdk.hash(Buffer.from(xdr, "base64"))).toString("base64"),
    };
    await expect(
      signAuthEntry(unsignedEntry(builder.publicKey()), {
        signer: wrong,
        address: builder.publicKey(),
        expirationLedger: LATEST + 100,
        latestLedger: LATEST,
        networkPassphrase: PASSPHRASE,
        entryIndex: 2,
      })
    ).rejects.toMatchObject({ entryIndex: 2, address: builder.publicKey(), code: "bad-signature" });
  });

  it("refuses a contract (custom account) authoriser", async () => {
    await expect(
      signAuthEntry(unsignedEntry(OTHER_CONTRACT), {
        signer: memoryAdapter(builder),
        expirationLedger: LATEST + 100,
        latestLedger: LATEST,
        networkPassphrase: PASSPHRASE,
      })
    ).rejects.toMatchObject({ code: "unsupported", address: OTHER_CONTRACT });
  });
});

describe("verifySignedAuthEntry", () => {
  async function signedFor(kp, expirationLedger = LATEST + 100) {
    return signAuthEntry(unsignedEntry(kp.publicKey()), {
      signer: memoryAdapter(kp),
      address: kp.publicKey(),
      expirationLedger,
      latestLedger: LATEST,
      networkPassphrase: PASSPHRASE,
    });
  }

  it("accepts a valid entry and rejects one verified against another network", async () => {
    const signed = await signedFor(builder);
    expect(verifySignedAuthEntry(signed, { networkPassphrase: PASSPHRASE })).toBe(true);
    expect(() =>
      verifySignedAuthEntry(signed, { networkPassphrase: StellarSdk.Networks.PUBLIC, entryIndex: 0 })
    ).toThrow(/does not match this entry/);
  });

  it("rejects an unsigned entry, naming it", () => {
    expect(() =>
      verifySignedAuthEntry(unsignedEntry(admin.publicKey()), { networkPassphrase: PASSPHRASE, entryIndex: 1 })
    ).toThrow(`Authorization entry #2 (${admin.publicKey()}) has no valid signature.`);
  });

  it("rejects an entry signed for a different address than expected", async () => {
    const signed = await signedFor(builder);
    expect(() =>
      verifySignedAuthEntry(signed, { networkPassphrase: PASSPHRASE, expectedAddress: admin.publicKey() })
    ).toThrow(AuthEntryError);
  });

  it("rejects an entry whose expiration has passed by the latest ledger", async () => {
    const signed = await signedFor(builder, LATEST + 20);
    expect(() =>
      verifySignedAuthEntry(signed, { networkPassphrase: PASSPHRASE, latestLedger: LATEST + 20 })
    ).toThrow(/expired/);
  });

  it("accepts source-account credentials without a signature", () => {
    expect(verifySignedAuthEntry(sourceEntry(), { networkPassphrase: PASSPHRASE })).toBe(true);
  });
});

describe("export and import", () => {
  it("round-trips an entry signed by another party", async () => {
    const unsigned = unsignedEntry(admin.publicKey());
    const exported = exportAuthEntry(unsigned);

    // The other party decodes, signs with their own wallet, and sends it back.
    const theirs = await signAuthEntry(exported, {
      signer: memoryAdapter(admin),
      address: admin.publicKey(),
      expirationLedger: LATEST + 200,
      latestLedger: LATEST,
      networkPassphrase: PASSPHRASE,
    });

    const imported = importAuthEntry(exportAuthEntry(theirs), {
      unsignedEntry: unsigned,
      networkPassphrase: PASSPHRASE,
      latestLedger: LATEST,
    });
    expect(StellarSdk.inspectAuthEntry(imported).signed).toBe(true);
  });

  it("rejects malformed text and entries for another nonce", async () => {
    expect(() => importAuthEntry("not xdr", { networkPassphrase: PASSPHRASE })).toThrow(/not a base64/);

    const theirs = await signAuthEntry(unsignedEntry(admin.publicKey(), { nonce: 9n }), {
      signer: memoryAdapter(admin),
      address: admin.publicKey(),
      expirationLedger: LATEST + 200,
      latestLedger: LATEST,
      networkPassphrase: PASSPHRASE,
    });
    expect(() =>
      importAuthEntry(exportAuthEntry(theirs), {
        unsignedEntry: unsignedEntry(admin.publicKey()),
        networkPassphrase: PASSPHRASE,
        entryIndex: 1,
      })
    ).toThrow(/different nonce/);
  });
});

describe("signAuthEntries", () => {
  it("signs connected entries, falls back to source credentials, and exports the rest", async () => {
    const result = await signAuthEntries({
      entries: [
        unsignedEntry(builder.publicKey()).toXDR("base64"),
        unsignedEntry(admin.publicKey()),
        unsignedEntry(submitter.publicKey()),
      ],
      sourceAddress: submitter.publicKey(),
      connectedAddress: builder.publicKey(),
      signer: memoryAdapter(builder),
      networkPassphrase: PASSPHRASE,
      latestLedger: LATEST,
    });

    expect(result.requirements.map((r) => r.action)).toEqual(["connected", "external", "source"]);
    expect(StellarSdk.inspectAuthEntry(result.entries[0]).signed).toBe(true);
    expect(StellarSdk.inspectAuthEntry(result.entries[2]).credentialType).toBe("sourceAccount");
    expect(result.pending).toEqual([
      { index: 1, address: admin.publicKey(), xdr: exportAuthEntry(unsignedEntry(admin.publicKey())) },
    ]);

    expect(() => assertAuthEntriesSigned(result.entries, { networkPassphrase: PASSPHRASE })).toThrow(
      `Authorization entry #2 (${admin.publicKey()}) has no valid signature.`
    );
  });

  it("refuses up front when an entry belongs to a contract account", async () => {
    await expect(
      signAuthEntries({
        entries: [unsignedEntry(OTHER_CONTRACT)],
        sourceAddress: submitter.publicKey(),
        connectedAddress: builder.publicKey(),
        signer: memoryAdapter(builder),
        networkPassphrase: PASSPHRASE,
        latestLedger: LATEST,
      })
    ).rejects.toMatchObject({ code: "unsupported" });
  });
});

describe("enforcing re-simulation", () => {
  async function signedTransaction() {
    const { entries } = await signAuthEntries({
      entries: [unsignedEntry(builder.publicKey())],
      sourceAddress: submitter.publicKey(),
      connectedAddress: builder.publicKey(),
      signer: memoryAdapter(builder),
      networkPassphrase: PASSPHRASE,
      latestLedger: LATEST,
    });
    return applyAuthEntries(invokeTransaction(), entries);
  }

  it("puts signed entries on the unsigned transaction", async () => {
    const tx = await signedTransaction();
    expect(tx.signatures).toHaveLength(0);
    expect(tx.operations[0].auth).toHaveLength(1);
    assertAuthEntriesSigned(tx.operations[0].auth, { networkPassphrase: PASSPHRASE });
  });

  it("simulates in enforce mode and keeps the signed entries when assembling", async () => {
    const tx = await signedTransaction();
    const signedAuth = tx.operations[0].auth[0].toXDR("base64");
    const rpc = {
      simulateTransaction: vi.fn(async () => ({
        id: "1",
        latestLedger: LATEST,
        events: [],
        _parsed: true,
        transactionData: new StellarSdk.SorobanDataBuilder().setResourceFee(1000),
        minResourceFee: "1000",
        result: { auth: [unsignedEntry(builder.publicKey())], retval: StellarSdk.xdr.ScVal.scvVoid() },
      })),
    };

    const assembled = await resimulateEnforcing(rpc, tx);
    expect(rpc.simulateTransaction).toHaveBeenCalledWith(tx, undefined, "enforce");
    expect(assembled.operations[0].auth[0].toXDR("base64")).toBe(signedAuth);
    expect(Number(assembled.fee)).toBeGreaterThanOrEqual(1000);
  });

  it("names the entry and address when enforcement rejects the auth", async () => {
    const tx = await signedTransaction();
    const rpc = {
      simulateTransaction: async () => ({
        id: "1",
        latestLedger: LATEST,
        events: [],
        _parsed: true,
        error: "HostError: Error(Auth, InvalidAction)",
      }),
    };

    await expect(resimulateEnforcing(rpc, tx)).rejects.toMatchObject({
      code: "enforce-failed",
      entryIndex: 0,
      address: builder.publicKey(),
      message: expect.stringContaining("multisig"),
    });
  });
});
