import { getActiveNetworkId } from "./network";
import { requireApiBase } from "./config";

/** Read an error message from either the shared object shape or a plain string. */
export function backendErrorMessage(body, fallback) {
  if (typeof body?.error === "string") return body.error;
  if (typeof body?.error?.message === "string") return body.error.message;
  return fallback;
}

/**
 * Build the network query parameter for backend calls.
 * `networkOrOptions` accepts either a network id string or an options object
 * whose `network` property carries the network id.
 */
export function networkParam(networkOrOptions) {
  if (networkOrOptions == null) return null;
  if (typeof networkOrOptions === "object" && !Array.isArray(networkOrOptions)) {
    if ("network" in networkOrOptions && networkOrOptions.network != null) {
      return networkOrOptions.network;
    }
    if ("signal" in networkOrOptions) {
      return getActiveNetworkId();
    }
    return null;
  }
  if (typeof networkOrOptions === "string") return networkOrOptions;
  return null;
}

export async function fetchNetworkInfo() {
  const res = await fetch(`${requireApiBase()}/api/network`);
  if (!res.ok) throw new Error("Backend network endpoint failed");
  const data = await res.json();
  if (data && typeof data === "object") data.arrivedAt = Date.now();
  return data;
}

/** Read the configured registry and the viewer's nickname from the backend. */
export async function fetchRegistryViaApi(contractId, viewerAddress, network) {
  const query = new URLSearchParams({ network });
  const res = await fetch(`${requireApiBase()}/api/registry?${query}`);
  const state = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(backendErrorMessage(state, "Registry fetch failed"));
  if (state.contractId !== contractId) throw new Error("Backend serves another contract");

  let builder = null;
  if (viewerAddress) {
    const builderRes = await fetch(
      `${requireApiBase()}/api/registry/builders/${encodeURIComponent(viewerAddress)}?${query}`
    );
    if (builderRes.status !== 404) {
      const row = await builderRes.json().catch(() => ({}));
      if (!builderRes.ok) throw new Error(backendErrorMessage(row, "Builder fetch failed"));
      builder = row.name;
    }
  }
  return {
    labName: state.labName,
    builderCount: state.builderCount,
    builder,
    paused: state.paused,
    admin: state.admin,
    pendingAdmin: state.pendingAdmin,
    archived: false,
  };
}

export async function fetchHealth() {
  const res = await fetch(`${requireApiBase()}/health`);
  if (!res.ok) throw new Error("Backend health check failed");
  return res.json();
}

/** Open a short lived wallet session and submit an already signed inner envelope. */
export async function requestSponsoredFeeBump(publicKey, innerXdr, network, signChallenge, { submit = true } = {}) {
  const challengeResponse = await fetch(`${requireApiBase()}/api/sponsor/challenge/${encodeURIComponent(publicKey)}`);
  const challenge = await challengeResponse.json().catch(() => ({}));
  if (!challengeResponse.ok) throw new Error(backendErrorMessage(challenge, "Sponsorship is unavailable."));
  const signedChallenge = await signChallenge(challenge.xdr);
  const sessionResponse = await fetch(`${requireApiBase()}/api/sponsor/session`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: challenge.id, xdr: signedChallenge }),
  });
  const session = await sessionResponse.json().catch(() => ({}));
  if (!sessionResponse.ok) throw new Error(backendErrorMessage(session, "Could not open a sponsor session."));
  const response = await fetch(`${requireApiBase()}/api/sponsor/fee-bump`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.token}` },
    body: JSON.stringify({ innerXdr, network, submit }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(backendErrorMessage(data, "Sponsor refused the transaction."));
    error.rule = data.rule;
    throw error;
  }
  return data;
}

/** Read the latest ledger sequence directly from the selected Horizon. */
export async function fetchLatestHorizonLedger(horizonUrl) {
  const base = String(horizonUrl || "").replace(/\/$/, "");
  const res = await fetch(`${base}/ledgers?order=desc&limit=1`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error("Latest Horizon ledger fetch failed");
  const sequence = data?._embedded?.records?.[0]?.sequence;
  return sequence == null ? null : Number(sequence);
}

export async function fetchAccountViaApi(publicKey, network, options = {}) {
  const params = new URLSearchParams();
  if (network != null) params.set("network", network);

  const url = `${requireApiBase()}/api/account/${publicKey}` +
    (params.toString() ? `?${params.toString()}` : "");
  const res = options.signal
    ? await fetch(url, { signal: options.signal })
    : await fetch(url);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(backendErrorMessage(data, "Account fetch failed"));
  if (data && typeof data === "object") data.arrivedAt = Date.now();
  return data;
}

export async function fetchPaymentsViaApi(publicKey, limit = 15, cursor, networkOrOptions = {}, options = {}) {
  const network = networkParam(networkOrOptions);

  const params = new URLSearchParams({ limit: String(limit) });
  if (cursor) params.set("cursor", cursor);
  if (network != null) params.set("network", network);

  const url = `${requireApiBase()}/api/payments/${publicKey}?${params.toString()}`;
  const res = options.signal
    ? await fetch(url, { signal: options.signal })
    : await fetch(url);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(backendErrorMessage(data, "Payments fetch failed"));
  return { records: data.records || [], nextCursor: data.nextCursor ?? null };
}

/** How long the custom network form waits for a Horizon root before refusing. */
export const HORIZON_ROOT_TIMEOUT_MS = 5000;

/**
 * Whether a JSON body looks like a Horizon root (`GET /`).
 *
 * Horizon's root names its own version, the network passphrase it serves and
 * the links to its resources. A body without all three is something else, for
 * example a Soroban RPC endpoint, a web page or another API.
 */
export function looksLikeHorizonRoot(body) {
  return Boolean(
    body &&
      typeof body === "object" &&
      typeof body.horizon_version === "string" &&
      body.horizon_version.trim() &&
      typeof body.network_passphrase === "string" &&
      body.network_passphrase.trim() &&
      body._links &&
      typeof body._links === "object"
  );
}

/**
 * Request a Horizon root and confirm it is one, before a custom network is saved.
 *
 * Only an HTTPS URL is requested. A redirect that lands on plain HTTP, an
 * error status, a body that is not a Horizon root, and no answer within
 * `timeoutMs` are each refused with their own message. Nothing is stored here.
 *
 * @param {string} horizonUrl The HTTPS Horizon URL the form will save.
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<object>} The Horizon root body.
 * @throws {Error} Why the URL was refused.
 */
export async function fetchHorizonRoot(horizonUrl, { timeoutMs = HORIZON_ROOT_TIMEOUT_MS } = {}) {
  let url;
  try {
    url = new URL(String(horizonUrl || "").trim());
  } catch {
    throw new Error("Horizon URL must be a valid HTTPS URL.");
  }
  if (url.protocol !== "https:") throw new Error("Horizon URL must use HTTPS.");

  let res;
  try {
    res = await fetch(url.toString(), {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (error?.name === "TimeoutError" || error?.name === "AbortError") {
      throw new Error(
        `Horizon did not answer within ${timeoutMs / 1000} seconds. Nothing was saved.`,
        { cause: error }
      );
    }
    throw new Error(`Could not reach Horizon at ${url.origin}. Nothing was saved.`, {
      cause: error,
    });
  }

  // fetch follows redirects; the final URL says where the answer came from.
  if (res.url && new URL(res.url).protocol !== "https:") {
    throw new Error("Horizon redirected to a non-HTTPS URL. Nothing was saved.");
  }
  if (!res.ok) {
    throw new Error(`Horizon root answered ${res.status}. Nothing was saved.`);
  }

  const body = await res.json().catch(() => null);
  if (!looksLikeHorizonRoot(body)) {
    throw new Error("That URL did not answer like a Horizon server. Nothing was saved.");
  }
  return body;
}
