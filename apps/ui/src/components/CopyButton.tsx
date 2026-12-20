import { useEffect, useRef, useState } from "react";
import { CopyIcon } from "./icons.tsx";

interface CopyButtonProps {
  value: string;
  label?: string;
  className?: string;
  autoFocus?: boolean;
}

export function CopyButton({
  value,
  label = "Copy",
  className = "",
  autoFocus = false,
}: CopyButtonProps) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    };
  }, []);

  async function handleCopy(): Promise<void> {
    let ok: boolean;
    try {
      await navigator.clipboard.writeText(value);
      ok = true;
    } catch {
      ok = false;
    }
    setState(ok ? "copied" : "failed");
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setState("idle"), 1800);
  }

  return (
    <button
      type="button"
      className={`btn btn--quiet btn--small ${className}`.trim()}
      onClick={() => void handleCopy()}
      autoFocus={autoFocus}
      aria-live="polite"
    >
      <CopyIcon />
      {state === "copied"
        ? "Copied"
        : state === "failed"
          ? "Copy failed"
          : label}
    </button>
  );
}
