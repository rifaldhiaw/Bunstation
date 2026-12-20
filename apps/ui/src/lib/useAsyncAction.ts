import { useCallback, useRef, useState } from "react";
import { errorMessage } from "./format.ts";

export function useAsyncAction<K extends string>() {
  const [busy, setBusy] = useState<K | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);

  const run = useCallback(
    async (action: K, task: () => Promise<void>): Promise<boolean> => {
      if (busyRef.current) return false;
      busyRef.current = true;
      setBusy(action);
      setError(null);
      try {
        await task();
        return true;
      } catch (caught) {
        setError(errorMessage(caught));
        return false;
      } finally {
        busyRef.current = false;
        setBusy(null);
      }
    },
    [],
  );

  const clear = useCallback(() => setError(null), []);

  return { busy, error, run, clear };
}
