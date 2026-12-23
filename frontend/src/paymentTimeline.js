import { filterTransactionHistory } from "./txHistoryFilter";
import { rowsToCsv } from "./csvExport";
import { mapTransactionFee, mapTransactionSources } from "./historyFee";
import { paymentMemoFields } from "./paymentMemo";

/**
 * One ordered, gap-aware payment timeline fed by both paged history and the
 * live stream (issue #774).
 *
 * Records are keyed by paging token (`record.paging_token ?? record.id`) and
 * always listed newest-first by token. Token comparison is numeric (BigInt)
 * whenever both tokens are integer strings, so tokens beyond
 * `Number.MAX_SAFE_INTEGER` still order correctly; non-integer tokens fall
 * back to a chunk-wise numeric/lexical compare.
 *
 * Contiguity is tracked as token intervals a fetch has actually scanned:
 * a descending page covers `[nextCursor, cursor ?? newestRecord]`, an older
 * page covers `[nextCursor, cursor]`, a stream session covers from its
 * resume cursor (or its previous record) to each delivered record, and a
 * forward fill covers what it scanned. Any space between two scanned
 * intervals is a known gap, exposed by {@link getGaps} for a UI
 * "load missing" marker instead of silently joining the two ranges.
 * Non-payment operations occupying tokens inside a scanned interval do not
 * create gaps: the interval, not the surviving payment rows, is what counts.
 *
 * Mapper limitations this module works around, without editing the mappers:
 * `mapStreamPayment` (paymentStream.js), the Horizon branch of
 * `getTransactions` (stellar.js) and the backend payments route all keep only
 * `type === "payment"` rows and drop `paging_token`, `type` and
 * `asset_issuer`. Rows from those mappers are still accepted (the key falls
 * back to `id`, which is the operation id), and raw Horizon events can be
 * passed straight to `ingestStream`/`ingestPage`: {@link mapTimelineRecord}
 * additionally maps `path_payment_strict_send`,
 * `path_payment_strict_receive` and `account_merge`, which the paged mapper
 * drops. To see those types in paged history the caller must feed raw
 * records (or widen those mappers); the store itself never drops them.
 *
 * `groupPaymentsByDay`/`buildPaymentsCsv` live in stellar.js, which imports
 * the Stellar SDK, the API layer and network state; importing it here would
 * make this store heavy and risk a cycle if stellar.js ever reads the
 * timeline. Instead the defaults below reimplement their exact shapes
 * (UTC-day groups, same CSV columns) on top of the dependency-light
 * `csvExport.js`, and callers may inject the stellar.js functions via
 * `createPaymentTimeline({ groupFn, csvFn })` or per call. Filtering reuses
 * `filterTransactionHistory` directly: txHistoryFilter.js has no imports.
 */

/** Operation types the timeline accepts; anything else is skipped. */
export const TIMELINE_RECORD_TYPES = Object.freeze([
  "payment",
  "path_payment_strict_send",
  "path_payment_strict_receive",
  "account_merge",
]);

/** CSV columns, identical to `PAYMENTS_CSV_COLUMNS` in stellar.js. */
export const PAYMENT_TIMELINE_CSV_COLUMNS = Object.freeze([
  "time",
  "direction",
  "asset",
  "amount",
  "other_account",
  "memo",
  "hash",
]);

const ACCEPTED_TYPES = new Set([...TIMELINE_RECORD_TYPES, "gateway-payment"]);
const INTEGER_TOKEN = /^-?\d+$/;

/** The key that says two records are the same payment, or null. */
export function paymentTokenOf(record) {
  const token = record?.paging_token ?? record?.id;
  return token === undefined || token === null || token === ""
    ? null
    : String(token);
}

/**
 * Order two paging tokens. Integer tokens compare as BigInt; other tokens
 * compare chunk-wise so embedded numbers still order numerically.
 * `null` sorts before every token (it marks "scanned to the beginning").
 *
 * @returns {number} Negative when `a` is older than `b`.
 */
export function comparePaymentTokens(a, b) {
  if (a === b) return 0;
  if (a === null || a === undefined) return -1;
  if (b === null || b === undefined) return 1;
  const left = String(a);
  const right = String(b);
  if (INTEGER_TOKEN.test(left) && INTEGER_TOKEN.test(right)) {
    const diff = BigInt(left) - BigInt(right);
    return diff < 0n ? -1 : diff > 0n ? 1 : 0;
  }
  const leftChunks = left.split(/(\d+)/);
  const rightChunks = right.split(/(\d+)/);
  for (let i = 0; i < Math.max(leftChunks.length, rightChunks.length); i += 1) {
    const l = leftChunks[i] ?? "";
    const r = rightChunks[i] ?? "";
    if (l === r) continue;
    if (/^\d+$/.test(l) && /^\d+$/.test(r)) {
      const diff = BigInt(l) - BigInt(r);
      if (diff !== 0n) return diff < 0n ? -1 : 1;
      continue;
    }
    return l < r ? -1 : 1;
  }
  return 0;
}

function isEmptyValue(value) {
  return value === null || value === undefined || value === "";
}

/**
 * Merge `incoming` over `existing` without dropping known data: an empty
 * incoming field (null/undefined/"") never overwrites a stored value, and a
 * `false` never downgrades a stored `true` (the backend/Horizon mappers
 * report `fee_bumped: false` when they simply did not see the transaction).
 * This is what lets a backend row (explorerUrl, no fee) and a Horizon row
 * (fee/memo, no explorerUrl) for the same token combine in either order.
 */
function mergeFields(existing, incoming) {
  const merged = { ...existing };
  for (const [field, value] of Object.entries(incoming)) {
    if (isEmptyValue(value)) {
      if (!(field in merged)) merged[field] = value;
      continue;
    }
    if (value === false && merged[field] === true) continue;
    if (
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      merged[field] !== null &&
      typeof merged[field] === "object" &&
      !Array.isArray(merged[field])
    ) {
      merged[field] = { ...merged[field], ...value };
      continue;
    }
    merged[field] = value;
  }
  return merged;
}

function recordsEqual(a, b) {
  const aKeys = Object.keys(a);
  if (aKeys.length !== Object.keys(b).length) return false;
  return aKeys.every((key) => Object.is(a[key], b[key]));
}

/**
 * Map one raw Horizon payment-like operation to the history row shape.
 * Accepts `payment`, both path-payment types and `account_merge` — the last
 * three are dropped by `mapStreamPayment` and the paged mappers.
 *
 * Path payments are normalised to the destination side (`amount`/`asset_*`
 * are what the recipient got, matching how a plain payment reads), with the
 * source side kept as `source_amount`/`source_asset_*`. An account merge
 * reads as `from` = merged account, `to` = destination account, native
 * asset, and `amount` only when the record carries one (the operation
 * itself does not; effects do).
 *
 * @param {object} event Raw Horizon operation record.
 * @returns {object|null} The timeline record, or null for other types.
 */
export function mapTimelineRecord(event) {
  if (!event || typeof event !== "object") return null;
  const type = event.type === "gateway-payment" ? "payment" : event.type;
  if (!TIMELINE_RECORD_TYPES.includes(type)) return null;

  const base = {
    id: event.id ?? event.paging_token,
    paging_token: paymentTokenOf(event),
    type,
    transaction_hash: event.transaction_hash,
    created_at: event.created_at,
    ...mapTransactionFee(event.transaction),
    ...mapTransactionSources(event.transaction),
    ...paymentMemoFields(event.transaction),
  };
  // Fee/memo fields already flattened onto the record win over the
  // transaction-derived ones when the transaction record is absent.
  for (const field of [
    "fee_charged",
    "operation_count",
    "fee_bumped",
    "source_account",
    "fee_account",
    "memo_type",
    "memo",
    "memo_bytes",
  ]) {
    if (!isEmptyValue(event[field])) base[field] = event[field];
  }

  if (type === "payment") {
    return {
      ...base,
      from: event.from,
      to: event.to,
      amount: event.amount,
      asset_type: event.asset_type,
      asset_code: event.asset_code || "XLM",
      asset_issuer: event.asset_issuer ?? null,
    };
  }
  if (type === "account_merge") {
    return {
      ...base,
      from: event.account ?? event.from,
      to: event.into ?? event.to,
      amount: event.amount ?? null,
      asset_type: "native",
      asset_code: "XLM",
      asset_issuer: null,
    };
  }
  // Path payments: strict-receive names the destination side amount/asset_*,
  // strict-send names it destination_amount/destination_asset_*.
  const strictSend = type === "path_payment_strict_send";
  return {
    ...base,
    from: event.from,
    to: event.to,
    amount: strictSend
      ? (event.destination_amount ?? event.amount)
      : event.amount,
    asset_type: strictSend ? event.destination_asset_type : event.asset_type,
    asset_code:
      (strictSend ? event.destination_asset_code : event.asset_code) || "XLM",
    asset_issuer:
      (strictSend ? event.destination_asset_issuer : event.asset_issuer) ??
      null,
    source_amount: event.source_amount ?? null,
    source_asset_type: event.source_asset_type ?? null,
    source_asset_code: event.source_asset_code || "XLM",
    source_asset_issuer: event.source_asset_issuer ?? null,
  };
}

/**
 * Normalise any accepted input (raw Horizon operation, backend row, or a
 * row already mapped by `mapStreamPayment`/`getTransactions`) to a stored
 * record, or null when it is not a payment-like record or has no token.
 * Extra scalar fields (e.g. the backend's `explorerUrl`) are preserved.
 */
function normalizeRecord(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  if (input.type !== undefined && input.type !== null && !ACCEPTED_TYPES.has(input.type)) {
    return null;
  }
  const token = paymentTokenOf(input);
  if (token === null) return null;

  let record;
  if (input.type !== undefined && input.type !== null) {
    const extras = { ...input };
    delete extras.transaction;
    delete extras._links;
    record = mergeFields(extras, mapTimelineRecord(input) ?? {});
  } else {
    // Already-mapped rows carry no type; the payments endpoints only ever
    // return payments, so the type is known even though the mapper dropped it.
    record = { ...input, type: "payment" };
  }
  record.paging_token = token;
  if (isEmptyValue(record.id)) record.id = token;
  return record;
}

/** Default day grouping: same shape/semantics as `groupPaymentsByDay`. */
function groupByDayDefault(records) {
  const byDay = new Map();
  for (const record of records) {
    const time = Date.parse(record?.created_at);
    const day = Number.isNaN(time) ? null : new Date(time).toISOString().slice(0, 10);
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(record);
  }
  const dated = [...byDay.keys()].filter((day) => day !== null).sort().reverse();
  const days = byDay.has(null) ? [...dated, null] : dated;
  return days.map((day) => ({ day, records: byDay.get(day) }));
}

/** Default CSV: same columns/rows as `buildPaymentsCsv`, plus stored memos. */
function buildCsvDefault(records, publicKey, memosByHash) {
  const rows = records.map((payment) => {
    const isOutgoing = payment.from === publicKey;
    return {
      time: payment.created_at ?? "",
      direction: isOutgoing ? "sent" : "received",
      asset: payment.asset_code || "XLM",
      amount: payment.amount ?? "",
      other_account: isOutgoing ? payment.to : payment.from,
      memo: memosByHash.get(payment.transaction_hash) ?? payment.memo ?? "",
      hash: payment.transaction_hash,
    };
  });
  return rowsToCsv(rows, [...PAYMENT_TIMELINE_CSV_COLUMNS]);
}

function normalizeScope(scope) {
  const clean = (value) =>
    value === null || value === undefined || String(value).trim() === ""
      ? null
      : String(value);
  return {
    networkId: clean(scope?.networkId ?? scope?.network),
    account: clean(scope?.account ?? scope?.publicKey),
  };
}

function scopeKey(scope) {
  return `${scope.networkId ?? ""}\u0000${scope.account ?? ""}`;
}

function freshState(scope) {
  return {
    scope,
    records: new Map(),
    intervals: [],
    manualGaps: new Map(),
    hasOlder: false,
    viewingLatest: true,
    baselineToken: null,
    unseen: new Set(),
    stream: { active: false, awaitingFirst: true, cursorToken: null, lastToken: null },
    fillInFlight: new Map(),
  };
}

/**
 * Create a payment timeline store.
 *
 * @param {object} [options]
 * @param {number} [options.maxRecords=500] Bound per scope; the oldest rows
 *   are dropped first and `hasOlderHistory()` then reports true.
 * @param {{ networkId?: string, account?: string }} [options.scope] Initial scope.
 * @param {(records: object[]) => object[]} [options.groupFn] Injected
 *   `groupPaymentsByDay`-shaped grouping.
 * @param {(records: object[], publicKey: string, memos: Map) => string}
 *   [options.csvFn] Injected `buildPaymentsCsv`-shaped CSV builder.
 */
export function createPaymentTimeline({
  maxRecords = 500,
  scope: initialScope,
  groupFn,
  csvFn,
} = {}) {
  if (!Number.isInteger(maxRecords) || maxRecords < 1) {
    throw new RangeError("maxRecords must be a positive integer");
  }
  const scopes = new Map();
  const listeners = new Set();
  let current = stateFor(normalizeScope(initialScope));

  function stateFor(scope) {
    const key = scopeKey(scope);
    if (!scopes.has(key)) scopes.set(key, freshState(scope));
    return scopes.get(key);
  }

  function sortedTokens(state) {
    return [...state.records.keys()].sort(comparePaymentTokens);
  }

  function listFrom(state) {
    return sortedTokens(state)
      .reverse()
      .map((token) => ({ ...state.records.get(token) }));
  }

  function newestTokenOf(state) {
    const tokens = sortedTokens(state);
    return tokens.length ? tokens[tokens.length - 1] : null;
  }

  function oldestTokenOf(state) {
    const tokens = sortedTokens(state);
    return tokens.length ? tokens[0] : null;
  }

  /** Merge a scanned interval into the state's coverage. */
  function addInterval(state, low, high, { supersedeEmptyLatest = false } = {}) {
    if (low !== null && high !== null && comparePaymentTokens(low, high) > 0) {
      [low, high] = [high, low];
    }
    if (supersedeEmptyLatest && high !== null) {
      // A real scanned page replaces the empty-latest-page marker; a lone
      // streamed record must not, or the gap it opened would vanish.
      state.intervals = state.intervals.filter(
        (interval) => !(interval.low === null && interval.high === null)
      );
    }
    state.intervals.push({ low, high });
    state.intervals.sort((a, b) => comparePaymentTokens(a.low, b.low));
    const merged = [];
    for (const interval of state.intervals) {
      const last = merged[merged.length - 1];
      // Overlap or touch at a token: one contiguous scanned range. A null
      // high is the empty-latest-page marker and touches nothing above it.
      if (
        last &&
        last.high !== null &&
        (interval.low === null || comparePaymentTokens(interval.low, last.high) <= 0)
      ) {
        if (interval.high === null || comparePaymentTokens(interval.high, last.high) > 0) {
          if (interval.high !== null) last.high = interval.high;
        }
        if (interval.low === null) last.low = null;
      } else {
        merged.push({ ...interval });
      }
    }
    state.intervals = merged;
  }

  function gapsOf(state) {
    const gaps = [];
    for (let i = 1; i < state.intervals.length; i += 1) {
      const previous = state.intervals[i - 1];
      const next = state.intervals[i];
      if (next.low === null) continue;
      if (previous.high === null || comparePaymentTokens(previous.high, next.low) < 0) {
        gaps.push({ afterToken: previous.high, beforeToken: next.low });
      }
    }
    for (const gap of state.manualGaps.values()) {
      const bridged = state.intervals.some(
        (interval) =>
          interval.high !== null &&
          comparePaymentTokens(interval.low, gap.afterToken) <= 0 &&
          comparePaymentTokens(interval.high, gap.beforeToken) >= 0
      );
      const duplicate = gaps.some(
        (known) =>
          known.afterToken === gap.afterToken && known.beforeToken === gap.beforeToken
      );
      if (!bridged && !duplicate) gaps.push({ ...gap });
    }
    return gaps.sort((a, b) => comparePaymentTokens(a.afterToken, b.afterToken));
  }

  /**
   * Cursor for the next older descending page: the low bound of the oldest
   * scanned interval (the deepest page's `nextCursor`, which may belong to
   * a non-payment operation below the oldest payment row), or null when
   * history is scanned to the beginning or nothing is loaded.
   */
  function olderCursorOf(state) {
    return state.intervals.length ? state.intervals[0].low : null;
  }

  function snapshotOf(state) {
    return {
      records: listFrom(state),
      gaps: gapsOf(state),
      newCount: state.unseen.size,
      hasOlder: state.hasOlder,
      hasOlderHistory: state.hasOlder,
      viewingLatest: state.viewingLatest,
      olderCursor: olderCursorOf(state),
      scope: { ...state.scope },
    };
  }

  function notify(state) {
    if (state !== current) return;
    const snapshot = snapshotOf(state);
    for (const listener of [...listeners]) {
      try {
        listener(snapshot);
      } catch {
        // One broken subscriber must not break ingestion or the others.
      }
    }
  }

  /** Drop oldest rows beyond the bound; remember older history exists. */
  function trim(state) {
    if (state.records.size <= maxRecords) return false;
    const tokens = sortedTokens(state);
    const dropped = tokens.slice(0, tokens.length - maxRecords);
    for (const token of dropped) {
      state.records.delete(token);
      state.unseen.delete(token);
    }
    state.hasOlder = true;
    const oldest = oldestTokenOf(state);
    state.intervals = state.intervals
      .filter(
        (interval) =>
          interval.high === null || comparePaymentTokens(interval.high, oldest) >= 0
      )
      .map((interval) =>
        interval.low !== null && comparePaymentTokens(interval.low, oldest) < 0
          ? { ...interval, low: oldest }
          : interval
      );
    for (const [key, gap] of state.manualGaps) {
      if (comparePaymentTokens(gap.beforeToken, oldest) <= 0) {
        state.manualGaps.delete(key);
      } else if (
        gap.afterToken !== null &&
        comparePaymentTokens(gap.afterToken, oldest) < 0
      ) {
        state.manualGaps.set(key, { ...gap, afterToken: oldest });
      }
    }
    return true;
  }

  /**
   * Merge records into a scope. Returns the tokens added/updated and how
   * many inputs were skipped (non-payment type or no token).
   */
  function ingestRecords(state, inputs) {
    const added = [];
    const updated = [];
    let skipped = 0;
    for (const input of inputs) {
      const record = normalizeRecord(input);
      if (!record) {
        skipped += 1;
        continue;
      }
      const token = record.paging_token;
      const existing = state.records.get(token);
      if (!existing) {
        state.records.set(token, record);
        added.push(token);
      } else {
        const merged = mergeFields(existing, record);
        merged.paging_token = token;
        if (!recordsEqual(existing, merged)) {
          state.records.set(token, merged);
          updated.push(token);
        }
      }
    }
    return { added, updated, skipped };
  }

  function noteArrivals(state, addedTokens, { countAsNew }) {
    if (state.viewingLatest) {
      const newest = newestTokenOf(state);
      if (
        newest !== null &&
        (state.baselineToken === null ||
          comparePaymentTokens(newest, state.baselineToken) > 0)
      ) {
        state.baselineToken = newest;
      }
      return;
    }
    if (!countAsNew) return;
    for (const token of addedTokens) {
      if (
        state.baselineToken === null ||
        comparePaymentTokens(token, state.baselineToken) > 0
      ) {
        state.unseen.add(token);
      }
    }
  }

  function scopeGuard(state, options) {
    if (!options?.scope) return true;
    return scopeKey(normalizeScope(options.scope)) === scopeKey(state.scope);
  }

  function parsePage(pageOrRecords, options) {
    if (Array.isArray(pageOrRecords)) {
      return { records: pageOrRecords, options: { ...options } };
    }
    const page = pageOrRecords ?? {};
    const merged = { ...options };
    if (!("nextCursor" in merged) && "nextCursor" in page) {
      merged.nextCursor = page.nextCursor;
    }
    if (!("cursor" in merged) && "cursor" in page) merged.cursor = page.cursor;
    return { records: Array.isArray(page.records) ? page.records : [], options: merged };
  }

  function ingestPageInto(state, pageOrRecords, options, { older = false } = {}) {
    const { records, options: opts } = parsePage(pageOrRecords, options);
    if (!scopeGuard(state, opts)) {
      return { added: 0, updated: 0, skipped: records.length, ignored: true, gaps: gapsOf(state) };
    }
    const gapsBefore = JSON.stringify(gapsOf(state));
    const oldestBefore = oldestTokenOf(state);
    const result = ingestRecords(state, records);

    if (opts.coverage !== false) {
      const tokens = records.map(paymentTokenOf).filter((token) => token !== null);
      tokens.sort(comparePaymentTokens);
      const newestInPage = tokens.length ? tokens[tokens.length - 1] : null;
      const oldestInPage = tokens.length ? tokens[0] : null;
      let low;
      let high;
      if (opts.scannedFromToken !== undefined || opts.scannedToToken !== undefined) {
        low = opts.scannedFromToken ?? oldestInPage;
        high = opts.scannedToToken ?? newestInPage;
      } else if (older) {
        // An older page extends the oldest contiguous range downwards from
        // the cursor it was fetched with (or the previous oldest row).
        high = opts.cursor ?? oldestBefore ?? newestInPage;
        low = "nextCursor" in opts ? opts.nextCursor : oldestInPage;
      } else {
        high = opts.cursor ?? newestInPage ?? opts.nextCursor ?? null;
        low = "nextCursor" in opts ? opts.nextCursor : oldestInPage;
      }
      // An empty latest page (high null, low null) still records that
      // history was scanned to the beginning at fetch time, so a later
      // stream record opens a fillable gap instead of joining silently.
      addInterval(state, low ?? null, high ?? null, { supersedeEmptyLatest: true });
    }

    if ("nextCursor" in opts) state.hasOlder = opts.nextCursor !== null && opts.nextCursor !== undefined;
    noteArrivals(state, result.added, { countAsNew: false });
    const trimmed = trim(state);
    if (
      result.added.length ||
      result.updated.length ||
      trimmed ||
      JSON.stringify(gapsOf(state)) !== gapsBefore
    ) {
      notify(state);
    }
    return {
      added: result.added.length,
      updated: result.updated.length,
      skipped: result.skipped,
      gaps: gapsOf(state),
    };
  }

  async function fillGapInto(state, { fetchForwardPage, gap, afterToken, beforeToken, limit = 50, maxPages = 50 }) {
    if (typeof fetchForwardPage !== "function") {
      throw new TypeError("fillGap requires a fetchForwardPage function");
    }
    const target =
      gap ??
      (beforeToken !== undefined
        ? { afterToken: afterToken ?? null, beforeToken }
        : gapsOf(state)[0]);
    if (!target) return { filled: true, added: 0, pages: 0, gaps: gapsOf(state) };

    const key = `${target.afterToken ?? ""}\u0000${target.beforeToken}`;
    if (state.fillInFlight.has(key)) return state.fillInFlight.get(key);

    const run = (async () => {
      let cursor = target.afterToken ?? null;
      let added = 0;
      let pages = 0;
      try {
        for (;;) {
          if (pages >= maxPages) {
            throw new Error(`Forward fill exceeded ${maxPages} pages`);
          }
          const page = await fetchForwardPage({
            cursor,
            order: "asc",
            limit,
            afterToken: target.afterToken ?? null,
            beforeToken: target.beforeToken,
            scope: { ...state.scope },
          });
          pages += 1;
          const records = Array.isArray(page) ? page : (page?.records ?? []);
          const nextCursor = Array.isArray(page) ? null : (page?.nextCursor ?? null);
          const rawTokens = records
            .map(paymentTokenOf)
            .filter((token) => token !== null)
            .sort(comparePaymentTokens);
          const result = ingestRecords(state, records);
          added += result.added.length;
          noteArrivals(state, result.added, { countAsNew: true });

          const scannedHigh = nextCursor ?? rawTokens[rawTokens.length - 1] ?? null;
          const reached =
            (scannedHigh !== null &&
              comparePaymentTokens(scannedHigh, target.beforeToken) >= 0) ||
            rawTokens.some(
              (token) => comparePaymentTokens(token, target.beforeToken) >= 0
            );
          // A null nextCursor means the forward scan is exhausted: nothing
          // payment-like exists between the cursor and the stream record,
          // however many non-payment tokens were skipped over.
          if (reached || nextCursor === null) {
            addInterval(state, target.afterToken ?? null, target.beforeToken, {
              supersedeEmptyLatest: true,
            });
            state.manualGaps.delete(key);
            trim(state);
            notify(state);
            return { filled: true, added, pages, gaps: gapsOf(state) };
          }
          if (
            scannedHigh === null ||
            (cursor !== null && comparePaymentTokens(scannedHigh, cursor) <= 0)
          ) {
            throw new Error("Forward fill page did not advance the cursor");
          }
          // Partial progress shrinks the gap even if a later page fails.
          addInterval(state, target.afterToken ?? null, scannedHigh, {
            supersedeEmptyLatest: true,
          });
          cursor = scannedHigh;
          trim(state);
          notify(state);
        }
      } catch (error) {
        // The gap stays exposed so the UI can offer "load missing" again.
        notify(state);
        const remaining =
          gapsOf(state).find(
            (known) => known.beforeToken === target.beforeToken
          ) ?? target;
        return { filled: false, added, pages, error, gap: remaining, gaps: gapsOf(state) };
      } finally {
        state.fillInFlight.delete(key);
      }
    })();
    state.fillInFlight.set(key, run);
    return run;
  }

  function parseSelectorArgs(arg, options) {
    if (arg && typeof arg === "object" && !Array.isArray(arg) &&
        ("filter" in arg || "groupFn" in arg || "csvFn" in arg ||
         "publicKey" in arg || "memosByHash" in arg)) {
      return { filter: arg.filter, options: { ...arg, ...options } };
    }
    return { filter: arg, options: { ...options } };
  }

  const timeline = {
    /**
     * Switch the active (network, account) scope. The previous scope is
     * kept in memory untouched; switching back restores its records, gaps,
     * new-count and stream session. Returns the new scope's snapshot.
     */
    setScope(scope) {
      const next = stateFor(normalizeScope(scope));
      if (next !== current) {
        current = next;
        notify(current);
      }
      return snapshotOf(current);
    },

    getScope: () => ({ ...current.scope }),
    getSnapshot: () => snapshotOf(current),

    /** Subscribe to changes; the listener receives a snapshot. */
    subscribe(listener) {
      if (typeof listener !== "function") {
        throw new TypeError("subscribe requires a listener function");
      }
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    /** Records newest-first, as copies the caller may mutate freely. */
    list: () => listFrom(current),
    size: () => current.records.size,
    has: (token) => current.records.has(String(token)),
    getRecord(token) {
      const record = current.records.get(String(token));
      return record ? { ...record } : null;
    },
    newestToken: () => newestTokenOf(current),
    oldestToken: () => oldestTokenOf(current),
    hasOlderHistory: () => current.hasOlder,
    olderCursor: () => olderCursorOf(current),
    getGaps: () => gapsOf(current),
    newCount: () => current.unseen.size,

    /**
     * Mark the start of a stream session. Pass `cursorToken` when resuming
     * from a known token (the first delivered record is then contiguous
     * with it); omit it for a `cursor=now` start, so the first record opens
     * a gap against the newest stored row for `fillGap` to close.
     */
    beginStream({ cursorToken, resumedFromToken } = {}) {
      current.stream = {
        active: true,
        awaitingFirst: true,
        cursorToken:
          cursorToken ?? resumedFromToken ?? null,
        lastToken: null,
      };
      if (current.stream.cursorToken !== null) {
        current.stream.cursorToken = String(current.stream.cursorToken);
      }
    },

    /** Mark the stream closed; the next record starts a fresh session. */
    endStream() {
      current.stream = {
        active: false,
        awaitingFirst: true,
        cursorToken: null,
        lastToken: null,
      };
    },

    /**
     * Ingest one streamed record or raw Horizon event. Returns true when a
     * new row was added; duplicates merge any new fields and return false,
     * as do non-payment events. Options: `cursorToken`/`resumedFromToken`
     * or `contiguous: true` for a resume the caller knows is gap-free, and
     * `scope` to drop events from a previous scope.
     */
    ingestStream(recordOrEvent, options = {}) {
      const state = current;
      if (!scopeGuard(state, options)) return false;
      const record = normalizeRecord(recordOrEvent);
      if (!record) return false;
      const token = record.paging_token;
      const gapsBefore = JSON.stringify(gapsOf(state));

      if (!state.stream.active) {
        state.stream = {
          active: true,
          awaitingFirst: true,
          cursorToken: null,
          lastToken: null,
        };
      }
      const resumeToken =
        options.cursorToken ?? options.resumedFromToken ?? state.stream.cursorToken;
      let coverageLow;
      if (options.contiguous) {
        coverageLow = newestTokenOf(state) ?? token;
      } else if (state.stream.awaitingFirst) {
        coverageLow = resumeToken !== null && resumeToken !== undefined
          ? String(resumeToken)
          : token;
      } else {
        coverageLow = state.stream.lastToken ?? token;
      }

      const result = ingestRecords(state, [recordOrEvent]);
      addInterval(state, coverageLow, token);
      state.stream.awaitingFirst = false;
      if (
        state.stream.lastToken === null ||
        comparePaymentTokens(token, state.stream.lastToken) > 0
      ) {
        state.stream.lastToken = token;
      }
      noteArrivals(state, result.added, { countAsNew: true });
      const trimmed = trim(state);
      if (
        result.added.length ||
        result.updated.length ||
        trimmed ||
        JSON.stringify(gapsOf(state)) !== gapsBefore
      ) {
        notify(state);
      }
      return result.added.length > 0;
    },

    /**
     * Ingest a descending page: either `records` plus
     * `{ cursor, nextCursor }`, or a `{ records, nextCursor }` page object
     * as returned by `getTransactions`/`fetchPaymentsViaApi`. Passing the
     * cursor the page was fetched with (null/omitted for the latest page)
     * and its `nextCursor` is what lets the store prove contiguity.
     * Returns `{ added, updated, skipped, gaps }`.
     */
    ingestPage(pageOrRecords, options = {}) {
      return ingestPageInto(current, pageOrRecords, options);
    },

    /**
     * Ingest an older descending page, extending the oldest contiguous
     * range. Streamed rows inside it de-duplicate like any other.
     */
    ingestOlderPage(pageOrRecords, options = {}) {
      return ingestPageInto(current, pageOrRecords, options, { older: true });
    },

    /**
     * Fill a known gap by paging forwards (`order=asc`) from the newest
     * stored token below it until the stream token is reached or the scan
     * is exhausted. `fetchForwardPage({ cursor, order, limit, afterToken,
     * beforeToken, scope })` must resolve to `{ records, nextCursor }`
     * (nextCursor null when exhausted); sparse pages whose tokens belong
     * to non-payment operations are tolerated. Note the existing loaders
     * are descending-only, so the caller supplies this forward fetcher.
     * Resolves `{ filled, added, pages, gaps }`, plus `error`/`gap` when
     * the fill failed and the gap remains for a "load missing" retry.
     */
    fillGap(options = {}) {
      return fillGapInto(current, options);
    },

    /** Record a known gap explicitly, e.g. after a failed resume. */
    markGap(afterToken, beforeToken) {
      const gap =
        afterToken && typeof afterToken === "object"
          ? afterToken
          : { afterToken, beforeToken };
      const after = gap.afterToken ?? null;
      const before = String(gap.beforeToken);
      if (after !== null && comparePaymentTokens(after, before) >= 0) return false;
      current.manualGaps.set(`${after ?? ""}\u0000${before}`, {
        afterToken: after === null ? null : String(after),
        beforeToken: before,
      });
      notify(current);
      return true;
    },

    /** Mark a gap filled without fetching (the caller scanned it itself). */
    markFilled(afterToken, beforeToken) {
      const gap =
        afterToken && typeof afterToken === "object"
          ? afterToken
          : { afterToken, beforeToken };
      const after = gap.afterToken ?? null;
      const before = String(gap.beforeToken);
      current.manualGaps.delete(`${after ?? ""}\u0000${before}`);
      addInterval(current, after === null ? null : String(after), before, {
        supersedeEmptyLatest: true,
      });
      notify(current);
    },

    /**
     * Merge late enrichment (memo/fee/…) into a stored row in place.
     * Empty patch fields never erase stored values. Returns whether the
     * row changed; unknown tokens are ignored.
     */
    updateRecord(token, patch) {
      const key = String(token);
      const existing = current.records.get(key);
      if (!existing || !patch || typeof patch !== "object") return false;
      const clean = { ...patch };
      delete clean.paging_token;
      if (clean.type !== undefined && !ACCEPTED_TYPES.has(clean.type)) {
        delete clean.type;
      }
      const merged = mergeFields(existing, clean);
      merged.paging_token = key;
      if (recordsEqual(existing, merged)) return false;
      current.records.set(key, merged);
      notify(current);
      return true;
    },

    /**
     * Apply a `getTransactionMemos` result (Map or plain object of memo by
     * transaction hash) to the stored rows. Returns rows changed.
     */
    applyMemos(memosByHash) {
      const memos =
        memosByHash instanceof Map
          ? memosByHash
          : new Map(Object.entries(memosByHash ?? {}));
      let changed = 0;
      for (const [token, record] of current.records) {
        const memo = memos.get(record.transaction_hash);
        if (isEmptyValue(memo) || record.memo === memo) continue;
        current.records.set(token, { ...record, memo });
        changed += 1;
      }
      if (changed) notify(current);
      return changed;
    },

    /**
     * Tell the store whether the user is viewing the latest rows. While
     * they are not, streamed/filled arrivals newer than the baseline are
     * counted by `newCount()` instead of shifting the list unnoticed.
     */
    setViewingLatest(viewing) {
      const next = Boolean(viewing);
      if (next === current.viewingLatest) {
        if (next) timeline.markSeen();
        return current.unseen.size;
      }
      current.viewingLatest = next;
      if (next) {
        current.unseen.clear();
        current.baselineToken = newestTokenOf(current);
      } else {
        current.baselineToken = newestTokenOf(current);
      }
      notify(current);
      return current.unseen.size;
    },

    /** Clear the "N new" count without changing the viewing state. */
    markSeen() {
      if (!current.unseen.size && current.baselineToken === newestTokenOf(current)) {
        return 0;
      }
      current.unseen.clear();
      current.baselineToken = newestTokenOf(current);
      notify(current);
      return 0;
    },

    /**
     * Filtered records, newest-first. Accepts a predicate or a
     * `filterTransactionHistory` options object (`type`, `asset`,
     * `direction`, `from`, `to`); `publicKey` defaults to the scope
     * account for direction filtering.
     */
    filtered(filter = {}) {
      const records = listFrom(current);
      if (typeof filter === "function") return records.filter(filter);
      const options = { ...filter };
      if (options.publicKey === undefined && current.scope.account) {
        options.publicKey = current.scope.account;
      }
      return filterTransactionHistory(records, options);
    },

    /**
     * Records grouped by UTC day, newest day first:
     * `[{ day: "YYYY-MM-DD" | null, records }]`. Accepts an optional filter
     * (predicate or filter options) and `{ groupFn }` to inject
     * `groupPaymentsByDay`.
     */
    groupedByDay(arg, options) {
      const { filter, options: opts } = parseSelectorArgs(arg, options);
      const records = filter === undefined ? listFrom(current) : timeline.filtered(filter);
      return (opts.groupFn ?? groupFn ?? groupByDayDefault)(records);
    },

    /**
     * CSV of the (optionally filtered) records with the
     * `buildPaymentsCsv` columns. Accepts `toCsv()`,
     * `toCsv(publicKey, memosByHash)` or
     * `toCsv({ publicKey, memosByHash, filter, csvFn })`; `publicKey`
     * defaults to the scope account and stored row memos are used when
     * `memosByHash` has no entry for a hash.
     */
    toCsv(arg, memosArg) {
      let options;
      if (typeof arg === "string" || arg === null || arg === undefined) {
        options = { publicKey: arg ?? undefined, memosByHash: memosArg };
      } else {
        options = { ...arg };
        if (memosArg !== undefined) options.memosByHash = memosArg;
      }
      const records =
        options.filter === undefined
          ? listFrom(current)
          : timeline.filtered(options.filter);
      const publicKey = options.publicKey ?? current.scope.account ?? undefined;
      const memos =
        options.memosByHash instanceof Map
          ? new Map(options.memosByHash)
          : new Map(Object.entries(options.memosByHash ?? {}));
      for (const record of records) {
        if (!memos.has(record.transaction_hash) && !isEmptyValue(record.memo)) {
          memos.set(record.transaction_hash, record.memo);
        }
      }
      return (options.csvFn ?? csvFn ?? buildCsvDefault)(records, publicKey, memos);
    },

    /** Forget the current scope's records, gaps and counters. */
    clear() {
      const scope = current.scope;
      scopes.set(scopeKey(scope), freshState(scope));
      current = scopes.get(scopeKey(scope));
      notify(current);
    },
  };

  return timeline;
}
