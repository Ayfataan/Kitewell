/**
 * One ledger clock for every periodic refresh in the Lab (#772).
 *
 * The clock subscribes to Horizon's `/ledgers` stream through the shared
 * stream manager (#770) and publishes each closed ledger once, so pending
 * transactions, offer watching, the latest-ledger header, the Lab event tail
 * and TTL displays all wake on the same tick instead of running private
 * timers that drift out of step with ledger closes.
 *
 * When the stream is unavailable (the manager reports `failed`, subscribing
 * throws, or no manager was supplied) the clock degrades to a single polling
 * loop over `fetchLatestLedger` and says so via `getState().mode ===
 * "polling"`. While polling it periodically asks the stream handle to
 * `retry()` (when the manager provides one); if the stream comes back
 * (`open`) polling stops and the mode returns to `"stream"`. If the manager
 * cannot retry, the clock stays in polling mode until `restart()` or a
 * visibility resume re-subscribes — that limitation is deliberate and
 * visible in the state rather than hidden.
 *
 * The clock pauses while the page is hidden (stream unsubscribed, polling
 * stopped) and delivers exactly one catch-up tick when it becomes visible
 * again, carrying a `skipped` count for the ledgers that closed meanwhile.
 * `restart({ networkId, horizonUrl })` switches networks: consumers stay
 * registered, the latest ledger is reset, and a generation guard drops any
 * record or fetch result belonging to the previous network.
 */

export const LEDGER_CLOCK_POLL_MS = 5000;
export const LEDGER_CLOCK_STREAM_RETRY_MS = 30000;

function stroopsString(value) {
  if (value === null || value === undefined || value === "") return null;
  const text = String(value).trim();
  return /^\d+$/.test(text) ? text : null;
}

function isoTime(value) {
  if (value === null || value === undefined || value === "") return null;
  const parsed = typeof value === "number" ? value : Date.parse(String(value));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

/**
 * Normalise a Horizon ledger record (or an already-normalised ledger, or a
 * bare sequence number as returned by `fetchLatestHorizonLedger`) into the
 * shape the clock publishes.
 *
 * @param {object|number} record Horizon `/ledgers` record or equivalent.
 * @param {string} [networkId] Network the record belongs to.
 * @returns {{ sequence: number, closedAt: string|null, baseFee: string|null,
 *   baseReserve: string|null, baseFeeInStroops: string|null,
 *   baseReserveInStroops: string|null, networkId: string|null }|null}
 *   `baseFee`/`baseReserve` are stroop amounts as strings (exact, no float
 *   rounding); the `*InStroops` aliases match `getLatestLedger`'s shape.
 */
export function parseLedgerRecord(record, networkId = null) {
  if (record === null || record === undefined) return null;
  const source = typeof record === "object" ? record : { sequence: record };
  const sequence = Number(source.sequence);
  if (!Number.isSafeInteger(sequence) || sequence < 1) return null;
  const baseFee = stroopsString(
    source.base_fee_in_stroops ?? source.baseFee ?? source.baseFeeInStroops
  );
  const baseReserve = stroopsString(
    source.base_reserve_in_stroops ?? source.baseReserve ?? source.baseReserveInStroops
  );
  return {
    sequence,
    closedAt: isoTime(source.closed_at ?? source.closedAt),
    baseFee,
    baseReserve,
    baseFeeInStroops: baseFee,
    baseReserveInStroops: baseReserve,
    networkId: source.networkId ?? networkId ?? null,
  };
}

async function defaultFetchLatestLedger(horizonUrl) {
  const base = String(horizonUrl || "").replace(/\/$/, "");
  if (!base) throw new Error("Ledger clock polling needs a Horizon URL.");
  const response = await fetch(`${base}/ledgers?order=desc&limit=1`);
  if (!response.ok) throw new Error("Latest Horizon ledger fetch failed");
  const data = await response.json().catch(() => ({}));
  return data?._embedded?.records?.[0] ?? null;
}

function isHiddenTarget(target) {
  if (!target) return false;
  if (typeof target.visibilityState === "string") {
    return target.visibilityState === "hidden";
  }
  return target.hidden === true;
}

/**
 * Create a ledger clock.
 *
 * @param {object} [options]
 * @param {{ subscribe: Function }|Function} [options.manager] Shared stream
 *   manager; `manager.subscribe(descriptor, { onRecord, onState })` must
 *   return `{ unsubscribe, retry, getState }`. A bare subscribe function is
 *   also accepted, as is `options.subscribe`.
 * @param {Function} [options.subscribe] Stream subscribe function (alias for
 *   a function-valued `manager`).
 * @param {string} [options.horizonUrl] Horizon base URL for the descriptor
 *   and for default polling.
 * @param {string} [options.networkId] Network the clock starts on.
 * @param {Function} [options.fetchLatestLedger] Injected latest-ledger read
 *   for seeding, catch-up and polling fallback. May return a Horizon record,
 *   a normalised ledger, or a bare sequence. Called with
 *   `({ horizonUrl, networkId })`. When omitted, polling fetches
 *   `${horizonUrl}/ledgers?order=desc&limit=1` directly and no seed fetch is
 *   made (the first streamed ledger is the first tick).
 * @param {number} [options.pollMs] Fallback polling interval.
 * @param {number} [options.streamRetryMs] How often polling asks a failed
 *   stream to retry.
 * @param {object} [options.visibilityTarget] Document-like target with
 *   `visibilityState`/`hidden` and visibilitychange events. Defaults to the
 *   global `document` when present; pass `null` to disable pausing.
 * @param {Function} [options.setTimeoutFn] Timer injection for tests.
 * @param {Function} [options.clearTimeoutFn] Timer injection for tests.
 * @param {Function} [options.now] Millisecond clock injection for tests.
 * @param {Function} [options.onState] Called with `getState()` on changes.
 */
export function createLedgerClock(options = {}) {
  const {
    manager = null,
    horizonUrl: initialHorizonUrl = null,
    networkId: initialNetworkId = null,
    fetchLatestLedger = null,
    pollMs = LEDGER_CLOCK_POLL_MS,
    streamRetryMs = LEDGER_CLOCK_STREAM_RETRY_MS,
    onState = null,
  } = options;
  const setTimeoutFn =
    options.setTimeoutFn ?? options.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimeoutFn =
    options.clearTimeoutFn ?? options.clearTimeout ?? ((id) => clearTimeout(id));
  const now = options.now ?? (() => Date.now());
  const visibilityTarget =
    options.visibilityTarget !== undefined
      ? options.visibilityTarget
      : typeof document !== "undefined"
        ? document
        : null;
  const streamSubscribe =
    typeof options.subscribe === "function"
      ? options.subscribe
      : typeof manager === "function"
        ? manager
        : typeof manager?.subscribe === "function"
          ? manager.subscribe.bind(manager)
          : null;
  const fetchLatest = fetchLatestLedger ?? (() => defaultFetchLatestLedger(horizonUrl));

  let horizonUrl = initialHorizonUrl;
  let networkId = initialNetworkId;
  let started = false;
  let paused = false;
  let generation = 0;
  let latest = null;
  let receivedAt = null;
  let mode = "stream";
  let status = "idle";
  let error = null;
  let streamHandle = null;
  let pollTimer = null;
  let retryTimer = null;
  let pollInFlight = false;
  let pendingCatchUp = false;

  const consumers = new Set();
  const stateListeners = new Set();
  if (typeof onState === "function") stateListeners.add(onState);

  function ageMs() {
    if (!latest) return null;
    const closed = latest.closedAt ? Date.parse(latest.closedAt) : NaN;
    const since = Number.isFinite(closed) ? closed : receivedAt;
    return since === null || since === undefined
      ? null
      : Math.max(0, now() - since);
  }

  function getState() {
    return {
      mode,
      status,
      latest: latest ? { ...latest } : null,
      ageMs: ageMs(),
      networkId,
      horizonUrl,
      error,
      paused,
      started,
    };
  }

  function notifyState() {
    if (stateListeners.size === 0) return;
    const snapshot = getState();
    for (const listener of [...stateListeners]) {
      try {
        listener(snapshot);
      } catch {
        // A broken state listener must not break the clock.
      }
    }
  }

  function setStatus(nextStatus, nextMode = mode) {
    const changed = status !== nextStatus || mode !== nextMode;
    status = nextStatus;
    mode = nextMode;
    if (changed) notifyState();
  }

  function deliver(consumer, ledger, { force = false } = {}) {
    if (!consumers.has(consumer)) return;
    if (consumer.condition) {
      let allowed;
      try {
        allowed = consumer.condition(ledger) === true;
      } catch {
        allowed = false;
      }
      if (!allowed) return;
    }
    if (
      !force &&
      consumer.lastDelivered !== null &&
      ledger.sequence - consumer.lastDelivered < consumer.every
    ) {
      return;
    }
    if (consumer.busy) {
      // Coalesce: keep only the newest due ledger, never stack calls.
      consumer.pending = ledger;
      return;
    }
    consumer.lastDelivered = ledger.sequence;
    let result;
    try {
      result = consumer.cb(ledger);
    } catch {
      return; // Throwing consumers are isolated from the clock and each other.
    }
    if (result && typeof result.then === "function") {
      consumer.busy = true;
      const settle = () => {
        consumer.busy = false;
        const pending = consumer.pending;
        consumer.pending = null;
        if (pending && started && !paused && consumers.has(consumer)) {
          deliver(consumer, pending, { force: pending.catchUp === true });
        }
      };
      result.then(settle, settle);
    }
  }

  function publish(record, { catchUp = false, force = false } = {}) {
    const parsed = parseLedgerRecord(record, networkId);
    if (!parsed) return false;
    if (parsed.networkId !== null && networkId !== null && parsed.networkId !== networkId) {
      return false;
    }
    if (latest && parsed.sequence <= latest.sequence) {
      if (force && parsed.sequence === latest.sequence) {
        const tick = { ...latest, skipped: 0, catchUp: true };
        for (const consumer of [...consumers]) deliver(consumer, tick, { force: true });
        notifyState();
        return true;
      }
      return false;
    }
    const skipped = latest ? Math.max(0, parsed.sequence - latest.sequence - 1) : 0;
    latest = { ...parsed, networkId };
    receivedAt = now();
    error = null;
    const tick = { ...latest, skipped, catchUp };
    for (const consumer of [...consumers]) deliver(consumer, tick, { force });
    notifyState();
    return true;
  }

  function clearPollTimer() {
    if (pollTimer !== null) clearTimeoutFn(pollTimer);
    pollTimer = null;
  }

  function clearRetryTimer() {
    if (retryTimer !== null) clearTimeoutFn(retryTimer);
    retryTimer = null;
  }

  function schedulePoll(gen) {
    clearPollTimer();
    pollTimer = setTimeoutFn(() => {
      pollTimer = null;
      void pollOnce(gen);
    }, pollMs);
  }

  async function pollOnce(gen, { catchUp = false } = {}) {
    if (!started || paused || gen !== generation || mode !== "polling") return;
    if (pollInFlight) {
      schedulePoll(gen);
      return;
    }
    pollInFlight = true;
    try {
      const record = await fetchLatest({ horizonUrl, networkId });
      if (!started || paused || gen !== generation || mode !== "polling") return;
      const published =
        record !== null && record !== undefined ? publish(record, { catchUp }) : false;
      if (!published && catchUp && latest) {
        publish(latest, { catchUp: true, force: true });
      }
      error = null;
      notifyState(); // Age/mode viewers refresh even on an unchanged ledger.
    } catch (pollError) {
      if (!started || paused || gen !== generation || mode !== "polling") return;
      error = pollError instanceof Error ? pollError.message : String(pollError);
      if (catchUp && latest) publish(latest, { catchUp: true, force: true });
      notifyState();
    } finally {
      pollInFlight = false;
      if (started && !paused && gen === generation && mode === "polling") {
        schedulePoll(gen);
      }
    }
  }

  function scheduleStreamRetry(gen) {
    clearRetryTimer();
    if (!streamHandle || typeof streamHandle.retry !== "function") return;
    if (!Number.isFinite(streamRetryMs) || streamRetryMs <= 0) return;
    retryTimer = setTimeoutFn(() => {
      retryTimer = null;
      if (!started || paused || gen !== generation || mode !== "polling") return;
      try {
        streamHandle?.retry();
      } catch {
        // Stay polling; the next retry is scheduled below.
      }
      if (mode === "polling") scheduleStreamRetry(gen);
    }, streamRetryMs);
  }

  function enterPolling(gen, reason, { catchUp = false } = {}) {
    if (gen !== generation || !started || paused) return;
    if (mode === "polling" && status === "polling" && !catchUp) return;
    if (reason) {
      error = reason instanceof Error ? reason.message : String(reason);
    }
    setStatus("polling", "polling");
    notifyState();
    scheduleStreamRetry(gen);
    void pollOnce(gen, { catchUp });
  }

  function handleStreamState(gen, state) {
    if (gen !== generation || !started || paused) return;
    const name =
      typeof state === "string" ? state : (state?.status ?? state?.state ?? state?.mode);
    if (!name) return;
    if (name === "failed" || name === "error") {
      const catchUp = pendingCatchUp;
      pendingCatchUp = false;
      enterPolling(gen, state?.error ?? null, { catchUp });
    } else if (name === "open" || name === "connected") {
      // Stream (re)covered: polling, if any, stops here.
      clearPollTimer();
      clearRetryTimer();
      error = null;
      setStatus("open", "stream");
      notifyState();
    } else if (name === "closed") {
      if (mode === "stream") setStatus("closed", "stream");
    } else {
      // connecting / reconnecting: the manager owns backoff; keep streaming
      // mode until it declares failure.
      if (mode === "stream") setStatus(name, "stream");
    }
  }

  function subscribeStream(gen, { catchUp = false } = {}) {
    if (!streamSubscribe) {
      enterPolling(gen, null, { catchUp });
      return;
    }
    setStatus("connecting", "stream");
    pendingCatchUp = catchUp;
    let handle;
    try {
      handle = streamSubscribe(
        {
          horizonUrl,
          path: "/ledgers",
          query: { order: "asc" },
          cursor: "now",
          networkId,
          essential: true,
        },
        {
          onRecord: (record) => {
            if (gen !== generation || !started || paused) return;
            publish(record);
          },
          onState: (state) => handleStreamState(gen, state),
        }
      );
    } catch (subscribeError) {
      enterPolling(gen, subscribeError, { catchUp });
      return;
    }
    streamHandle = handle ?? null;
    if (mode === "stream") pendingCatchUp = false;
    // A manager may report state synchronously inside subscribe (before the
    // handle exists); reconcile with its getState when available.
    if (gen === generation && started && !paused && mode === "stream") {
      try {
        const current = streamHandle?.getState?.();
        if (current) handleStreamState(gen, current);
      } catch {
        // State reconciliation is best-effort.
      }
    }
    if (mode === "polling") scheduleStreamRetry(gen);
  }

  function unsubscribeStream() {
    const handle = streamHandle;
    streamHandle = null;
    try {
      handle?.unsubscribe?.();
    } catch {
      // Teardown must not throw into visibility/network handlers.
    }
  }

  async function seed(gen, { catchUp = false } = {}) {
    if (!fetchLatestLedger) {
      if (catchUp && latest) publish(latest, { catchUp: true, force: true });
      return;
    }
    try {
      const record = await fetchLatest({ horizonUrl, networkId });
      if (gen !== generation || !started || paused) return;
      if (record !== null && record !== undefined) {
        const published = publish(record, { catchUp });
        if (!published && catchUp && latest) {
          // Nothing newer than we already show: still one catch-up tick.
          publish(latest, { catchUp: true, force: true });
        }
      } else if (catchUp && latest) {
        publish(latest, { catchUp: true, force: true });
      }
      error = null;
      notifyState();
    } catch (seedError) {
      if (gen !== generation || !started || paused) return;
      if (!latest) {
        error = seedError instanceof Error ? seedError.message : String(seedError);
      }
      if (catchUp && latest) publish(latest, { catchUp: true, force: true });
      notifyState();
    }
  }

  function resume(gen, { catchUp = false } = {}) {
    subscribeStream(gen, { catchUp });
    if (mode === "stream") {
      void seed(gen, { catchUp });
    }
    // In polling mode the entry poll delivers the catch-up tick itself.
  }

  function onVisibilityChange() {
    if (!started) return;
    if (isHiddenTarget(visibilityTarget)) {
      if (paused) return;
      paused = true;
      generation += 1; // In-flight fetches/records from before the pause die.
      unsubscribeStream();
      clearPollTimer();
      clearRetryTimer();
      setStatus("paused");
      notifyState();
    } else {
      if (!paused) return;
      paused = false;
      const gen = generation;
      resume(gen, { catchUp: true });
      notifyState();
    }
  }

  function start() {
    if (started) return;
    started = true;
    paused = isHiddenTarget(visibilityTarget);
    visibilityTarget?.addEventListener?.("visibilitychange", onVisibilityChange);
    if (paused) {
      setStatus("paused");
      notifyState();
      return;
    }
    resume(generation);
  }

  function stop() {
    if (!started) return;
    started = false;
    paused = false;
    generation += 1;
    unsubscribeStream();
    clearPollTimer();
    clearRetryTimer();
    for (const consumer of consumers) consumer.pending = null;
    visibilityTarget?.removeEventListener?.("visibilitychange", onVisibilityChange);
    setStatus("stopped");
    notifyState();
  }

  function restart(next = {}) {
    generation += 1;
    const gen = generation;
    if (next.networkId !== undefined) networkId = next.networkId;
    if (next.horizonUrl !== undefined) horizonUrl = next.horizonUrl;
    latest = null;
    receivedAt = null;
    error = null;
    mode = "stream";
    unsubscribeStream();
    clearPollTimer();
    clearRetryTimer();
    for (const consumer of consumers) {
      consumer.lastDelivered = null;
      consumer.pending = null;
    }
    if (!started) {
      setStatus("idle", "stream");
      notifyState();
      return;
    }
    if (paused) {
      setStatus("paused", "stream");
      notifyState();
      return;
    }
    resume(gen);
    notifyState();
  }

  /**
   * Register a consumer. The callback receives
   * `{ sequence, closedAt, baseFee, baseReserve, networkId, skipped,
   * catchUp }` (stroops as strings). With `every: N` it fires on the first
   * ledger, then whenever the sequence has advanced at least N since its
   * last delivery. `condition(ledger)` gates delivery. If the callback
   * returns a pending promise, later ticks coalesce into one delivery of
   * the newest ledger. A throwing/rejecting callback is isolated.
   * When a latest ledger already exists it is delivered immediately
   * (pass `immediate: false` to wait for the next close).
   *
   * @returns {Function} Unsubscribe.
   */
  function subscribe(cb, { every = 1, condition = null, immediate = true } = {}) {
    if (typeof cb !== "function") {
      throw new Error("Ledger clock consumer must be a function.");
    }
    const consumer = {
      cb,
      every: Number.isFinite(every) && every >= 1 ? Math.floor(every) : 1,
      condition: typeof condition === "function" ? condition : null,
      lastDelivered: null,
      busy: false,
      pending: null,
    };
    consumers.add(consumer);
    if (immediate && latest && started && !paused) {
      deliver(consumer, { ...latest, skipped: 0, catchUp: false });
    }
    return () => {
      consumers.delete(consumer);
      consumer.pending = null;
    };
  }

  /** Observe mode/status/error/age changes. Returns an unsubscribe. */
  function subscribeState(cb) {
    if (typeof cb !== "function") {
      throw new Error("Ledger clock state listener must be a function.");
    }
    stateListeners.add(cb);
    return () => stateListeners.delete(cb);
  }

  function getLatest() {
    return latest ? { ...latest } : null;
  }

  return { start, stop, restart, subscribe, subscribeState, getLatest, getState };
}
