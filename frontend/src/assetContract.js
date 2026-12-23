import * as StellarSdk from "@stellar/stellar-sdk";
import { amountToStroopsExact, validateExpirationLedger } from "./sacAmount";
import { parseSimulationFees, parseSimulationAuthorizationAddresses } from "./simulationFees";
import { describeContractError } from "./kitewellClient";

/**
 * Issue #783: Stellar Asset Contract (SAC) tools.
 *
 * Every function takes an optional `server` (or `context`) so the module is
 * testable with an injected RPC server. No Testnet default is applied: the
 * passphrase and RPC URL come from the captured network context.
 */

const ZERO_ADDRESS = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const POLL_ATTEMPTS = 15;
const POLL_INTERVAL_MS = 2000;
const MAX_EVENTS = 200;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Convert a UI descriptor or SDK Asset into an SDK Asset; native allowed. */
export function toSdkAsset(asset) {
  if (!asset) return StellarSdk.Asset.native();
  if (typeof asset.isNative === "function") return asset;
  if (asset.isNative || asset.type === "native" || asset.code === "XLM" && !asset.issuer) {
    return StellarSdk.Asset.native();
  }
  const code = String(asset.code || "").trim().toUpperCase();
  if (!code || code.length > 12) {
    throw new Error("Asset code must be 1–12 characters.");
  }
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(asset.issuer)) {
    throw new Error("Asset issuer must be a valid Stellar public key (G…).");
  }
  return new StellarSdk.Asset(code, asset.issuer);
}

/** Derive the asset contract id for one network passphrase. */
export function deriveAssetContractId(asset, passphrase) {
  if (typeof passphrase !== "string" || !passphrase.trim()) {
    throw new Error("A network passphrase is required to derive the asset contract id.");
  }
  return toSdkAsset(asset).contractId(passphrase);
}

function assertAddress(address, label = "Address") {
  const valid =
    StellarSdk.StrKey.isValidEd25519PublicKey(address) ||
    StellarSdk.StrKey.isValidMed25519PublicKey(address) ||
    StellarSdk.StrKey.isValidContract(address);
  if (!valid) {
    throw new Error(`${label} must be an account (G…) or contract (C…) address.`);
  }
}

function scAddress(address) {
  assertAddress(address);
  return StellarSdk.Address.fromString(
    StellarSdk.StrKey.isValidMed25519PublicKey(address)
      ? StellarSdk.extractBaseAddress(address)
      : address
  ).toScVal();
}

function contractCall(contractId, method, args) {
  if (!StellarSdk.StrKey.isValidContract(contractId)) {
    throw new Error("Contract ID must be a valid Soroban contract strkey (C…).");
  }
  return new StellarSdk.Contract(contractId).call(method, ...args);
}

function buildTx(operation, sourceAccount, passphrase) {
  return new StellarSdk.TransactionBuilder(sourceAccount, {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase: passphrase,
  })
    .addOperation(operation)
    .setTimeout(180)
    .build();
}

function readRetval(simulation) {
  const result = simulation?.result ?? simulation?.results?.[0] ?? null;
  if (!result || !Object.prototype.hasOwnProperty.call(result, "retval")) return null;
  const retval = result.retval;
  if (retval === null || retval === undefined) return null;
  return StellarSdk.scValToNative(retval);
}

function decodeBigInt(value) {
  if (value === null || value === undefined) return 0n;
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return BigInt(Math.trunc(value));
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) return BigInt(value.trim());
  return BigInt(value);
}

function simulationError(simulation) {
  return simulation?.error ? String(simulation.error) : null;
}

async function simulate(transaction, server) {
  const simulation = await server.simulateTransaction(transaction);
  if (simulationError(simulation)) {
    throw new Error(decodeSacFailure(simulation.error));
  }
  return simulation;
}

/** Turn a host / contract failure into a readable sentence. */
export function decodeSacFailure(error) {
  const raw = typeof error === "string" ? error : error?.message || String(error ?? "");
  if (/trustline|trust line/i.test(raw) && /missing|not found|does not exist/i.test(raw)) {
    return "The destination has no trustline for this asset yet. Add the trustline before sending.";
  }
  if (/unauthoriz|not authorized/i.test(raw)) {
    return "The destination is not authorized to hold this asset (or this account cannot move it).";
  }
  if (/insufficient allowance/i.test(raw)) {
    return "The allowance is too small for this transfer.";
  }
  if (/insufficient balance|balance is not sufficient/i.test(raw)) {
    return "The account does not have enough of this asset.";
  }
  if (/already.*(exist|deployed)|ExistingValue/i.test(raw)) {
    return "The asset contract is already deployed.";
  }
  return describeContractError(error);
}

// ---------------------------------------------------------------------------
// Existence, TTL and deployment
// ---------------------------------------------------------------------------

/** Read whether an asset contract instance exists and its TTL. */
export async function readAssetContractStatus(contractId, { server, latestLedger } = {}) {
  if (!StellarSdk.StrKey.isValidContract(contractId)) {
    throw new Error("Contract ID must be a valid Soroban contract strkey (C…).");
  }
  if (!server) throw new Error("An RPC server is required.");
  const contract = new StellarSdk.Contract(contractId);
  const response = await server.getLedgerEntries(contract.getFootprint());
  const entries = response?.entries ?? [];
  const exists = entries.length > 0;
  const currentLedger = latestLedger ?? response?.latestLedger ?? 0;
  const liveUntilLedgerSeq = exists ? (entries[0].liveUntilLedgerSeq ?? null) : null;
  return {
    contractId,
    exists,
    archived: !exists,
    latestLedger: currentLedger,
    liveUntilLedgerSeq,
    ledgersRemaining:
      liveUntilLedgerSeq === null ? 0 : Math.max(0, liveUntilLedgerSeq - currentLedger),
  };
}

/** Build the deployment transaction for an asset contract (native included). */
export function buildDeployAssetContractTransaction(asset, sourceAccount, passphrase) {
  const sdkAsset = toSdkAsset(asset);
  return buildTx(
    StellarSdk.Operation.createStellarAssetContract({ asset: sdkAsset }),
    sourceAccount,
    passphrase
  );
}

async function submitAndWait(transaction, { server, signer, label = "Asset contract call" }) {
  const prepared = await server.prepareTransaction(transaction);
  const signed = await signer(prepared.toXDR());
  const signedXdr = typeof signed === "string" ? signed : signed?.toXDR?.();
  const parsed = StellarSdk.TransactionBuilder.fromXDR(signedXdr, transaction.networkPassphrase);
  const sendResult = await server.sendTransaction(parsed);
  if (sendResult.status === "ERROR") {
    throw new Error(`${label} rejected by the network. Tx hash: ${sendResult.hash}`);
  }
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    const status = await server.getTransaction(sendResult.hash);
    if (status.status === "SUCCESS") {
      return { hash: sendResult.hash, confirmed: true, returnValue: status.returnValue ?? null };
    }
    if (status.status === "FAILED") {
      throw new Error(`${label} failed on-chain. Tx hash: ${sendResult.hash}`);
    }
    await sleep(POLL_INTERVAL_MS);
  }
  return { hash: sendResult.hash, confirmed: false, returnValue: null };
}

/**
 * Deploy the asset contract when it is missing. Idempotent: an existing
 * contract (or a concurrent deploy that lands first) returns alreadyDeployed.
 */
export async function deployAssetContract({
  asset,
  contractId,
  publicKey,
  signer,
  server,
  passphrase,
} = {}) {
  if (!server) throw new Error("An RPC server is required.");
  if (!passphrase) throw new Error("A network passphrase is required.");
  assertAddress(publicKey, "Source account");
  const derived = contractId || deriveAssetContractId(asset, passphrase);
  const before = await readAssetContractStatus(derived, { server });
  if (before.exists) {
    return { contractId: derived, deployed: false, alreadyDeployed: true, hash: null, confirmed: true };
  }
  const account = await server.getAccount(publicKey);
  const transaction = buildDeployAssetContractTransaction(asset, account, passphrase);
  try {
    const result = await submitAndWait(transaction, { server, signer, label: "Asset contract deploy" });
    return { contractId: derived, deployed: true, alreadyDeployed: false, ...result };
  } catch (error) {
    const after = await readAssetContractStatus(derived, { server });
    if (after.exists) {
      return { contractId: derived, deployed: false, alreadyDeployed: true, hash: null, confirmed: true };
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

function readSource() {
  return new StellarSdk.Account(ZERO_ADDRESS, "0");
}

async function simulateRead(contractId, method, args, { server, passphrase, sourceAccount }) {
  if (!server) throw new Error("An RPC server is required.");
  if (!passphrase) throw new Error("A network passphrase is required.");
  const transaction = buildTx(
    contractCall(contractId, method, args),
    sourceAccount || readSource(),
    passphrase
  );
  return simulate(transaction, server);
}

/** Read a SAC balance for an account or contract address, in stroops. */
export async function readSacBalance({ contractId, address, server, passphrase } = {}) {
  const simulation = await simulateRead(contractId, "balance", [scAddress(address)], { server, passphrase });
  const value = readRetval(simulation);
  return { amountStroops: decodeBigInt(value), raw: value };
}

/** Read the allowance for a spender, with its expiration ledger if exposed. */
export async function readSacAllowance({ contractId, from, spender, server, passphrase } = {}) {
  const simulation = await simulateRead(
    contractId,
    "allowance",
    [scAddress(from), scAddress(spender)],
    { server, passphrase }
  );
  const raw = readRetval(simulation);
  let amount;
  let expirationLedger = null;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    amount = decodeBigInt(raw.amount ?? raw.allowance ?? 0);
    const exp = raw.expiration_ledger ?? raw.live_until_ledger ?? raw.expiration ?? null;
    expirationLedger = exp === null || exp === undefined ? null : Number(exp);
  } else if (Array.isArray(raw)) {
    amount = decodeBigInt(raw[0] ?? 0);
    expirationLedger = raw[1] === undefined ? null : Number(raw[1]);
  } else {
    amount = decodeBigInt(raw);
  }
  return { amountStroops: amount, expirationLedger };
}

/** Read name, symbol and decimals from the asset contract. */
export async function readSacMetadata({ contractId, server, passphrase } = {}) {
  const readOne = async (method) => {
    const simulation = await simulateRead(contractId, method, [], { server, passphrase });
    return readRetval(simulation);
  };
  const [name, symbol, decimals] = await Promise.all([
    readOne("name"),
    readOne("symbol"),
    readOne("decimals"),
  ]);
  return {
    name: name === null ? null : String(name),
    symbol: symbol === null ? null : String(symbol),
    decimals: decimals === null ? null : Number(decimals),
  };
}

/** Read the contract admin, falling back to the asset issuer. */
export async function readSacAdmin({ contractId, server, passphrase, asset } = {}) {
  try {
    const simulation = await simulateRead(contractId, "admin", [], { server, passphrase });
    const value = readRetval(simulation);
    if (typeof value === "string" && value) return value;
  } catch {
    /* the asset contract may not expose admin(); fall back to the issuer */
  }
  try {
    const sdkAsset = toSdkAsset(asset);
    return sdkAsset.isNative() ? null : sdkAsset.getIssuer();
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Builders (transfers, approvals, issuer calls)
// ---------------------------------------------------------------------------

/** Build a transfer to an account or contract destination. */
export function buildSacTransferTx({
  publicKey,
  destination,
  amount,
  contractId,
  passphrase,
  sequence = "0",
}) {
  assertAddress(publicKey, "Source account");
  assertAddress(destination, "Destination");
  const amountInt = amountToStroopsExact(amount, { label: "Amount", min: 0n });
  const transaction = buildTx(
    contractCall(contractId, "transfer", [
      scAddress(publicKey),
      scAddress(destination),
      StellarSdk.nativeToScVal(amountInt, { type: "i128" }),
    ]),
    new StellarSdk.Account(publicKey, sequence),
    passphrase
  );
  return transaction;
}

/** Build approve(from, spender, amount, expiration_ledger). */
export function buildSacApproveTx({
  publicKey,
  spender,
  amount,
  expirationLedger,
  contractId,
  passphrase,
  sequence = "0",
  latestLedger = 0,
  maxTtl = null,
}) {
  assertAddress(publicKey, "Owner");
  assertAddress(spender, "Spender");
  const amountInt = amountToStroopsExact(amount, { label: "Allowance amount", min: 0n });
  const expiration = validateExpirationLedger(expirationLedger, { latestLedger, maxTtl });
  return buildTx(
    contractCall(contractId, "approve", [
      scAddress(publicKey),
      scAddress(spender),
      StellarSdk.nativeToScVal(amountInt, { type: "i128" }),
      StellarSdk.nativeToScVal(expiration, { type: "u32" }),
    ]),
    new StellarSdk.Account(publicKey, sequence),
    passphrase
  );
}

/** Build transfer_from(spender, from, to, amount). */
export function buildSacTransferFromTx({
  publicKey,
  from,
  destination,
  amount,
  contractId,
  passphrase,
  sequence = "0",
}) {
  assertAddress(publicKey, "Spender");
  assertAddress(from, "Owner");
  assertAddress(destination, "Destination");
  const amountInt = amountToStroopsExact(amount, { label: "Amount", min: 0n });
  return buildTx(
    contractCall(contractId, "transfer_from", [
      scAddress(publicKey),
      scAddress(from),
      scAddress(destination),
      StellarSdk.nativeToScVal(amountInt, { type: "i128" }),
    ]),
    new StellarSdk.Account(publicKey, sequence),
    passphrase
  );
}

/** Only the asset issuer or contract admin may mint, claw back or authorize. */
export function assertIssuerOrAdmin({ account, issuer, admin }) {
  if (!account) throw new Error("Connect a wallet first.");
  if (account === issuer || (admin && account === admin)) return true;
  throw new Error(
    `Only the asset issuer or contract admin can do that. Connected: ${account}.`
  );
}

export function isIssuerOrAdmin({ account, issuer, admin }) {
  return Boolean(account && (account === issuer || (admin && account === admin)));
}

/** Build either an issuer-only call or any SAC method with typed args. */
export function buildSacIssuerTx({
  publicKey,
  method,
  args = [],
  contractId,
  passphrase,
  sequence = "0",
  issuer,
  admin,
}) {
  if (!["mint", "clawback", "set_authorized"].includes(method)) {
    throw new Error("Unknown issuer-only asset contract method.");
  }
  assertIssuerOrAdmin({ account: publicKey, issuer, admin });
  return buildTx(
    contractCall(contractId, method, args),
    new StellarSdk.Account(publicKey, sequence),
    passphrase
  );
}

export function buildSacMintTx({ publicKey, to, amount, contractId, passphrase, sequence, issuer, admin }) {
  assertAddress(to, "Recipient");
  const amountInt = amountToStroopsExact(amount, { label: "Mint amount", min: 0n });
  return buildSacIssuerTx({
    publicKey,
    method: "mint",
    args: [scAddress(to), StellarSdk.nativeToScVal(amountInt, { type: "i128" })],
    contractId,
    passphrase,
    sequence,
    issuer,
    admin,
  });
}

export function buildSacClawbackTx({ publicKey, from, amount, contractId, passphrase, sequence, issuer, admin }) {
  assertAddress(from, "Owner");
  const amountInt = amountToStroopsExact(amount, { label: "Clawback amount", min: 0n });
  return buildSacIssuerTx({
    publicKey,
    method: "clawback",
    args: [scAddress(from), StellarSdk.nativeToScVal(amountInt, { type: "i128" })],
    contractId,
    passphrase,
    sequence,
    issuer,
    admin,
  });
}

export function buildSacSetAuthorizedTx({ publicKey, account, authorized, contractId, passphrase, sequence, issuer, admin }) {
  assertAddress(account, "Account");
  return buildSacIssuerTx({
    publicKey,
    method: "set_authorized",
    args: [scAddress(account), StellarSdk.nativeToScVal(Boolean(authorized), { type: "bool" })],
    contractId,
    passphrase,
    sequence,
    issuer,
    admin,
  });
}

// ---------------------------------------------------------------------------
// Simulation preview and submission
// ---------------------------------------------------------------------------

/** Simulate a call and report fees + authorization entries before signing. */
export async function previewSacTransaction({ transaction, server }) {
  if (!server) throw new Error("An RPC server is required.");
  const simulation = await simulate(transaction, server);
  const fees = parseSimulationFees(simulation, transaction.fee);
  const authEntries = simulation?.result?.auth ?? simulation?.results?.[0]?.auth ?? [];
  let authAddresses;
  try {
    authAddresses = parseSimulationAuthorizationAddresses(authEntries);
  } catch {
    authAddresses = [];
  }
  return {
    simulation,
    fees,
    authEntries,
    authAddresses,
    returnValue: readRetval(simulation),
  };
}

/** Simulate, sign and submit one SAC transaction, waiting for confirmation. */
export async function submitSacTransaction({ publicKey, transaction, server, signer, label }) {
  if (!publicKey) throw new Error("Connect a wallet first.");
  const preview = await previewSacTransaction({ transaction, server });
  const result = await submitAndWait(transaction, { server, signer, label });
  return { ...result, preview, fees: preview.fees, authAddresses: preview.authAddresses };
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

const SAC_EVENT_TYPES = new Set(["transfer", "approve", "mint", "clawback"]);

function eventTopicString(scVal) {
  try {
    if (scVal?.switch?.().name === "scvSymbol") return scVal.sym().toString();
    const native = StellarSdk.scValToNative(scVal);
    return typeof native === "string" ? native : String(native);
  } catch {
    return null;
  }
}

/** Filter and decode SAC events for one connected address. */
export function mapSacEvents(rawEvents = [], { contractId, address } = {}) {
  return rawEvents.flatMap((event) => {
    const eventContract = event?.contractId?.contractId?.() ?? event?.contractId;
    const eventContractId =
      typeof eventContract === "string"
        ? eventContract
        : eventContract?.toString?.() ?? null;
    if (contractId && eventContractId && eventContractId !== contractId) return [];
    const topics = (event?.topic ?? event?.topics ?? []).map(eventTopicString).filter(Boolean);
    const type = topics[0];
    if (!SAC_EVENT_TYPES.has(type)) return [];
    let decoded = null;
    try {
      if (event.value !== undefined) decoded = StellarSdk.scValToNative(event.value);
    } catch {
      decoded = null;
    }
    const addresses = topics.slice(1).filter((topic) => /^[GC][A-Z2-7]{55}$/.test(topic));
    if (address && !addresses.includes(address) && !(addresses.length === 0)) return [];
    return [{
      id: event.id ?? null,
      ledger: event.ledger ?? null,
      type,
      contractId: eventContractId ?? contractId ?? null,
      topics,
      value: decoded,
    }];
  });
}

/** List SAC events (transfer, approve, mint, clawback) for an account. */
export async function readSacEvents({
  contractId,
  address,
  startLedger,
  cursor,
  limit = 50,
  server,
} = {}) {
  if (!server) throw new Error("An RPC server is required.");
  if (!StellarSdk.StrKey.isValidContract(contractId)) {
    throw new Error("Contract ID must be a valid Soroban contract strkey (C…).");
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_EVENTS) {
    throw new Error(`Event limit must be between 1 and ${MAX_EVENTS}.`);
  }
  const request = {
    filters: [{ type: "contract", contractIds: [contractId] }],
    limit,
  };
  if (cursor) request.cursor = cursor;
  else if (startLedger) {
    const latest = await server.getLatestLedger();
    if (startLedger > (latest?.sequence ?? startLedger)) {
      throw new Error("Start ledger is ahead of the latest ledger.");
    }
    request.startLedger = startLedger;
  } else {
    const latest = await server.getLatestLedger();
    request.startLedger = latest?.sequence ?? 0;
  }
  const response = await server.getEvents(request);
  return {
    latestLedger: response?.latestLedger ?? null,
    cursor: response?.cursor ?? cursor ?? null,
    events: mapSacEvents(response?.events ?? [], { contractId, address }),
  };
}
