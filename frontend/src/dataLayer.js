/**
 * Issue #785: a small client data layer.
 *
 * Resources are keyed by (network, account, resource, params). Identical
 * concurrent requests share one in-flight call, results are cached with a
 * per-use freshness window and can be revalidated in the background. Every
 * request carries an AbortSignal; a scope change cancels and discards stale
 * results. Submits invalidate through a declarative map.
 */

/** Resource names each submitted operation kind affects. */
export const INVALIDATION_MAP = Object.freeze({
  payment: Object.freeze(["balances", "history", "details", "offers"]),
  "create-account": Object.freeze(["balances", "history", "details"]),
  "change-trust": Object.freeze(["balances", "reserves", "details"]),
  "account-options": Object.freeze(["details", "balances", "signers"]),
  "account-merge": Object.freeze(["balances", "details", "history"]),
  offer: Object.freeze(["offers", "balances", "orderBook", "history"]),
  "cancel-offer": Object.freeze(["offers", "balances", "orderBook"]),
  "create-claimable-balance": Object.freeze(["claimableBalances", "balances", "history"]),
  claim: Object.freeze(["claimableBalances", "balances", "history"]),
  clawback: Object.freeze(["balances", "claimableBalances", "history"]),
  sponsorship: Object.freeze(["balances", "reserves", "details", "history"]),
  "manage-data": Object.freeze(["details"]),
  "asset-contract": Object.freeze([
    "sacBalance",
    "sacAllowance",
    "sacMetadata",
    "sacAdmin",
    "sacEvents",
    "balances",
    "history",
  ]),
  "liquidity-pool": Object.freeze(["balances", "liquidityPools", "history"]),
  multisig: Object.freeze(["details", "history", "balances"]),
});

/** Resource names touched by a list of operation kinds (multi-op aware). */
export function resourcesForOperations(kinds) {
  const list = Array.isArray(kinds) ? kinds : [kinds];
  const names = new Set();
  for (const kind of list) {
    const affected = INVALIDATION_MAP[kind];
    if (!affected) throw new Error(`Unknown operation kind: ${kind}`);
    for (const name of affected) names.add(name);
  }
  return [...names];
}

/** Serialize a resource key into a stable string. */
export function resourceKey({ network = "TESTNET", account = "", resource, params = {} } = {}) {
  if (!resource) throw new Error("A resource name is required.");
  const ordered = Object.keys(params)
    .sort()
    .map((key) => [key, params[key]]);
  return JSON.stringify([network, account || "", resource, ordered]);
}

const IDLE_STATE = Object.freeze({
  status: "idle",
  data: undefined,
  error: null,
  rateLimited: false,
  rateLimitMessage: null,
  fetchedAt: null,
});

/**
 * Create one data layer instance.
 *
 * @param {object} [options]
 * @param {number} [options.maxEntries] Bounded cache size.
 * @param {number} [options.defaultFreshnessMs] Freshness window when a caller
 *   does not give one.
 * @param {() => number} [options.now] Clock, injectable for fake timers.
 */
export function createDataLayer({
  maxEntries = 100,
  defaultFreshnessMs = 5000,
  now = () => Date.now(),
} = {}) {
  const entries = new Map();
  const scopeGenerations = new Map();
  const listeners = new Set();

  function notify() {
    for (const listener of listeners) listener();
  }

  function scopeKey(scope) {
    return `${scope?.network ?? "*"}|${scope?.account ?? "*"}`;
  }

  function currentGeneration(scope) {
    return scopeGenerations.get(scopeKey(scope)) ?? 0;
  }

  function isStaleScope(scope, generation) {
    return currentGeneration(scope) !== generation;
  }

  function bumbScope(scope) {
    const key = scopeKey(scope);
    scopeGenerations.set(key, (scopeGenerations.get(key) ?? 0) + 1);
  }

  function touch(key) {
    const entry = entries.get(key);
    if (!entry) return;
    entries.delete(key);
    entries.set(key, entry);
  }

  function evictOverflow() {
    if (entries.size <= maxEntries) return;
    for (const [key, entry] of entries) {
      if (entries.size <= maxEntries) break;
      if (entry.status === "loading") continue;
      entries.delete(key);
    }
  }

  function setEntry(key, entry) {
    entries.set(key, entry);
    touch(key);
    evictOverflow();
    notify();
  }

  function snapshot(descriptor) {
    const key = typeof descriptor === "string" ? descriptor : resourceKey(descriptor);
    const entry = entries.get(key);
    if (!entry) return { ...IDLE_STATE, key, age: null };
    return {
      ...entry,
      age: entry.fetchedAt == null ? null : Math.max(0, now() - entry.fetchedAt),
    };
  }

  function ageOf(descriptor) {
    const entry = snapshot(descriptor);
    return entry.fetchedAt == null ? null : Math.max(0, now() - entry.fetchedAt);
  }

  function isFresh(entry, freshnessMs) {
    if (!entry || entry.status !== "success") return false;
    if (entry.fetchedAt == null) return false;
    return now() - entry.fetchedAt <= freshnessMs;
  }

  /**
   * Fetch one resource.
   *
   * @param {object|string} descriptor Resource descriptor (network, account,
   *   resource, params). A string key is also accepted.
   * @param {(context: {signal: AbortSignal, key: string, descriptor: object}) => Promise<unknown>} fetcher
   * @param {{ freshnessMs?: number, force?: boolean, revalidate?: boolean, scope?: object,
   *   ledger?: () => Promise<number> }} [options]
   */
  async function fetchResource(descriptor, fetcher, options = {}) {
    const descriptorObject =
      typeof descriptor === "string" ? { resource: descriptor, params: {} } : descriptor;
    const key = resourceKey(descriptorObject);
    const scope = options.scope ?? {
      network: descriptorObject.network,
      account: descriptorObject.account,
    };
    const freshnessMs = options.freshnessMs ?? defaultFreshnessMs;
    const existing = entries.get(key);

    if (!options.force && existing && isFresh(existing, freshnessMs) && !existing.revalidating) {
      return existing.data;
    }
    if (existing?.inFlight) {
      return existing.inFlight;
    }

    const generation = currentGeneration(scope);
    const controller = new AbortController();
    const previous = existing ?? { key, ...IDLE_STATE };

    setEntry(key, {
      ...previous,
      key,
      status: previous.status === "success" ? "success" : "loading",
      loading: true,
      revalidating: previous.status === "success",
      error: previous.error ?? null,
      rateLimited: false,
      inFlight: null,
      controller,
      scope,
      generation,
    });

    const run = (async () => {
      try {
        const data = await fetcher({
          signal: controller.signal,
          key,
          descriptor: descriptorObject,
        });
        if (isStaleScope(scope, generation)) {
          const error = new Error("A stale read was discarded.");
          error.name = "AbortError";
          throw error;
        }
        if (controller.signal.aborted) {
          const error = new Error("Aborted");
          error.name = "AbortError";
          throw error;
        }
        const current = entries.get(key);
        const fetchedAtLedger = options.ledger ? await options.ledger().catch(() => null) : null;
        setEntry(key, {
          ...current,
          key,
          status: "success",
          data,
          error: null,
          fetchedAt: now(),
          fetchedAtLedger,
          loading: false,
          revalidating: false,
          rateLimited: false,
          inFlight: null,
          controller: null,
        });
        return data;
      } catch (error) {
        if (error?.name === "AbortError" || isStaleScope(scope, generation)) {
          const current = entries.get(key);
          if (current?.inFlight && isStaleScope(scope, generation)) {
            // Stale scope results are discarded, never shown.
            entries.delete(key);
            notify();
          }
          throw error;
        }
        const current = entries.get(key) ?? { key };
        const rateLimited =
          error?.status === 429 ||
          error?.response?.status === 429 ||
          /slow down|too many requests/i.test(String(error?.message ?? ""));
        setEntry(key, {
          ...current,
          key,
          status: "error",
          error,
          // Keep showing previously successful data with an error flag.
          data: current.status === "success" || current.data !== undefined ? current.data : undefined,
          loading: false,
          revalidating: false,
          rateLimited,
          rateLimitMessage: rateLimited
            ? "The network asked the lab to slow down. This resource will refresh later."
            : null,
          fetchedAt: current.fetchedAt ?? null,
          fetchedAtLedger: current.fetchedAtLedger ?? null,
          inFlight: null,
          controller: null,
        });
        throw error;
      }
    })();

    const current = entries.get(key);
    if (current) entries.set(key, { ...current, inFlight: run });
    try {
      return await run;
    } finally {
      const after = entries.get(key);
      if (after?.inFlight === run) entries.set(key, { ...after, inFlight: null });
    }
  }

  /** Request a refresh even while a background revalidation is in flight. */
  function refresh(descriptor, fetcher, options = {}) {
    return fetchResource(descriptor, fetcher, { ...options, force: true });
  }

  /** Background revalidation when cached data is past its freshness window. */
  async function revalidate(descriptor, fetcher, options = {}) {
    const key = typeof descriptor === "string" ? descriptor : resourceKey(descriptor);
    const entry = entries.get(key);
    if (entry?.inFlight) return entry.inFlight;
    const freshnessMs = options.freshnessMs ?? defaultFreshnessMs;
    if (entry && isFresh(entry, freshnessMs)) return entry.data;
    return fetchResource(descriptor, fetcher, { ...options, force: true });
  }

  /** Cancel in-flight requests and discard results for one scope. */
  function cancelScope(scope) {
    bumbScope(scope);
    const generation = currentGeneration(scope);
    void generation;
    for (const [key, entry] of entries) {
      if (!entry.scope) continue;
      if (scopeKey(entry.scope) !== scopeKey(scope)) continue;
      entry.controller?.abort();
      entries.delete(key);
    }
    notify();
  }

  /** Cancel every in-flight request and reset scope generations. */
  function cancelAll() {
    for (const entry of entries.values()) entry.controller?.abort();
    entries.clear();
    scopeGenerations.clear();
    notify();
  }

  /** Resolve once a transaction's ledger is known (submit-then-invalidate). */
  async function waitForLedger(waiter) {
    if (typeof waiter !== "function") return null;
    return waiter();
  }

  /** Mark resources stale (or drop them) for a scope. */
  function invalidate(names, { network, account } = {}) {
    const targets = Array.isArray(names) ? names : [names];
    for (const [key, entry] of entries) {
      const parsed = JSON.parse(key);
      const [entryNetwork, entryAccount, resource] = parsed;
      if (network !== undefined && entryNetwork !== network) continue;
      if (account !== undefined && entryAccount !== account) continue;
      if (!targets.includes(resource)) continue;
      entries.set(key, {
        ...entry,
        fetchedAt: 0,
        stale: true,
      });
    }
    notify();
  }

  /** Invalidate after a submit, waiting for the ledger first. */
  async function invalidateAfterSubmit(kinds, { waiter, network, account, refetch } = {}) {
    const names = resourcesForOperations(kinds);
    if (waiter) await waitForLedger(waiter);
    invalidate(names, { network, account });
    if (typeof refetch === "function") await refetch(names);
    return names;
  }

  /**
   * One account load feeds both the details and balances resources.
   * `loadAccount` is called once per concurrent pair of requests.
   */
  async function loadAccountBundle({ network, account }, loadAccount, options = {}) {
    const detailsDescriptor = { network, account, resource: "details" };
    const balancesDescriptor = { network, account, resource: "balances" };
    const scope = { network, account };
    const freshnessMs = options.freshnessMs ?? defaultFreshnessMs;
    const detailsKey = resourceKey(detailsDescriptor);
    const balancesKey = resourceKey(balancesDescriptor);
    const canUseDetails = isFresh(entries.get(detailsKey), freshnessMs) &&
      isFresh(entries.get(balancesKey), freshnessMs);
    if (canUseDetails && !options.force) {
      return {
        details: entries.get(detailsKey).data,
        balances: entries.get(balancesKey).data,
      };
    }
    const bundle = await fetchResource(
      detailsDescriptor,
      async ({ signal }) => {
        const accountRecord = await loadAccount({ signal, network, account });
        // Feed both resources from this single read.
        const balances = accountRecord?.balances ?? [];
        const currentBalances = entries.get(balancesKey) ?? { key: balancesKey };
        entries.set(balancesKey, {
          ...currentBalances,
          key: balancesKey,
          status: "success",
          data: balances,
          error: null,
          fetchedAt: now(),
          fetchedAtLedger: null,
          loading: false,
          revalidating: false,
          inFlight: null,
          controller: null,
          scope,
        });
        return accountRecord;
      },
      options
    );
    return { details: bundle, balances: entries.get(balancesKey)?.data ?? [] };
  }

  function clear() {
    cancelAll();
  }

  return {
    fetch: fetchResource,
    refresh,
    revalidate,
    snapshot,
    ageOf,
    cancelScope,
    cancelAll,
    invalidate,
    invalidateAfterSubmit,
    loadAccountBundle,
    clear,
    size: () => entries.size,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** A shared layer for the Lab UI. */
export const dataLayer = createDataLayer();
