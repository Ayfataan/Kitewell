/**
 * One builder and submit path for classic Horizon transactions.
 *
 * Feature functions used to assemble envelopes inline, so the fee panel, time
 * bounds, and failure mapping drifted between flows. This module is the only
 * place a classic transaction is built or submitted.
 */

import * as StellarSdk from "@stellar/stellar-sdk";
import { getFeePerOperation } from "./feeSetting";
import { getTransactionFailure } from "./horizonErrorParse";
import { horizonFailureError } from "./submitFailure";

/** Default ceiling for fee-per-operation times operation count, in stroops. */
export const DEFAULT_FEE_CEILING_STROOPS = "1000000";

function stroops(value, label) {
  const text = String(value ?? "").trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`${label} must be a whole number of stroops.`);
  }
  return text;
}

/** Selected per-operation fee, or the SDK base fee when nothing is saved. */
export function selectedClassicFee() {
  return getFeePerOperation() ?? StellarSdk.BASE_FEE;
}

/**
 * Validate optional time bounds.
 *
 * @param {{ minTime?: number|string|null, maxTime?: number|string|null }} bounds
 * @returns {{ minTime: number, maxTime: number }|null}
 */
export function validateTimeBounds({ minTime = null, maxTime = null } = {}) {
  if (minTime == null && maxTime == null) return null;

  const min = minTime == null || minTime === "" ? 0 : Number(minTime);
  const max = maxTime == null || maxTime === "" ? 0 : Number(maxTime);
  if (!Number.isFinite(min) || min < 0 || !Number.isInteger(min)) {
    throw new Error("Minimum time must be a non-negative Unix timestamp.");
  }
  if (!Number.isFinite(max) || max < 0 || !Number.isInteger(max)) {
    throw new Error("Maximum time must be a non-negative Unix timestamp.");
  }
  if (maxTime != null && maxTime !== "" && max <= Math.floor(Date.now() / 1000)) {
    throw new Error("Maximum time must be in the future.");
  }
  if (minTime != null && maxTime != null && maxTime !== "" && minTime !== "" && max <= min) {
    throw new Error("Maximum time must be after minimum time.");
  }
  return { minTime: min, maxTime: max };
}

function resolveFee(feeOverride, ceiling, operationCount) {
  const fee = stroops(feeOverride ?? selectedClassicFee(), "Fee per operation");
  if (BigInt(fee) < BigInt(StellarSdk.BASE_FEE)) {
    throw new Error("Fee per operation is below the network minimum.");
  }
  const total = BigInt(fee) * BigInt(operationCount);
  const limit = BigInt(stroops(ceiling ?? DEFAULT_FEE_CEILING_STROOPS, "Fee ceiling"));
  if (total > limit) {
    throw new Error("Transaction fee exceeds the configured ceiling.");
  }
  return fee;
}

/**
 * Build an unsigned classic transaction.
 *
 * @param {object} sourceAccount Horizon or SDK account.
 * @param {object[]} operations SDK operations. An operation may carry `source`.
 * @param {object} [options]
 * @param {object|null} [options.memo]
 * @param {{ minTime?: number|string|null, maxTime?: number|string|null }} [options.timeBounds]
 * @param {number} [options.timeout]
 * @param {string|number} [options.feeOverride]
 * @param {string|number} [options.feeCeiling]
 * @param {string} [options.networkPassphrase]
 * @returns {StellarSdk.Transaction}
 */
export function buildClassicTransaction(sourceAccount, operations, options = {}) {
  if (!sourceAccount) throw new Error("A source account is required.");
  if (!Array.isArray(operations) || operations.length === 0) {
    throw new Error("A classic transaction needs at least one operation.");
  }

  const fee = resolveFee(options.feeOverride, options.feeCeiling, operations.length);
  if (!options.networkPassphrase) {
    throw new Error("A network passphrase is required to build a classic transaction.");
  }
  const builder = new StellarSdk.TransactionBuilder(sourceAccount, {
    fee,
    networkPassphrase: options.networkPassphrase,
  });

  for (const operation of operations) {
    builder.addOperation(operation);
  }
  if (options.memo) builder.addMemo(options.memo);

  const bounds = validateTimeBounds(options.timeBounds || {});
  if (bounds) {
    builder.setTimebounds(bounds.minTime, bounds.maxTime);
  } else {
    builder.setTimeout(options.timeout ?? 180);
  }
  return builder.build();
}

/**
 * Build a fee-bump envelope. The fee applies to the outer transaction.
 *
 * @param {string} feeSource
 * @param {string|number} feePerOperation
 * @param {StellarSdk.Transaction} inner
 * @param {string} networkPassphrase
 */
export function buildClassicFeeBump(feeSource, feePerOperation, inner, networkPassphrase) {
  if (!networkPassphrase) {
    throw new Error("A network passphrase is required to build a fee-bump transaction.");
  }
  const operationCount = (inner?.operations?.length || 0) + 1;
  const fee = resolveFee(feePerOperation, DEFAULT_FEE_CEILING_STROOPS, operationCount);
  return StellarSdk.TransactionBuilder.buildFeeBumpTransaction(
    feeSource,
    fee,
    inner,
    networkPassphrase
  );
}

/**
 * Sign, submit, and map a classic Horizon failure.
 *
 * @param {object} options
 * @param {StellarSdk.Transaction|StellarSdk.FeeBumpTransaction} options.transaction
 * @param {(xdr: string) => Promise<object>} options.sign Returns a signed transaction.
 * @param {(signed: object) => Promise<object>} options.submit
 */
export async function submitClassicTransaction({
  transaction,
  sign,
  submit,
  signed: alreadySigned,
}) {
  const envelope = alreadySigned || (await sign(transaction.toXDR()));
  try {
    return await submit(envelope);
  } catch (error) {
    const transactionFailure = getTransactionFailure(error);
    if (!transactionFailure) throw error;
    const failureError = horizonFailureError(
      "Transaction failed on the network.",
      error
    );
    failureError.transactionFailure = transactionFailure;
    failureError.response = error?.response;
    throw failureError;
  }
}
