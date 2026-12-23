import { computeBackoffDelay } from "./retryWithBackoff";

/**
 * Shared Horizon Server-Sent Events stream manager (issue #770).
 *
 * One manager owns every live Horizon stream in the page. Consumers subscribe
 * by descriptor and the manager multiplexes subscribers of the same descriptor
 * onto a single `EventSource`, tracks the last delivered paging token,
 * reconnects with exponential backoff and jitter resuming from that token,
 * de-duplicates records across reconnects, pauses while the tab is hidden,
 * and tears streams down by account or on network change.
 *
 * Descriptor:
 *   {
 *     key?,            // explicit multiplexing key; overrides the computed key
 *     horizonUrl,      // e.g. "https://horizon-testnet.stellar.org"
 *     path,            // e.g. "/accounts/<id>/payments"
 *     query = {},      // extra query params (a `cursor` entry here is ignored;
 *                      // the descriptor cursor / resume token always wins)
 *     cursor,          // start cursor; undefined -> "now", null -> omit the
 *                      // cursor param entirely (Horizon default), a string ->
 *                      // resume after that paging token
 *     account,         // owning account, for closeAccount()
 *     networkId,       // owning network, for setNetwork()
 *     essential = false,
 *     eventTypes = [], // extra named SSE events to deliver besides "message"
 *   }
 *
 * Multiplexing key: horizonUrl + path + sorted query + account + networkId.
 * The cursor is deliberately NOT part of the key: a later subscriber of the
 * same stream joins the running connection and receives records from the
 * stream's current position, not from its own cursor.
 *
 * States: "connecting", "open" (on the source `open` event or the first
 * record), "reconnecting" (with `attempt` and `retryDelayMs`), "failed"
 * (backoff ceiling reached; `retry()` clears it), "closed", "paused"
 * (tab hidden). State snapshots are
 * `{ status, attempt, lastToken, error, key, cursorReset, retryDelayMs,
 *    account, networkId }`, delivered to `handlers.onState` on every
 * transition (including the initial one, synchronously during `subscribe`)
 * and readable via `handle.getState()` / `manager.getState(...)`.
 *
 * Failure policy:
 * - On any source `error` (including Horizon's normal stream-timeout close,
 *   which surfaces as an error with `readyState` CLOSED, and an explicit
 *   `close` event from non-browser transports) the manager closes the source
 *   itself first, so the browser's automatic EventSource reconnect can never
 *   race the manager's, then reconnects after
 *   `computeBackoffDelay(attempt, baseDelayMs, 2, maxDelayMs)` plus jitter in
 *   `[0, baseDelayMs)` from `random`, capped at `maxDelayMs`. The reconnect
 *   URL resumes from the last delivered paging token.
 * - `maxAttempts` is the number of reconnects attempted after consecutive
 *   failures; the next failure after that reports "failed". A successful
 *   `open` or delivered record resets the consecutive-failure count, so a
 *   healthy stream that Horizon closes on its timeout reconnects forever.
 * - Unreadable JSON takes the same error path.
 * - If an error carries HTTP status 400/404 or a message mentioning the
 *   cursor, the cursor is assumed rejected: it is reset to "now" once and the
 *   stream reconnects immediately, with `cursorReset: true` in the state. A
 *   second such rejection takes the normal backoff path.
 * - A `createEventSource` factory that throws (e.g. no EventSource in this
 *   environment, or a custom Horizon without streaming) is a connection
 *   failure on the same backoff path, not a throw out of `subscribe`.
 *
 * Visibility: when the page hides, live sources are closed and streams report
 * "paused"; when it becomes visible they reconnect from their last token, so
 * records in between are not lost. Subscribing while hidden starts paused.
 *
 * Connection cap: at most `maxConnections` active streams (connecting, open,
 * reconnecting or paused; failed streams hold no connection and do not count).
 * Subscribing beyond the cap first closes the least-recently-used
 * non-essential stream (its subscribers are notified "closed" and removed).
 * If every active stream is essential, an essential subscriber is allowed to
 * exceed the cap, while a non-essential subscriber is refused with a "failed"
 * state whose error message names the connection cap; its handle's `retry()`
 * re-attempts the subscription.
 *
 * Records: parsed JSON is delivered as-is to `handlers.onRecord`. The paging
 * token is `record.paging_token ?? record.id`; records with a token are
 * de-duplicated across reconnects (bounded seen-set), records without one are
 * delivered undeduplicated and do not move the resume token. Handler
 * exceptions are swallowed so one bad subscriber cannot break the others.
 * Subscribers are registered before the source is created, so a burst
 * delivered synchronously while subscribing still reaches them.
 */

const MAX_SEEN_TOKENS = 1000;
const ACTIVE_STATUSES = new Set(["connecting", "open", "reconnecting", "paused"]);

function normalizeHorizonUrl(horizonUrl) {
  return String(horizonUrl ?? "").replace(/\/+$/, "");
}

function normalizePath(path) {
  const text = String(path ?? "");
  return text.startsWith("/") ? text : `/${text}`;
}

function sortedQueryEntries(query) {
  return Object.entries(query ?? {})
    .filter(([name, value]) => name !== "cursor" && value !== undefined && value !== null)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * The multiplexing key for a descriptor: an explicit `descriptor.key` when
 * given, otherwise horizonUrl + path + sorted query + account + networkId
 * (never the cursor).
 */
export function streamDescriptorKey(descriptor = {}) {
  if (typeof descriptor.key === "string" && descriptor.key) return descriptor.key;
  const query = sortedQueryEntries(descriptor.query)
    .map(([name, value]) => `${name}=${String(value)}`)
    .join("&");
  return [
    normalizeHorizonUrl(descriptor.horizonUrl),
    normalizePath(descriptor.path),
    query,
    descriptor.account ?? "",
    descriptor.networkId ?? "",
  ].join("|");
}

function defaultCreateEventSource(url) {
  if (typeof globalThis.EventSource !== "function") {
    throw new Error("This session cannot open an event stream.");
  }
  return new globalThis.EventSource(url);
}

function errorFromEvent(event, fallbackMessage) {
  if (event instanceof Error) return event;
  if (event?.error instanceof Error) return event.error;
  const message =
    (typeof event?.message === "string" && event.message) ||
    (typeof event?.error?.message === "string" && event.error.message) ||
    fallbackMessage;
  return new Error(message);
}

function isCursorRejection(event, error) {
  const status = event?.status ?? event?.error?.status ?? event?.target?.status;
  if (status === 400 || status === 404) return true;
  return /cursor/i.test(error?.message ?? "");
}

export function createStreamManager(options = {}) {
  const {
    createEventSource = defaultCreateEventSource,
    maxConnections = 6,
    baseDelayMs = 500,
    maxDelayMs = 30000,
    maxAttempts = 8,
    random = Math.random,
    setTimeoutFn = (fn, ms) => setTimeout(fn, ms),
    clearTimeoutFn = (id) => clearTimeout(id),
  } = options;
  // `visibilityTarget: null` disables visibility handling; undefined means
  // "use the document when there is one".
  const visibilityTarget =
    options.visibilityTarget !== undefined
      ? options.visibilityTarget
      : typeof globalThis.document !== "undefined"
        ? globalThis.document
        : null;

  if (!Number.isInteger(maxConnections) || maxConnections < 0) {
    throw new RangeError("maxConnections must be an integer >= 0");
  }
  if (!Number.isInteger(maxAttempts) || maxAttempts < 0) {
    throw new RangeError("maxAttempts must be an integer >= 0");
  }

  const entries = new Map(); // key -> entry
  let usageCounter = 0;
  let listeningForVisibility = false;

  const isHidden = () => Boolean(visibilityTarget?.hidden);

  function snapshot(entry) {
    return {
      status: entry.status,
      attempt: entry.attempt,
      lastToken: entry.lastToken,
      error: entry.error,
      key: entry.key,
      cursorReset: entry.cursorReset,
      retryDelayMs: entry.status === "reconnecting" ? entry.retryDelayMs : null,
      account: entry.descriptor.account ?? null,
      networkId: entry.descriptor.networkId ?? null,
    };
  }

  function notify(entry) {
    const state = snapshot(entry);
    for (const subscriber of [...entry.subscribers]) {
      try {
        subscriber.handlers.onState?.(state);
      } catch {
        // One bad subscriber must not break the stream for the others.
      }
    }
  }

  function touch(entry) {
    entry.lastUsed = ++usageCounter;
  }

  function cursorParam(entry) {
    if (entry.lastToken !== null) return entry.lastToken;
    if (entry.resumeCursor === null) return null;
    if (entry.resumeCursor === undefined || String(entry.resumeCursor).trim() === "") {
      return "now";
    }
    return String(entry.resumeCursor).trim();
  }

  function streamUrl(entry) {
    const params = new URLSearchParams();
    for (const [name, value] of sortedQueryEntries(entry.descriptor.query)) {
      params.set(name, String(value));
    }
    const cursor = cursorParam(entry);
    if (cursor !== null) params.set("cursor", cursor);
    const base = `${normalizeHorizonUrl(entry.descriptor.horizonUrl)}${normalizePath(entry.descriptor.path)}`;
    const query = params.toString();
    return query ? `${base}?${query}` : base;
  }

  function closeSource(entry) {
    const source = entry.source;
    // Detach first: any event the source emits while closing is stale.
    entry.source = null;
    entry.generation += 1;
    if (source && typeof source.close === "function") {
      try {
        source.close();
      } catch {
        // Closing is best-effort; the generation guard already isolates us.
      }
    }
  }

  function clearTimer(entry) {
    if (entry.timer !== null) {
      clearTimeoutFn(entry.timer);
      entry.timer = null;
    }
  }

  function syncVisibilityListener() {
    if (!visibilityTarget || typeof visibilityTarget.addEventListener !== "function") return;
    if (entries.size > 0 && !listeningForVisibility) {
      visibilityTarget.addEventListener("visibilitychange", onVisibilityChange);
      listeningForVisibility = true;
    } else if (entries.size === 0 && listeningForVisibility) {
      visibilityTarget.removeEventListener?.("visibilitychange", onVisibilityChange);
      listeningForVisibility = false;
    }
  }

  function closeEntry(entry, { notifySubscribers = true } = {}) {
    clearTimer(entry);
    closeSource(entry);
    entry.status = "closed";
    entry.removed = true;
    if (entries.get(entry.key) === entry) entries.delete(entry.key);
    if (notifySubscribers) notify(entry);
    entry.subscribers.clear();
    syncVisibilityListener();
  }

  function markOpen(entry) {
    touch(entry);
    if (entry.status !== "open" || entry.attempt !== 0 || entry.error !== null) {
      entry.status = "open";
      entry.attempt = 0;
      entry.error = null;
      notify(entry);
    }
  }

  function handleRecord(entry, event) {
    let record;
    if (event?.data !== null && typeof event?.data === "object") {
      record = event.data;
    } else {
      try {
        record = JSON.parse(event?.data);
      } catch {
        handleFailure(entry, new Error("The stream sent an unreadable record."), event);
        return;
      }
    }

    const rawToken =
      record && typeof record === "object" ? record.paging_token ?? record.id : null;
    if (rawToken !== undefined && rawToken !== null) {
      const token = String(rawToken);
      if (entry.seen.has(token)) return;
      entry.seen.add(token);
      while (entry.seen.size > MAX_SEEN_TOKENS) {
        entry.seen.delete(entry.seen.values().next().value);
      }
      entry.lastToken = token;
    }

    markOpen(entry);
    for (const subscriber of [...entry.subscribers]) {
      try {
        subscriber.handlers.onRecord?.(record);
      } catch {
        // See notify(): subscriber errors are isolated.
      }
    }
  }

  function handleFailure(entry, error, event) {
    if (entry.removed) return;
    clearTimer(entry);
    // Close our side first so the browser's automatic reconnect cannot race.
    closeSource(entry);
    entry.error = error;

    if (
      !entry.cursorResetDone &&
      cursorParam(entry) !== null &&
      cursorParam(entry) !== "now" &&
      isCursorRejection(event, error)
    ) {
      entry.cursorResetDone = true;
      entry.cursorReset = true;
      entry.lastToken = null;
      entry.resumeCursor = "now";
      connect(entry);
      return;
    }

    entry.attempt += 1;
    if (entry.attempt > maxAttempts) {
      entry.status = "failed";
      notify(entry);
      return;
    }
    const jitter = Math.floor(Math.min(Math.max(random(), 0), 0.999999) * baseDelayMs);
    entry.retryDelayMs = Math.min(
      maxDelayMs,
      computeBackoffDelay(entry.attempt, baseDelayMs, 2, maxDelayMs) + jitter
    );
    entry.status = "reconnecting";
    notify(entry);
    if (entry.removed) return; // last subscriber left inside onState
    entry.timer = setTimeoutFn(() => {
      entry.timer = null;
      if (!entry.removed && entry.status === "reconnecting") connect(entry);
    }, entry.retryDelayMs);
  }

  function attach(entry, source, generation, type, handler) {
    source.addEventListener(type, (event) => {
      // Generation guard: events from a previous connection or network are
      // never delivered, however late they arrive.
      if (entry.removed || entry.source !== source || entry.generation !== generation) return;
      handler(event);
    });
  }

  function attachNamedEvent(entry, source, generation, type) {
    attach(entry, source, generation, type, (event) => handleRecord(entry, event));
  }

  function connect(entry) {
    clearTimer(entry);
    if (isHidden()) {
      entry.status = "paused";
      notify(entry);
      return;
    }
    entry.status = "connecting";
    notify(entry);
    if (entry.removed) return; // last subscriber left inside onState

    let source;
    try {
      source = createEventSource(streamUrl(entry));
      if (!source || typeof source.addEventListener !== "function") {
        throw new Error("The stream transport is not usable.");
      }
    } catch (error) {
      handleFailure(entry, errorFromEvent(error, "The stream failed to open."), error);
      return;
    }

    entry.source = source;
    const generation = entry.generation;
    attach(entry, source, generation, "message", (event) => handleRecord(entry, event));
    for (const type of entry.eventTypes) attachNamedEvent(entry, source, generation, type);
    attach(entry, source, generation, "open", () => markOpen(entry));
    attach(entry, source, generation, "error", (event) => {
      const fallback =
        event?.target?.readyState === 2 || source.readyState === 2
          ? "The stream closed (readyState CLOSED)."
          : "The stream failed.";
      handleFailure(entry, errorFromEvent(event, fallback), event);
    });
    // Non-browser transports may emit an explicit close (Horizon's normal
    // stream timeout); it takes the same reconnect path as an error.
    attach(entry, source, generation, "close", (event) => {
      handleFailure(entry, errorFromEvent(event, "The stream closed."), event);
    });
  }

  function onVisibilityChange() {
    if (isHidden()) {
      for (const entry of [...entries.values()]) {
        if (!ACTIVE_STATUSES.has(entry.status) || entry.status === "paused") continue;
        clearTimer(entry);
        closeSource(entry);
        entry.status = "paused";
        notify(entry);
      }
    } else {
      for (const entry of [...entries.values()]) {
        if (entry.status !== "paused") continue;
        entry.attempt = 0;
        entry.error = null;
        connect(entry);
      }
    }
  }

  function activeEntries() {
    return [...entries.values()].filter((entry) => ACTIVE_STATUSES.has(entry.status));
  }

  function makeHandle(binding, descriptor, handlers) {
    return {
      get key() {
        return binding.entry ? binding.entry.key : streamDescriptorKey(descriptor);
      },
      unsubscribe() {
        if (binding.unsubscribed) return false;
        binding.unsubscribed = true;
        const entry = binding.entry;
        if (!entry) return true; // cancelling a cap-refused subscription
        if (!binding.subscriber || !entry.subscribers.has(binding.subscriber)) return false;
        entry.subscribers.delete(binding.subscriber);
        binding.subscriber = null;
        if (entry.subscribers.size === 0) closeEntry(entry, { notifySubscribers: false });
        return true;
      },
      retry() {
        if (binding.unsubscribed) return false;
        if (binding.entry) return retryEntry(binding.entry);
        // A cap-refused subscription: try to subscribe again now, rebinding
        // this same handle if a slot has freed up.
        subscribe(descriptor, handlers, binding);
        return Boolean(binding.entry);
      },
      getState() {
        if (binding.entry) {
          const state = snapshot(binding.entry);
          return binding.unsubscribed ? { ...state, status: "closed" } : state;
        }
        return {
          status: "failed",
          attempt: 0,
          lastToken: null,
          error: binding.refusedError,
          key: streamDescriptorKey(descriptor),
          cursorReset: false,
          retryDelayMs: null,
          account: descriptor.account ?? null,
          networkId: descriptor.networkId ?? null,
        };
      },
    };
  }

  function subscribe(descriptor, handlers = {}, reuseBinding = null) {
    if (
      !descriptor ||
      typeof descriptor.horizonUrl !== "string" ||
      !descriptor.horizonUrl.trim() ||
      typeof descriptor.path !== "string" ||
      !descriptor.path.trim()
    ) {
      throw new TypeError("A stream descriptor needs a horizonUrl and a path.");
    }
    const key = streamDescriptorKey(descriptor);
    const binding = reuseBinding ?? {
      entry: null,
      subscriber: null,
      refusedError: null,
      unsubscribed: false,
      handle: null,
    };
    binding.refusedError = null;
    const handle = binding.handle ?? makeHandle(binding, descriptor, handlers);
    binding.handle = handle;

    const existing = entries.get(key);
    if (existing && !existing.removed) {
      const subscriber = { handlers, binding };
      binding.entry = existing;
      binding.subscriber = subscriber;
      existing.subscribers.add(subscriber);
      if (descriptor.essential) existing.descriptor.essential = true;
      for (const type of descriptor.eventTypes ?? []) {
        if (["message", "open", "error", "close"].includes(type)) continue;
        if (!existing.eventTypes.has(type)) {
          existing.eventTypes.add(type);
          if (existing.source) {
            attachNamedEvent(existing, existing.source, existing.generation, type);
          }
        }
      }
      touch(existing);
      try {
        handlers.onState?.(snapshot(existing));
      } catch {
        // Isolated, as in notify().
      }
      return handle;
    }

    // Connection cap: evict the LRU non-essential stream first.
    if (activeEntries().length >= maxConnections) {
      const evictable = activeEntries()
        .filter((entry) => !entry.descriptor.essential)
        .sort((a, b) => a.lastUsed - b.lastUsed)[0];
      if (evictable) {
        closeEntry(evictable);
      } else if (!descriptor.essential) {
        binding.refusedError = new Error(
          `Stream refused: connection cap of ${maxConnections} reached and every active stream is essential.`
        );
        try {
          handlers.onState?.(handle.getState());
        } catch {
          // Isolated, as in notify().
        }
        return handle;
      }
      // An essential subscriber may exceed the cap.
    }

    const entry = {
      key,
      explicitKey: typeof descriptor.key === "string" && Boolean(descriptor.key),
      descriptor: {
        horizonUrl: normalizeHorizonUrl(descriptor.horizonUrl),
        path: normalizePath(descriptor.path),
        query: { ...(descriptor.query ?? {}) },
        cursor: descriptor.cursor,
        account: descriptor.account,
        networkId: descriptor.networkId,
        essential: Boolean(descriptor.essential),
      },
      initialCursor: descriptor.cursor,
      resumeCursor: descriptor.cursor,
      eventTypes: new Set(
        (descriptor.eventTypes ?? []).filter(
          (type) => !["message", "open", "error", "close"].includes(type)
        )
      ),
      subscribers: new Set(),
      source: null,
      status: "connecting",
      attempt: 0,
      lastToken: null,
      error: null,
      cursorReset: false,
      cursorResetDone: false,
      retryDelayMs: null,
      seen: new Set(),
      timer: null,
      generation: 0,
      lastUsed: 0,
      removed: false,
    };
    const subscriber = { handlers, binding };
    binding.entry = entry;
    binding.subscriber = subscriber;
    // Registered before the source exists, so a synchronous burst during
    // subscribe is delivered rather than lost.
    entry.subscribers.add(subscriber);
    entries.set(key, entry);
    touch(entry);
    syncVisibilityListener();
    connect(entry);
    return handle;
  }

  function retryEntry(entry) {
    if (entry.removed) return false;
    if (entry.status === "open" || entry.status === "connecting") return false;
    clearTimer(entry);
    entry.attempt = 0;
    entry.error = null;
    connect(entry); // reports "paused" instead while the tab is hidden
    return true;
  }

  function findEntry(descriptorOrKey) {
    if (typeof descriptorOrKey === "string") return entries.get(descriptorOrKey) ?? null;
    if (descriptorOrKey && typeof descriptorOrKey === "object") {
      return entries.get(streamDescriptorKey(descriptorOrKey)) ?? null;
    }
    return null;
  }

  return {
    subscribe,

    /** Manually retry a failed/reconnecting stream. Returns false if unknown or already live. */
    retry(descriptorOrKey) {
      const entry = findEntry(descriptorOrKey);
      return entry ? retryEntry(entry) : false;
    },

    /** Close every stream for an account, notifying subscribers. Returns the count. */
    closeAccount(account) {
      const mine = [...entries.values()].filter(
        (entry) => entry.descriptor.account === account
      );
      for (const entry of mine) closeEntry(entry);
      return mine.length;
    },

    /**
     * Move every stream that is not already on `networkId`/`horizonUrl` to
     * that network: old sources close, resume state resets to the descriptor
     * cursor (or "now"), de-duplication resets, and a generation guard drops
     * any late record from the previous network. Streams already on the
     * network are untouched. Computed keys change with the horizon, so
     * `handle.key` moves with the stream and `getState` by the old descriptor
     * no longer matches. Returns how many streams were reopened/merged.
     */
    setNetwork(networkId, horizonUrl) {
      const normalized = normalizeHorizonUrl(horizonUrl);
      let reopened = 0;
      for (const entry of [...entries.values()]) {
        if (entry.removed) continue;
        if (
          entry.descriptor.networkId === networkId &&
          normalizeHorizonUrl(entry.descriptor.horizonUrl) === normalized
        ) {
          continue;
        }
        reopened += 1;
        clearTimer(entry);
        closeSource(entry);
        entry.descriptor = { ...entry.descriptor, networkId, horizonUrl: normalized };
        entry.lastToken = null;
        entry.seen.clear();
        entry.resumeCursor = entry.initialCursor;
        entry.cursorReset = false;
        entry.cursorResetDone = false;
        entry.attempt = 0;
        entry.error = null;

        const newKey = entry.explicitKey ? entry.key : streamDescriptorKey(entry.descriptor);
        if (newKey !== entry.key) {
          if (entries.get(entry.key) === entry) entries.delete(entry.key);
          const collision = entries.get(newKey);
          if (collision && collision !== entry && !collision.removed) {
            // The same stream already runs on the new network: merge into it.
            if (entry.descriptor.essential) collision.descriptor.essential = true;
            for (const type of entry.eventTypes) {
              if (!collision.eventTypes.has(type)) {
                collision.eventTypes.add(type);
                if (collision.source) {
                  attachNamedEvent(collision, collision.source, collision.generation, type);
                }
              }
            }
            entry.status = "closed";
            entry.removed = true;
            for (const subscriber of entry.subscribers) {
              subscriber.binding.entry = collision;
              collision.subscribers.add(subscriber);
              try {
                subscriber.handlers.onState?.(snapshot(collision));
              } catch {
                // Isolated, as in notify().
              }
            }
            entry.subscribers.clear();
            touch(collision);
            continue;
          }
          entry.key = newKey;
          entries.set(newKey, entry);
        }
        connect(entry);
      }
      syncVisibilityListener();
      return reopened;
    },

    /** Close every stream, notifying subscribers. The manager stays usable. */
    closeAll() {
      const all = [...entries.values()];
      for (const entry of all) closeEntry(entry);
      return all.length;
    },

    /** State snapshot for a descriptor or key, or null when no such stream. */
    getState(descriptorOrKey) {
      const entry = findEntry(descriptorOrKey);
      return entry ? snapshot(entry) : null;
    },

    /** Number of live EventSource connections right now. */
    size() {
      return [...entries.values()].filter((entry) => entry.source !== null).length;
    },
  };
}
