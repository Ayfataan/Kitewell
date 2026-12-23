/**
 * Live order book + trade tape for one selling/buying pair (issue #771).
 *
 * This module is the streaming counterpart of the one-shot snapshot in
 * `orderBook.js` / `getOrderBook` in `stellar.js`:
 *
 * - `createOrderBookStream` subscribes to Horizon's `/order_book` and
 *   `/trades` streams through the shared stream manager from #770
 *   (`createStreamManager()` in `./streamManager`). The manager (or a bare
 *   `subscribe` function with the same signature) is *injected* rather than
 *   imported, so unit tests can drive the module with a fake subscribe and
 *   the module never depends on the manager existing at import time.
 * - Every book record replaces the previous book atomically: the new book is
 *   fully aggregated first and only then swapped in (with `version`
 *   incremented), so a malformed record leaves the previous book untouched.
 * - Depth aggregation (cumulative amount per level, mid price, spread and
 *   spread percentage) uses exact rational arithmetic on BigInt
 *   numerator/denominator pairs. No floating-point number ever touches a
 *   price or an amount; decimals are only produced when formatting for
 *   display, and that rounding is explicit (`formatRational`).
 * - `onUpdate` deliveries are throttled (leading edge immediate, trailing
 *   delivery of the latest state), so a burst of records cannot render more
 *   than `1000 / throttleMs` times per second.
 * - The existing one-shot load remains the fallback: if subscribing throws,
 *   the stream reports status `"unavailable"` and the caller falls back to
 *   `loadOrderBookOnce({ fetchBook })` (e.g. wrapping `getOrderBook`).
 *
 * Horizon semantics worth knowing:
 * - `/order_book` is not a paging-token stream. Horizon sends the whole book
 *   (same payload shape as the one-shot GET: `{ bids, asks, base, counter }`)
 *   whenever it changes; there is no cursor to resume from, so the book
 *   descriptor carries no `cursor`. A reconnect simply delivers a fresh
 *   whole book, which this module swaps in atomically.
 * - `/trades` is a normal paging-token stream, so its descriptor starts at
 *   `cursor: "now"`; the tape only ever shows trades seen since subscribing.
 * - Prices in both payloads are "amount of buying/counter asset per unit of
 *   selling/base asset". The book's `price_r` and a trade's `price {n, d}`
 *   are the exact fractions; the decimal `price` string is already rounded
 *   by Horizon, so aggregation prefers the fraction whenever present.
 */

import {
  ORDER_BOOK_LEVELS,
  assertTradablePair,
  mapOrderBookLevels,
  offerPriceFromRow,
} from "./orderBook.js";

/** Default minimum gap between `onUpdate` deliveries: at most ~4 renders/s. */
export const ORDER_BOOK_THROTTLE_MS = 250;

/** Default age after which the last update is reported stale. */
export const ORDER_BOOK_STALE_MS = 15000;

/** Default maximum number of trades kept on the tape. */
export const TRADE_TAPE_LIMIT = 50;

/** How long a changed row stays highlighted (unless reduced motion). */
export const HIGHLIGHT_DURATION_MS = 600;

/* ------------------------------------------------------------------ */
/* Exact rational arithmetic                                           */
/* ------------------------------------------------------------------ */

function gcd(a, b) {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const next = x % y;
    x = y;
    y = next;
  }
  return x;
}

function toBigIntExact(value, label) {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new TypeError(
        `${label} must be an exact integer; pass a decimal or "n/d" string instead of a floating-point number`
      );
    }
    return BigInt(value);
  }
  if (typeof value === "string" && /^[+-]?\d+$/.test(value.trim())) {
    return BigInt(value.trim());
  }
  throw new TypeError(`${label} must be an integer, a BigInt, or an integer string`);
}

/**
 * Build a normalized rational `{ n, d }` (BigInts, `d > 0`, fully reduced).
 * Accepts BigInts, safe-integer numbers, and integer strings for each term,
 * so Horizon's large `price_r` terms survive without precision loss.
 */
export function makeRational(numerator, denominator = 1n) {
  let n = toBigIntExact(numerator, "numerator");
  let d = toBigIntExact(denominator, "denominator");
  if (d === 0n) throw new RangeError("rational denominator must not be zero");
  if (d < 0n) {
    n = -n;
    d = -d;
  }
  if (n === 0n) return Object.freeze({ n: 0n, d: 1n });
  const divisor = gcd(n, d);
  return Object.freeze({ n: n / divisor, d: d / divisor });
}

const FRACTION_PATTERN = /^([+-]?\d+)\s*\/\s*([+-]?\d+)$/;
const DECIMAL_PATTERN = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/;

/**
 * Parse an exact rational from:
 * - a decimal string (`"1.25"`, `"-0.5"`, `"120.0000000"`, `"1e-7"`),
 * - a fraction string (`"7/3"` — Horizon's large-term prices stay exact),
 * - a `{ n, d }` / `{ numerator, denominator }` object (Horizon `price_r`),
 * - a BigInt or a safe-integer number,
 * - an already-normalized rational (returned as a fresh normalized copy).
 *
 * Non-integer numbers are refused: a float has already lost the exact value.
 */
export function parseRational(value) {
  if (typeof value === "bigint" || typeof value === "number") {
    return makeRational(value);
  }
  if (value && typeof value === "object") {
    if ("n" in value || "d" in value) {
      return makeRational(value.n, value.d ?? 1n);
    }
    if ("numerator" in value || "denominator" in value) {
      return makeRational(value.numerator, value.denominator ?? 1n);
    }
    throw new TypeError("rational object must have n/d or numerator/denominator");
  }
  if (typeof value !== "string") {
    throw new TypeError("rational value must be a string, BigInt, integer, or { n, d }");
  }

  const text = value.trim();
  const fraction = FRACTION_PATTERN.exec(text);
  if (fraction) return makeRational(BigInt(fraction[1]), BigInt(fraction[2]));

  const decimal = DECIMAL_PATTERN.exec(text);
  if (!decimal) {
    throw new TypeError(`"${value}" is not an exact decimal or "n/d" fraction`);
  }
  const [, sign, whole = "0", fractionDigits = "", leadingFraction, exponent] = decimal;
  const digits = `${whole}${fractionDigits || leadingFraction || ""}`;
  let numerator = BigInt(digits === "" ? "0" : digits);
  if (sign === "-") numerator = -numerator;
  const scale =
    (fractionDigits || leadingFraction || "").length -
    (exponent ? Number(exponent) : 0);
  if (scale >= 0) return makeRational(numerator, 10n ** BigInt(scale));
  return makeRational(numerator * 10n ** BigInt(-scale), 1n);
}

/** Alias kept for call sites that think in decimals. */
export const parseDecimalRational = parseRational;

/** Exact three-way comparison: -1, 0, or 1. Inputs may be anything parseable. */
export function compareRational(a, b) {
  const left = parseRational(a);
  const right = parseRational(b);
  const cross = left.n * right.d - right.n * left.d;
  return cross < 0n ? -1 : cross > 0n ? 1 : 0;
}

export function addRational(a, b) {
  const left = parseRational(a);
  const right = parseRational(b);
  return makeRational(left.n * right.d + right.n * left.d, left.d * right.d);
}

export function subtractRational(a, b) {
  const left = parseRational(a);
  const right = parseRational(b);
  return makeRational(left.n * right.d - right.n * left.d, left.d * right.d);
}

export function multiplyRational(a, b) {
  const left = parseRational(a);
  const right = parseRational(b);
  return makeRational(left.n * right.n, left.d * right.d);
}

export function divideRational(a, b) {
  const left = parseRational(a);
  const right = parseRational(b);
  if (right.n === 0n) throw new RangeError("cannot divide by a zero rational");
  return makeRational(left.n * right.d, left.d * right.n);
}

export function negateRational(a) {
  const value = parseRational(a);
  return makeRational(-value.n, value.d);
}

/** `"n/d"` (or `"n"` for integers) — the exact, lossless text form. */
export function rationalToString(value) {
  const rational = parseRational(value);
  return rational.d === 1n ? `${rational.n}` : `${rational.n}/${rational.d}`;
}

/**
 * Format a rational as a decimal string for display.
 *
 * Rounds half-up (away from zero) at `decimals` places, then trims trailing
 * zeros unless `trim: false`. This is the one place precision can be lost,
 * and only in the rendered text — the rational itself is untouched.
 */
export function formatRational(value, { decimals = 7, trim = true } = {}) {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 100) {
    throw new RangeError("decimals must be an integer between 0 and 100");
  }
  const rational = parseRational(value);
  const negative = rational.n < 0n;
  const magnitude = negative ? -rational.n : rational.n;
  const scale = 10n ** BigInt(decimals);
  let scaled = (magnitude * scale) / rational.d;
  const remainder = (magnitude * scale) % rational.d;
  if (remainder * 2n >= rational.d) scaled += 1n;

  const whole = scaled / scale;
  let fraction = decimals === 0 ? "" : `${scaled % scale}`.padStart(decimals, "0");
  if (trim) fraction = fraction.replace(/0+$/, "");
  const sign = negative && scaled !== 0n ? "-" : "";
  return fraction ? `${sign}${whole}.${fraction}` : `${sign}${whole}`;
}

/* ------------------------------------------------------------------ */
/* Pair / asset descriptors                                            */
/* ------------------------------------------------------------------ */

/**
 * Normalize one asset descriptor to `{ isNative, code, issuer, assetType }`.
 *
 * Accepts every shape the app already uses: a plain descriptor
 * (`{ isNative: true }` / `{ isNative: false, code, issuer }`, as
 * `orderBook.js` expects), an SDK Asset from `parseOrderBookPair` in
 * `orderBookPair.js` (`isNative()` / `getCode()` / `getIssuer()`), or a
 * string (`"XLM"` or `"CODE:ISSUER"`).
 */
export function normalizeAssetDescriptor(asset) {
  if (typeof asset === "string") {
    const text = asset.trim();
    if (/^(xlm|native)$/i.test(text)) {
      return { isNative: true, code: "XLM", issuer: null, assetType: "native" };
    }
    const [code, issuer] = text.split(":").map((part) => part.trim());
    if (!code || !issuer) {
      throw new TypeError(`asset string must be "XLM" or "CODE:ISSUER", got "${asset}"`);
    }
    return normalizeAssetDescriptor({ isNative: false, code, issuer });
  }
  if (!asset || typeof asset !== "object") {
    throw new TypeError("asset descriptor must be an object or a string");
  }
  const isNative =
    typeof asset.isNative === "function" ? asset.isNative() : Boolean(asset.isNative);
  if (isNative) {
    return { isNative: true, code: "XLM", issuer: null, assetType: "native" };
  }
  const code = String(
    typeof asset.getCode === "function" ? asset.getCode() : asset.code ?? ""
  )
    .trim()
    .toUpperCase();
  const issuer = String(
    typeof asset.getIssuer === "function" ? asset.getIssuer() : asset.issuer ?? ""
  ).trim();
  if (!code || !issuer) {
    throw new Error("A credit asset needs a code and an issuer.");
  }
  return {
    isNative: false,
    code,
    issuer,
    assetType: code.length <= 4 ? "credit_alphanum4" : "credit_alphanum12",
  };
}

/**
 * Normalize `{ selling, buying }` (or `[selling, buying]`) and refuse a
 * same-asset pair via `assertTradablePair`. Returns
 * `{ selling, buying, pairKey }` with normalized descriptors.
 */
export function normalizeOrderBookPair(pair) {
  const sellingInput = Array.isArray(pair) ? pair[0] : pair?.selling;
  const buyingInput = Array.isArray(pair) ? pair[1] : pair?.buying;
  const selling = normalizeAssetDescriptor(sellingInput);
  const buying = normalizeAssetDescriptor(buyingInput);
  const keys = assertTradablePair(selling, buying);
  return { selling, buying, pairKey: `${keys.selling}/${keys.buying}` };
}

function assetQuery(prefix, asset) {
  const query = { [`${prefix}_asset_type`]: asset.assetType };
  if (!asset.isNative) {
    query[`${prefix}_asset_code`] = asset.code;
    query[`${prefix}_asset_issuer`] = asset.issuer;
  }
  return query;
}

/**
 * The two stream-manager descriptors for a pair. Exported so the App wiring
 * (and tests) can inspect exactly what will be subscribed:
 * - book: `GET /order_book?selling_asset_*&buying_asset_*&limit=…` (SSE,
 *   whole-book records, no cursor — see module header),
 * - trades: `GET /trades?base_asset_*&counter_asset_*&cursor=now` with
 *   base = selling and counter = buying, matching the book's price
 *   convention (buying per selling).
 */
export function orderBookStreamDescriptors({
  horizonUrl,
  pair,
  networkId,
  levels = ORDER_BOOK_LEVELS,
} = {}) {
  if (!horizonUrl || typeof horizonUrl !== "string") {
    throw new TypeError("horizonUrl is required to build stream descriptors");
  }
  const normalized = normalizeOrderBookPair(pair);
  const base = { horizonUrl, networkId };
  return {
    pair: normalized,
    book: {
      ...base,
      path: "/order_book",
      query: {
        ...assetQuery("selling", normalized.selling),
        ...assetQuery("buying", normalized.buying),
        limit: String(levels),
      },
      // Explicit null: the stream manager omits the cursor param entirely
      // (undefined would default to cursor=now, meaningless for a book).
      cursor: null,
      essential: true,
    },
    trades: {
      ...base,
      path: "/trades",
      query: {
        ...assetQuery("base", normalized.selling),
        ...assetQuery("counter", normalized.buying),
      },
      cursor: "now",
      essential: false,
    },
  };
}

/* ------------------------------------------------------------------ */
/* Depth aggregation                                                   */
/* ------------------------------------------------------------------ */

function rowPriceRational(row) {
  const fraction = row.priceRational ?? row.priceR ?? row.price_r;
  if (fraction != null) {
    try {
      return parseRational(fraction);
    } catch {
      // Fall through to the decimal price string.
    }
  }
  return parseRational(row.price);
}

function rowAmountRational(row) {
  return parseRational(row.amountRational ?? row.amount);
}

/**
 * Stable key for one book row: `"<side>:<exact price fraction>"`, so the
 * same price written as `"0.5"`, `"0.5000000"`, or `1/2` keys identically.
 */
export function orderBookRowKey(side, rowOrPrice) {
  const price =
    rowOrPrice && typeof rowOrPrice === "object" && !("n" in rowOrPrice)
      ? rowPriceRational(rowOrPrice)
      : parseRational(rowOrPrice);
  return `${side}:${rationalToString(price)}`;
}

function aggregateSide(rows, side, { priceDecimals, amountDecimals }) {
  let cumulative = makeRational(0n);
  return rows.map((row) => {
    const priceRational = rowPriceRational(row);
    if (priceRational.n <= 0n) {
      throw new RangeError(`order book ${side} price must be positive`);
    }
    const amountRational = rowAmountRational(row);
    if (amountRational.n < 0n) {
      throw new RangeError(`order book ${side} amount must not be negative`);
    }
    cumulative = addRational(cumulative, amountRational);
    return {
      side,
      key: orderBookRowKey(side, priceRational),
      // Original Horizon strings, kept so offerPriceFromRow(row) still works.
      price: row.price,
      amount: row.amount,
      priceR: row.priceR ?? {
        n: priceRational.n.toString(),
        d: priceRational.d.toString(),
      },
      priceRational,
      priceText: formatRational(priceRational, { decimals: priceDecimals }),
      amountRational,
      amountText: formatRational(amountRational, { decimals: amountDecimals }),
      cumulativeRational: cumulative,
      cumulativeAmount: formatRational(cumulative, { decimals: amountDecimals }),
    };
  });
}

/**
 * Aggregate a Horizon book payload (or an `orderBookView` result) into
 * cumulative depth plus exact mid/spread figures.
 *
 * Returns:
 * ```
 * {
 *   bids, asks,            // rows: see aggregateSide; cumulative per level
 *   isEmpty,               // both sides empty
 *   bestBid, bestAsk,      // first row of each side, or null
 *   midPrice, spread, spreadPercent,       // exact rationals, or null
 *   midPriceText, spreadText, spreadPercentText, // formatted, or null
 *   crossed, locked,       // bestBid > bestAsk / bestBid == bestAsk
 *   totalBidAmount, totalAskAmount,        // cumulative totals (rationals)
 * }
 * ```
 * An empty side makes mid/spread/spreadPercent (and their texts) `null` —
 * there is no meaningful spread against nothing. A crossed book keeps its
 * (negative) spread and is flagged rather than hidden. `spreadPercent` is
 * `spread / midPrice * 100`, i.e. `2` means 2%.
 */
export function aggregateDepth(
  book,
  levels = ORDER_BOOK_LEVELS,
  { priceDecimals = 10, amountDecimals = 7, percentDecimals = 4 } = {}
) {
  if (!book || typeof book !== "object") {
    throw new TypeError("book must be an object");
  }
  if (!Number.isInteger(levels) || levels < 1) {
    throw new RangeError("levels must be a positive integer");
  }
  const format = { priceDecimals, amountDecimals };
  const bids = aggregateSide(mapOrderBookLevels(book.bids ?? [], levels), "bid", format);
  const asks = aggregateSide(mapOrderBookLevels(book.asks ?? [], levels), "ask", format);
  const bestBid = bids[0] ?? null;
  const bestAsk = asks[0] ?? null;

  let midPrice = null;
  let spread = null;
  let spreadPercent = null;
  let crossed = false;
  let locked = false;
  if (bestBid && bestAsk) {
    const comparison = compareRational(bestBid.priceRational, bestAsk.priceRational);
    crossed = comparison > 0;
    locked = comparison === 0;
    midPrice = divideRational(
      addRational(bestBid.priceRational, bestAsk.priceRational),
      2n
    );
    spread = subtractRational(bestAsk.priceRational, bestBid.priceRational);
    spreadPercent =
      midPrice.n === 0n
        ? null
        : multiplyRational(divideRational(spread, midPrice), 100n);
  }

  return {
    bids,
    asks,
    isEmpty: bids.length === 0 && asks.length === 0,
    bestBid,
    bestAsk,
    midPrice,
    midPriceText: midPrice
      ? formatRational(midPrice, { decimals: priceDecimals })
      : null,
    spread,
    spreadText: spread ? formatRational(spread, { decimals: priceDecimals }) : null,
    spreadPercent,
    spreadPercentText: spreadPercent
      ? `${formatRational(spreadPercent, { decimals: percentDecimals })}%`
      : null,
    crossed,
    locked,
    totalBidAmount: bids.at(-1)?.cumulativeRational ?? makeRational(0n),
    totalAskAmount: asks.at(-1)?.cumulativeRational ?? makeRational(0n),
  };
}

function isAggregated(book) {
  const row = book?.bids?.[0] ?? book?.asks?.[0];
  return Boolean(row && "cumulativeRational" in row);
}

function asAggregated(book, levels) {
  if (!book) return null;
  return isAggregated(book) ? book : aggregateDepth(book, levels);
}

/**
 * Keys of rows that changed between two books (aggregated or raw/view
 * shaped; either may be `null`). A row counts as changed when it appeared,
 * disappeared, or its amount at the same exact price changed. Feed the
 * result to the row highlight; pair it with `highlightDurationMs`.
 */
export function diffBookRows(prev, next) {
  const collect = (book) => {
    const rows = new Map();
    if (!book) return rows;
    for (const [side, list] of [
      ["bid", book.bids ?? []],
      ["ask", book.asks ?? []],
    ]) {
      for (const row of list) {
        let amount;
        try {
          amount = rationalToString(rowAmountRational(row));
        } catch {
          amount = String(row.amount ?? "");
        }
        rows.set(orderBookRowKey(side, row), amount);
      }
    }
    return rows;
  };

  const before = collect(prev);
  const after = collect(next);
  const changed = new Set();
  for (const [key, amount] of after) {
    if (before.get(key) !== amount) changed.add(key);
  }
  for (const key of before.keys()) {
    if (!after.has(key)) changed.add(key);
  }
  return changed;
}

/**
 * Highlight lifetime for changed rows: `0` (no animation) when the user
 * prefers reduced motion, otherwise `HIGHLIGHT_DURATION_MS`. Accepts a
 * boolean or a `MediaQueryList`-like `{ matches }`.
 */
export function highlightDurationMs(prefersReducedMotion) {
  const reduced =
    prefersReducedMotion && typeof prefersReducedMotion === "object"
      ? Boolean(prefersReducedMotion.matches)
      : Boolean(prefersReducedMotion);
  return reduced ? 0 : HIGHLIGHT_DURATION_MS;
}

/** Read the reduced-motion preference, if the platform exposes it. */
export function prefersReducedMotion(matchMediaFn) {
  const matchMedia =
    matchMediaFn ??
    (typeof globalThis.matchMedia === "function"
      ? globalThis.matchMedia.bind(globalThis)
      : null);
  if (!matchMedia) return false;
  try {
    return Boolean(matchMedia("(prefers-reduced-motion: reduce)")?.matches);
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* Staleness                                                           */
/* ------------------------------------------------------------------ */

/**
 * Is the displayed book stale?
 *
 * `isStale(lastUpdateAt, nowMs, state)` where `state` is a status string
 * (`"open"`, `"reconnecting"`, …) or an object `{ status, staleMs }`.
 * Stale means: never updated, older than `staleMs` (default
 * `ORDER_BOOK_STALE_MS`), or the stream is reconnecting / failed /
 * unavailable — in those states the age of the data is not trustworthy
 * even if the last update was recent.
 */
export function isStale(lastUpdateAt, nowMs, state, { staleMs } = {}) {
  const status = typeof state === "string" ? state : state?.status;
  const threshold = staleMs ?? (typeof state === "object" ? state?.staleMs : undefined) ??
    ORDER_BOOK_STALE_MS;
  if (status === "reconnecting" || status === "failed" || status === "unavailable") {
    return true;
  }
  if (lastUpdateAt == null || !Number.isFinite(lastUpdateAt)) return true;
  return nowMs - lastUpdateAt > threshold;
}

/* ------------------------------------------------------------------ */
/* Price pre-fill drift                                                */
/* ------------------------------------------------------------------ */

/**
 * Record a price pre-filled from a book row, with the book `version` it
 * came from, so the offer form can warn if the book moves past it.
 * `row` may be an aggregated row (carries `side`) or a plain view row;
 * pass `{ side: "bid" | "ask" }` when the row does not say.
 */
export function recordPrefill(row, version, { side } = {}) {
  if (!row || typeof row !== "object") {
    throw new TypeError("row must be an object");
  }
  const priceRational = rowPriceRational(row);
  if (priceRational.n <= 0n) {
    throw new RangeError("pre-filled price must be positive");
  }
  let price;
  try {
    price = offerPriceFromRow(row);
  } catch {
    price = formatRational(priceRational, { decimals: 10 });
  }
  return Object.freeze({
    price,
    priceRational,
    priceR: row.priceR ?? {
      n: priceRational.n.toString(),
      d: priceRational.d.toString(),
    },
    side: side ?? row.side ?? null,
    version: version ?? null,
  });
}

/**
 * Has the book moved past a recorded pre-fill?
 *
 * - Pre-filled from an ask: drifted when the best ask is now *above* the
 *   pre-filled price (buying costs more than the form says), or the ask
 *   side emptied.
 * - Pre-filled from a bid: drifted when the best bid is now *below* the
 *   pre-filled price, or the bid side emptied.
 * - Unknown side: drifted when the whole book moved past the price
 *   (best bid above it or best ask below it).
 *
 * Returns `{ drifted, warning, side, prefillPrice, prefillPriceText,
 * currentBestPrice, currentBestPriceText, movedBy, version, currentVersion }`
 * with rationals for prices and a human-readable `warning` when drifted.
 */
export function checkPrefillDrift(prefill, currentBook, { levels } = {}) {
  if (!prefill || typeof prefill !== "object") {
    throw new TypeError("prefill must be an object from recordPrefill");
  }
  const prefillPrice = parseRational(prefill.priceRational ?? prefill.price);
  const book = asAggregated(currentBook, levels);
  const result = {
    drifted: false,
    warning: null,
    side: prefill.side ?? null,
    prefillPrice,
    prefillPriceText: formatRational(prefillPrice, { decimals: 10 }),
    currentBestPrice: null,
    currentBestPriceText: null,
    movedBy: null,
    version: prefill.version ?? null,
    currentVersion: currentBook?.version ?? null,
  };
  if (!book) return result;

  const finish = (bestRow, drifted, warning) => {
    result.currentBestPrice = bestRow?.priceRational ?? null;
    result.currentBestPriceText = bestRow?.priceText ?? null;
    result.movedBy = bestRow
      ? subtractRational(bestRow.priceRational, prefillPrice)
      : null;
    result.drifted = drifted;
    result.warning = drifted ? warning : null;
    return result;
  };

  if (prefill.side === "ask") {
    if (!book.bestAsk) {
      return finish(null, true, "The ask side of the book is now empty; the pre-filled price may no longer be available.");
    }
    const drifted = compareRational(book.bestAsk.priceRational, prefillPrice) > 0;
    return finish(
      book.bestAsk,
      drifted,
      `The best ask has moved to ${book.bestAsk.priceText}, past the pre-filled price ${result.prefillPriceText}.`
    );
  }
  if (prefill.side === "bid") {
    if (!book.bestBid) {
      return finish(null, true, "The bid side of the book is now empty; the pre-filled price may no longer be available.");
    }
    const drifted = compareRational(book.bestBid.priceRational, prefillPrice) < 0;
    return finish(
      book.bestBid,
      drifted,
      `The best bid has moved to ${book.bestBid.priceText}, past the pre-filled price ${result.prefillPriceText}.`
    );
  }
  if (book.bestBid && compareRational(book.bestBid.priceRational, prefillPrice) > 0) {
    return finish(
      book.bestBid,
      true,
      `The best bid has moved to ${book.bestBid.priceText}, past the pre-filled price ${result.prefillPriceText}.`
    );
  }
  if (book.bestAsk && compareRational(book.bestAsk.priceRational, prefillPrice) < 0) {
    return finish(
      book.bestAsk,
      true,
      `The best ask has moved to ${book.bestAsk.priceText}, past the pre-filled price ${result.prefillPriceText}.`
    );
  }
  return finish(book.bestAsk ?? book.bestBid, false, null);
}

/* ------------------------------------------------------------------ */
/* Trade tape                                                          */
/* ------------------------------------------------------------------ */

function recordAssetMatches(record, prefix, asset) {
  const type = record[`${prefix}_asset_type`];
  if (!type) return null;
  if (type === "native") return asset.isNative;
  if (asset.isNative) return false;
  return (
    String(record[`${prefix}_asset_code`] ?? "").toUpperCase() === asset.code &&
    String(record[`${prefix}_asset_issuer`] ?? "") === asset.issuer
  );
}

/**
 * Map one Horizon trade record onto the tape for `pair`.
 *
 * `side` describes the flow of the selling (base) asset: `"sell"` when the
 * base asset was sold (`base_is_seller`), `"buy"` when it was bought.
 * `amount` is the selling-asset amount, `counterAmount` the buying-asset
 * amount, and `price` the exact buying-per-selling fraction. If Horizon
 * returns the record in the opposite orientation (base = buying asset),
 * price/amount/side are flipped back into the pair's convention.
 */
export function mapTradeRecord(record, pair) {
  if (!record || typeof record !== "object") {
    throw new TypeError("trade record must be an object");
  }
  const normalized = normalizeOrderBookPair(pair);
  const baseIsBuying = recordAssetMatches(record, "base", normalized.buying);
  const counterIsSelling = recordAssetMatches(record, "counter", normalized.selling);
  const baseIsSelling = recordAssetMatches(record, "base", normalized.selling);
  const reversed = baseIsBuying === true && counterIsSelling === true && baseIsSelling !== true;

  const rawPrice = parseRational(record.price);
  if (rawPrice.n <= 0n) throw new RangeError("trade price must be positive");
  const price = reversed ? makeRational(rawPrice.d, rawPrice.n) : rawPrice;
  const amount = parseRational(reversed ? record.counter_amount : record.base_amount);
  const counterAmount = parseRational(
    reversed ? record.base_amount : record.counter_amount
  );
  if (amount.n < 0n || counterAmount.n < 0n) {
    throw new RangeError("trade amounts must not be negative");
  }
  const baseIsSeller = Boolean(record.base_is_seller);
  const sellingAssetSold = reversed ? !baseIsSeller : baseIsSeller;

  return {
    id: record.id ?? record.paging_token ?? null,
    pagingToken: record.paging_token ?? null,
    price,
    priceText: formatRational(price, { decimals: 10 }),
    amount,
    amountText: formatRational(amount),
    counterAmount,
    counterAmountText: formatRational(counterAmount),
    side: sellingAssetSold ? "sell" : "buy",
    baseIsSeller,
    time: record.ledger_close_time ?? record.created_at ?? null,
    ledgerCloseTime: record.ledger_close_time ?? null,
    offerId: record.offer_id ?? null,
  };
}

/* ------------------------------------------------------------------ */
/* One-shot fallback                                                   */
/* ------------------------------------------------------------------ */

/**
 * The one-shot fallback that remains when streaming is unavailable.
 *
 * `fetchBook(pair)` is the existing loader (e.g. `(pair) => getOrderBook(
 * buildAsset(pair.selling), buildAsset(pair.buying))`, or any function
 * returning a Horizon book payload / `orderBookView` result). The result
 * is aggregated exactly like a streamed book so the view does not care
 * which path produced it. Errors propagate unchanged so the caller can
 * show `orderBookFailureMessage(error)`.
 */
export async function loadOrderBookOnce({
  fetchBook,
  pair,
  levels = ORDER_BOOK_LEVELS,
  now = Date.now,
} = {}) {
  if (typeof fetchBook !== "function") {
    throw new TypeError("loadOrderBookOnce needs a fetchBook function");
  }
  const loaded = await fetchBook(pair);
  const book = aggregateDepth(loaded, levels);
  return {
    source: "snapshot",
    status: "snapshot",
    pair: pair ? normalizeOrderBookPair(pair) : null,
    book,
    bids: book.bids,
    asks: book.asks,
    trades: [],
    version: 0,
    lastUpdateAt: now(),
    stale: false,
  };
}

/* ------------------------------------------------------------------ */
/* Streaming controller                                                */
/* ------------------------------------------------------------------ */

const STATUS_PRIORITY = {
  open: 0,
  closed: 1,
  paused: 2, // tab hidden; the manager resumes from its token on visible
  connecting: 3,
  reconnecting: 4,
  unavailable: 5,
  failed: 6,
};

function resolveSubscribe({ manager, subscribe }) {
  if (typeof subscribe === "function") return subscribe;
  if (typeof manager === "function") return manager;
  if (manager && typeof manager.subscribe === "function") {
    return manager.subscribe.bind(manager);
  }
  throw new TypeError(
    "createOrderBookStream needs an injected stream manager ({ subscribe }) or a subscribe function; see createStreamManager in ./streamManager"
  );
}

/**
 * Subscribe to the live order book and trade tape for one pair.
 *
 * Options:
 * - `manager` (required unless `subscribe` given): the #770 stream manager,
 *   i.e. `createStreamManager()` from `./streamManager`, or any object with
 *   `subscribe(descriptor, { onRecord, onState }) -> { unsubscribe, retry,
 *   getState, key }`. A bare subscribe function may be passed as `manager`
 *   or as `subscribe`.
 * - `horizonUrl`, `networkId`: passed through into both descriptors.
 * - `pair`: `{ selling, buying }` asset descriptors (plain, SDK Asset, or
 *   `"XLM"` / `"CODE:ISSUER"` strings — see `normalizeAssetDescriptor`).
 * - `onUpdate(snapshot)`: throttled state deliveries (book/trade changes).
 * - `onState(snapshot)`: immediate deliveries when connection state
 *   changes (including `"unavailable"` when subscribing throws). When
 *   omitted, state changes ride the throttled `onUpdate` instead.
 * - `throttleMs` (default 250), `staleMs` (default 15000),
 *   `levels` (default `ORDER_BOOK_LEVELS`), `tapeLimit` (default 50),
 *   `reducedMotion` (boolean, for `highlightMs` in the snapshot).
 * - `now`, `setTimeoutFn`, `clearTimeoutFn`: injectable clock/timers.
 * - `autoStart` (default true): subscribe immediately on creation.
 *
 * Snapshot shape (also returned by `getState()`):
 * ```
 * {
 *   status,            // combined: connecting|open|reconnecting|failed|closed|unavailable
 *   bookStatus, tradesStatus, attempt, error,
 *   pair, pairKey, horizonUrl, networkId,
 *   version,           // increments on every accepted book update; monotonic
 *                      // across pair switches so stale pre-fills never match
 *   book,              // aggregateDepth result, or null before first update
 *   bids, asks,        // book.bids / book.asks, or []
 *   trades,            // tape, newest first, bounded by tapeLimit
 *   changedKeys,       // Set of orderBookRowKey strings changed by last book
 *   changedRowKeys,    // same, as an array
 *   highlightMs,       // highlightDurationMs(reducedMotion)
 *   lastUpdateAt, lastBookAt, lastTradeAt, // ms timestamps, or null
 *   stale,             // isStale(...) evaluated at snapshot time
 * }
 * ```
 *
 * Controller: `{ start, stop, setPair, retry, getState, isStale,
 * recordPrefill(row), checkPrefillDrift(prefill) }`.
 * `setPair(pair, { horizonUrl, networkId })` unsubscribes the old pair
 * before subscribing the new one and clears book/tape first, so no row of
 * the old pair is ever shown under the new one; late records from the old
 * subscriptions are ignored even if delivered after unsubscribe. Network
 * changes use the same path: `setPair(pair, { horizonUrl, networkId })`,
 * or simply `stop()` + a fresh controller.
 */
export function createOrderBookStream(options = {}) {
  const {
    horizonUrl,
    networkId,
    pair,
    onUpdate,
    onState,
    throttleMs = ORDER_BOOK_THROTTLE_MS,
    staleMs = ORDER_BOOK_STALE_MS,
    levels = ORDER_BOOK_LEVELS,
    tapeLimit = TRADE_TAPE_LIMIT,
    reducedMotion = false,
    now = Date.now,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
    autoStart = true,
  } = options;

  if (!horizonUrl || typeof horizonUrl !== "string") {
    throw new TypeError("createOrderBookStream needs a horizonUrl");
  }
  if (onUpdate != null && typeof onUpdate !== "function") {
    throw new TypeError("onUpdate must be a function");
  }
  if (onState != null && typeof onState !== "function") {
    throw new TypeError("onState must be a function");
  }
  if (!Number.isFinite(throttleMs) || throttleMs < 0) {
    throw new RangeError("throttleMs must be a non-negative number");
  }
  if (!Number.isInteger(tapeLimit) || tapeLimit < 1) {
    throw new RangeError("tapeLimit must be a positive integer");
  }
  const subscribe = resolveSubscribe(options);
  // Validate the pair before subscribing anything.
  let currentPair = normalizeOrderBookPair(pair);
  let currentHorizonUrl = horizonUrl;
  let currentNetworkId = networkId;

  let generation = 0;
  let subscriptions = [];
  let running = false;
  let unavailable = false;
  let version = 0;
  let book = null;
  let trades = [];
  let changedKeys = new Set();
  let lastUpdateAt = null;
  let lastBookAt = null;
  let lastTradeAt = null;
  let lastError = null;
  const subStates = {
    book: { status: "closed", attempt: 0, error: null },
    trades: { status: "closed", attempt: 0, error: null },
  };

  let throttleTimer = null;
  let lastEmitAt = -Infinity;

  function combinedStatus() {
    if (unavailable) return "unavailable";
    if (!running) return "closed";
    const statuses = [subStates.book.status, subStates.trades.status];
    return statuses.sort(
      (a, b) => (STATUS_PRIORITY[b] ?? 0) - (STATUS_PRIORITY[a] ?? 0)
    )[0];
  }

  function snapshot() {
    const status = combinedStatus();
    return {
      status,
      bookStatus: subStates.book.status,
      tradesStatus: subStates.trades.status,
      attempt: Math.max(subStates.book.attempt ?? 0, subStates.trades.attempt ?? 0),
      error: lastError,
      pair: currentPair,
      pairKey: currentPair.pairKey,
      horizonUrl: currentHorizonUrl,
      networkId: currentNetworkId,
      version,
      book,
      bids: book?.bids ?? [],
      asks: book?.asks ?? [],
      trades: [...trades],
      changedKeys: new Set(changedKeys),
      changedRowKeys: [...changedKeys],
      highlightMs: highlightDurationMs(reducedMotion),
      lastUpdateAt,
      lastBookAt,
      lastTradeAt,
      // Staleness describes the book: it keys on the last book update and
      // the book sub-stream, so a reconnecting trade tape does not mark a
      // fresh book stale (and fresh trades do not freshen an old book).
      stale:
        unavailable ||
        isStale(lastBookAt, now(), { status: subStates.book.status, staleMs }),
    };
  }

  function emitUpdate() {
    lastEmitAt = now();
    onUpdate?.(snapshot());
  }

  function scheduleUpdate() {
    if (!running || !onUpdate) return;
    const elapsed = now() - lastEmitAt;
    if (elapsed >= throttleMs) {
      emitUpdate();
      return;
    }
    if (throttleTimer != null) return; // trailing delivery already armed
    throttleTimer = setTimeoutFn(() => {
      throttleTimer = null;
      if (running) emitUpdate(); // snapshot is built now: latest state wins
    }, throttleMs - elapsed);
  }

  function emitState() {
    if (onState) {
      onState(snapshot());
    } else if (onUpdate) {
      // State changes are rare and user-visible (reconnecting, unavailable),
      // so they are delivered immediately rather than throttled.
      emitUpdate();
    }
  }

  function cancelThrottle() {
    if (throttleTimer != null) {
      clearTimeoutFn(throttleTimer);
      throttleTimer = null;
    }
  }

  function teardownSubscriptions() {
    const current = subscriptions;
    subscriptions = [];
    for (const subscription of current) {
      try {
        subscription?.unsubscribe?.();
      } catch {
        // A failing unsubscribe must not block tearing down the rest.
      }
    }
  }

  function handleBookRecord(record, gen) {
    if (gen !== generation || !running) return;
    try {
      const payload = typeof record === "string" ? JSON.parse(record) : record;
      // Aggregate fully before swapping anything in: atomic replacement.
      const nextBook = aggregateDepth(payload, levels);
      changedKeys = diffBookRows(book, nextBook);
      book = nextBook;
      version += 1;
      lastBookAt = now();
      lastUpdateAt = lastBookAt;
      lastError = null;
      if (subStates.book.status !== "open") {
        subStates.book = { ...subStates.book, status: "open", error: null };
      }
      scheduleUpdate();
    } catch (error) {
      lastError = error;
      emitState();
    }
  }

  function handleTradeRecord(record, gen) {
    if (gen !== generation || !running) return;
    try {
      const payload = typeof record === "string" ? JSON.parse(record) : record;
      const trade = mapTradeRecord(payload, currentPair);
      if (
        trade.id != null &&
        trades.some((existing) => existing.id != null && existing.id === trade.id)
      ) {
        return; // duplicate across a reconnect; manager dedupes too
      }
      trades = [trade, ...trades].slice(0, tapeLimit);
      lastTradeAt = now();
      lastUpdateAt = lastTradeAt;
      if (subStates.trades.status !== "open") {
        subStates.trades = { ...subStates.trades, status: "open", error: null };
      }
      scheduleUpdate();
    } catch (error) {
      lastError = error;
      emitState();
    }
  }

  function handleSubState(kind, state, gen) {
    if (gen !== generation || !running) return;
    subStates[kind] = {
      status: state?.status ?? subStates[kind].status,
      attempt: state?.attempt ?? subStates[kind].attempt ?? 0,
      error: state?.error ?? null,
    };
    if (state?.error) lastError = state.error;
    emitState();
  }

  function subscribeAll() {
    const gen = generation;
    const descriptors = orderBookStreamDescriptors({
      horizonUrl: currentHorizonUrl,
      pair: currentPair,
      networkId: currentNetworkId,
      levels,
    });
    subStates.book = { status: "connecting", attempt: 0, error: null };
    subStates.trades = { status: "connecting", attempt: 0, error: null };
    const opened = [];
    try {
      opened.push(
        subscribe(descriptors.book, {
          onRecord: (record) => handleBookRecord(record, gen),
          onState: (state) => handleSubState("book", state, gen),
        })
      );
      opened.push(
        subscribe(descriptors.trades, {
          onRecord: (record) => handleTradeRecord(record, gen),
          onState: (state) => handleSubState("trades", state, gen),
        })
      );
    } catch (error) {
      // Streaming unavailable: tear down whatever did open and let the
      // caller fall back to loadOrderBookOnce. Never throw from here.
      for (const subscription of opened) {
        try {
          subscription?.unsubscribe?.();
        } catch {
          // Ignore: we are already on the failure path.
        }
      }
      subscriptions = [];
      unavailable = true;
      running = false;
      lastError = error;
      subStates.book = { status: "unavailable", attempt: 0, error };
      subStates.trades = { status: "unavailable", attempt: 0, error };
      emitState();
      return false;
    }
    subscriptions = opened;
    return true;
  }

  function start() {
    if (running) return snapshot();
    generation += 1;
    unavailable = false;
    running = true;
    lastEmitAt = -Infinity;
    subscribeAll();
    return snapshot();
  }

  function stop() {
    generation += 1; // late records from these subscriptions are ignored
    running = false;
    cancelThrottle();
    teardownSubscriptions();
    subStates.book = { ...subStates.book, status: "closed" };
    subStates.trades = { ...subStates.trades, status: "closed" };
    return snapshot();
  }

  function setPair(nextPair, overrides = {}) {
    // Validate first: a bad pair must not tear down a working stream.
    const normalized = normalizeOrderBookPair(nextPair);
    const nextHorizonUrl = overrides.horizonUrl ?? currentHorizonUrl;
    if (!nextHorizonUrl || typeof nextHorizonUrl !== "string") {
      throw new TypeError("setPair needs a horizonUrl");
    }
    generation += 1;
    cancelThrottle();
    teardownSubscriptions(); // old pair fully gone before new subscribes
    currentPair = normalized;
    currentHorizonUrl = nextHorizonUrl;
    if ("networkId" in overrides) currentNetworkId = overrides.networkId;
    book = null;
    trades = [];
    changedKeys = new Set();
    lastUpdateAt = null;
    lastBookAt = null;
    lastTradeAt = null;
    lastError = null;
    unavailable = false;
    running = true;
    lastEmitAt = -Infinity;
    emitState(); // cleared state: no old-pair row under the new pair
    subscribeAll();
    return snapshot();
  }

  function retry() {
    if (unavailable || !running) return start();
    for (const subscription of subscriptions) {
      try {
        subscription?.retry?.();
      } catch {
        // Keep retrying the other subscription.
      }
    }
    return snapshot();
  }

  if (autoStart) start();

  return {
    start,
    stop,
    setPair,
    retry,
    getState: snapshot,
    isStale: () =>
      unavailable ||
      isStale(lastBookAt, now(), { status: subStates.book.status, staleMs }),
    recordPrefill: (row, prefillOptions) =>
      recordPrefill(row, version, prefillOptions),
    checkPrefillDrift: (prefill) =>
      checkPrefillDrift(prefill, book ? { ...book, version } : null, { levels }),
  };
}
