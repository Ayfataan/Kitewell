import * as StellarSdk from "@stellar/stellar-sdk";
import { Buffer } from "buffer";

/**
 * Separate signing of Soroban authorization entries.
 *
 * When the account that submits (and pays for) an invoke is not the address
 * whose `require_auth` the contract checks, simulation returns authorization
 * entries with *address* credentials instead of source-account credentials.
 * Each of those entries has to be signed by its address: the signature covers
 * a preimage built from the network id, the entry's nonce, its root
 * invocation and a signature expiration ledger.
 *
 * This module does that part and nothing else:
 *
 * - {@link collectAuthRequirements} reports who must sign which entry.
 * - {@link signAuthEntries} signs the connected address's entries in place
 *   through a wallet adapter and exports the rest as base64.
 * - {@link importAuthEntry} brings back an entry another party signed, after
 *   checking it locally.
 * - {@link applyAuthEntries} + {@link resimulateEnforcing} put the signed
 *   entries on the transaction and re-simulate in enforcing mode before the
 *   source account signs the envelope.
 *
 * The wallet adapter only needs one method:
 *
 * ```js
 * signer.signAuthEntry(preimageXdrBase64, { address, networkPassphrase })
 *   // → base64 signature | Uint8Array | { signedAuthEntry, signerAddress }
 * ```
 *
 * which is the shape Freighter's `signAuthEntry` resolves to, so a Freighter
 * adapter and an in-memory keypair adapter are interchangeable.
 *
 * Out of scope: custom account contracts (contract addresses as authorisers)
 * and delegated (`addressWithDelegates`) credentials are reported as
 * unsupported rather than signed.
 *
 * @module authEntrySigning
 */

/** Ledgers (~5 s each) an expiration must stay ahead of the latest ledger. */
export const MIN_EXPIRATION_MARGIN_LEDGERS = 12;

/** Default validity window for a new signature (~10 minutes). */
export const DEFAULT_EXPIRATION_OFFSET_LEDGERS = 120;

const MAX_UINT32 = 0xffffffff;

/**
 * An authorization entry that could not be signed, imported or verified.
 * `entryIndex` and `address` name the entry so the UI can point at it.
 */
export class AuthEntryError extends Error {
  /**
   * @param {string} message
   * @param {{ entryIndex?: number|null, address?: string|null, code?: string, cause?: unknown }} [details]
   */
  constructor(message, { entryIndex = null, address = null, code = "invalid", cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "AuthEntryError";
    this.entryIndex = entryIndex;
    this.address = address;
    this.code = code;
  }
}

function label(index, address) {
  const where = Number.isInteger(index) ? `Authorization entry #${index + 1}` : "Authorization entry";
  return address ? `${where} (${address})` : where;
}

function toEntry(entry) {
  if (entry instanceof StellarSdk.xdr.SorobanAuthorizationEntry) return entry;
  if (typeof entry === "string") {
    return StellarSdk.xdr.SorobanAuthorizationEntry.fromXDR(entry, "base64");
  }
  throw new TypeError("Expected a SorobanAuthorizationEntry or its base64 XDR.");
}

function inspect(entry, index) {
  try {
    return StellarSdk.inspectAuthEntry(entry);
  } catch (err) {
    throw new AuthEntryError(`${label(index)} has an unsupported credential type.`, {
      entryIndex: index,
      code: "unsupported",
      cause: err,
    });
  }
}

/** Summarise an invocation tree: root call plus every nested sub-invocation. */
export function describeInvocation(invocation) {
  const fn = invocation.function();
  let call;
  if (fn.switch().name === "sorobanAuthorizedFunctionTypeContractFn") {
    const args = fn.contractFn();
    call = {
      contractId: StellarSdk.Address.fromScAddress(args.contractAddress()).toString(),
      functionName: args.functionName().toString(),
    };
  } else {
    call = { contractId: null, functionName: "create contract" };
  }

  const subInvocations = invocation.subInvocations().map(describeInvocation);
  return { ...call, subInvocations };
}

/**
 * Report what each simulated authorization entry needs.
 *
 * `action` is one of:
 * - `"source"`: covered by the source account's envelope signature (either
 *   source-account credentials, or an address entry for the source itself
 *   that {@link toSourceCredentials} will convert);
 * - `"connected"`: the connected wallet address must sign it here;
 * - `"external"`: another party must sign it (export / import);
 * - `"unsupported"`: a contract (custom account) authoriser or delegated
 *   credentials, which the Lab does not sign.
 *
 * @param {Array<object|string>} entries Simulation auth entries (xdr or base64).
 * @param {{ sourceAddress?: string|null, connectedAddress?: string|null }} [options]
 */
export function collectAuthRequirements(entries, { sourceAddress = null, connectedAddress = null } = {}) {
  if (!Array.isArray(entries)) return [];

  return entries.map((raw, index) => {
    const entry = toEntry(raw);
    const info = inspect(entry, index);
    const invocation = describeInvocation(entry.rootInvocation());

    if (info.credentialType === "sourceAccount") {
      return {
        index,
        address: sourceAddress,
        addressType: "account",
        credentialType: info.credentialType,
        nonce: null,
        signatureExpirationLedger: null,
        signed: true,
        invocation,
        action: "source",
      };
    }

    const addressType = StellarSdk.StrKey.isValidContract(info.address) ? "contract" : "account";
    let action;
    if (addressType === "contract" || info.credentialType === "addressWithDelegates") {
      action = "unsupported";
    } else if (sourceAddress && info.address === sourceAddress) {
      action = "source";
    } else if (connectedAddress && info.address === connectedAddress) {
      action = "connected";
    } else {
      action = "external";
    }

    return {
      index,
      address: info.address,
      addressType,
      credentialType: info.credentialType,
      nonce: info.nonce.toString(),
      signatureExpirationLedger: info.signatureExpirationLedger,
      signed: info.signed,
      invocation,
      action,
    };
  });
}

/**
 * Replace an entry's address credentials with source-account credentials.
 * Used when the authorising address is the transaction source: its envelope
 * signature authorises the call and no nonce is consumed.
 */
export function toSourceCredentials(entry) {
  return new StellarSdk.xdr.SorobanAuthorizationEntry({
    rootInvocation: toEntry(entry).rootInvocation(),
    credentials: StellarSdk.xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
  });
}

/** A default expiration ledger for signatures made now. */
export function chooseExpirationLedger(latestLedger, offset = DEFAULT_EXPIRATION_OFFSET_LEDGERS) {
  return latestLedger + offset;
}

/**
 * Refuse an expiration ledger that has passed or is too close to the latest
 * ledger to survive until submission.
 *
 * @throws {AuthEntryError} code `"expiration"`.
 */
export function assertExpirationLedger(
  expirationLedger,
  latestLedger,
  { minMargin = MIN_EXPIRATION_MARGIN_LEDGERS, entryIndex = null, address = null } = {}
) {
  if (!Number.isInteger(latestLedger) || latestLedger < 0 || latestLedger > MAX_UINT32) {
    throw new AuthEntryError("The latest ledger sequence is unknown, so the expiration cannot be checked.", {
      entryIndex,
      address,
      code: "expiration",
    });
  }
  if (!Number.isInteger(expirationLedger) || expirationLedger < 0 || expirationLedger > MAX_UINT32) {
    throw new AuthEntryError(
      `${label(entryIndex, address)}: signature expiration ledger must be a ledger sequence number.`,
      { entryIndex, address, code: "expiration" }
    );
  }
  if (expirationLedger <= latestLedger) {
    throw new AuthEntryError(
      `${label(entryIndex, address)}: signature expired at ledger ${expirationLedger}; the latest ledger is ${latestLedger}.`,
      { entryIndex, address, code: "expiration" }
    );
  }
  if (expirationLedger < latestLedger + minMargin) {
    throw new AuthEntryError(
      `${label(entryIndex, address)}: signature expiration ledger ${expirationLedger} is within ${minMargin} ledgers of the latest ledger ${latestLedger}. Choose a later expiration.`,
      { entryIndex, address, code: "expiration" }
    );
  }
}

/**
 * Build the authorization preimage an address signs.
 *
 * @returns {{ preimage: object, preimageXdr: string, payload: Buffer }}
 *   `payload` is the SHA-256 of the preimage XDR, the bytes ed25519 signs.
 */
export function buildEntryPreimage(entry, expirationLedger, networkPassphrase) {
  const preimage = StellarSdk.buildAuthorizationEntryPreimage(
    toEntry(entry),
    expirationLedger,
    networkPassphrase
  );
  return {
    preimage,
    preimageXdr: preimage.toXDR("base64"),
    payload: StellarSdk.hash(preimage.toXDR()),
  };
}

function decodeWalletSignature(result) {
  const value =
    result && typeof result === "object" && !(result instanceof Uint8Array)
      ? result.signedAuthEntry ?? result.signature
      : result;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === "string" && value) return Buffer.from(value, "base64");
  return null;
}

function assertAccountEntry(requirement, expectedAddress) {
  const { index, address } = requirement;
  if (requirement.action === "unsupported") {
    throw new AuthEntryError(
      requirement.addressType === "contract"
        ? `${label(index, address)} is authorised by a contract account, which the Lab cannot sign.`
        : `${label(index, address)} uses delegated credentials, which the Lab cannot sign.`,
      { entryIndex: index, address, code: "unsupported" }
    );
  }
  if (expectedAddress && address !== expectedAddress) {
    throw new AuthEntryError(
      `${label(index, address)} must be signed by ${address}, not ${expectedAddress}.`,
      { entryIndex: index, address, code: "address-mismatch" }
    );
  }
}

/**
 * Check a signed entry locally: address credentials for an account, every
 * signature valid over the preimage for this network and the entry's own
 * expiration, and one of them made by the authorising address's key.
 *
 * A multisig account may need more weight than that; the enforcing
 * re-simulation is what proves the threshold is met.
 *
 * @throws {AuthEntryError}
 */
export function verifySignedAuthEntry(
  rawEntry,
  { networkPassphrase, expectedAddress = null, latestLedger = null, entryIndex = null, minMargin } = {}
) {
  const entry = toEntry(rawEntry);
  const [requirement] = collectAuthRequirements([entry]);
  requirement.index = entryIndex;
  if (requirement.credentialType === "sourceAccount") return true;

  assertAccountEntry(requirement, expectedAddress);
  const { address } = requirement;

  const info = inspect(entry, entryIndex);
  const signatures = info.signers[0]?.signatures;
  if (!info.signed || !signatures || signatures.length === 0) {
    throw new AuthEntryError(`${label(entryIndex, address)} has no valid signature.`, {
      entryIndex,
      address,
      code: "unsigned",
    });
  }

  if (latestLedger !== null) {
    assertExpirationLedger(info.signatureExpirationLedger, latestLedger, {
      minMargin,
      entryIndex,
      address,
    });
  }

  const { payload } = buildEntryPreimage(entry, info.signatureExpirationLedger, networkPassphrase);
  for (const { publicKey, signature } of signatures) {
    if (!StellarSdk.Keypair.fromPublicKey(publicKey).verify(payload, signature)) {
      throw new AuthEntryError(
        `${label(entryIndex, address)} has a signature by ${publicKey} that does not match this entry on this network.`,
        { entryIndex, address, code: "bad-signature" }
      );
    }
  }
  if (!signatures.some((sig) => sig.publicKey === address)) {
    throw new AuthEntryError(`${label(entryIndex, address)} is not signed by ${address}.`, {
      entryIndex,
      address,
      code: "address-mismatch",
    });
  }
  return true;
}

/**
 * Sign one address-credential entry through the wallet adapter.
 *
 * Sets the signature expiration ledger, signs the preimage, writes the
 * signature back in the `Vec<{ public_key, signature }>` form the host
 * expects, and verifies the result before returning it.
 *
 * @returns {Promise<object>} A signed copy; the input entry is not mutated.
 */
export async function signAuthEntry(
  rawEntry,
  { signer, address, expirationLedger, latestLedger, networkPassphrase, entryIndex = null, minMargin } = {}
) {
  if (!signer || typeof signer.signAuthEntry !== "function") {
    throw new TypeError("A wallet adapter with signAuthEntry() is required.");
  }
  const entry = toEntry(rawEntry);
  const [requirement] = collectAuthRequirements([entry]);
  requirement.index = entryIndex;
  if (requirement.credentialType === "sourceAccount") return entry;

  assertAccountEntry(requirement, address);
  assertExpirationLedger(expirationLedger, latestLedger, { minMargin, entryIndex, address });

  let signed;
  try {
    signed = await StellarSdk.authorizeEntry(
      entry,
      async (preimage) => {
        const result = await signer.signAuthEntry(preimage.toXDR("base64"), {
          address,
          networkPassphrase,
        });
        const signature = decodeWalletSignature(result);
        if (!signature) {
          throw new AuthEntryError(`${label(entryIndex, address)} was not signed by the wallet.`, {
            entryIndex,
            address,
            code: "rejected",
          });
        }
        return { signature, publicKey: address };
      },
      expirationLedger,
      networkPassphrase
    );
  } catch (err) {
    if (err instanceof AuthEntryError) throw err;
    throw new AuthEntryError(
      /doesn't match payload/.test(err?.message || "")
        ? `${label(entryIndex, address)}: the wallet's signature is not from ${address} or not over this entry.`
        : `${label(entryIndex, address)} could not be signed: ${err?.message || err}`,
      { entryIndex, address, code: "bad-signature", cause: err }
    );
  }

  verifySignedAuthEntry(signed, { networkPassphrase, expectedAddress: address, entryIndex });
  return signed;
}

/** Base64 XDR of an entry, for another party to sign. */
export function exportAuthEntry(entry) {
  return toEntry(entry).toXDR("base64");
}

/**
 * Import an entry another party signed and check it against the unsigned
 * entry it replaces: same address, nonce and invocation tree, and a valid
 * signature.
 *
 * @throws {AuthEntryError}
 */
export function importAuthEntry(
  base64,
  { unsignedEntry, networkPassphrase, latestLedger = null, entryIndex = null, minMargin } = {}
) {
  let entry;
  try {
    entry = StellarSdk.xdr.SorobanAuthorizationEntry.fromXDR(String(base64).trim(), "base64");
  } catch (err) {
    throw new AuthEntryError(`${label(entryIndex)}: the pasted text is not a base64 authorization entry.`, {
      entryIndex,
      code: "malformed",
      cause: err,
    });
  }

  let expectedAddress = null;
  if (unsignedEntry) {
    const expected = toEntry(unsignedEntry);
    const [want] = collectAuthRequirements([expected]);
    const [got] = collectAuthRequirements([entry]);
    expectedAddress = want.address;
    const sameInvocation = expected.rootInvocation().toXDR("base64") === entry.rootInvocation().toXDR("base64");
    if (got.address !== want.address || got.nonce !== want.nonce || !sameInvocation) {
      throw new AuthEntryError(
        `${label(entryIndex, want.address)}: the imported entry is for a different ${
          got.address !== want.address ? "address" : got.nonce !== want.nonce ? "nonce" : "invocation"
        }.`,
        { entryIndex, address: want.address, code: "mismatch" }
      );
    }
  }

  verifySignedAuthEntry(entry, {
    networkPassphrase,
    expectedAddress,
    latestLedger,
    entryIndex,
    minMargin,
  });
  return entry;
}

/**
 * Sign every entry the connected address owns, convert the source address's
 * entries to source credentials, and export what other parties must sign.
 *
 * @param {object} options
 * @param {Array<object|string>} options.entries Simulation auth entries.
 * @param {string} options.sourceAddress Transaction source (submitter).
 * @param {string|null} [options.connectedAddress] Address the wallet signs for.
 * @param {object} [options.signer] Wallet adapter.
 * @param {string} options.networkPassphrase
 * @param {number} options.latestLedger
 * @param {number} [options.expirationLedger] Defaults to {@link chooseExpirationLedger}.
 * @returns {Promise<{ entries: object[], requirements: object[], pending: Array<{ index: number, address: string, xdr: string }> }>}
 */
export async function signAuthEntries({
  entries,
  sourceAddress,
  connectedAddress = null,
  signer,
  networkPassphrase,
  latestLedger,
  expirationLedger = chooseExpirationLedger(latestLedger),
  minMargin,
}) {
  const parsed = entries.map(toEntry);
  const requirements = collectAuthRequirements(parsed, { sourceAddress, connectedAddress });

  const unsupported = requirements.find((req) => req.action === "unsupported");
  if (unsupported) assertAccountEntry(unsupported);

  if (requirements.some((req) => req.action === "connected")) {
    assertExpirationLedger(expirationLedger, latestLedger, { minMargin });
  }

  const out = [];
  const pending = [];
  for (const req of requirements) {
    const entry = parsed[req.index];
    if (req.action === "source") {
      out.push(req.credentialType === "sourceAccount" ? entry : toSourceCredentials(entry));
    } else if (req.action === "connected") {
      out.push(
        await signAuthEntry(entry, {
          signer,
          address: connectedAddress,
          expirationLedger,
          latestLedger,
          networkPassphrase,
          entryIndex: req.index,
          minMargin,
        })
      );
      req.signed = true;
      req.signatureExpirationLedger = expirationLedger;
    } else {
      out.push(entry);
      pending.push({ index: req.index, address: req.address, xdr: exportAuthEntry(entry) });
    }
  }

  return { entries: out, requirements, pending };
}

/**
 * Throw for the first address entry that lacks a valid signature, naming it.
 */
export function assertAuthEntriesSigned(entries, { networkPassphrase, latestLedger = null, minMargin } = {}) {
  entries.map(toEntry).forEach((entry, index) => {
    verifySignedAuthEntry(entry, { networkPassphrase, latestLedger, entryIndex: index, minMargin });
  });
}

/**
 * Put authorization entries on a single-invoke transaction. The result is
 * unsigned; the source signs it after {@link resimulateEnforcing}.
 */
export function applyAuthEntries(transaction, entries) {
  const envelope = StellarSdk.xdr.TransactionEnvelope.fromXDR(transaction.toXDR(), "base64");
  const tx = envelope.v1().tx();
  const operations = tx.operations();
  if (operations.length !== 1 || operations[0].body().switch().name !== "invokeHostFunction") {
    throw new TypeError("Separate auth signing needs a transaction with exactly one invoke operation.");
  }
  operations[0].body().invokeHostFunctionOp().auth(entries.map(toEntry));
  envelope.v1().signatures([]);
  return StellarSdk.TransactionBuilder.fromXDR(envelope, transaction.networkPassphrase);
}

/**
 * Re-simulate with the signed entries in enforcing mode and assemble the
 * transaction with the fresh footprint and fees. Signed entries are kept as
 * they are (assembly does not replace existing auth).
 *
 * @param {object} rpc Soroban RPC server (or a stub with simulateTransaction).
 * @param {object} transaction Transaction with signed auth entries.
 * @returns {Promise<object>} The assembled, still unsigned, transaction.
 * @throws {AuthEntryError} naming the entry/address when authorisation fails.
 */
export async function resimulateEnforcing(rpc, transaction) {
  const simulation = await rpc.simulateTransaction(transaction, undefined, "enforce");

  if (StellarSdk.rpc.Api.isSimulationError(simulation)) {
    const message = String(simulation.error);
    const op = transaction.operations[0];
    const requirements = collectAuthRequirements(op?.auth ?? []).filter(
      (req) => req.credentialType !== "sourceAccount"
    );
    const culprit =
      requirements.find((req) => req.address && message.includes(req.address)) ||
      (requirements.length === 1 ? requirements[0] : null);

    if (/Error\(Auth/i.test(message) || culprit) {
      const who = culprit
        ? label(culprit.index, culprit.address)
        : `One of the authorization entries (${requirements.map((r) => r.address).join(", ") || "none"})`;
      throw new AuthEntryError(
        `${who} was rejected in enforcing simulation: it lacks a valid signature, has expired, or the account needs more signer weight than one signature (multisig). ${message}`,
        { entryIndex: culprit?.index ?? null, address: culprit?.address ?? null, code: "enforce-failed" }
      );
    }
    throw new Error(`Enforcing simulation failed: ${message}`);
  }

  return StellarSdk.rpc.assembleTransaction(transaction, simulation).build();
}
