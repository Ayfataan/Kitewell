/**
 * Issue #783: exact decimal-to-integer conversion shared by every SAC call.
 *
 * Stellar asset contract balances are i128 stroops. Classic amounts are limited
 * to 7 decimals, but their integer value can exceed the signed 64-bit range,
 * so the helper uses BigInt and checks the i128 bounds explicitly.
 */

export const STROOPS_PER_UNIT = 10_000_000n;
export const I128_MIN = -(1n << 127n);
export const I128_MAX = (1n << 127n) - 1n;
export const I64_MAX = (1n << 63n) - 1n;

const DECIMAL_AMOUNT = /^(\d+)(?:\.(\d{1,7}))?$/;

/**
 * Convert a positive decimal amount string to exact integer stroops.
 *
 * @param {string|number|bigint} value Decimal amount (no signs or grouping).
 * @param {{ label?: string, max?: bigint, min?: bigint }} [options]
 * @returns {bigint}
 */
export function amountToStroopsExact(value, { label = "Amount", min = 0n, max = I128_MAX } = {}) {
  const text = String(value ?? "").trim();
  const match = DECIMAL_AMOUNT.exec(text);
  if (!match) {
    throw new Error(`${label} must be a positive number with up to 7 decimals.`);
  }
  const [, whole, fraction = ""] = match;
  if (!/[1-9]/.test(whole) && !/[1-9]/.test(fraction)) {
    throw new Error(`${label} must be greater than zero.`);
  }
  if (whole.length > 40) {
    throw new Error(`${label} is too large for a contract amount.`);
  }
  const stroops = BigInt(whole) * STROOPS_PER_UNIT + BigInt((fraction + "0000000").slice(0, 7));
  if (stroops < min || stroops > max) {
    throw new Error(`${label} is outside the allowed range.`);
  }
  return stroops;
}

/** Validate an expiration ledger number (u32). */
export function validateExpirationLedger(ledger, { latestLedger = 0, maxTtl = null, label = "Expiration ledger" } = {}) {
  const value = Number(ledger);
  if (!Number.isSafeInteger(value) || value <= 0 || value > 4294967295) {
    throw new Error(`${label} must be a positive ledger number.`);
  }
  if (latestLedger && value <= latestLedger) {
    throw new Error(`${label} (${value}) must be after the latest ledger (${latestLedger}).`);
  }
  if (maxTtl !== null && maxTtl !== undefined && latestLedger && value > latestLedger + Number(maxTtl)) {
    throw new Error(`${label} (${value}) is beyond the maximum TTL (${latestLedger + Number(maxTtl)}).`);
  }
  return value;
}
