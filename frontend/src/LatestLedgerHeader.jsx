import { useEffect, useRef, useState } from "react";
import { NETWORKS } from "./network";
import { getLatestLedger } from "./stellar";
import { createLedgerClock } from "./ledgerClock";

const STROOPS_PER_XLM = 10_000_000n;

function formatStroops(value) {
  const stroops = BigInt(value);
  const whole = stroops / STROOPS_PER_XLM;
  const fraction = String(stroops % STROOPS_PER_XLM).padStart(7, "0");
  return `${whole}.${fraction} XLM · ${stroops.toLocaleString()} stroops`;
}

function formatUtc(value) {
  return `${new Date(value).toISOString().replace("T", " ").replace("Z", " UTC")}`;
}

function formatAge(ageMs) {
  if (ageMs === null || ageMs === undefined || !Number.isFinite(ageMs)) return "—";
  const seconds = Math.max(0, Math.round(ageMs / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

function snapshotOf(clock) {
  const state = typeof clock?.getState === "function" ? clock.getState() : null;
  const latest =
    state?.latest ??
    (typeof clock?.getLatest === "function" ? clock.getLatest() : null);
  return { state, latest };
}

/**
 * The Lab's single view of the latest ledger (#772).
 *
 * Driven by the shared ledger clock passed as `clock` (App owns its
 * lifecycle and network restarts). This component keeps no timer of its own:
 * it renders the clock's latest ledger, the age of that view, and whether
 * the clock is streaming or polling. When no clock is supplied (standalone
 * use/tests) it creates a private polling clock over `getLatestLedger`, so
 * the fallback path is the same clock code rather than a private interval.
 */
export default function LatestLedgerHeader({ networkId, clock: clockProp, ledgerClock }) {
  const sharedClock = clockProp ?? ledgerClock ?? null;
  const ownClockRef = useRef(null);
  if (!sharedClock && ownClockRef.current === null) {
    ownClockRef.current = createLedgerClock({
      networkId,
      horizonUrl: NETWORKS[networkId]?.horizonUrl ?? null,
      fetchLatestLedger: ({ networkId: forNetwork }) =>
        getLatestLedger(forNetwork ?? networkId),
    });
  }
  const clock = sharedClock ?? ownClockRef.current;
  const [snapshot, setSnapshot] = useState(() => snapshotOf(clock));
  const network = NETWORKS[networkId];

  useEffect(() => {
    const own = !sharedClock;
    if (own) {
      clock.restart({
        networkId,
        horizonUrl: NETWORKS[networkId]?.horizonUrl ?? null,
      });
    }
    const refresh = () => setSnapshot(snapshotOf(clock));
    refresh();
    const unsubscribe =
      typeof clock.subscribe === "function" ? clock.subscribe(refresh) : null;
    const unsubscribeState =
      typeof clock.subscribeState === "function"
        ? clock.subscribeState(refresh)
        : null;
    if (own) clock.start();
    refresh();
    return () => {
      unsubscribe?.();
      unsubscribeState?.();
      if (own) clock.stop();
    };
  }, [clock, networkId, sharedClock]);

  const { state } = snapshot;
  // Never show a ledger from a previous network while the clock restarts.
  const ledger =
    snapshot.latest && (!snapshot.latest.networkId || snapshot.latest.networkId === networkId)
      ? snapshot.latest
      : null;
  const baseFee = ledger?.baseFee ?? ledger?.baseFeeInStroops;
  const baseReserve = ledger?.baseReserve ?? ledger?.baseReserveInStroops;
  const failed = Boolean(state?.error) || state?.status === "failed";
  const mode = state?.mode ?? "stream";
  const ageMs =
    state?.ageMs ??
    (ledger?.closedAt ? Math.max(0, Date.now() - Date.parse(ledger.closedAt)) : null);

  return (
    <section
      className="ledger-status"
      aria-label={`Latest ledger on ${network?.label ?? networkId}`}
    >
      <div className="ledger-status__heading">
        <span className="eyebrow">Latest ledger · {network?.label ?? networkId}</span>
        <strong>{ledger ? `#${ledger.sequence}` : "—"}</strong>
      </div>
      <dl className="ledger-status__values">
        <div>
          <dt>Closed (UTC)</dt>
          <dd>{ledger?.closedAt ? formatUtc(ledger.closedAt) : "—"}</dd>
        </div>
        <div>
          <dt>Base fee</dt>
          <dd>{baseFee != null ? formatStroops(baseFee) : "—"}</dd>
        </div>
        <div>
          <dt>Base reserve</dt>
          <dd>{baseReserve != null ? formatStroops(baseReserve) : "—"}</dd>
        </div>
        <div>
          <dt>Age · mode</dt>
          <dd>
            {ledger ? `${formatAge(ageMs)} · ${mode}` : `— · ${mode}`}
          </dd>
        </div>
      </dl>
      {failed && (
        <p className="ledger-status__error" role="status">
          Could not load the latest ledger.
          {ledger && " Showing last successfully loaded values."}
        </p>
      )}
    </section>
  );
}
