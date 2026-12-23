import { useCallback, useEffect, useRef, useState } from "react";
import { dataLayer, resourceKey } from "./dataLayer";

/**
 * React hook over the client data layer (#785).
 *
 * Returns the data, status, age and a refresh function. Switching account or
 * network cancels the old scope's reads and discards stale results.
 */
export function useResource(descriptor, fetcher, options = {}) {
  const { freshnessMs, enabled = true, layer = dataLayer } = options;
  const key = resourceKey(descriptor);
  const [snapshot, setSnapshot] = useState(() => layer.snapshot(descriptor));
  const fetcherRef = useRef(fetcher);

  useEffect(() => {
    fetcherRef.current = fetcher;
  });

  useEffect(() => {
    if (!enabled) return undefined;
    let active = true;
    const sync = () => {
      if (active) setSnapshot(layer.snapshot(descriptor));
    };
    const unsubscribe = layer.subscribe(sync);
    layer
      .fetch(descriptor, (context) => fetcherRef.current(context), { freshnessMs })
      .catch(sync);
    return () => {
      active = false;
      unsubscribe();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled, freshnessMs, layer]);

  const refresh = useCallback(
    () =>
      layer
        .refresh(descriptor, (context) => fetcherRef.current(context), { freshnessMs })
        .catch(() => null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key, freshnessMs, layer]
  );

  return {
    ...snapshot,
    data: snapshot.status === "success" || snapshot.data !== undefined ? snapshot.data : undefined,
    age: snapshot.age ?? null,
    refresh,
  };
}
